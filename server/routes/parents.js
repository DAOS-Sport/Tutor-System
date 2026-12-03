/**
 * /api/parents — 家長 + 學員建立
 *  POST /                       LIFF 註冊頁；可附 ref_token 綁定 MGM 推薦
 *
 *  （U4 資安：移除舊的公開 GET /by-phone —— 該端點可用他人電話帶出對方所有學員，屬越權查詢；
 *   同組報名改走 U5–U8 團購流程。任何 /by-phone 請求會落到下方 catch-all 回 404。）
 *
 *  回傳 shape 與 mock createParent 對齊（id/name/phone/email/students），
 *  另外帶 token（自動登入）+ ref_bound 旗標讓前端知道是否成功套用推薦。
 */
const express = require('express');
const { pool } = require('../models/db');
const { signParentToken, requireParent } = require('../middlewares/parentAuth');
const referrals = require('../services/referrals');
const ragic = require('../services/ragic');
const ragicWriteback = require('../services/ragicWriteback');
const { refreshParentMirrorFromRagic, ParentRefreshError, assertZ01Complete } = require('../services/parentRefresh');
const { diffChanges, writeStudentAudit, parentActor } = require('../services/studentAudit');
const { formatPlainDate } = require('../utils/dateTime');
const { normalizeStudentIdNumber, isValidStudentIdNumber, STUDENT_ID_FORMAT_ERROR } = require('../../client/shared/studentIdNumber.cjs');
const { studentIdNumberSql } = require('../utils/studentIdNumberSql');
const familyProfile = require('../services/familyProfile');
const familyScope = require('../services/familyScope');
const familyAdmin = require('../services/familyAdmin');
const familyNotify = require('../services/familyNotify');
const { nameMatches } = require('../services/familyRules');

const router = express.Router();

// 開場同步節流：近 N 分鐘內已成功同步過 → 直接回 DB 鏡像，不再打 Ragic（預設 5 分）。
const SYNC_THROTTLE_MS = Number(process.env.PARENT_SYNC_THROTTLE_MS) || 5 * 60 * 1000;

const TW_PHONE = /^09\d{8}$/;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const BLOOD_TYPES = new Set(['A', 'B', 'O', 'AB', '不清楚']);
const STUDENT_REFRESH_PENDING_CODES = new Set([
  'RAGIC_REFRESH_FAILED',
  'RAGIC_REFRESH_NOT_FOUND',
  'RAGIC_Z02_REFRESH_FAILED',
  'RAGIC_TIMEOUT',
  'RAGIC_HTTP_ERROR',
  'RAGIC_REFRESH_STUDENTS_INCOMPLETE',
  'LOCAL_STUDENT_REFRESH_FAILED',
]);

function cleanText(v, max = 255) {
  const s = String(v ?? '').trim();
  return s ? s.slice(0, max) : '';
}

function cleanBloodType(v) {
  const raw = cleanText(v, 10);
  if (!raw) return '不清楚';
  const upper = raw.toUpperCase();
  if (BLOOD_TYPES.has(upper)) return upper;
  if (BLOOD_TYPES.has(raw)) return raw;
  return '不清楚';
}

function cleanStudentInput(body) {
  const name = cleanText(body?.name, 100);
  const idNumber = normalizeStudentIdNumber(body?.id_number);
  return {
    name,
    id_number: idNumber,
    birth_date: cleanText(body?.birth_date, 20) || null,
    gender: cleanText(body?.gender, 20) || null,
    blood_type: cleanBloodType(body?.blood_type),
  };
}

function isoDate(v) {
  return formatPlainDate(v);
}

function sameStudentValue(a, b) {
  return String(a || '').trim() === String(b || '').trim();
}

function ragicStudentMatchesExpected(rows, expected, ragicRecordId = null) {
  if (!expected) return true;
  const idNum = normalizeStudentIdNumber(expected.id_number);
  const rid = ragicRecordId ? String(ragicRecordId).trim() : '';
  const byRecord = rid ? (rows || []).filter((row) => String(row?.ragic_record_id || '').trim() === rid) : [];
  const candidates = byRecord.length ? byRecord : (rows || []).filter((row) =>
    isValidStudentIdNumber(idNum) && normalizeStudentIdNumber(row?.id_number) === idNum);
  const found = candidates.length === 1 ? candidates[0] : null;
  if (!found) return false;
  if (rid && found.ragic_record_id && String(found.ragic_record_id).trim() !== rid) return false;
  if (!sameStudentValue(found.name, expected.name)) return false;
  if (idNum && normalizeStudentIdNumber(found.id_number) !== idNum) return false;
  if (expected.birth_date && isoDate(found.birth_date) !== isoDate(expected.birth_date)) return false;
  if (expected.gender && ragic.normalizeGender(found.gender) !== ragic.normalizeGender(expected.gender)) return false;
  if (expected.blood_type && String(found.blood_type || '').trim() !== String(expected.blood_type || '').trim()) return false;
  return true;
}

function isStudentRefreshPendingError(err) {
  return STUDENT_REFRESH_PENDING_CODES.has(err?.code || '');
}

