'use strict';
/**
 * 舊課程包匯入：外部系統（主管的 AI 助理）把某一館的舊課程包送進 yz_legacy_packages，
 * 之後沿用既有的轉入流程（yazhengAutoTransfer，每晚 01:15 也會自動跑）。
 *
 * 舊單號 seq 全系統共用一個號碼空間，所以每個開放匯入的場館有自己的號段：
 * 首碼 + 9 位舊單號。不在 VENUE_PREFIX 的場館不能匯入。
 */
const { pool } = require('../models/db');
const { builtMap, normCoach } = require('./yazhengLegacy');
const { Hold, loadReference, activeCoaches, validatePackage, runAutoTransfer, enabled: transferEnabled } = require('./yazhengAutoTransfer');

const VENUE_PREFIX = { E: '8' }; // 新竹科學園區
const MAX_BATCH = 200;
const MAX_TRANSFER = 50;
const MAX_SESSIONS = 1000;

const REASON = {
  NO_INVALID: '舊單號要是 1 到 9 位數字', NO_DUPLICATED: '同一批有重複的舊單號',
  PHONE_INVALID: '家長手機要是 09 開頭 10 碼', USES_INVALID: '上課時間要是帶時區的 ISO 格式，且不能是未來時間',
  PURCHASE_DATE_INVALID: '購買日要是有效的 YYYY-MM-DD', PACKAGE_INVALID: '這筆資料格式不正確',
  NO_STUDENT_NAME: '沒有學員姓名', DUPLICATE_STUDENT_NAME: '學員姓名重複', COURSE_TYPE_INVALID: '組別不正確',
  STUDENT_COUNT_MISMATCH: '學員人數和組別不符', COACH_NOT_UNIQUE: '新系統找不到唯一一位同名的在職教練',
  VENUE_INVALID: '場館不存在或已停用', COUNT_MISMATCH: '上課紀錄筆數＋剩餘堂數要等於總堂數', NO_REMAINING: '沒有剩餘堂數，不用轉',
  FAMILY_NOT_MATCHED: '家長還沒用這支手機加入並綁定 LINE、名下沒有完全同名的學員，或櫃台正在處理',
  ORDER_EXISTS: '這包轉過的訂單已取消或退費，不會再自動轉，請櫃台處理', RUN_LIMIT: '超過一次 50 包的上限，正式轉完這批再處理',
};
const issue = (code) => ({ code, message: REASON[code] || '需要人工處理' });

// 家長與學員是全公司共用的資料：只回同一個代碼，不讓外部用手機或姓名試出別館家庭的狀態。
const FAMILY_CODES = new Set(['PARENT_NOT_BOUND', 'PHONE_NOT_UNIQUE', 'STUDENT_NOT_FOUND', 'STUDENT_AMBIGUOUS',
  'STUDENT_INACTIVE', 'COUNTER_PENDING']);
// 沒有代碼＝沒進候選名單，也就是手機對不到已綁 LINE 的家長。
const waitingIssue = (code) => issue(!code || FAMILY_CODES.has(code) ? 'FAMILY_NOT_MATCHED' : code);

const seqFor = (venueId, no) => VENUE_PREFIX[venueId] + String(Number(no)).padStart(9, '0');
const noFrom = (seq) => Number(String(seq).slice(1));
const validNo = (no) => /^\d{1,9}$/.test(String(no ?? '')) && Number(no) > 0;
const text = (v) => (v == null ? '' : String(v)).normalize('NFKC').trim().slice(0, 100);

