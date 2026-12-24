'use strict';
// 家長認領閘門（Owner 2026-10-20）：走正式路由 /api/auth/parent-bind-phone（Ragic Z03 那條）。
//   G1 重現 10/20 案例：這戶已因打錯字被鎖成人工審核、登記有兩筆同名學員；家長填對名字 → 綁定
//   G2 姓名只差一字（林語桐／林語彤）→ 綁定，本地學員用登記的姓名，留下 PASSED_NEAR 紀錄
//   G3 姓名完全不對 → 擋下（CLAIM_VERIFICATION_FAILED），這戶不被鎖，留下 FAILED 紀錄
//   G4 舊號需同名確認；有效、唯一相符的證號可留下 PASSED_ID，等價多筆不猜
//   G5 同一個 LINE 帳號 30 分鐘內錯 5 次 → 第 6 次就算填對也冷靜（429）；別的 LINE 帳號照常
//   G6 櫃台手動轉人工（ADMIN_DISMISSED）的照樣擋
//   G7 兩個字的姓名只差一字 → 不算（不然只要知道手機＋姓氏就能過）
//   G8 同一個 LINE 帳號同時送 10 筆錯的：最多 5 筆進得去核對，其餘冷靜；連線池不會卡死
//   G9 註冊新增學員（allowStudentAppend）：只差一字的兄弟姊妹另建、記 NEW_SIMILAR，不併到既有學員
//   G10 註冊新增學員但名字完全對不上 → 擋下（不再只憑電話新增並綁進這一戶）
//   G11 Z03 名下沒有學員的家庭從註冊頁新增 → 無從核對，擋下
//   G12 註冊頁已登記的孩子不在第一位 → 照樣過（挑對得上的那位核對，看了幾位算幾次）
//   G13 註冊新增：只差一字、登記那位有不同身分證 → 另建、標 NEW_SIMILAR
//   G14 註冊頁挑核對對象時不看已作廢（dismissed）的 Z03 紀錄（與核對端條件一致）
//   G15 Ragic 已移除的歷史學員不能拿來靠身分證或差一字過關
//   G16 註冊頁挑核對對象和核對端一致（完全同名照樣看已移除的學員，填寫順序不影響）
//   P1 Preview 的 Demo 新用戶：用預建家長電話＋學員名註冊 → 綁上示範 LINE、不查 Ragic
//   P2／P3 不是 Preview 安全模式、或正式環境：Demo 新用戶照舊停用
//   P4 Preview 的 Demo 新用戶上限：同一支電話 30 分鐘 5 次、整體 30 次；沒填手機不扣名額
//   G17–G34 註冊頁填好幾位學員（最多 3 位）：每一位都要處理，不再只核對一位、其餘靜默丟掉
//     G17 [只差一字的新弟弟, 已登記的孩子]：連結已登記的、另建弟弟並記 NEW_SIMILAR、弟弟送 Ragic
//     G18 [兩位都已登記]：兩位都連結，不送 Ragic 新增
//     G19 [已登記的放第一位, 完全新的孩子]：有一位核對通過才新增其他孩子
//     G20 填 4 位：擋下（不靜默丟掉第 4 位），不算一次猜測
//     G21 其中一位同名但身分證和登記的不同：身分證為主，當成這一戶的新孩子另建（Owner 2026-10-20）
//     G22 同一位孩子填兩次：入口擋下（身分證重複，2026-10-22 起和 G37 同一道檢查）
//     G23 沒有一位同名／身分證對上、只靠一位差一字（Owner 2026-10-20）：建新帳號、不碰舊系統那一戶
//     G24 舊資料要櫃台整理（多筆來源分不出主檔）：已登記的連結，新孩子回傳「已忽略」讓家長登入後再新增
//     G25 其餘學員靠身分證比對也只看 Ragic 還在的學員（同 G15）
//     G26–G29 審查補強：同名身分證不同放第一位結果相同、同名身分證不同＋新孩子綁進這一戶、新戶路徑照名字數冷靜、走路由靠身分證＋新孩子
//     G30 同名但身分證不同＋差一字新孩子：綁進這一戶、兩位都另建，不另開一戶
//     G31 同名孩子有已移除、身分證不同的舊列：不拿舊列擋人
//     G32 只填一位、同名但身分證不同：不擋，當新孩子掛在這一戶下，不連到登記的那位
//     G33 本地已有同名但身分證不同的學員：新孩子另建一筆，不沿用那一筆
//     G34 Ragic 已綁這個 LINE（completeTrueUidRegistration）、子表有同名但身分證不同：新孩子照樣送 Ragic
//     G35 舊系統預建家長同時是 Z03 家庭：多填的舊系統孩子對上沒身分證的預建學員 → 補上身分證／生日、照樣送 Ragic、不另建
//     G36 多填的孩子對上的本地學員已有 Ragic 編號（已在 Ragic）：不重複送 Ragic
//     G37 同一次註冊兩位新孩子身分證相同：入口擋下（400），不建學員、不算猜測
//     G38 全新電話（建新帳號路徑）同一位孩子填兩次：同樣入口擋下
//     G39 多填的孩子和登記的同名、身分證不同，本地有沒身分證的預建同名學員：不接走那一筆，另建
//     G40 只填一位、和登記的同名但身分證不同，本地有沒身分證的預建同名學員：同樣不接走，另建
// 不碰 Ragic（同步呼叫一律丟錯）；所有資料 finally 自己刪乾淨。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const express = require('../server/node_modules/express');
const axios = require('../server/node_modules/axios');
const { pool } = require('../server/models/db');
const ragic = require('../server/services/ragic');
const claimAttempts = require('../server/services/claimAttempts');
const { claimZ03Identity, pickRegistrationClaimStudent, completeTrueUidRegistration } = require('../server/services/z03IdentityClaim');

const url = new URL(process.env.DATABASE_URL);
assert.ok(['localhost', '127.0.0.1'].includes(url.hostname), '必須是 loopback 的拋棄式測試庫');
assert.match(url.pathname, /^\/daos_(test|audit)/, '必須是 daos_test / daos_audit');

const suffix = String(Date.now()).slice(-6);
const uid = () => `U${crypto.randomBytes(16).toString('hex')}`;
const made = { sources: [], phones: [], uids: [] };
const shadows = new Map();
let passed = 0;
const t = async (name, fn) => { await fn(); passed += 1; console.log('PASS ' + name); };

async function family(tag, { status = 'pending', reason = 'TRUE_LINE_UID_EMPTY', classification = null, students }) {
  const sourceId = `ZZGATE${tag}${suffix}`;
  const phone = `09${tag.charCodeAt(0) % 10}${String(made.sources.length)}${suffix}`.slice(0, 10);
  made.sources.push(sourceId); made.phones.push(phone);
  const rec = (await pool.query(
    `INSERT INTO ragic_z03_records (z01_ragic_record_id,raw_name,phone,phone_canonical,status,classification,reason_code,claim_state)
     VALUES ($1,'閘門測試家長',$2,$2,$3,$4,$5,$4) RETURNING id`,
    [sourceId, phone, status, classification || (status === 'manual_review' ? 'MANUAL_REVIEW' : 'PENDING_Z03'), reason])).rows[0];
  const sub = {};
  for (const [i, s] of students.entries()) {
    await pool.query(
      `INSERT INTO ragic_z03_students (z03_record_id,name_raw,name_normalized,id_number_raw,source_row_key,classification,present_in_latest_payload)
       VALUES ($1,$2,$3,$4,$5,'VALID',TRUE)`, [rec.id, s.name, s.name, s.id || null, `row-${i + 1}`]);
    sub[`row-${i + 1}`] = { 1001115: s.name, 1004090: phone, ...(s.id ? { 1001118: s.id } : {}) };
  }
  const raw = { _ragicId: sourceId, 1001101: '閘門測試家長', 1001100: phone, 1006846: '', _subtable_1001119: sub };
  shadows.set(phone, raw);
  await pool.query(
    `INSERT INTO ragic_z01_shadow(ragic_record_id,raw_data,fetched_at,last_seen_at,present_in_latest_pull) VALUES ($1,$2::jsonb,NOW(),NOW(),TRUE)`,
    [sourceId, JSON.stringify(raw)]);
  return { id: rec.id, sourceId, phone };
}