async function loadMe(parentId) {
  const pr = await pool.query(
    `SELECT id, name, phone, line_uid, gender, email, primary_venue_id, identity,
            home_phone, home_address, line_id, ragic_record_id
       FROM parents WHERE id = $1`,
    [parentId]
  );
  if (!pr.rowCount) return null;
  const sr = await pool.query(
    `SELECT id, name, id_number, birth_date, gender, blood_type, student_code, ragic_record_id, is_active
       FROM students
      WHERE parent_id = $1 AND COALESCE(is_active, TRUE) = TRUE
      ORDER BY created_at ASC`,
    [parentId]
  );
  // 家庭區塊（家庭帳號，規格 §8）：開關沒開＝null。讀不到也不能讓個人頁整頁壞掉。
  let family = null;
  try {
    family = await familyProfile.familyBlock({ id: pr.rows[0].id, phone: pr.rows[0].phone });
  } catch (err) {
    console.warn('[parents.me] event=family_block_unavailable');
  }
  return {
    ...pr.rows[0],
    students: sr.rows.map((student) => ({
      ...student,
      birth_date: formatPlainDate(student.birth_date),
    })),
    family,
  };
}

async function assertVenueExists(venueId) {
  if (!venueId) return;
  const r = await pool.query(`SELECT 1 FROM venues WHERE id = $1`, [venueId]);
  if (!r.rowCount) {
    const err = new Error('館別不存在');
    err.code = 'VENUE_NOT_FOUND';
    throw err;
  }
}

// venueName：已由 venueLabel 把 venues.id 代碼換成 Ragic 認得的場館名稱（必填，缺則整筆 INVALID）。
function ragicParentPayload(parent, venueName) {
  const payload = {
    [ragic.FIELD.Z01.PARENT_NAME]: parent.name || '',
    [ragic.FIELD.Z01.VENUE]: venueName || parent.primary_venue_id || '',
    [ragic.FIELD.Z01.PHONE]: parent.phone || '',
    [ragic.FIELD.Z01.IDENTITY]: parent.identity || '一般身分',
    [ragic.FIELD.Z01.GENDER]: parent.gender || '',
    [ragic.FIELD.Z01.EMAIL]: parent.email || '',
    [ragic.FIELD.Z01.HOME_PHONE]: parent.home_phone || '',
    [ragic.FIELD.Z01.LINE_ID]: parent.line_id || '',
    [ragic.FIELD.Z01.HOME_ADDRESS]: parent.home_address || '',
  };
  if (parent.line_uid) payload[ragic.FIELD.Z01.LINE_UID] = parent.line_uid;
  return payload;
}

function ragicError(res, err) {
  if (err.code === 'VENUE_NOT_FOUND') {
    return res.status(400).json({ error: err.message, code: err.code });
  }
  if (err instanceof ParentRefreshError) {
    return res.status(err.http || 500).json({
      error: err.message || '會員資料重新整理失敗，請稍後再試。',
      code: err.code || 'PARENT_REFRESH_FAILED',
    });
  }
  if (err.code === 'RAGIC_TIMEOUT') {
    return res.status(504).json({ error: 'Ragic 回應較慢，請稍候片刻再試一次。', code: 'RAGIC_TIMEOUT' });
  }
  if (err.code === 'STUDENT_IDENTITY_AMBIGUOUS') {
    return res.status(409).json({ error: '此證號無法唯一確認學員，請聯絡櫃台協助。', code: err.code });
  }
  if (err.code === 'STUDENT_ID_DUPLICATED' || err.code === 'STUDENT_ID_NUMBER_EXISTS') {
    return res.status(409).json({
      error: '此證號已有學員資料，請確認後再試；若需協助請聯絡客服。',
      code: err.code,
    });
  }
  if (err.code === '23505' && err.constraint === 'uq_parents_phone_canonical_active') {
    return res.status(409).json({ error: '此行動電話已由其他家長使用，請確認後再試。', code: 'PHONE_AMBIGUOUS' });
  }
  if (err.code === '23505') {
    return res.status(409).json({ error: '資料已存在，請確認後再試；若需協助請聯絡客服。', code: 'DUPLICATED_VALUE' });
  }
  const status = err.code === 'PARENT_RAGIC_NOT_FOUND' ? 409 : 502;
  return res.status(status).json({
    error: '資料暫時無法完成同步，請稍後再試。',
    code: err.code || 'RAGIC_SYNC_FAILED',
  });
}

function assertParentReadyForStrictSync(parent, lineUid) {
  assertZ01Complete({
    ...parent,
    line_uid: parent.line_uid || lineUid || null,
    identity: parent.identity || '一般身分',
  });
}

async function parentForStrictStudentSync(parent, lineUid) {
  const base = { ...parent, line_uid: parent.line_uid || lineUid || null };
  try {
    assertParentReadyForStrictSync(base, lineUid);
    return base;
  } catch (err) {
    if (!(err instanceof ParentRefreshError) || err.code !== 'Z01_INCOMPLETE') throw err;
  }

  let z01Row = null;
  try {
    if (base.line_uid) z01Row = await ragic.getParentByLineUid(base.line_uid);
    if (!z01Row && base.phone) z01Row = await ragic.getParentByPhone(base.phone);
  } catch (lookupErr) {
    console.warn('[student-sync] event=ragic_parent_lookup_failed');
  }

  const mapped = ragic.mapZ01Parent(z01Row);
  if (!mapped) {
    assertParentReadyForStrictSync(base, lineUid);
    return base;
  }
  if (base.phone && mapped.phone !== base.phone) {
    const e = new ParentRefreshError('RAGIC_REFRESH_PHONE_MISMATCH', 'Ragic Z01 手機與目前登入帳號不一致', 502);
    throw e;
  }
  if (base.line_uid && mapped.line_uid && mapped.line_uid !== base.line_uid) {
    const e = new ParentRefreshError('RAGIC_REFRESH_UID_MISMATCH', 'Ragic Z01 LINE UID 與目前登入帳號不一致', 502);
    throw e;
  }

  const merged = {
    ...base,
    ...mapped,
    id: parent.id,
    line_uid: mapped.line_uid || base.line_uid || null,
    phone: mapped.phone || base.phone,
    primary_venue_id: mapped.primary_venue_id || base.primary_venue_id,
  };
  assertParentReadyForStrictSync(merged, lineUid);
  return merged;
}