function validDate(v) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(v ?? ''))) return false;
  const d = new Date(`${v}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v && v >= '2000-01-01' && d.getTime() <= Date.now() + 8 * 3600e3;
}
const validUse = (u) => u && validDate(String(u.at).slice(0, 10)) && /^\d{4}-\d{2}-\d{2}T.*([+-]\d{2}:\d{2}|Z)$/.test(String(u.at)) && Date.parse(u.at) <= Date.now();

/** 外部資料 → 資料表的列；格式不對就丟 Hold。堂數、學員、組別的規則和轉入時共用同一份。 */
function parsePackage(raw, venueId, ref) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.student_names)) throw new Hold('PACKAGE_INVALID');
  if (!validNo(raw.no)) throw new Hold('NO_INVALID');
  const phone = text(raw.phone).replace(/[\s-]/g, '');
  if (!/^09\d{8}$/.test(phone)) throw new Hold('PHONE_INVALID');
  if (!Array.isArray(raw.uses) || !raw.uses.every(validUse)) throw new Hold('USES_INVALID');
  if (!validDate(raw.purchase_date)) throw new Hold('PURCHASE_DATE_INVALID');
  if (![raw.total_sessions, raw.remaining_sessions].every((n) => Number.isInteger(n) && n >= 0 && n <= MAX_SESSIONS)) throw new Hold('COUNT_MISMATCH');
  const row = {
    no: Number(raw.no), seq: seqFor(venueId, raw.no), venue_id: venueId, phone,
    coach: text(raw.coach), student_names: raw.student_names.map(text), member_code: text(raw.member_code) || null,
    course_name: text(raw.course_name) || null, course_type: Number(raw.course_type),
    total_sessions: raw.total_sessions, remaining_sessions: raw.remaining_sessions, used_sessions: raw.uses.length,
    uses: raw.uses.map((u) => ({ at: new Date(u.at).toISOString(), coach: text(u.coach) || null })),
    purchase_date: raw.purchase_date,
  };
  let warning = null;
  try { validatePackage(row, ref); } catch (err) {
    // 教練可能已離職：照樣收，但不會自動轉，要櫃台處理。教練檢查排在前面，所以換上假教練把其餘規則驗完。
    if (!(err instanceof Hold) || err.code !== 'COACH_NOT_UNIQUE') throw err;
    validatePackage(row, { ...ref, coachByName: new Map([[normCoach(row.coach), [{ is_active: true }]]]) });
    warning = { no: row.no, counter_no: row.seq, ...issue(err.code) };
  }
  return { row, warning };
}

const FIELDS = ['coach', 'student_names', 'member_code', 'course_name', 'course_type', 'total_sessions',
  'remaining_sessions', 'used_sessions', 'uses', 'purchase_date'];

async function upsertPackage(db, r) {
  const pkg = (await db.query(
    `INSERT INTO yz_legacy_packages (seq, ${FIELDS.join(', ')}, snapshot_at)
     VALUES ($1, $2, $3::text[], $4, $5, $6, $7, $8, $9, $10::jsonb, $11::date, NOW())
     ON CONFLICT (seq) DO UPDATE SET ${FIELDS.map((f) => `${f} = EXCLUDED.${f}`).join(', ')}, snapshot_at = NOW(), loaded_at = NOW()
       WHERE (${FIELDS.map((f) => `yz_legacy_packages.${f}`).join(', ')}) IS DISTINCT FROM (${FIELDS.map((f) => `EXCLUDED.${f}`).join(', ')})
     RETURNING (xmax = 0) AS inserted`,
    [r.seq, ...FIELDS.map((f) => (f === 'uses' ? JSON.stringify(r.uses) : r[f]))])).rows[0];
  const meta = await db.query(
    `INSERT INTO yz_legacy_package_meta (seq, phone, venue_id) VALUES ($1, $2, $3)
     ON CONFLICT (seq) DO UPDATE SET phone = EXCLUDED.phone, loaded_at = NOW()
       WHERE yz_legacy_package_meta.phone IS DISTINCT FROM EXCLUDED.phone
     RETURNING seq`, [r.seq, r.phone, r.venue_id]);
  if (pkg?.inserted) return 'inserted';
  return pkg || meta.rowCount ? 'updated' : 'unchanged';
}

/** 和資料同一個交易寫稽核；只記單號與筆數，不記個資。 */
async function audit(db, label, action, details) {
  await db.query(
    `INSERT INTO audit_logs (action, severity, admin_id, target_type, target_ids, details)
     VALUES ($1, 'info', $2, 'legacy_packages', '{}', $3)`, [action, `整合:${label}`, JSON.stringify(details)]);
}

/**
 * 不會再轉的單號，不再更動：自動轉過的（含後來取消的），或櫃台連結的訂單還有效。
 * 櫃台連結的訂單取消或退費後會再自動轉，所以要能更正。
 */
async function lockedSeqs(db, seqs) {
  const { rows } = await db.query(
    `SELECT substring(external_order_no FROM 9) AS seq FROM admin_enrollments WHERE external_order_no = ANY($1::text[])`,
    [seqs.map((s) => `ABLEPOS:${s}`)]);
  return new Set([...rows.map((r) => r.seq), ...(await builtMap(db, seqs)).keys()]);
}

async function inTransaction(fn) {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const { commit, value } = await fn(db);
    await db.query(commit ? 'COMMIT' : 'ROLLBACK');
    return value;
  } catch (err) {
    await db.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    db.release();
  }
}

/** 整批匯入：有任何一筆不合格就整批不寫。已轉成訂單的包不再更動。 */
async function importPackages({ venueId, label, packages, dryRun }) {
  return inTransaction(async (db) => {
    const ref = await loadReference(db);
    const rows = [];
    const problems = [];
    const warnings = [];
    const seen = new Set();
    packages.forEach((raw, index) => {
      try {
        const { row, warning } = parsePackage(raw, venueId, ref);
        if (seen.has(row.seq)) throw new Hold('NO_DUPLICATED');
        seen.add(row.seq);
        rows.push(row);
        if (warning) warnings.push(warning);
      } catch (err) {
        if (!(err instanceof Hold)) throw err;
        problems.push({ index, ...issue(err.code) });
      }
    });
    if (problems.length) return { commit: false, value: { problems } };

    rows.sort((a, b) => a.no - b.no); // 固定寫入順序，兩個請求同時匯入才不會互鎖
    const seqs = rows.map((r) => r.seq);
    await db.query(`SELECT seq FROM yz_legacy_packages WHERE seq = ANY($1::text[]) ORDER BY seq FOR UPDATE`, [seqs]);
    const locked = await lockedSeqs(db, seqs);
    const counts = { inserted: 0, updated: 0, unchanged: 0 };
    for (const r of rows) if (!locked.has(r.seq)) counts[await upsertPackage(db, r)] += 1;
    const already = rows.filter((r) => locked.has(r.seq)).map((r) => r.no);
    if (!dryRun) await audit(db, label, '舊課程包匯入', { venue_id: venueId, ...counts, nos: rows.map((r) => r.no) });
    return { commit: !dryRun, value: { ...counts, already_transferred: already, warnings } };
  });
}

async function listPackages(venueId) {
  const { rows } = await pool.query(
    `SELECT p.seq, p.coach, p.course_type, p.total_sessions, p.used_sessions, p.remaining_sessions
       FROM yz_legacy_packages p JOIN yz_legacy_package_meta m ON m.seq = p.seq
      WHERE m.venue_id = $1 AND p.seq ~ $2 ORDER BY p.seq`, [venueId, `^${VENUE_PREFIX[venueId]}[0-9]{9}$`]);
  const seqs = rows.map((r) => r.seq);
  const [built, locked] = [await builtMap(pool, seqs), await lockedSeqs(pool, seqs)];
  // 自動轉過、訂單後來取消或退費的包不會再轉，不能算在等待中。
  const stateOf = (seq) => (built.has(seq) ? 'transferred' : locked.has(seq) ? 'cancelled' : 'waiting');
  return rows.map(({ seq, ...r }) => ({
    no: noFrom(seq), counter_no: seq, ...r, state: stateOf(seq), enrollment_id: built.get(seq)?.enrollment_id || null,
  }));
}

async function transferPackages({ venueId, label, dryRun }) {
  const result = await runAutoTransfer({ dryRun, venueId, limit: MAX_TRANSFER });
  const transferred = result.transferred.map(noFrom);
  const code = new Map(result.rows.map((r) => [noFrom(r.seq), r.code]));
  const ref = await loadReference(pool);
  const waiting = (await listPackages(venueId))
    .filter((p) => p.state !== 'transferred' && !transferred.includes(p.no))
    // 教練先看：轉入時是家長對上了才檢查教練，照那個順序回報會透露家長有沒有註冊。
    .map((p) => ({
      no: p.no, counter_no: p.counter_no,
      ...(p.state === 'cancelled' ? issue('ORDER_EXISTS')
        : activeCoaches(ref, p.coach).length === 1 ? waitingIssue(code.get(p.no)) : issue('COACH_NOT_UNIQUE')),
    }));
  if (!dryRun) await audit(pool, label, '舊課程包轉入', { venue_id: venueId, nos: transferred, errors: result.errors });
  return { transferred, waiting };
}

/** 刪除還沒轉入的包。 */
async function deletePackage({ venueId, label, no }) {
  const seq = seqFor(venueId, no);
  return inTransaction(async (db) => {
    const found = await db.query(`SELECT 1 FROM yz_legacy_packages WHERE seq = $1 FOR UPDATE`, [seq]);
    if (!found.rowCount) return { commit: false, value: 'NOT_FOUND' };
    const linked = (await db.query(`SELECT 1 FROM yz_legacy_links WHERE seq = $1 LIMIT 1`, [seq])).rowCount;
    if (linked || (await lockedSeqs(db, [seq])).has(seq)) return { commit: false, value: 'ALREADY_TRANSFERRED' };
    await db.query(`DELETE FROM yz_legacy_package_meta WHERE seq = $1`, [seq]);
    await db.query(`DELETE FROM yz_legacy_packages WHERE seq = $1`, [seq]);
    await audit(db, label, '舊課程包刪除', { venue_id: venueId, nos: [Number(no)] });
    return { commit: true, value: 'DELETED' };
  });
}

// ── API 與 MCP 共用的入口：回傳值有 code 就是沒做成 ──

async function importBatch({ packages, dryRun, ...context }) {
  if (!Array.isArray(packages) || !packages.length || packages.length > MAX_BATCH) {
    return { error: `packages 要是 1 到 ${MAX_BATCH} 筆的陣列`, code: 'BATCH_INVALID' };
  }
  const result = await importPackages({ ...context, packages, dryRun });
  if (result.problems) return { error: '有資料不合格，整批都沒有寫入', code: 'PACKAGES_INVALID', problems: result.problems };
  return { dry_run: dryRun, ...result };
}

async function transferBatch({ dryRun, ...context }) {
  if (!dryRun && !transferEnabled()) return { error: '自動轉入目前關閉', code: 'TRANSFER_DISABLED' };
  return { dry_run: dryRun, ...await transferPackages({ ...context, dryRun }) };
}

async function removePackage({ no, ...context }) {
  const outcome = validNo(no) ? await deletePackage({ ...context, no }) : 'NOT_FOUND';
  if (outcome === 'NOT_FOUND') return { error: '找不到這個舊單號', code: outcome };
  if (outcome === 'ALREADY_TRANSFERRED') return { error: '已經轉成訂單，不能刪除', code: outcome };
  return { deleted: Number(no) };
}

module.exports = {
  MAX_BATCH, canImport: (venueId) => Object.hasOwn(VENUE_PREFIX, venueId),
  listPackages, importBatch, transferBatch, removePackage,
};