async function cleanup() {
  const claims = (await pool.query(
    `SELECT id, canonical_parent_id FROM identity_claims WHERE source_record_id = ANY($1::text[]) OR phone_canonical = ANY($2::text[])`,
    [made.sources, made.phones])).rows;
  const claimIds = claims.map((r) => r.id);
  const parentIds = [...new Set([
    ...claims.map((r) => r.canonical_parent_id).filter(Boolean),
    ...(await pool.query(`SELECT id FROM parents WHERE phone = ANY($1::text[])`, [made.phones])).rows.map((r) => r.id),
  ])];
  if (claimIds.length || parentIds.length) {
    await pool.query(`DELETE FROM parent_identity_requests WHERE claim_id = ANY($1::uuid[]) OR canonical_parent_id = ANY($2::uuid[])`,
      [claimIds, parentIds]);
  }
  if (claimIds.length) {
    await pool.query(`DELETE FROM identity_claim_events WHERE claim_id = ANY($1::uuid[])`, [claimIds]);
    await pool.query(`DELETE FROM ragic_sync_outbox WHERE claim_id = ANY($1::uuid[])`, [claimIds]);
  }
  await pool.query(`DELETE FROM parent_identity_backoffice_tasks WHERE source_record_ids && $1::text[]`, [made.sources]);
  await pool.query(`DELETE FROM source_record_links WHERE source_record_id = ANY($1::text[])`, [made.sources]);
  if (parentIds.length) await pool.query(`DELETE FROM parent_identity_requests WHERE canonical_parent_id = ANY($1::uuid[])`, [parentIds]);
  if (claimIds.length) await pool.query(`DELETE FROM identity_claims WHERE id = ANY($1::uuid[])`, [claimIds]);
  await pool.query(`DELETE FROM ragic_z03_records WHERE z01_ragic_record_id = ANY($1::text[])`, [made.sources]);
  await pool.query(`DELETE FROM ragic_z01_shadow WHERE ragic_record_id = ANY($1::text[])`, [made.sources]);
  await pool.query(`DELETE FROM parent_claim_attempts WHERE phone_canonical = ANY($1::text[])`, [made.phones]);
  if (parentIds.length) {
    await pool.query(`DELETE FROM parent_line_uid_bindings WHERE canonical_parent_id = ANY($1::uuid[])`, [parentIds]);
    await pool.query(`DELETE FROM parent_profile_patch_audit WHERE canonical_parent_id = ANY($1::uuid[])`, [parentIds]);
    await pool.query(`DELETE FROM student_audit_logs WHERE student_id IN (SELECT id FROM students WHERE parent_id = ANY($1::uuid[]))`, [parentIds]);
    await pool.query(`DELETE FROM students WHERE parent_id = ANY($1::uuid[])`, [parentIds]);
    await pool.query(`DELETE FROM parents WHERE id = ANY($1::uuid[])`, [parentIds]);
  }
}