async function persistStudentMirrorAfterRagic({ parentId, studentId = null, student, sync = null, markSynced = false }) {
  const z02Id = sync?.z02?.ragicRecordId ? String(sync.z02.ragicRecordId) : null;
  const parentRagicId = sync?.parentRagicRecordId ? String(sync.parentRagicRecordId) : null;
  const normalizedId = normalizeStudentIdNumber(student.id_number);
  let savedId = studentId;
  const syncedSql = markSynced ? 'NOW()' : 'NULL';
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    if (savedId) {
      const current = await client.query(
        `SELECT id FROM students WHERE id = $1 AND parent_id = $2 LIMIT 1`,
        [savedId, parentId]
      );
      if (!current.rowCount) savedId = null;
    }
    if (!savedId && z02Id) {
      const existing = await client.query(
        `SELECT id FROM students
          WHERE parent_id = $1 AND ragic_record_id = $2 AND COALESCE(is_active, TRUE) = TRUE
          LIMIT 1`,
        [parentId, z02Id]
      );
      if (existing.rowCount) savedId = existing.rows[0].id;
    }
    if (!savedId && normalizedId) {
      if (!isValidStudentIdNumber(normalizedId)) {
        throw Object.assign(new Error(STUDENT_ID_FORMAT_ERROR), { code: 'STUDENT_ID_NUMBER_INVALID' });
      }
      const existing = await client.query(
        `SELECT id FROM students
          WHERE parent_id = $1 AND ${studentIdNumberSql('id_number')} = $2 AND COALESCE(is_active, TRUE) = TRUE
          ORDER BY id FOR UPDATE`,
        [parentId, normalizedId]
      );
      if (existing.rows.length > 1) {
        throw Object.assign(new Error('此證號無法唯一確認學員'), { code: 'STUDENT_IDENTITY_AMBIGUOUS' });
      }
      if (existing.rowCount) savedId = existing.rows[0].id;
    }

    const before = savedId ? (await client.query(
      'SELECT * FROM students WHERE id = $1 AND parent_id = $2 FOR UPDATE', [savedId, parentId]
    )).rows[0] : null;
    if (savedId && !before) throw new Error('STUDENT_MIRROR_OWNERSHIP_CHANGED');

    if (z02Id) {
      const released = await client.query(
        `UPDATE students
            SET ragic_record_id = NULL, updated_at = NOW()
          WHERE ragic_record_id = $1
            AND ($2::uuid IS NULL OR id <> $2::uuid) RETURNING id`,
        [z02Id, savedId || null]
      );
      for (const row of released.rows) {
        await writeStudentAudit(client, row.id, 'edit', {
          byUser: 'system:ragic-link-reconciliation', byRole: 'system',
          changes: { ragic_record_id: { before: z02Id, after: null } }, note: 'release-ragic-link-after-parent-write',
        });
      }
    }

    if (savedId) {
      const idNumber = normalizedId === normalizeStudentIdNumber(before.id_number) ? before.id_number : student.id_number;
      const updated = await client.query(
        `UPDATE students SET
            name = $3,
            id_number = $4,
            birth_date = $5,
            gender = $6,
            blood_type = NULLIF($7, ''),
            ragic_record_id = COALESCE($8, ragic_record_id),
            last_synced_at = ${syncedSql},
            updated_at = NOW()
          WHERE id = $1 AND parent_id = $2`,
        [savedId, parentId, student.name, idNumber, student.birth_date, student.gender || null, student.blood_type || '', z02Id]
      );
      if (!updated.rowCount) savedId = null;
    }
    if (!savedId) {
      const inserted = await client.query(
        `INSERT INTO students
           (parent_id, name, id_number, birth_date, gender, blood_type, ragic_record_id, is_active, last_synced_at)
         VALUES ($1,$2,$3,$4,$5,NULLIF($6,''),$7,TRUE,${syncedSql})
         RETURNING id`,
        [parentId, student.name, student.id_number, student.birth_date, student.gender || null, student.blood_type || '', z02Id]
      );
      savedId = inserted.rows[0]?.id || null;
    }

    const after = savedId ? (await client.query('SELECT * FROM students WHERE id = $1', [savedId])).rows[0] : null;
    if (!after) throw new Error('STUDENT_MIRROR_WRITE_MISSING');
    await writeStudentAudit(client, savedId, before ? 'edit' : 'create', {
      ...parentActor(parentId, 'parent-student-mirror'), changes: diffChanges(before, after),
    });

    if (parentRagicId) {
      await client.query(
        `UPDATE parents SET ragic_record_id = COALESCE($2, ragic_record_id), updated_at = NOW()
          WHERE id = $1`,
        [parentId, parentRagicId]
      );
    }
    await client.query('COMMIT');
    return savedId;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function refreshAfterStudentWrite(req, parent, {
  minStudents,
  reason,
  expectedStudent = null,
  studentId = null,
  sync = null,
} = {}) {
  const pendingResponse = async (err) => {
    if (expectedStudent) {
      await persistStudentMirrorAfterRagic({
        parentId: req.parent.id,
        studentId,
        student: expectedStudent,
        sync,
        markSynced: false,
      });
    }
    const me = await loadMe(req.parent.id);
    if (!me) throw err;
    return {
      ...me,
      sync_status: 'refresh_pending',
      sync_warning: err.code || 'PARENT_REFRESH_FAILED',
    };
  };

  try {
    const refreshed = await refreshParentMirrorFromRagic({
      lineUid: req.parent.lineUid || parent.line_uid,
      phone: parent.phone,
      minStudents,
      preservePending: true,
      // 這是「寫入之後回頭確認鏡像收斂」，不是身分閘門 —— 該擋的在更前面就擋過了
      // （auth middleware 認過身分，parentForStrictStudentSync 也比對過 Z01 的 UID）。
      // 用嚴格模式的後果是：Z01 的 UID 欄位還空著的家長，Ragic 與本地都已經寫成功了，
      // 卻在最後一步收到 502，畫面顯示「編輯失敗」。他會再按一次，於是又寫一遍。
      // 而那個欄位空著不是暫時的 —— 負責回寫的 outbox cron 被 RAGIC_PARENT_OUTBOX
      // （預設 false）擋著從未執行，299 筆 pending 全部 attempts=0，
      // 所以對這些家長而言「編輯學員」是永久失敗。
      //
      // 寬鬆模式只放行「Z01 UID 空白」這一種；Z01 上是**別人的** UID 仍然照擋，
      // 那才是真的兩支 LINE 搶同一支電話。/me/sync 早就是這樣處理的，這裡對齊。
      strictUidMatch: false,
      reason,
    });
    if (expectedStudent && !ragicStudentMatchesExpected(
      refreshed.ragicStudents || [],
      expectedStudent,
      sync?.z02?.ragicRecordId || expectedStudent.ragic_record_id || null
    )) {
      throw new ParentRefreshError(
        'RAGIC_REFRESH_STUDENTS_INCOMPLETE',
        '重新讀取 Ragic 學員資料尚未收斂',
        502
      );
    }
    if (expectedStudent) {
      await persistStudentMirrorAfterRagic({
        parentId: req.parent.id,
        studentId,
        student: expectedStudent,
        sync,
        markSynced: true,
      });
      return await loadMe(refreshed.local.id);
    }
    return await loadMe(refreshed.local.id);
  } catch (err) {
    if (!isStudentRefreshPendingError(err)) throw err;
    console.warn('[student-sync] event=parent_mirror_refresh_failed_after_ragic_write');
    return pendingResponse(err);
  }
}

// demo 哨兵帳號（bootstrap coreSchema seed：line_uid = 'demo:<phone>'，供 /liff/demo 帳密測試）：
// /me 系列一律走「本地鏡像 only」——不寫 Ragic、不做嚴格刷新。理由：
//  (1) 政策「Z01 不收未綁/測試資料」，demo 異動不得寫進 Ragic；
//  (2) 嚴格刷新會比對 Ragic 端 line_uid 與哨兵值 → 必然 UID_MISMATCH，整個編輯流程會壞掉。
function isDemoParent(parentRow, tokenLineUid) {
  return String(parentRow?.line_uid || tokenLineUid || '').startsWith('demo:');
}

router.get('/me', requireParent, async (req, res) => {
  try {
    const me = await loadMe(req.parent.id);
    if (!me) return res.status(404).json({ error: '找不到家長帳號' });
    res.json(me);
  } catch (err) {
    console.error('[parents.me] error_code=PARENT_LOAD_FAILED');
    res.status(500).json({ error: 'load failed' });
  }
});

// 開場/進個資頁 → 主動向 Ragic 拉名單（Ragic 為名單權威，本地為鏡像）。
//   - 節流：last_synced_at 在 SYNC_THROTTLE_MS 內 → 直接回 DB，不打 Ragic。
//   - 刷新：reactivate=false（不重新啟用被移除的家長）+ id-stable upsert；
//     權威移除的學員只硬刪無業務 FK 殘留，有 FK 者保留本地關聯避免斷鏈。
//   - 讀取可靠性：Ragic 失敗/逾時 → 保留既有鏡像、回 sync_status='stale'，絕不清空、絕不回空名單。
//   活動紀錄（課程/堂數/簽到）一律讀本地，與本同步無關。
router.post('/me/sync', requireParent, async (req, res) => {
  try {
    const meRow = await pool.query(
      `SELECT p.id, p.phone, p.line_uid, p.last_synced_at,
              EXISTS (
                SELECT 1 FROM ragic_sync_outbox o
                JOIN identity_claims c ON c.id = o.claim_id
                WHERE p.ragic_record_id IS NULL AND c.canonical_parent_id = p.id
                  AND o.operation = 'CREATE_Z01_PARENT'
                  AND o.state IN ('pending', 'processing')
              ) AS registration_pending
         FROM parents p WHERE p.id = $1`,
      [req.parent.id]
    );
    if (!meRow.rowCount) return res.status(404).json({ error: '找不到家長帳號' });
    const p = meRow.rows[0];

    const last = p.last_synced_at ? new Date(p.last_synced_at).getTime() : 0;
    const fresh = last > 0 && (Date.now() - last) < SYNC_THROTTLE_MS;

    let syncStatus = p.registration_pending ? 'pending_ragic' : (fresh ? 'fresh' : 'synced');
    if (!p.registration_pending && !fresh && p.line_uid && !String(p.line_uid).startsWith('demo:')) {
      try {
        await refreshParentMirrorFromRagic({
          lineUid: p.line_uid,
          phone: p.phone,
          reactivate: false,
          requireComplete: false,
          preservePending: true,
          // 開頁刷新不是安全門檻（本地 UID 已由登入時驗過），Z01 UID 尚未回寫不該讓同步整個失敗。
          // 仍會擋「Z01 已綁到別的 UID」的真衝突。
          strictUidMatch: false,
          reason: 'parents-me-sync',
        });
      } catch (err) {
        // 開頁同步不是簽 token 的安全門檻；失敗時保留既有鏡像，避免使用者進不了個資頁。
        console.warn('[parents/me/sync] event=refresh_failed_using_existing_mirror');
        syncStatus = err.code === 'RAGIC_REFRESH_NOT_FOUND' ? 'not_found_in_ragic' : 'stale';
      }
    }

    const me = await loadMe(req.parent.id);
    if (!me) return res.status(404).json({ error: '找不到家長帳號' });
    res.json({ ...me, sync_status: syncStatus });
  } catch (err) {
    console.error('[parents/me/sync] error_code=PARENT_SYNC_FAILED');
    // 同步出錯也盡量回 DB 鏡像，不讓前端拿不到資料。
    try {
      const me = await loadMe(req.parent.id);
      if (me) return res.json({ ...me, sync_status: 'error' });
    } catch { /* noop */ }
    res.status(500).json({ error: 'sync failed' });
  }
});

router.patch('/me', requireParent, async (req, res) => {
  const b = req.body || {};
  const patch = {
    name: cleanText(b.name, 100),
    primary_venue_id: cleanText(b.primary_venue_id, 10) || null,
    // 身分欄位已從家長端 UI 移除，未帶入時一律預設「一般身分」（與 Ragic Z01 預設一致）。
    identity: cleanText(b.identity, 50) || '一般身分',
    gender: cleanText(b.gender, 20) || null,
    email: cleanText(b.email, 255) || null,
    home_phone: cleanText(b.home_phone, 30) || null,
    line_id: cleanText(b.line_id, 100) || null,
    home_address: cleanText(b.home_address, 1000) || null,
  };
  // Ragic Z01 必填欄位（缺一即整筆 INVALID）：姓名 / 館別 / 身分 / 性別 / Email。
  // 前端已用紅框＊擋一道，後端再驗一次（防直接打 API / 舊頁面），回傳明確缺哪欄。
  // 身分不再由前端送出（已固定為「一般身分」預設），故不列入必填檢核。
  const REQUIRED = [
    ['name', '家長姓名'], ['primary_venue_id', '館別'],
    ['gender', '性別'], ['email', 'Email'],
  ];
  for (const [key, label] of REQUIRED) {
    if (!patch[key]) return res.status(400).json({ error: `「${label}」為必填欄位`, code: 'FIELD_REQUIRED', field: key });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(patch.email)) {
    return res.status(400).json({ error: 'Email 格式有誤', code: 'EMAIL_INVALID', field: 'email' });
  }

  try {
    const cur = await loadMe(req.parent.id);
    if (!cur) return res.status(404).json({ error: '找不到家長帳號' });
    await assertVenueExists(patch.primary_venue_id);

    // demo 帳號：只更新本地鏡像（含場館），不寫 Ragic、不做嚴格刷新。
    if (isDemoParent(cur, req.parent.lineUid)) {
      await pool.query(
        `UPDATE parents SET name = $2, primary_venue_id = $3, identity = $4, gender = $5,
                email = $6, home_phone = $7, line_id = $8, home_address = $9, updated_at = NOW()
          WHERE id = $1`,
        [req.parent.id, patch.name, patch.primary_venue_id, patch.identity, patch.gender,
         patch.email, patch.home_phone, patch.line_id, patch.home_address]
      );
      console.log('[parent-sync] event=demo_parent_edit_local_only');
      return res.json(await loadMe(req.parent.id));
    }

    // Local-first：先在單一 transaction 保存使用者輸入並標記 pending；Ragic 回讀有
    // 延遲或暫時失敗都不得讓剛儲存的 Email／場館回到舊值。/me/sync 的
    // preservePending=true 會在 last_synced_at IS NULL 時保留這些本地欄位。
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const updated = await client.query(
        `UPDATE parents SET
            name = $2, primary_venue_id = $3, identity = $4, gender = $5,
            email = $6, home_phone = $7, line_id = $8, home_address = $9,
            last_synced_at = NULL, updated_at = NOW()
          WHERE id = $1
          RETURNING id`,
        [req.parent.id, patch.name, patch.primary_venue_id, patch.identity, patch.gender,
         patch.email, patch.home_phone, patch.line_id, patch.home_address]
      );
      if (!updated.rowCount) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: '找不到家長帳號' });
      }
      await client.query('COMMIT');
    } catch (dbErr) {
      await client.query('ROLLBACK').catch(() => {});
      throw dbErr;
    } finally {
      client.release();
    }

    // COMMIT 後才排程 best-effort writeback；失敗時 pending 保留，由每日補寫重試。
    ragicWriteback.scheduleWriteback({ parentId: req.parent.id, reason: 'parent-profile-update' });
    const me = await loadMe(req.parent.id);
    res.json({ ...me, sync_status: 'pending' });
  } catch (err) {
    console.error('[parent-sync] error_code=PARENT_EDIT_FAILED');
    return ragicError(res, err);
  }
});

function studentIdDuplicated(res, canApplyFamily) {
  return res.status(409).json({
    error: '此證號已有學員資料，請確認後再試；若需協助請聯絡客服。',
    code: 'STUDENT_ID_DUPLICATED',
    can_apply_family: canApplyFamily,
  });
}

// 新增學員時身分證＋姓名對得上家人帳號下的孩子 → 綁進那個家庭（見 familyAdmin.linkByStudent）。
// 回傳跟新增成功一樣的完整 profile，多一個 family_linked 讓畫面說明「已綁定」。
async function linkToExistingChild(req, res, student, submitted) {
  const c = await pool.connect();
  let out;
  try {
    await c.query('BEGIN');
    out = await familyAdmin.linkByStudent(c, { parentId: req.parent.id, studentId: student.id, submitted, actor: `parent:${req.parent.id}:student` });
    await c.query('COMMIT');
  } catch (err) {
    await c.query('ROLLBACK').catch(() => {});
    c.release();
    if (!(err instanceof familyAdmin.FamilyError)) throw err;
    if (err.code === 'STUDENT_ID_DUPLICATED') return studentIdDuplicated(res, true);
    console.warn('[student-sync] 綁定家人的孩子失敗', { code: err.code });
    return res.status(409).json({
      error: err.code === 'ALREADY_IN_FAMILY'
        ? '這位孩子登記在另一位家長的帳號下，但您已經在別的家庭裡，請聯絡櫃台協助。'
        : '這位孩子登記在另一位家長的帳號下，目前無法自動綁定，請聯絡櫃台協助。',
      code: 'FAMILY_LINK_FAILED',
      reason: err.code,
    });
  }
  c.release();
  familyNotify.sendNotices(out.notices).catch(() => {});
  const owner = (await pool.query('SELECT name FROM parents WHERE id = $1', [out.result.owner_parent_id])).rows[0];
  return res.json({
    ...(await loadMe(req.parent.id)),
    family_linked: { student_name: student.name, owner_name: owner?.name || null },
  });
}