(async () => {
  await pool.query(claimAttempts.SCHEMA_SQL);
  const originalAxiosPost = axios.post;
  const originalRagic = {};
  let server;
  try {
    for (const name of ['getParentByPhone', 'getParentByLineUid', 'createParentWithStudentsInRagic']) {
      originalRagic[name] = ragic[name];
      ragic[name] = async () => { throw new Error(`unexpected Ragic call: ${name}`); };
    }
    // 本地 Z03 查不到的狀態（打錯字鎖住、櫃台轉人工）正式站會去讀 Ragic 再重建本地資料：這裡唯讀回傳同一筆。
    ragic.getParentByPhone = async (p) => shadows.get(String(p).replace(/\D/g, '')) || null;
    let currentUid = uid();
    axios.post = async () => ({ status: 200, data: { sub: currentUid, aud: 'gate-channel' } });
    process.env.LINE_LOGIN_CHANNEL_ID = 'gate-channel';
    process.env.PARENT_IDENTITY_RESOLVER_V2 = 'true';
    process.env.PARENT_LOCAL_FIRST = 'true';
    delete require.cache[require.resolve('../server/services/lineAuth')];
    delete require.cache[require.resolve('../server/routes/auth')];
    const app = express();
    app.use(express.json());
    app.use('/api/auth', require('../server/routes/auth'));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const claim = async (f, studentName, extra = {}, asUid = uid()) => {
      currentUid = asUid;
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/parent-bind-phone`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id_token: `tok-${crypto.randomUUID()}`, phone: f.phone,
          claim: { student_name: studentName, phone: f.phone, parent_name: '閘門測試家長', ...extra } }),
      });
      return { status: res.status, body: await res.json() };
    };
    const z03 = async (f) => (await pool.query(`SELECT status, reason_code FROM ragic_z03_records WHERE id=$1`, [f.id])).rows[0];
    const attempts = async (f) => (await pool.query(
      `SELECT outcome, matched_name FROM parent_claim_attempts WHERE phone_canonical=$1 ORDER BY id`, [f.phone])).rows;
    const kids = async (f) => (await pool.query(
      `SELECT s.name FROM students s JOIN parents p ON p.id=s.parent_id WHERE p.phone=$1 ORDER BY s.name`, [f.phone])).rows.map((r) => r.name);

    await t('G0 重現 10/20 手動修正後的狀態（已解決、原因仍是打錯字、兩筆同名）：填對名字就綁定', async () => {
      const f = await family('Z', { status: 'resolved', reason: 'IDENTITY_NOT_FOUND', classification: 'MANUAL_REVIEW',
        students: [{ name: '林語彤', id: 'Q200000015' }, { name: '林語彤', id: 'Q200000015' }] });
      const r = await claim(f, '林語彤');
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.status, 'bound_and_logged_in');
    });

    await t('G1 已被打錯字鎖住、登記兩筆同名：家長填對名字就綁定', async () => {
      const f = await family('A', { status: 'manual_review', reason: 'IDENTITY_NOT_FOUND',
        students: [{ name: '林語彤', id: 'Q200000015' }, { name: '林語彤', id: 'Q200000015' }] });
      const r = await claim(f, '林語彤');
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.status, 'bound_and_logged_in');
      assert.equal((await z03(f)).status, 'resolved');
    });

    await t('G2 姓名只差一字：綁定、學員用登記姓名、留 PASSED_NEAR', async () => {
      const f = await family('B', { students: [{ name: '林語彤' }] });
      const r = await claim(f, '林語桐');
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(await kids(f), ['林語彤']);
      assert.deepEqual(await attempts(f), [{ outcome: 'PASSED_NEAR', matched_name: '林語彤' }]);
    });

    await t('G3 姓名完全不對：擋下、這戶不被鎖、留 FAILED', async () => {
      const f = await family('C', { students: [{ name: '陳小安' }] });
      const r = await claim(f, '王大明');
      assert.equal(r.status, 409);
      assert.equal(r.body.code, 'CLAIM_VERIFICATION_FAILED');
      assert.doesNotMatch(r.body.error, /Z03|family|exact/i);
      assert.equal((await z03(f)).status, 'pending');
      assert.deepEqual((await attempts(f)).map((a) => a.outcome), ['FAILED']);
      const again = await claim(f, '陳小安');
      assert.equal(again.status, 200, JSON.stringify(again.body));
    });

    await t('G4 無效舊號不能單獨認領，姓名相符仍可核對原值', async () => {
      const f = await family('D', { students: [{ name: '林小樂', id: 'A100000002' }] });
      const asUid = uid();
      const invalid = await claim(f, '林曉樂樂', { student_id_number: 'a100000003' }, asUid);
      assert.equal(invalid.status, 400, JSON.stringify(invalid.body));
      assert.equal(invalid.body.code, 'STUDENT_ID_NUMBER_INVALID');
      assert.deepEqual(await kids(f), []);

      const byLegacyId = await claim(f, '林曉樂樂', { student_id_number: 'a100000002' }, asUid);
      assert.equal(byLegacyId.status, 400, JSON.stringify(byLegacyId.body));
      assert.deepEqual(await kids(f), []);
      const r = await claim(f, '林小樂', { student_id_number: 'a100000002' }, asUid);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(await kids(f), ['林小樂']);
      assert.deepEqual((await attempts(f)).map((a) => a.outcome), ['FAILED', 'FAILED', 'PASSED_EXACT']);
    });

    await t('G4a 有效且唯一相符的證號才可單獨認領', async () => {
      const f = await family('D-valid', { students: [{ name: '林小樂', id: 'Ｒ２－ＣＬＡＩＭ－１８' }] });
      const r = await claim(f, '林曉樂樂', { student_id_number: 'r2-claim-18' });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual((await attempts(f)).map((a) => a.outcome), ['PASSED_ID']);
    });

    await t('G4b 有效證號命中兩筆等價登記不能綁定', async () => {
      const f = await family('D-dupe', { students: [
        { name: '林小樂', id: 'R2-CLAIM-19' }, { name: '林小晴', id: 'Ｒ２－ＣＬＡＩＭ－１ ９' },
      ] });
      const r = await claim(f, '林小樂', { student_id_number: 'R2-CLAIM-19' });
      assert.equal(r.status, 409, JSON.stringify(r.body));
      assert.equal(r.body.reason, 'AMBIGUOUS_STUDENT_MATCH');
      assert.deepEqual(await kids(f), []);
    });

    await t('G5 同一個 LINE 帳號錯 5 次就冷靜；別的 LINE 帳號照常', async () => {
      const f = await family('E', { students: [{ name: '周小宇' }] });
      const bad = uid();
      for (let i = 0; i < 5; i += 1) assert.equal((await claim(f, `錯名${i}號`, {}, bad)).status, 409);
      const cooled = await claim(f, '周小宇', {}, bad);
      assert.equal(cooled.status, 429);
      assert.equal(cooled.body.code, 'CLAIM_COOLDOWN');
      assert.equal((await z03(f)).status, 'pending');
      const other = await claim(f, '周小宇', {}, uid());
      assert.equal(other.status, 200, JSON.stringify(other.body));
    });

    await t('G6 櫃台手動轉人工的照樣擋', async () => {
      const f = await family('F', { status: 'manual_review', reason: 'ADMIN_DISMISSED', students: [{ name: '吳小傑' }] });
      const r = await claim(f, '吳小傑');
      assert.equal(r.status, 409);
      assert.equal(r.body.code, 'MANUAL_REVIEW_REQUIRED');
      assert.doesNotMatch(r.body.error, /Z03|family/i);
    });

    await t('G7 兩個字的姓名只差一字：不算', async () => {
      const f = await family('G', { students: [{ name: '王明' }] });
      const r = await claim(f, '王亮');
      assert.equal(r.status, 409);
      assert.equal(r.body.code, 'CLAIM_VERIFICATION_FAILED');
    });

    await t('G8 同一個 LINE 帳號同時送 10 筆錯的：最多 5 筆進得去核對，其餘冷靜；連線池不卡死', async () => {
      const f = await family('H', { students: [{ name: '謝小並' }] });
      const busy = uid();
      const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('並發認領 20 秒內沒有全部回來')), 20000));
      const codes = await Promise.race([
        Promise.all(Array.from({ length: 10 }, (_, i) =>
          claimZ03Identity({ phone: f.phone, studentName: `錯名${i}號`, lineUid: busy }).then(() => 'BOUND', (e) => e.code))),
        timeout,
      ]);
      assert.ok(codes.every((c) => c === 'CLAIM_VERIFICATION_FAILED' || c === 'CLAIM_COOLDOWN'), JSON.stringify(codes));
      const failed = codes.filter((c) => c === 'CLAIM_VERIFICATION_FAILED').length;
      assert.ok(failed >= 1 && failed <= claimAttempts.FAILURE_LIMIT, JSON.stringify(codes));
      const rows = await attempts(f);
      assert.equal(rows.filter((r) => r.outcome === 'FAILED').length, failed);
      assert.equal(rows.filter((r) => r.outcome === 'PENDING').length, 0);
      assert.equal((await pool.query('SELECT 1 AS ok')).rows[0].ok, 1);
    });

    await t('G9 註冊新增學員：只差一字的兄弟姊妹另建、標 NEW_SIMILAR，不併到既有學員', async () => {
      const f = await family('I', { students: [{ name: '陳冠宇' }] });
      const r = await claimZ03Identity({ phone: f.phone, studentName: '陳冠廷', lineUid: uid(),
        studentInput: { name: '陳冠廷', birth_date: '2019-05-05' }, allowStudentAppend: true });
      assert.equal(r.student.name, '陳冠廷');
      assert.deepEqual(await kids(f), ['陳冠廷']);
      assert.deepEqual(await attempts(f), [{ outcome: 'NEW_SIMILAR', matched_name: '陳冠宇' }]);
      const z03Kids = (await pool.query(`SELECT name_raw FROM ragic_z03_students WHERE z03_record_id=$1 ORDER BY name_raw`, [f.id])).rows;
      assert.ok(z03Kids.some((k) => k.name_raw === '陳冠宇'), '既有學員陳冠宇沒被改名');
    });

    await t('G10 註冊新增學員但名字完全對不上：擋下、不綁、記 FAILED（不再只憑電話新增）', async () => {
      const f = await family('J', { students: [{ name: '何小安' }] });
      const r = await claimZ03Identity({ phone: f.phone, studentName: '不相干', lineUid: uid(),
        studentInput: { name: '不相干' }, allowStudentAppend: true }).then(() => null, (e) => e);
      assert.equal(r?.code, 'CLAIM_VERIFICATION_FAILED');
      assert.deepEqual(await kids(f), []);
      assert.deepEqual((await attempts(f)).map((a) => a.outcome), ['FAILED']);
    });

    await t('G11 Z03 名下沒有學員的家庭從註冊頁新增：無從核對，擋下', async () => {
      const f = await family('K', { students: [] });
      const r = await claimZ03Identity({ phone: f.phone, studentName: '新來的', lineUid: uid(),
        studentInput: { name: '新來的' }, allowStudentAppend: true }).then(() => null, (e) => e);
      assert.equal(r?.code, 'CLAIM_VERIFICATION_FAILED');
      assert.deepEqual(await kids(f), []);
    });

    await t('G12 註冊頁先填新弟弟、第二位才填已登記的孩子：照樣過，連到已登記的那位', async () => {
      const onFileId = 'H100000026';
      const f = await family('L', { students: [{ name: '陳冠宇', id: onFileId }] });
      const venue = (await pool.query(`SELECT id FROM venues ORDER BY id LIMIT 1`)).rows[0].id;
      currentUid = uid();
      process.env.RAGIC_PARENT_OUTBOX = 'true';
      const submit = (idNumber) => fetch(`http://127.0.0.1:${server.address().port}/api/auth/parent-register-line`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id_token: `tok-${crypto.randomUUID()}`,
          parent: { name: '閘門測試家長', phone: f.phone, email: `gate.${suffix}@example.invalid`, gender: '生理女', primary_venue_id: venue },
          students: [
            { name: '林小華', id_number: 'A123456789', birth_date: '2020-01-01', gender: '生理男', blood_type: '不清楚' },
            { name: '陳冠宇', id_number: idNumber, birth_date: '2018-03-04', gender: '生理男', blood_type: '不清楚' },
          ] }),
      });
      const wrongCheckDigit = (Number(onFileId.at(-1)) + 1) % 10;
      const rejected = await submit(onFileId.slice(0, -1) + wrongCheckDigit);
      assert.equal(rejected.status, 400);
      assert.equal((await rejected.json()).code, 'ID_NUMBER_INVALID');
      assert.deepEqual(await attempts(f), []);

      const res = await submit(onFileId);
      const body = await res.json();
      assert.equal(res.status, 200, JSON.stringify(body));
      assert.equal(body.status, 'registered_and_logged_in');
      assert.ok((await kids(f)).includes('陳冠宇'));
      assert.deepEqual((await attempts(f)).map((a) => a.outcome), ['PASSED_EXACT']);
      const guesses = (await pool.query(`SELECT guess_count FROM parent_claim_attempts WHERE phone_canonical=$1`, [f.phone])).rows;
      assert.deepEqual(guesses, [{ guess_count: 2 }]);
    });

    await t('G13 註冊新增：只差一字的兄弟姊妹、登記那位有不同身分證 → 另建、標 NEW_SIMILAR', async () => {
      const f = await family('M', { students: [{ name: '蔡承恩', id: 'H100000026' }] });
      const r = await claimZ03Identity({ phone: f.phone, studentName: '蔡承安', lineUid: uid(),
        studentInput: { name: '蔡承安', id_number: 'H200000037' }, allowStudentAppend: true });
      assert.equal(r.student.name, '蔡承安');
      assert.deepEqual(await attempts(f), [{ outcome: 'NEW_SIMILAR', matched_name: '蔡承恩' }]);
    });

    await t('G14 註冊頁挑核對對象時不看已作廢（dismissed）的 Z03 紀錄', async () => {
      const f = await family('N', { students: [{ name: '林小北' }] });
      const staleId = `ZZGATEN2${suffix}`;
      made.sources.push(staleId);
      const stale = (await pool.query(
        `INSERT INTO ragic_z03_records (z01_ragic_record_id,raw_name,phone,phone_canonical,status,classification,reason_code,claim_state)
         VALUES ($1,'閘門測試家長',$2,$2,'dismissed','PENDING_Z03','TRUE_LINE_UID_EMPTY','PENDING_Z03') RETURNING id`,
        [staleId, f.phone])).rows[0];
      await pool.query(
        `INSERT INTO ragic_z03_students (z03_record_id,name_raw,name_normalized,source_row_key,classification,present_in_latest_payload)
         VALUES ($1,'王小南','王小南','row-1','VALID',TRUE)`, [stale.id]);
      const pick = await pickRegistrationClaimStudent(f.phone, [{ name: '王小南' }, { name: '林小北' }]);
      assert.equal(pick.student.name, '林小北');
      assert.equal(pick.guesses, 2);
    });

    await t('G15 Ragic 已移除的歷史學員不能拿來靠身分證或差一字過關', async () => {
      const f = await family('P', { students: [{ name: '張舊生', id: 'K100000046' }, { name: '張現生' }] });
      await pool.query(`UPDATE ragic_z03_students SET present_in_latest_payload = FALSE WHERE z03_record_id=$1 AND name_raw='張舊生'`, [f.id]);
      const byId = await claim(f, '某某某', { student_id_number: 'K100000046' });
      assert.equal(byId.status, 409, JSON.stringify(byId.body));
      const near = await claim(f, '張舊升');
      assert.equal(near.status, 409, JSON.stringify(near.body));
      assert.equal((await claim(f, '張現升')).status, 200);
    });

    await t('G16 註冊頁挑核對對象和核對端一致：完全同名照樣看 Ragic 已移除的學員，填寫順序不影響', async () => {
      const f = await family('Q', { students: [{ name: '張舊生', id: 'K100000046' }] });
      await pool.query(`UPDATE ragic_z03_students SET present_in_latest_payload = FALSE WHERE z03_record_id=$1`, [f.id]);
      const pick = await pickRegistrationClaimStudent(f.phone, [{ name: '新弟弟' }, { name: '張舊生' }]);
      assert.equal(pick.student.name, '張舊生');
      const byIdOnRemoved = await pickRegistrationClaimStudent(f.phone, [{ name: '新弟弟' }, { name: '某某某', id_number: 'K100000046' }]);
      assert.equal(byIdOnRemoved.student.name, '新弟弟');
    });

    const demoRegister = async (phone, kid) => {
      const venue = (await pool.query(`SELECT id FROM venues WHERE is_active ORDER BY id LIMIT 1`)).rows[0].id;
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/parent-register-line`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ demo: true,
          parent: { name: '示範家長', phone, email: `demo.${suffix}@example.invalid`, gender: '生理女', primary_venue_id: venue },
          students: [{ name: kid, id_number: 'A123456789', birth_date: '2019-01-01', gender: '生理男', blood_type: '不清楚' }] }),
      });
      return { status: res.status, body: await res.json() };
    };
    const prebuiltDemo = async (tag, kid) => {
      const phone = `0955${tag}${suffix.slice(1)}`;
      made.phones.push(phone);
      const venue = (await pool.query(`SELECT id FROM venues WHERE is_active ORDER BY id LIMIT 1`)).rows[0].id;
      const p = (await pool.query(
        `INSERT INTO parents (phone, name, primary_venue_id, is_active) VALUES ($1,'預建示範家長',$2,TRUE) RETURNING id`, [phone, venue])).rows[0];
      await pool.query(`INSERT INTO students (parent_id, name, is_active) VALUES ($1,$2,TRUE)`, [p.id, kid]);
      return { id: p.id, phone };
    };

    await t('P1 Preview 的 Demo 新用戶：用舊系統預建家長的電話＋學員名註冊 → 綁上示範 LINE、不查 Ragic', async () => {
      const f = await prebuiltDemo('1', '示範小樂');
      const saved = ragic.getParentByPhone;
      ragic.getParentByPhone = async () => { throw new Error('unexpected Ragic call: getParentByPhone'); };
      process.env.ALLOW_DEMO_LOGIN = '1';
      process.env.PREVIEW_SAFE_MODE = '1';
      try {
        const r = await demoRegister(f.phone, '示範小樂');
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.equal(r.body.status, 'registered_and_logged_in');
        const p = (await pool.query(`SELECT line_uid FROM parents WHERE id=$1`, [f.id])).rows[0];
        assert.match(p.line_uid, /^demo:register-/);
        assert.deepEqual((await pool.query(`SELECT name FROM students WHERE parent_id=$1`, [f.id])).rows.map((s) => s.name), ['示範小樂']);
      } finally {
        ragic.getParentByPhone = saved;
        delete process.env.ALLOW_DEMO_LOGIN;
        delete process.env.PREVIEW_SAFE_MODE;
      }
    });

    await t('P2 不是 Preview 安全模式：Demo 新用戶照舊停用（410）', async () => {
      const f = await prebuiltDemo('2', '示範小安');
      process.env.ALLOW_DEMO_LOGIN = '1';
      try {
        const r = await demoRegister(f.phone, '示範小安');
        assert.equal(r.status, 410, JSON.stringify(r.body));
        assert.equal(r.body.code, 'DEMO_REGISTER_DISABLED');
        assert.equal((await pool.query(`SELECT line_uid FROM parents WHERE id=$1`, [f.id])).rows[0].line_uid, null);
      } finally {
        delete process.env.ALLOW_DEMO_LOGIN;
      }
    });

    await t('P3 正式環境就算設了 Preview 安全模式：Demo 新用戶照舊停用（410）', async () => {
      const f = await prebuiltDemo('3', '示範小平');
      const savedEnv = process.env.NODE_ENV;
      process.env.ALLOW_DEMO_LOGIN = '1';
      process.env.PREVIEW_SAFE_MODE = '1';
      process.env.NODE_ENV = 'production';
      try {
        const r = await demoRegister(f.phone, '示範小平');
        assert.equal(r.status, 410, JSON.stringify(r.body));
        assert.equal((await pool.query(`SELECT line_uid FROM parents WHERE id=$1`, [f.id])).rows[0].line_uid, null);
      } finally {
        if (savedEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = savedEnv;
        delete process.env.ALLOW_DEMO_LOGIN;
        delete process.env.PREVIEW_SAFE_MODE;
      }
    });

    await t('P4 Preview 的 Demo 新用戶上限：同一支電話 30 分鐘 5 次、整體 30 次；沒填手機不扣名額', async () => {
      process.env.ALLOW_DEMO_LOGIN = '1';
      process.env.PREVIEW_SAFE_MODE = '1';
      const post = async (parent) => (await fetch(`http://127.0.0.1:${server.address().port}/api/auth/parent-register-line`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ demo: true, parent, students: [] }),
      })).status;
      try {
        for (let i = 0; i < 40; i += 1) assert.equal(await post({}), 400, `沒填手機第 ${i + 1} 次`);
        const same = `0966${suffix}`;
        const samePhone = [];
        for (let i = 0; i < 6; i += 1) samePhone.push(await post({ phone: same }));
        assert.deepEqual(samePhone, [400, 400, 400, 400, 400, 429]);
        // P1 用掉 1 次、同一支電話 5 次，整體剩 24 次
        const others = [];
        for (let i = 0; i < 25; i += 1) others.push(await post({ phone: `0944${String(i).padStart(2, '0')}${suffix.slice(2)}` }));
        assert.deepEqual(others.slice(0, 24), Array(24).fill(400), JSON.stringify(others));
        assert.equal(others[24], 429, JSON.stringify(others));
      } finally {
        delete process.env.ALLOW_DEMO_LOGIN;
        delete process.env.PREVIEW_SAFE_MODE;
      }
    });

    const venue = (await pool.query(`SELECT id FROM venues ORDER BY id LIMIT 1`)).rows[0].id;
    const kid = (name, id_number) => ({ name, id_number, birth_date: '2019-01-01', gender: '生理男', blood_type: '不清楚' });
    const register = async (f, students, asUid = uid()) => {
      currentUid = asUid;
      process.env.RAGIC_PARENT_OUTBOX = 'true';
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/parent-register-line`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id_token: `tok-${crypto.randomUUID()}`,
          parent: { name: '閘門測試家長', phone: f.phone, email: `gate.${suffix}@example.invalid`, gender: '生理女', primary_venue_id: venue },
          students }),
      });
      return { status: res.status, body: await res.json() };
    };
    const outbox = async (f) => (await pool.query(
      `SELECT o.operation, o.payload_reference FROM ragic_sync_outbox o JOIN identity_claims c ON c.id=o.claim_id
        WHERE c.phone_canonical=$1 ORDER BY o.created_at`, [f.phone])).rows;
    const appended = async (f) => (await outbox(f)).flatMap((o) => (o.payload_reference.students_to_append || []).map((s) => s.name));
    const sorted = (list) => [...list].sort();
    // 登記的這位孩子有沒有被連到本地學員（身分證不同就不該連）
    const onFileLinked = async (f, name) => (await pool.query(
      `SELECT count(*)::int AS n FROM ragic_z03_students s JOIN ragic_z03_records r ON r.id=s.z03_record_id
        WHERE r.phone_canonical=$1 AND s.name_raw=$2 AND s.canonical_student_id IS NOT NULL`, [f.phone, name])).rows[0].n;
    const localId = async (f, name) => (await pool.query(
      `SELECT s.id_number FROM students s JOIN parents p ON p.id=s.parent_id WHERE p.phone=$1 AND s.name=$2`, [f.phone, name])).rows.map((r) => r.id_number);
    const guessCounts = async (f) => (await pool.query(
      `SELECT guess_count FROM parent_claim_attempts WHERE phone_canonical=$1 ORDER BY id`, [f.phone])).rows.map((r) => r.guess_count);

    await t('G17 [只差一字的新弟弟, 已登記的孩子]：連結已登記的、另建弟弟、記 NEW_SIMILAR、弟弟送 Ragic', async () => {
      const f = await family('O', { students: [{ name: '陳冠宇', id: 'H100000026' }] });
      const r = await register(f, [kid('陳冠廷', 'H200000037'), kid('陳冠宇', 'H100000026')]);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(await kids(f), ['陳冠宇', '陳冠廷']);
      assert.deepEqual(await attempts(f), [{ outcome: 'NEW_SIMILAR', matched_name: '陳冠宇' }]);
      assert.deepEqual(await guessCounts(f), [2]);
      assert.deepEqual(await appended(f), ['陳冠廷']);
      assert.deepEqual(r.body.ignored_students || [], []);
    });

    await t('G18 [兩位都已登記]：兩位都連結、不送 Ragic 新增', async () => {
      const f = await family('W', { students: [{ name: '黃大寶', id: 'A100000056' }, { name: '黃二寶', id: 'A200000067' }] });
      const r = await register(f, [kid('黃二寶', 'A200000067'), kid('黃大寶', 'A100000056')]);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(await kids(f), ['黃二寶', '黃大寶']);
      assert.deepEqual(await appended(f), []);
      const links = (await pool.query(
        `SELECT count(*) FILTER (WHERE canonical_student_id IS NULL)::int AS unlinked, count(DISTINCT canonical_student_id)::int AS kids
           FROM ragic_z03_students WHERE z03_record_id=$1 AND present_in_latest_payload IS NOT FALSE`, [f.id])).rows[0];
      assert.deepEqual(links, { unlinked: 0, kids: 2 });
      const oldLinks = (await pool.query(
        `SELECT count(*)::int AS linked FROM ragic_z03_students
          WHERE z03_record_id=$1 AND present_in_latest_payload IS FALSE AND canonical_student_id IS NOT NULL`, [f.id])).rows[0];
      assert.equal(oldLinks.linked, 0);
    });

    await t('G19 [已登記的放第一位, 完全新的孩子]：兩位都建、新孩子送 Ragic', async () => {
      const f = await family('X', { students: [{ name: '張小明', id: 'B100000075' }] });
      const r = await register(f, [kid('張小明', 'B100000075'), kid('李大同', 'C100000085')]);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(await kids(f), ['張小明', '李大同']);
      assert.deepEqual(await appended(f), ['李大同']);
      assert.deepEqual((await attempts(f)).map((a) => a.outcome), ['PASSED_EXACT']);
      assert.deepEqual(await guessCounts(f), [2]);
    });

    await t('G20 填 4 位：擋下、不靜默丟掉第 4 位、不算猜測', async () => {
      const f = await family('R', { students: [{ name: '許一號', id: 'D100000095' }] });
      const r = await register(f, [kid('許一號', 'D100000095'), kid('許二號', 'D200000104'), kid('許三號', 'E100000112'), kid('許四號', 'E200000123')]);
      assert.equal(r.status, 400, JSON.stringify(r.body));
      assert.equal(r.body.code, 'CLAIM_TOO_MANY_STUDENTS');
      assert.deepEqual(await kids(f), []);
      assert.deepEqual(await attempts(f), []);
    });

    await t('G21 一位同名但身分證和登記的不同：身分證為主，另建成這一戶的新孩子、不連到登記的那位', async () => {
      const f = await family('S', { students: [{ name: '鄭甲', id: 'F100000131' }, { name: '鄭乙乙', id: 'F200000142' }] });
      const r = await register(f, [kid('鄭甲', 'F100000131'), kid('鄭乙乙', 'G100000150')]);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(sorted(await kids(f)), sorted(['鄭甲', '鄭乙乙']));
      assert.deepEqual(await localId(f, '鄭乙乙'), ['G100000150']);
      assert.equal(await onFileLinked(f, '鄭乙乙'), 0);
      assert.ok(await onFileLinked(f, '鄭甲') > 0);
      assert.deepEqual(await appended(f), ['鄭乙乙']);
      assert.deepEqual(await attempts(f), [{ outcome: 'NEW_SIMILAR', matched_name: '鄭乙乙' }]);
    });

    await t('G22 同一位孩子填兩次：入口擋下（身分證重複）、不算猜測', async () => {
      const f = await family('T', { students: [{ name: '蘇小晴', id: 'J100000161' }] });
      const r = await register(f, [kid('蘇小晴', 'J100000161'), kid('蘇小晴', 'J100000161')]);
      assert.equal(r.status, 400, JSON.stringify(r.body));
      assert.equal(r.body.code, 'STUDENT_ID_DUPLICATED');
      assert.deepEqual(await kids(f), []);
      assert.deepEqual(await attempts(f), []);
    });

    await t('G23 沒有同名／身分證對上、只靠一位差一字：建新帳號、不碰舊系統那一戶', async () => {
      const f = await family('U', { students: [{ name: '林語彤', id: 'Q200000015' }] });
      const r = await register(f, [kid('林語桐', 'K100000046'), kid('周新新', 'K200000173')]);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.status, 'registered_and_logged_in');
      assert.equal(r.body.linked_existing, false);
      assert.deepEqual(await kids(f), ['周新新', '林語桐']);
      const rec = (await pool.query(`SELECT status, canonical_parent_id FROM ragic_z03_records WHERE id=$1`, [f.id])).rows[0];
      assert.deepEqual(rec, { status: 'pending', canonical_parent_id: null });
      assert.equal((await pool.query(`SELECT count(*)::int AS n FROM source_record_links WHERE source_record_id=$1`, [f.sourceId])).rows[0].n, 0);
      assert.deepEqual((await outbox(f)).map((o) => o.operation), ['CREATE_Z01_PARENT']);
      assert.deepEqual(await attempts(f), [{ outcome: 'NEW_SIMILAR', matched_name: '林語彤' }]);
      assert.deepEqual(await guessCounts(f), [2]);
    });

    await t('G24 多筆來源有同一證號但無法確認主檔：保留來源、整筆註冊不寫', async () => {
      const f = await family('V', { students: [{ name: '溫小一', id: 'L100000180' }] });
      const twinId = `ZZGATEV2${suffix}`;
      made.sources.push(twinId);
      const twin = (await pool.query(
        `INSERT INTO ragic_z03_records (z01_ragic_record_id,raw_name,phone,phone_canonical,status,classification,reason_code,claim_state)
         VALUES ($1,'閘門測試家長',$2,$2,'pending','PENDING_Z03','TRUE_LINE_UID_EMPTY','PENDING_Z03') RETURNING id`,
        [twinId, f.phone])).rows[0];
      await pool.query(
        `INSERT INTO ragic_z03_students (z03_record_id,name_raw,name_normalized,id_number_raw,source_row_key,classification,present_in_latest_payload)
         VALUES ($1,'溫小一','溫小一','L100000180','row-1','VALID',TRUE)`, [twin.id]);
      await pool.query(
        `INSERT INTO ragic_z01_shadow(ragic_record_id,raw_data,fetched_at,last_seen_at,present_in_latest_pull) VALUES ($1,$2::jsonb,NOW(),NOW(),TRUE)`,
        [twinId, JSON.stringify({ ...shadows.get(f.phone), _ragicId: twinId })]);
      const r = await register(f, [kid('溫小一', 'L100000180'), kid('溫小二', 'L200000191')]);
      assert.equal(r.status, 409, JSON.stringify(r.body));
      assert.equal(r.body.reason, 'AMBIGUOUS_STUDENT_MATCH');
      assert.deepEqual(await kids(f), []);
      assert.deepEqual(await appended(f), []);
    });

    await t('G25 其餘學員靠身分證比對也只看 Ragic 還在的學員：對到已移除的那位就當新孩子', async () => {
      const f = await family('Y', { students: [{ name: '簡現在', id: 'M100000207' }, { name: '簡舊生', id: 'M200000218' }] });
      await pool.query(`UPDATE ragic_z03_students SET present_in_latest_payload = FALSE WHERE z03_record_id=$1 AND name_raw='簡舊生'`, [f.id]);
      // Ragic 最新資料裡也已經沒有簡舊生（路由會先用 shadow 重建學員列）。
      const raw = shadows.get(f.phone);
      raw._subtable_1001119 = Object.fromEntries(Object.entries(raw._subtable_1001119).filter(([, row]) => row[1001115] !== '簡舊生'));
      await pool.query(`UPDATE ragic_z01_shadow SET raw_data=$2::jsonb WHERE ragic_record_id=$1`, [f.sourceId, JSON.stringify(raw)]);
      const r = await register(f, [kid('簡現在', 'M100000207'), kid('簡改名', 'M200000218')]);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(await kids(f), ['簡改名', '簡現在']);
      assert.deepEqual(await appended(f), ['簡改名']);
    });

    await t('G26 身分證不同的同名孩子放第一位：結果和 G21 相同（填寫順序不影響）', async () => {
      const f = await family('d', { students: [{ name: '鄭甲', id: 'F100000131' }, { name: '鄭乙乙', id: 'F200000142' }] });
      const r = await register(f, [kid('鄭乙乙', 'G100000150'), kid('鄭甲', 'F100000131')]);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(sorted(await kids(f)), sorted(['鄭甲', '鄭乙乙']));
      assert.deepEqual(await localId(f, '鄭乙乙'), ['G100000150']);
      assert.equal(await onFileLinked(f, '鄭乙乙'), 0);
      assert.ok(await onFileLinked(f, '鄭甲') > 0);
      assert.deepEqual(await appended(f), ['鄭乙乙']);
      assert.deepEqual(await attempts(f), [{ outcome: 'NEW_SIMILAR', matched_name: '鄭乙乙' }]);
    });

    await t('G27 只有身分證不同的同名孩子＋新孩子：同名證明是這一戶，兩位都另建並送 Ragic', async () => {
      const f = await family('a', { students: [{ name: '鄭丙丙', id: 'F323456789' }] });
      const r = await register(f, [kid('鄭丙丙', 'G200000223'), kid('全新人', 'G100000230')]);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal((await z03(f)).status, 'resolved');
      assert.deepEqual(sorted(await kids(f)), sorted(['鄭丙丙', '全新人']));
      assert.equal(await onFileLinked(f, '鄭丙丙'), 0);
      assert.deepEqual(sorted(await appended(f)), sorted(['鄭丙丙', '全新人']));
      assert.deepEqual(await attempts(f), [{ outcome: 'NEW_SIMILAR', matched_name: '鄭丙丙' }]);
    });

    await t('G28 建新帳號的路徑也照名字數算冷靜：已錯 4 個名字，再送 2 個就冷靜', async () => {
      const f = await family('b', { students: [{ name: '林語彤', id: 'Q200000015' }] });
      const bad = uid();
      for (let i = 0; i < 4; i += 1) assert.equal((await claim(f, `錯名${i}號`, {}, bad)).status, 409);
      const r = await register(f, [kid('林語桐', 'K100000242'), kid('周新新', 'K200000253')], bad);
      assert.equal(r.status, 429, JSON.stringify(r.body));
      assert.equal(r.body.code, 'CLAIM_COOLDOWN');
      assert.deepEqual(await kids(f), []);
    });

    await t('G29 走註冊頁：靠身分證對上登記的孩子（姓名打錯）＋新孩子 → 連結登記的、新孩子送 Ragic', async () => {
      const f = await family('c', { students: [{ name: '王大明', id: 'N100000262' }] });
      const r = await register(f, [kid('王大名', 'N100000262'), kid('王小新', 'N200000273')]);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(await kids(f), ['王大明', '王小新']);
      assert.deepEqual((await attempts(f)).map((a) => a.outcome), ['PASSED_ID']);
      assert.deepEqual(await appended(f), ['王小新']);
    });

    await t('G30 同名但身分證不同＋差一字的新孩子：綁進這一戶、兩位都另建，不另開一戶', async () => {
      for (const [tag, order] of [['e', [kid('鄭丙丙', 'G200000223'), kid('鄭丙乙', 'G100000230')]],
                                  ['h', [kid('鄭丙乙', 'G100000230'), kid('鄭丙丙', 'G200000223')]]]) {
        const f = await family(tag, { students: [{ name: '鄭丙丙', id: 'F323456789' }] });
        const r = await register(f, order);
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.equal((await z03(f)).status, 'resolved');
        assert.deepEqual((await outbox(f)).map((o) => o.operation), ['BIND_Z01_LINE_UID']);
        assert.deepEqual(sorted(await kids(f)), sorted(['鄭丙丙', '鄭丙乙']));
        assert.equal(await onFileLinked(f, '鄭丙丙'), 0);
        assert.deepEqual(sorted(await appended(f)), sorted(['鄭丙丙', '鄭丙乙']));
        assert.deepEqual(await attempts(f), [{ outcome: 'NEW_SIMILAR', matched_name: '鄭丙丙' }]);
      }
    });

    await t('G31 同名孩子在 Ragic 留有已移除、身分證不同的舊列：不拿舊列擋人', async () => {
      const withRemovedTwin = async (tag) => {
        const f = await family(tag, { students: [{ name: '林小華', id: 'S100000284' }, { name: '林小華', id: 'S200000295' }] });
        await pool.query(`UPDATE ragic_z03_students SET present_in_latest_payload = FALSE WHERE z03_record_id=$1 AND id_number_raw='S200000295'`, [f.id]);
        const raw = shadows.get(f.phone);
        raw._subtable_1001119 = Object.fromEntries(Object.entries(raw._subtable_1001119).filter(([, row]) => row[1001118] !== 'S200000295'));
        await pool.query(`UPDATE ragic_z01_shadow SET raw_data=$2::jsonb WHERE ragic_record_id=$1`, [f.sourceId, JSON.stringify(raw)]);
        return f;
      };
      const f = await withRemovedTwin('f');
      const r = await register(f, [kid('林小華', 'S100000284'), kid('新寶寶', 'S100000300')]);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(await kids(f), ['新寶寶', '林小華']);
      assert.equal((await z03(f)).status, 'resolved');
      const g = await withRemovedTwin('g');
      const r2 = await register(g, [kid('林小華', 'S100000284'), kid('林小樺', 'S200000311')]);
      assert.equal(r2.status, 200, JSON.stringify(r2.body));
      assert.equal((await z03(g)).status, 'resolved', '連進舊家庭，不是另開新帳號');
      assert.deepEqual((await outbox(g)).map((o) => o.operation), ['BIND_Z01_LINE_UID']);
    });

    await t('G32 只填一位、同名但身分證不同：不擋，當新孩子掛在這一戶下、不連到登記的那位', async () => {
      const f = await family('i', { students: [{ name: '鄭丁丁', id: 'F423456789' }] });
      const r = await register(f, [kid('鄭丁丁', 'G100000329')]);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal((await z03(f)).status, 'resolved');
      assert.deepEqual(await kids(f), ['鄭丁丁']);
      assert.deepEqual(await localId(f, '鄭丁丁'), ['G100000329']);
      assert.equal(await onFileLinked(f, '鄭丁丁'), 0);
      assert.deepEqual(await appended(f), ['鄭丁丁']);
      assert.deepEqual(await attempts(f), [{ outcome: 'NEW_SIMILAR', matched_name: '鄭丁丁' }]);
    });

    await t('G33 本地已有同名但身分證不同的學員（例如櫃台預建）：新孩子另建一筆，不沿用那一筆', async () => {
      const f = await family('j', { students: [{ name: '鄭戊戊', id: 'F523456789' }] });
      const parentId = (await pool.query(
        `INSERT INTO parents (phone,name,is_active) VALUES ($1,'閘門測試家長',TRUE) RETURNING id`, [f.phone])).rows[0].id;
      await pool.query(`INSERT INTO students (parent_id,name,id_number,is_active) VALUES ($1,'鄭戊戊','F523456789',TRUE)`, [parentId]);
      const r = await register(f, [kid('鄭戊戊', 'G100000338')]);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(sorted(await localId(f, '鄭戊戊')), ['F523456789', 'G100000338']);
      assert.deepEqual(await appended(f), ['鄭戊戊']);
    });

    await t('G34 Ragic 已綁這個 LINE、子表有同名但身分證不同的孩子：新孩子照樣送 Ragic，不回已同步', async () => {
      const phone = `0988${suffix}`;
      const sourceId = `ZZGATEUID${suffix}`;
      const lineUid = uid();
      made.phones.push(phone); made.sources.push(sourceId);
      const source = { _ragicId: sourceId, 1001101: '閘門測試家長', 1001100: phone, 1006846: lineUid,
        _subtable_1001119: { 'row-1': { 1001115: '鄭己己', 1001118: 'F623456789', 1004090: phone } } };
      const r = await completeTrueUidRegistration({ source, lineUid, ownershipVerified: true,
        parentProfile: { name: '閘門測試家長', phone }, students: [kid('鄭己己', 'G100000347')] });
      assert.notEqual(r.sync_state, 'SYNCED');
      const f = { phone };
      assert.deepEqual(sorted(await localId(f, '鄭己己')), ['F623456789', 'G100000347']);
      assert.deepEqual(await appended(f), ['鄭己己']);
    });

    // 舊系統預建：同一支電話的本地家長（未綁 LINE），學員只有姓名
    const prebuilt = async (f, students) => {
      const parentId = (await pool.query(
        `INSERT INTO parents (phone,name,is_active) VALUES ($1,'閘門測試家長',TRUE) RETURNING id`, [f.phone])).rows[0].id;
      for (const s of students) {
        await pool.query(`INSERT INTO students (parent_id,name,ragic_record_id,is_active) VALUES ($1,$2,$3,TRUE)`,
          [parentId, s.name, s.ragicId || null]);
      }
      return parentId;
    };
    const appendedFields = async (f, name) => (await outbox(f)).flatMap((o) => o.payload_reference.students_to_append || [])
      .filter((s) => s.name === name).map((s) => ({ id_number: s.id_number, birth_date: s.birth_date, gender: s.gender }));
    const localRows = async (f, name) => (await pool.query(
      `SELECT s.id_number, to_char(s.birth_date,'YYYY-MM-DD') AS birth_date, s.gender FROM students s JOIN parents p ON p.id=s.parent_id
        WHERE p.phone=$1 AND s.name=$2`, [f.phone, name])).rows;

    await t('G35 舊系統預建家長同時是 Z03 家庭：多填的舊系統孩子補上身分證、照樣送 Ragic、不另建', async () => {
      const f = await family('l', { students: [{ name: '鄭庚庚', id: 'F100000355' }] });
      await prebuilt(f, [{ name: '鄭庚庚' }, { name: '鄭辛辛' }]);
      const r = await register(f, [kid('鄭庚庚', 'F100000355'), kid('鄭辛辛', 'G100000365')]);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(await localRows(f, '鄭辛辛'), [{ id_number: 'G100000365', birth_date: '2019-01-01', gender: '生理男' }]);
      assert.deepEqual(await appended(f), ['鄭辛辛']);
      assert.deepEqual(await appendedFields(f, '鄭辛辛'), [{ id_number: 'G100000365', birth_date: '2019-01-01', gender: '生理男' }]);
      assert.deepEqual(r.body.ignored_students || [], []);
    });

    await t('G36 多填的孩子對上的本地學員已在 Ragic（有 Ragic 編號）：不重複送 Ragic', async () => {
      const f = await family('m', { students: [{ name: '鄭壬壬', id: 'F100000373' }] });
      await prebuilt(f, [{ name: '鄭壬壬' }, { name: '鄭癸癸', ragicId: `ZZR${suffix}` }]);
      const r = await register(f, [kid('鄭壬壬', 'F100000373'), kid('鄭癸癸', 'G100000383')]);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal((await localRows(f, '鄭癸癸')).length, 1);
      assert.deepEqual(await appended(f), []);
    });

    await t('G37 同一次註冊兩位新孩子身分證相同：入口擋下、不建學員、不算猜測', async () => {
      const f = await family('n', { students: [{ name: '鄭子子', id: 'F100000391' }] });
      const r = await register(f, [kid('鄭子子', 'F100000391'), kid('鄭丑丑', 'G100000409'), kid('鄭寅寅', 'G100000409')]);
      assert.equal(r.status, 400, JSON.stringify(r.body));
      assert.equal(r.body.code, 'STUDENT_ID_DUPLICATED');
      assert.deepEqual(await kids(f), []);
      assert.deepEqual(await attempts(f), []);
      assert.deepEqual(await appended(f), []);
    });

    await t('G38 全新電話（建新帳號路徑）同一位孩子填兩次：入口擋下', async () => {
      const f = { phone: `0977${suffix}` };
      made.phones.push(f.phone);
      const r = await register(f, [kid('周丙丙', 'G100000418'), kid('周丙丙', 'G100000418')]);
      assert.equal(r.status, 400, JSON.stringify(r.body));
      assert.equal(r.body.code, 'STUDENT_ID_DUPLICATED');
      assert.deepEqual(await kids(f), []);
    });

    await t('G39 多填的孩子和登記的同名、身分證不同：不接走沒身分證的預建學員，另建', async () => {
      const f = await family('o', { students: [{ name: '鄭辰辰', id: 'F100000426' }, { name: '鄭卯卯', id: 'F100000435' }] });
      await prebuilt(f, [{ name: '鄭辰辰' }, { name: '鄭卯卯' }]);
      const r = await register(f, [kid('鄭辰辰', 'F100000426'), kid('鄭卯卯', 'G100000445')]);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(sorted((await localRows(f, '鄭卯卯')).map((x) => x.id_number || '')), ['', 'G100000445']);
      assert.deepEqual(await appendedFields(f, '鄭卯卯'), [{ id_number: 'G100000445', birth_date: '2019-01-01', gender: '生理男' }]);
    });

    await t('G40 只填一位、和登記的同名但身分證不同：不接走沒身分證的預建學員，另建', async () => {
      const f = await family('p', { students: [{ name: '鄭巳巳', id: 'F100000453' }] });
      await prebuilt(f, [{ name: '鄭巳巳' }]);
      const r = await register(f, [kid('鄭巳巳', 'G100000463')]);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(sorted((await localRows(f, '鄭巳巳')).map((x) => x.id_number || '')), ['', 'G100000463']);
      assert.deepEqual(await appended(f), ['鄭巳巳']);
    });

    // ── 竹科兩步註冊（Owner 2026-12-24）：Ragic 必填一次收齊；登記過的手機用學員編號（證號）連結 ──
    await pool.query(`INSERT INTO venues (id, name) VALUES ('E','新竹科學園區') ON CONFLICT (id) DO NOTHING`);
    ragic.getParentByLineUid = async () => null; // 全新手機會唯讀查一次 Ragic 有沒有這個 LINE
    const authPost = async (route, body, asUid) => {
      currentUid = asUid;
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/${route}`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id_token: `tok-${crypto.randomUUID()}`, ...body }),
      });
      return { status: res.status, body: await res.json() };
    };
    const quick = (phone, students, { asUid = uid(), parent = {} } = {}) => {
      if (!made.phones.includes(phone)) made.phones.push(phone);
      return authPost('parent-register-line', {
        parent: { name: '竹科測試家長', phone, email: 'zhuke@example.test', gender: '生理女', primary_venue_id: 'E', ...parent },
        students: students.map((s) => ({ birth_date: '2018-01-02', gender: '生理女', blood_type: '不清楚', ...s })),
      }, asUid);
    };
    const lookup = (phone, code, { asUid = uid(), venueId = 'E' } = {}) =>
      authPost('legacy-student-code', { venue_id: venueId, code, phone }, asUid);
    const link = (phone, name, id, asUid = uid()) => authPost('parent-bind-phone', {
      phone, claim: { student_name: name, phone, parent_name: '竹科測試家長', parent_email: 'link@example.test', student_id_number: id },
    }, asUid);
    const prebuiltParent = async (phone, student) => {
      made.phones.push(phone);
      const id = (await pool.query(`INSERT INTO parents (phone, name, primary_venue_id, is_active) VALUES ($1,'預建竹科家長','E',TRUE) RETURNING id`, [phone])).rows[0].id;
      await pool.query(`INSERT INTO students (parent_id, name, id_number, is_active) VALUES ($1,$2,$3,TRUE)`, [id, student.name, student.id || null]);
      return id;
    };
    const boundUid = async (id) => (await pool.query(`SELECT line_uid FROM parents WHERE id=$1`, [id])).rows[0].line_uid;

    await t('Q1 竹科填齊必填就註冊成功，下次用 LINE 直接登入', async () => {
      const asUid = uid();
      const phone = `0991${suffix}`;
      const r = await quick(phone, [{ name: '林小竹', id_number: 'F100000471' }], { asUid });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual(await kids({ phone }), ['林小竹']);
      assert.equal((await authPost('parent-line-login', {}, asUid)).body.status, 'logged_in');
    });

    await t('Q2 竹科也不能缺 Ragic 必填；自稱竹科不能略過預建家長的證號核對', async () => {
      const phone = `0992${suffix}`;
      const full = { name: '周小科', id_number: 'F100000471' };
      for (const [student, parent, code] of [
        [full, { email: '' }, 'EMAIL_REQUIRED'], [full, { gender: '' }, 'GENDER_REQUIRED'],
        [{ ...full, id_number: '' }, {}, 'STUDENT_ID_REQUIRED'], [{ ...full, birth_date: '' }, {}, 'STUDENT_BIRTH_DATE_REQUIRED'],
      ]) {
        const r = await quick(phone, [student], { parent });
        assert.deepEqual([r.status, r.body.code], [400, code]);
      }
      const id = await prebuiltParent(phone, { name: '周小科', id: 'F100000391' });
      const r = await quick(phone, [full]);
      assert.deepEqual([r.status, r.body.code], [409, 'CLAIM_VERIFICATION_FAILED']);
      assert.equal(await boundUid(id), null);
    });

    await t('Q3 手機＋學員編號同一戶才查得到姓名；手機錯、編號錯、別館都是同一個 404', async () => {
      const f = await family('q', { students: [{ name: '陳小安', id: 'F100000471' }, { name: '陳小平', id: 'F100000391' }] });
      const g = await family('s', { students: [{ name: '王大明' }] });
      const hit = await lookup(f.phone, ' f100000471 ');
      assert.deepEqual(hit, { status: 200, body: { student_names: ['陳小安'], phone_hint: null, linkable: true } });
      const misses = [await lookup(g.phone, 'F100000471'), await lookup(f.phone, 'A123456789'), await lookup(f.phone, '陳小安陳小安陳小安'),
        await lookup('', 'F100000471'), await lookup(f.phone, 'F100000471', { venueId: 'B' })];
      for (const miss of misses) assert.deepEqual(miss, { status: 404, body: { error: '查不到這個學員編號', code: 'LEGACY_CODE_NOT_FOUND' } });
    });

    await t('Q4 點選姓名就連結並登入，空白的 Email 一起補上；之後別的 LINE 查不到、也接不走', async () => {
      const f = await family('u', { students: [{ name: '陳小安', id: 'F100000471' }] });
      const asUid = uid();
      const r = await link(f.phone, '陳小安', 'F100000471', asUid);
      assert.equal(r.body.status, 'bound_and_logged_in', JSON.stringify(r.body));
      assert.deepEqual(await kids(f), ['陳小安']);
      const saved = (await pool.query(`SELECT line_uid, email FROM parents WHERE phone=$1`, [f.phone])).rows[0];
      assert.deepEqual(saved, { line_uid: asUid, email: 'link@example.test' });
      const patch = (await pool.query(`SELECT payload_reference->'profile_patch' AS p FROM ragic_sync_outbox WHERE source_record_id=$1`, [f.sourceId])).rows[0].p;
      assert.equal(patch[ragic.FIELD.Z01.EMAIL], 'link@example.test');
      assert.equal((await lookup(f.phone, 'F100000471')).status, 404);
      const other = uid();
      assert.equal((await link(f.phone, '陳小安', 'F100000471', other)).status, 409);
      assert.equal((await pool.query(`SELECT line_uid FROM parents WHERE phone=$1`, [f.phone])).rows[0].line_uid, asUid);
    });

    await t('Q5 登記資料已有 Email 時，連結不覆蓋', async () => {
      const f = await family('v', { students: [{ name: '陳小安', id: 'F100000471' }] });
      await pool.query(`UPDATE ragic_z03_records SET email_raw='onfile@example.test' WHERE id=$1`, [f.id]);
      assert.equal((await link(f.phone, '陳小安', 'F100000471')).status, 200);
      assert.equal((await pool.query(`SELECT email FROM parents WHERE phone=$1`, [f.phone])).rows[0].email, 'onfile@example.test');
    });

    await t('Q6 登記過的手機對不上：不綁定、不透露登記資料；改對了再送就連結', async () => {
      const f = await family('w', { students: [{ name: '陳小安', id: 'F100000471' }] });
      const asUid = uid();
      const wrong = await quick(f.phone, [{ name: '王大明', id_number: 'F100000391' }], { asUid });
      assert.deepEqual([wrong.status, wrong.body.code], [409, 'CLAIM_VERIFICATION_FAILED']);
      assert.doesNotMatch(JSON.stringify(wrong.body), /陳小安|F100000471/);
      assert.deepEqual(await kids(f), []);
      const right = await quick(f.phone, [{ name: '陳小安', id_number: 'F100000471' }], { asUid });
      assert.equal(right.status, 200, JSON.stringify(right.body));
      assert.deepEqual(await kids(f), ['陳小安']);
    });

    await t('Q7 預建家長：編號查得到姓名，補完欄位送出就連到原本那一戶，不另建學員', async () => {
      const phone = `0993${suffix}`;
      const id = await prebuiltParent(phone, { name: '周小科', id: 'F100000471' });
      const asUid = uid();
      assert.deepEqual((await lookup(phone, 'F100000471')).body.student_names, ['周小科']);
      assert.equal((await link(phone, '周小科', 'F100000471', asUid)).body.status, 'need_registration');
      assert.equal(await boundUid(id), null);
      const r = await quick(phone, [{ name: '周小科', id_number: 'F100000471' }], { asUid });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(await boundUid(id), asUid);
      assert.deepEqual(await kids({ phone }), ['周小科']);
    });

    await t('Q8 核對錯 5 次後：竹科仍可用全新手機註冊；既有家庭與預建家長照樣擋', async () => {
      const f = await family('r', { students: [{ name: '陳小安' }] });
      const asUid = uid();
      for (let i = 0; i < 5; i += 1) assert.equal((await claim(f, `完全不同${i}號`, {}, asUid)).status, 409);
      const known = await quick(f.phone, [{ name: '陳小安', id_number: 'F100000471' }], { asUid });
      assert.deepEqual([known.status, known.body.code], [429, 'CLAIM_COOLDOWN']);
      const pre = `0994${suffix}`;
      const id = await prebuiltParent(pre, { name: '周小科' });
      const prebuiltTry = await quick(pre, [{ name: '周小科', id_number: 'F100000471' }], { asUid });
      assert.deepEqual([prebuiltTry.status, prebuiltTry.body.code], [429, 'CLAIM_COOLDOWN']);
      assert.equal(await boundUid(id), null);
      const phone = `0995${suffix}`;
      const fresh = await quick(phone, [{ name: '林新新', id_number: 'F100000471' }], { asUid });
      assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
      assert.deepEqual(await kids({ phone }), ['林新新']);
    });

    console.log(`\n${passed} 個測試全數通過`);
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    axios.post = originalAxiosPost;
    Object.assign(ragic, originalRagic);
    delete process.env.PARENT_IDENTITY_RESOLVER_V2;
    delete process.env.PARENT_LOCAL_FIRST;
    delete process.env.RAGIC_PARENT_OUTBOX;
    try { await cleanup(); } catch (e) { console.error('清除失敗：' + e.message); process.exitCode = 1; }
    await pool.end();
  }
})().catch((err) => { console.error(err); process.exitCode = 1; });