router.post('/me/students', requireParent, async (req, res) => {
  const s = cleanStudentInput(req.body || {});
  if (!s.name || !s.birth_date || !ISO_DATE.test(s.birth_date)) {
    return res.status(400).json({ error: '學員資料不完整' });
  }
  if (!isValidStudentIdNumber(s.id_number)) {
    return res.status(400).json({ error: STUDENT_ID_FORMAT_ERROR, code: 'STUDENT_ID_NUMBER_INVALID' });
  }
  try {
    const parent = await loadMe(req.parent.id);
    if (!parent) return res.status(404).json({ error: '找不到家長帳號' });

    // demo 帳號：學員直接寫本地（僅查重），不進 Ragic。
    if (isDemoParent(parent, req.parent.lineUid)) {
      const dupDemo = await pool.query(
        `SELECT id, parent_id FROM students WHERE ${studentIdNumberSql('id_number')} = $1`, [s.id_number]);
      if (dupDemo.rows.length > 1) {
        return ragicError(res, { code: 'STUDENT_IDENTITY_AMBIGUOUS' });
      }
      if (dupDemo.rowCount && String(dupDemo.rows[0].parent_id) !== String(req.parent.id)) {
        return res.status(409).json({ error: '此證號已有學員資料', code: 'STUDENT_ID_DUPLICATED' });
      }
      if (!dupDemo.rowCount) {
        await persistStudentMirrorAfterRagic({ parentId: req.parent.id, student: s });
      }
      return res.status(201).json(await loadMe(req.parent.id));
    }

    // 身分證查重放在 Ragic 相關檢查之前：綁到家人帳號下的孩子不需要碰 Ragic。
    // 排序：自己名下的優先 → 有效的 → 在 Ragic 的 → 早建的（原本 LIMIT 1 沒排序，同一身分證有兩份時結果不固定）
    const dupRows = (await pool.query(
      `SELECT id, parent_id, is_active, name, id_number, birth_date, gender, blood_type, student_code, ragic_record_id
         FROM students
        WHERE ${studentIdNumberSql('id_number')} = $1
        ORDER BY (parent_id::text = $2) DESC, COALESCE(is_active, TRUE) DESC,
                 (ragic_record_id IS NOT NULL) DESC, created_at ASC`,
      [s.id_number, String(req.parent.id)]
    )).rows;
    const ownRows = dupRows.filter((r) => String(r.parent_id) === String(req.parent.id));
    if (ownRows.filter((r) => r.is_active !== false).length > 1) {
      return ragicError(res, { code: 'STUDENT_IDENTITY_AMBIGUOUS' });
    }
    const own = ownRows[0] || null;
    const others = dupRows.filter((r) => String(r.parent_id) !== String(req.parent.id));
    if (others.length && !(own && own.is_active !== false)) {
      // 家庭帳號（規格 §8、§14）：已在同一家庭 → 直接說明
      const scope = await familyScope.forRequest(req);
      const activeOthers = others.filter((r) => r.is_active !== false);
      if (scope.enabled && activeOthers.some((r) => scope.parentIds.map(String).includes(String(r.parent_id)))) {
        return res.status(409).json({
          error: '這位孩子已在您的家庭中，不需要再新增。',
          code: 'STUDENT_IN_FAMILY',
        });
      }
      // 擁有者 2026-09-23：身分證＋姓名都對得上 → 直接綁到那位孩子的家庭（不另建學員、不碰 Ragic）
      const match = scope.enabled ? activeOthers.find((r) => nameMatches(r.name, s.name)) : null;
      if (match) return linkToExistingChild(req, res, match, s);
      // 對不上 → 前端改顯示「申請加入家庭」
      if (!own) return studentIdDuplicated(res, scope.enabled);
    }
    if (own && own.is_active === false) {
      return res.status(409).json({
        error: '此學員曾由櫃台停用或移除，請聯絡客服協助恢復或重新建檔。',
        code: 'STUDENT_INACTIVE_CONTACT_COUNTER',
      });
    }

    // 場館可能在家長註冊後被停用/改代碼（五大場館重構期間風險最高）；不先擋，
    // 交給 Ragic 才會回一個含糊的 502「資料暫時無法完成同步」，使用者無從得知是館別問題。
    await assertVenueExists(parent.primary_venue_id);

    const parentForSync = await parentForStrictStudentSync(parent, req.parent.lineUid);
    const activeCount = Number(
      (await pool.query(
        `SELECT COUNT(*)::int AS n FROM students WHERE parent_id = $1 AND COALESCE(is_active, TRUE) = TRUE`,
        [req.parent.id]
      )).rows[0]?.n || 0
    );
    let expectedMin = activeCount + 1;
    let mergedExisting = false;
    let sync = null;
    let fallbackStudentId = null;
    if (own) {
      const existing = own;
      mergedExisting = true;
      fallbackStudentId = existing.id;
      expectedMin = activeCount;
      console.log('[student-sync] event=student_match_existing');
      sync = await ragic.updateStudentZ01Z02Strict({
        parent: parentForSync,
        student: { ...existing, ...s, _match_id_number: existing.id_number },
      });
    } else {
      console.log('[student-sync] event=student_create_start');
      sync = await ragic.createStudentZ01Z02Strict({ parent: parentForSync, student: s, startIndex: activeCount });
      console.log('[student-sync] 新增學員 Ragic 同步完成', { z02: sync?.z02?.ragicRecordId });
    }
    await persistStudentMirrorAfterRagic({
      parentId: req.parent.id,
      studentId: fallbackStudentId,
      student: s,
      sync,
    });

    const me = await refreshAfterStudentWrite(req, parentForSync, {
      minStudents: expectedMin,
      reason: mergedExisting ? 'parent-student-merge-existing' : 'parent-student-create',
      expectedStudent: s,
      studentId: fallbackStudentId,
      sync,
    });
    res.status(mergedExisting ? 200 : 201).json(me);
  } catch (err) {
    console.error('[student-sync] error_code=STUDENT_CREATE_FAILED');
    return ragicError(res, err);
  }
});

router.patch('/me/students/:id', requireParent, async (req, res) => {
  const s = cleanStudentInput(req.body || {});
  if (!s.name || !s.birth_date || !ISO_DATE.test(s.birth_date)) {
    return res.status(400).json({ error: '學員資料不完整' });
  }
  if (!s.id_number) {
    return res.status(400).json({ error: STUDENT_ID_FORMAT_ERROR, code: 'STUDENT_ID_NUMBER_INVALID' });
  }
  try {
    const parent = await loadMe(req.parent.id);
    if (!parent) return res.status(404).json({ error: '找不到家長帳號' });
    const cur = await pool.query(
      `SELECT id, name, id_number, birth_date, gender, blood_type, student_code, ragic_record_id
         FROM students
        WHERE id = $1 AND parent_id = $2 AND COALESCE(is_active, TRUE) = TRUE`,
      [req.params.id, req.parent.id]
    );
    if (!cur.rowCount) return res.status(404).json({ error: '找不到學員' });
    const before = cur.rows[0];
    if (s.id_number === normalizeStudentIdNumber(before.id_number)) {
      s.id_number = before.id_number;
    } else if (!isValidStudentIdNumber(s.id_number)) {
      return res.status(400).json({ error: STUDENT_ID_FORMAT_ERROR, code: 'STUDENT_ID_NUMBER_INVALID' });
    }
    const dup = await pool.query(
      `SELECT id FROM students
        WHERE ${studentIdNumberSql('id_number')} = $1 AND id <> $2
        LIMIT 1`,
      [normalizeStudentIdNumber(s.id_number), req.params.id]
    );
    if (dup.rowCount) {
      return res.status(409).json({
        error: '此證號已有學員資料，請確認後再試；若需協助請聯絡客服。',
        code: 'STUDENT_ID_DUPLICATED',
      });
    }

    // Demo uses the same atomic local mutation/audit path without Ragic writes.
    if (isDemoParent(parent, req.parent.lineUid)) {
      await persistStudentMirrorAfterRagic({ parentId: req.parent.id, studentId: req.params.id, student: s });
      return res.json(await loadMe(req.parent.id));
    }

    // 場館可能在家長註冊後被停用/改代碼（五大場館重構期間風險最高）；不先擋，
    // 交給 Ragic 才會回一個含糊的 502「資料暫時無法完成同步」，使用者無從得知是館別問題。
    await assertVenueExists(parent.primary_venue_id);

    const parentForSync = await parentForStrictStudentSync(parent, req.parent.lineUid);
    const syncStudent = { ...before, ...s, _match_id_number: before.id_number };
    console.log('[student-sync] event=student_edit_start');
    const sync = await ragic.updateStudentZ01Z02Strict({ parent: parentForSync, student: syncStudent });
    await persistStudentMirrorAfterRagic({
      parentId: req.parent.id,
      studentId: req.params.id,
      student: syncStudent,
      sync,
    });
    console.log('[student-sync] 編輯學員 Ragic 同步完成', { z02: sync?.z02?.ragicRecordId });

    const activeCount = Number(
      (await pool.query(
        `SELECT COUNT(*)::int AS n FROM students WHERE parent_id = $1 AND COALESCE(is_active, TRUE) = TRUE`,
        [req.parent.id]
      )).rows[0]?.n || 0
    );
    const me = await refreshAfterStudentWrite(req, parentForSync, {
      minStudents: activeCount,
      reason: 'parent-student-update',
      expectedStudent: syncStudent,
      studentId: req.params.id,
      sync,
    });

    res.json(me);
  } catch (err) {
    console.error('[student-sync] error_code=STUDENT_UPDATE_FAILED');
    return ragicError(res, err);
  }
});

// 家長端「停用/刪除學員」已移除。
//   原因：(1) 會把「停用」寫進 Ragic Z02「學員身分」欄覆蓋身分類別（已修）；
//        (2) 直接停用/刪除會破壞與已報名課程的連結、製造孤兒資料。
//   政策：任何移除/轉出/寄掛異動一律由櫃台在 Ragic 端處理。
//   保留路徑並回 405 + 明確引導（前端按鈕已移除；此為直接打 API / 舊頁面的後端守門）。
router.delete('/me/students/:id', requireParent, (req, res) => {
  res.status(405).json({
    error: '學員資料異動（停用 / 移除 / 轉出）請洽櫃臺，或透過 LINE 官方帳號聯繫。',
    code: 'STUDENT_REMOVAL_VIA_COUNTER',
  });
});

router.post('/', async (req, res) => {
  const allowLegacyCreate = process.env.ALLOW_LEGACY_PARENT_CREATE === '1'
    && process.env.NODE_ENV !== 'production';
  if (!allowLegacyCreate) {
    return res.status(410).json({
      error: '家長註冊請改走 LINE 驗證流程',
      code: 'LINE_REGISTER_REQUIRED',
    });
  }

  const b = req.body || {};
  const phone = String(b.phone || '').trim();
  const name = String(b.name || '').trim();
  if (!name || !TW_PHONE.test(phone)) {
    return res.status(400).json({ error: '姓名與手機格式必填（手機 09xxxxxxxx）' });
  }
  const students = Array.isArray(b.students)
    ? b.students.map((s) => ({ ...s, id_number: normalizeStudentIdNumber(s?.id_number) }))
    : [];
  if (!students.length) return res.status(400).json({ error: '至少需新增 1 位學員' });
  for (const s of students) {
    if (!s.name || !s.birth_date) {
      return res.status(400).json({ error: '學員資料不完整' });
    }
    if (!isValidStudentIdNumber(s.id_number)) {
      return res.status(400).json({ error: STUDENT_ID_FORMAT_ERROR, code: 'STUDENT_ID_NUMBER_INVALID' });
    }
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // 已存在相同手機 → 拒絕（前端應改走登入流程）
    const dup = await client.query(`SELECT id FROM parents WHERE phone = $1`, [phone]);
    if (dup.rowCount) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: '此手機已有家長帳號，請改用登入' });
    }
    const pIns = await client.query(
      `INSERT INTO parents (name, phone, gender, email, primary_venue_id)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, name, phone, primary_venue_id`,
      [name, phone, b.gender || null, b.email || null, b.primary_venue_id || null]
    );
    const parent = pIns.rows[0];
    const studentRows = [];
    for (const s of students) {
      const sIns = await client.query(
        `INSERT INTO students (parent_id, name, id_number, birth_date, gender)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id, name, id_number, birth_date, gender`,
        [parent.id, s.name.trim(), s.id_number, s.birth_date, s.gender || null]
      );
      await writeStudentAudit(client, sIns.rows[0].id, 'create', { byUser: 'legacy-development-registration', byRole: 'system', note: 'unauthenticated-development-only' });
      studentRows.push(sIns.rows[0]);
    }
    await client.query('COMMIT');

    // ── MGM ref_token 綁定（失敗不阻擋註冊；交易外進行以隔離 UNIQUE 衝突）──
    let refBound = false;
    let refError = null;
    if (b.ref_token) {
      try {
        await referrals.bindReferee({
          token: String(b.ref_token).trim(),
          refereeParentId: parent.id,
          refereePhone: parent.phone,
        });
        refBound = true;
      } catch (e) {
        refError = e.code || 'REF_FAILED';
      }
    }

    const token = signParentToken({ parentId: parent.id, phone: parent.phone });
    res.status(201).json({
      id: parent.id, name: parent.name, phone: parent.phone,
      primary_venue_id: parent.primary_venue_id,
      students: studentRows, token,
      ref_bound: refBound, ref_error: refError,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[parents.create] error_code=CREATE_FAILED');
    if (err.code === '23505' && err.constraint === 'uq_parents_phone_canonical_active') {
      return res.status(409).json({ error: '此行動電話已由其他家長使用，請改用登入。', code: 'PHONE_AMBIGUOUS' });
    }
    res.status(500).json({ error: 'create failed' });
  } finally {
    client.release();
  }
});

router.all('*', (req, res) => {
  res.status(404).json({ error: 'parents endpoint not found', path: req.path });
});

module.exports = router;
