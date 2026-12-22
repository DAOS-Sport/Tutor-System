/**
 * 員工帳號管理 (F-A02) — Task #53 + Task #81 + Task #91
 *  GET    /api/admin/staff              → 全部員工（JOIN admin_users + coaches，單一事實來源）
 *                                         支援 ?status=active|inactive|all
 *                                                ?venueId / ?role / ?name / ?phone / ?senior=yes|no
 *  GET    /api/admin/staff/coaches      → Task #91：給 EditEnrollmentModal 等內部 lookup 用
 *                                         回 [{ id: coachUUID, ragic_employee_id, name, venue_ids }]
 *                                         支援 ?venueId=&status=active|inactive|all
 *  GET    /api/admin/staff/:id          → 單筆詳細（含 coach_profile + bio_media，給編輯彈窗載入）
 *  POST   /api/admin/staff              → 新建員工（admin_staff + admin_users + 可選 coaches，transaction）
 *                                         登入帳號 / 預設密碼 = 手機號碼
 *  POST   /api/admin/staff/sync         → 立即同步 Ragic H01
 *  PATCH  /api/admin/staff/:id          → 更新角色/場館/姓名/手機/資深/修課係數/啟用
 *                                         + 可選 coach_profile { bio_rich_text, specialties, email,
 *                                                                intro_review_status, is_active(=coach_active) }
 *                                         同步連動 admin_users + coaches（transaction）
 */
const express = require('express');
const bcrypt = require('bcryptjs');
const { pool } = require('../../models/db');
const { requireAdminAuth, getScopedVenueIds, isVenueInScope } = require('../../middlewares/adminAuth');
// F-A06：權限改由「角色權限管理」的設定決定。
const { requireResource, requireAnyBackoffice } = require('../../middlewares/requireResource');
const { syncStaffFromRagic, isJobRunning } = require('../../services/ragicAdmin');
const lineService = require('../../services/line');
const {
  cleanVenueList,
  COACH_STAFF_PROFILE_SELECT,
  STAFF_VENUE_IDS_SELECT,
} = require('../../services/coachVenueScope');

const router = express.Router();

// 角色權限 A 期：這裡的任何寫入（改身分、改場館、停用、重設密碼、同步、刪除）
// 都可能讓某些人手上的登入憑證不再正確。寫入完成就清掉登入狀態快取，
// 讓 requireAdminAuth 下一次請求立刻重新比對，而不是等 30 秒快取過期。
const adminSession = require('../../services/adminSession');
const permissionAudit = require('../../services/permissionAudit');
router.use((req, res, next) => {
  if (req.method !== 'GET') res.on('finish', () => adminSession.invalidate());
  next();
});

// 可指派的身份清單。原本寫死四個、漏了救生員，於是「篩選選得到、編輯存不了」——
// normalizeRoleFilter 早就認得 lifeguard，這裡卻會回 400「角色不合法」。
const { ASSIGNABLE_ROLES: VALID_ROLES, BACKOFFICE_ROLES, highestRole, isRepresentativeRoleReal } = require('../../constants/roles');
const MULTIPLIER_MIN = 1.00;
const MULTIPLIER_MAX = 1.50;

// 「誰能發出 admin 身分」的守衛。抽在 services/adminGrantGuard.js，
// 那裡是純模組，測試 require 得動，才驗得到行為而不只是長相。
const { adminGrantBlocked } = require('../../services/adminGrantGuard');

function quoteIdent(name) {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(String(name || ''))) {
    throw new Error(`invalid SQL identifier: ${name}`);
  }
  return `"${name}"`;
}

function normalizeStaffIds(value) {
  if (!Array.isArray(value)) return [];
  return Array.from(new Set(
    value
      .map((id) => String(id ?? '').trim())
      .filter(Boolean)
  ));
}

function normalizeRoleFilter(value) {
  const raw = String(value || '').trim();
  const lower = raw.toLowerCase();
  if (!raw) return '';
  if (['admin', '系統管理員', '管理員'].includes(lower) || raw === '系統管理員' || raw === '管理員') return 'admin';
  if (['manager', '主管', '場館主管'].includes(lower) || raw === '主管' || raw === '場館主管') return 'manager';
  if (['staff', '行政', '櫃檯', '行政櫃檯', '行政櫃台'].includes(lower) || raw === '行政櫃檯' || raw === '行政櫃台') return 'staff';
  if (['coach', '教練'].includes(lower) || raw === '教練') return 'coach';
  if (
    ['lifeguard', 'life_guard', '救生', '救生員', '體育署救生員', '守望員'].includes(lower) ||
    /救生|守望員/i.test(raw)
  ) return 'lifeguard';
  return lower;
}

function addCount(counts, key, n) {
  if (!n) return;
  counts[key] = (counts[key] || 0) + Number(n);
}

async function getColumns(client, tableName) {
  const r = await client.query(
    `SELECT column_name
       FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1`,
    [tableName]
  );
  return new Set(r.rows.map((row) => row.column_name));
}

async function tableExists(client, tableName) {
  const r = await client.query(`SELECT to_regclass($1) AS name`, [`public.${tableName}`]);
  return !!r.rows[0]?.name;
}

async function tableHasColumns(client, tableName, columns) {
  if (!(await tableExists(client, tableName))) return false;
  const existing = await getColumns(client, tableName);
  return columns.every((col) => existing.has(col));
}

async function fetchIds(client, tableName, whereSql, params) {
  if (!(await tableHasColumns(client, tableName, ['id']))) return [];
  const r = await client.query(
    `SELECT id::text AS id FROM ${quoteIdent(tableName)} WHERE ${whereSql}`,
    params
  );
  return r.rows.map((row) => row.id);
}

async function deleteWhere(client, tableName, whereSql, params, counts, key = tableName) {
  if (!(await tableExists(client, tableName))) return 0;
  const r = await client.query(
    `DELETE FROM ${quoteIdent(tableName)} WHERE ${whereSql}`,
    params
  );
  addCount(counts, key, r.rowCount);
  return r.rowCount;
}

async function updateWhere(client, tableName, setSql, whereSql, params, counts, key = `${tableName}_updated`) {
  if (!(await tableExists(client, tableName))) return 0;
  const r = await client.query(
    `UPDATE ${quoteIdent(tableName)} SET ${setSql} WHERE ${whereSql}`,
    params
  );
  addCount(counts, key, r.rowCount);
  return r.rowCount;
}

async function countWhere(client, tableName, whereSql, params) {
  if (!(await tableExists(client, tableName))) return 0;
  const r = await client.query(
    `SELECT COUNT(*)::int AS n FROM ${quoteIdent(tableName)} WHERE ${whereSql}`,
    params
  );
  return Number(r.rows[0]?.n) || 0;
}

async function deleteByOptionalUuidColumn(client, tableName, columnName, ids, counts, key = tableName) {
  if (!ids.length || !(await tableHasColumns(client, tableName, [columnName]))) return 0;
  return deleteWhere(
    client,
    tableName,
    `${quoteIdent(columnName)} = ANY($1::uuid[])`,
    [ids],
    counts,
    key
  );
}

async function deleteByOptionalTextColumn(client, tableName, columnName, ids, counts, key = tableName) {
  if (!ids.length || !(await tableHasColumns(client, tableName, [columnName]))) return 0;
  return deleteWhere(
    client,
    tableName,
    `${quoteIdent(columnName)} = ANY($1::text[])`,
    [ids],
    counts,
    key
  );
}

async function countByOptionalUuidColumn(client, tableName, columnName, ids) {
  if (!ids.length || !(await tableHasColumns(client, tableName, [columnName]))) return 0;
  return countWhere(
    client,
    tableName,
    `${quoteIdent(columnName)} = ANY($1::uuid[])`,
    [ids]
  );
}

async function ensureAuditLogsTable(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS audit_logs (
      id BIGSERIAL PRIMARY KEY,
      at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      action TEXT NOT NULL,
      severity TEXT NOT NULL DEFAULT 'info',
      admin_id TEXT,
      target_type TEXT,
      target_ids TEXT[] NOT NULL DEFAULT '{}',
      details JSONB NOT NULL DEFAULT '{}'::jsonb
    )
  `);
  await client.query(`ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS at TIMESTAMPTZ NOT NULL DEFAULT NOW()`);
  await client.query(`ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS action TEXT`);
  await client.query(`ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS severity TEXT NOT NULL DEFAULT 'info'`);
  await client.query(`ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS admin_id TEXT`);
  await client.query(`ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS target_type TEXT`);
  await client.query(`ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS target_ids TEXT[] NOT NULL DEFAULT '{}'`);
  await client.query(`ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS details JSONB NOT NULL DEFAULT '{}'::jsonb`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_audit_logs_action_at ON audit_logs(action, at DESC)`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_audit_logs_severity_at ON audit_logs(severity, at DESC)`);
  await client.query(`CREATE INDEX IF NOT EXISTS idx_audit_logs_admin_at ON audit_logs(admin_id, at DESC)`);
}

async function cleanupPendingOperationProposals(client, staffIds, counts) {
  if (!staffIds.length || !(await tableExists(client, 'operation_proposals'))) return;
  const columns = await getColumns(client, 'operation_proposals');
  const match = [];
  const params = [];
  for (const col of ['staff_id', 'entity_id', 'target_entity_id', 'ragic_employee_id']) {
    if (columns.has(col)) {
      params.push(staffIds);
      match.push(`${quoteIdent(col)} = ANY($${params.length}::text[])`);
    }
  }
  if (!match.length) return;
  const where = [];
  if (columns.has('status')) where.push(`status = 'pending'`);
  where.push(`(${match.join(' OR ')})`);
  await deleteWhere(client, 'operation_proposals', where.join(' AND '), params, counts);
}

async function assertNoCoachBusinessReferences(client, coachIds) {
  if (!coachIds.length) return;
  const checks = [
    ['course_periods', 'coach_id', '課程期'],
    ['course_sessions', 'coach_id', '課堂'],
    ['session_records', 'coach_id', '授課記錄'],
    ['session_record_versions', 'edited_by', '授課記錄版本'],
    ['course_evaluations', 'coach_id', '課程評鑑'],
    ['lesson_plans', 'coach_id', '課前規劃'],
    ['referral_records', 'coach_id', '推薦紀錄'],
    ['referral_records', 'referred_coach_id', '推薦紀錄'],
    ['admin_enrollments', 'coach_id', '後台報名'],
    ['group_orders', 'coach_id', '團報訂單'],
    ['checkin_records', 'checked_in_by_coach_id', '簽到紀錄'],
  ];
  const refs = [];
  for (const [table, column, label] of checks) {
    const count = await countByOptionalUuidColumn(client, table, column, coachIds);
    if (count > 0) refs.push(`${label} ${count} 筆`);
  }
  if (refs.length) {
    const err = new Error(`此員工已有業務紀錄，不能直接硬刪除；請先轉移/處理關聯資料：${refs.join('、')}`);
    err.statusCode = 409;
    err.code = 'STAFF_HAS_BUSINESS_REFERENCES';
    throw err;
  }
}

async function hardDeleteCoachAccountGraph(client, coachIds, counts) {
  if (!coachIds.length) return;
  await assertNoCoachBusinessReferences(client, coachIds);

  const slotIds = await tableHasColumns(client, 'coach_availability_slots', ['id', 'coach_id'])
    ? await fetchIds(client, 'coach_availability_slots', `coach_id = ANY($1::uuid[])`, [coachIds])
    : [];
  if (slotIds.length && await tableHasColumns(client, 'course_sessions', ['availability_slot_id'])) {
    await updateWhere(
      client,
      'course_sessions',
      `availability_slot_id = NULL`,
      `availability_slot_id = ANY($1::uuid[])`,
      [slotIds],
      counts,
      'course_sessions_nullified'
    );
  }
  if (await tableHasColumns(client, 'course_sessions', ['reassigned_from_coach_id'])) {
    await updateWhere(
      client,
      'course_sessions',
      `reassigned_from_coach_id = NULL`,
      `reassigned_from_coach_id = ANY($1::uuid[])`,
      [coachIds],
      counts,
      'course_sessions_nullified'
    );
  }

  if (slotIds.length) await deleteByOptionalUuidColumn(client, 'coach_availability_slots', 'id', slotIds, counts);
  await deleteByOptionalUuidColumn(client, 'coach_bio_media', 'coach_id', coachIds, counts);
  await deleteByOptionalUuidColumn(client, 'coach_venues', 'coach_id', coachIds, counts);
  await deleteByOptionalUuidColumn(client, 'coach_portal_sessions', 'coach_id', coachIds, counts);
  await deleteByOptionalUuidColumn(client, 'coach_personal_tags', 'coach_id', coachIds, counts);
  await deleteByOptionalUuidColumn(client, 'eval_threshold_alerts', 'coach_id', coachIds, counts);
}

function rowToStaff(r) {
  const hasCoachProfile = !!r.coach_id;
  const isDualRoleCoach = hasCoachProfile && r.role !== 'coach';
  const coachProfileStatus = !hasCoachProfile ? 'none' : (r.coach_active ? 'active' : 'inactive');
  // A0.5【使用者審閱後明確要求】：is_counter===false 時，admin_staff.role 落在的值
  // 其實只是 roleVal 三元運算式的 CHECK constraint 保底值（'staff'），不代表這個人
  // 真的有櫃檯身份。若他還有其他具體身份（is_coach / is_lifeguard），known_roles
  // 就不該塞進這個隱含的 role 值，否則前端徽章會誤顯示「行政櫃檯」（如純救生員案例）。
  // 完全沒有任何具體身份信號時（一般泛用員工），維持原本顯示 role 的行為。
  const isCounterFlag = !!r.is_counter;
  const isCoachFlag = !!r.is_coach;
  const isLifeguardFlag = !!r.is_lifeguard;
  // 後台在 F-A02 手動勾的身分（admin_staff_roles）。刻意讀原始值，不用下面那個
  // manual_roles —— 它有「空就退回 [r.role]」的 fallback，而純救生員的 r.role 是
  // CHECK constraint 的保底值 'staff'，套了 fallback 會讓他被誤判成「明確指派過櫃檯」。
  const assignedRoles = Array.isArray(r.manual_roles) ? r.manual_roles.filter(Boolean) : [];
  const includeImpliedRole = isRepresentativeRoleReal(r);
  const knownRoles = Array.from(new Set([
    ...(includeImpliedRole ? [r.role] : []),
    ...(hasCoachProfile ? ['coach'] : []),
    ...(isLifeguardFlag ? ['lifeguard'] : []),
    // 手動指派的身分也要算進來。少了這一段，管理員勾了「救生員」、資料確實寫進
    // admin_staff_roles，但清單那排徽章從頭到尾沒看過那張表 —— 畫面毫無變化，
    // 看起來就是「勾了沒存到」。登入與權限早就讀這張表了，只有這條路徑漏掉。
    //
    // 2026-08-27：這段被 488ec43（登入限流修正）連同測試一起誤刪過一次 ——
    // 那個 commit 的訊息完全沒提徽章，是帶著舊工作區提交造成的覆蓋。重貼。
    ...assignedRoles,
  ]));
  // Task #90：venue_ids 是真實多場館清單；venue_id 維持作為「第一筆」相容
  const venueIds = cleanVenueList(r.venue_ids);
  return {
    id: r.id,
    name: r.name,
    role: r.role,
    venue_id: venueIds[0] || r.venue_id || null,
    venue_ids: venueIds,
    phone: r.phone,
    // Task #95：來自 Ragic 的員工，H01 同步欄位（姓名/手機/場館）鎖定為唯讀（修改請洽 HR）
    ragic_locked: !!r.ragic_record_id,
    is_senior: !!r.is_senior,
    multiplier: Number(r.multiplier),
    active: !!r.active,
    is_placeholder: !!r.is_placeholder,
    has_coach_profile: hasCoachProfile,
    is_coach_profile: isDualRoleCoach,
    coach_profile_status: coachProfileStatus,
    known_roles: knownRoles,
    // 原始的手動指派清單（沒有 fallback）。前端要靠它分辨「管理員真的勾過 staff」
    // 與「role 只是保底值」—— 兩者在 manual_roles 裡長得一模一樣。
    assigned_roles: assignedRoles,
    // 後台手動指派的身分（可多選）。與 Ragic 的旗標取聯集才是實際權限 ——
    // 畫面上 Ragic 來的那幾個會鎖住，因為寫回去下次同步也會被蓋掉。
    manual_roles: Array.isArray(r.manual_roles) && r.manual_roles.length
      ? r.manual_roles
      : (r.role ? [r.role] : []),
    // Workstream A：Ragic 來源的獨立身份旗標（唯讀，不影響 admin_staff.role 本身）
    is_coach: isCoachFlag,
    is_counter: isCounterFlag,
    is_lifeguard: isLifeguardFlag,
    coach_id: r.coach_id || null,
    coach_active: hasCoachProfile ? !!r.coach_active : false,
    // Task #91：合併教練設定後，列表也回傳教練欄位摘要供前端表格／搜尋使用
    coach_profile: hasCoachProfile ? {
      coach_id: r.coach_id,
      is_active: !!r.coach_active,
      bio_rich_text: r.coach_bio || '',
      specialties: Array.isArray(r.coach_specialties) ? r.coach_specialties : [],
      email: r.coach_email || '',
      intro_review_status: r.coach_intro_status || 'draft',
      intro_review_note: r.coach_intro_note || '',
      line_bound: !!r.coach_line_uid,
    } : null,
    // Task #81：登入帳號連動狀態
    has_login_account: !!r.login_user_id,
    login_username: r.login_username || null,
    login_active: r.login_user_id ? !!r.login_is_active : false,
    // 密碼是否仍為預設（手機號碼）：credentials_changed_at 由 change-password 設 NOW()、
    // 由建立 / 櫃檯預設登入 / admin 重設密碼設回 NULL，故 IS NULL 即代表目前仍是預設密碼。
    password_is_default: !!r.login_user_id && !r.login_credentials_changed_at,
    // LINE UID（辨識碼）— 地端實際綁定值，供與 Ragic H01「個人LINE ID」核對是否同步。
    // 教練 LIFF 綁定寫入 coaches.line_uid（Ragic 同步目標）；後台登入綁定寫入 admin_users.line_uid。
    line_uid: r.coach_line_uid || r.login_line_uid || null,
    line_uid_source: r.coach_line_uid ? 'coach' : (r.login_line_uid ? 'login' : null),
  };
}

const STAFF_SELECT = `
  SELECT s.*,
         COALESCE(ARRAY(
           SELECT sr.role FROM admin_staff_roles sr WHERE sr.staff_id = s.id ORDER BY sr.role
         ), '{}') AS manual_roles,
         c.id AS coach_id,
         c.is_active AS coach_active,
         c.bio_rich_text AS coach_bio,
         c.specialties AS coach_specialties,
         c.email AS coach_email,
         c.intro_review_status AS coach_intro_status,
         c.intro_review_note AS coach_intro_note,
         c.line_uid AS coach_line_uid,
         u.id AS login_user_id,
         u.username AS login_username,
         u.is_active AS login_is_active,
         u.line_uid AS login_line_uid,
         u.credentials_changed_at AS login_credentials_changed_at,
         ${STAFF_VENUE_IDS_SELECT} AS venue_ids
    FROM admin_staff s
    LEFT JOIN coaches c ON c.ragic_employee_id = s.id
    LEFT JOIN admin_users u ON (u.staff_id = s.id OR (u.staff_id IS NULL AND u.name = s.name))
`;

/** Task #90：把 admin_staff_venues 與 coach_venues 同步成 venueIds 清單（idempotent）。 */
async function syncStaffVenues(client, staffId, venueIds) {
  const list = cleanVenueList(venueIds);
  await client.query(`DELETE FROM admin_staff_venues WHERE staff_id = $1`, [staffId]);
  for (const vid of list) {
    await client.query(
      `INSERT INTO admin_staff_venues (staff_id, venue_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [staffId, vid]
    );
  }
  return list;
}

async function syncCoachVenues(client, coachId, venueIds) {
  const list = cleanVenueList(venueIds);
  if (!coachId) return;
  await client.query(`DELETE FROM coach_venues WHERE coach_id = $1`, [coachId]);
  if (!list.length) return;
  const r = await client.query(
    `SELECT id FROM venues WHERE id = ANY($1::text[]) AND is_active = TRUE`,
    [list]
  );
  for (const row of r.rows) {
    await client.query(
      `INSERT INTO coach_venues (coach_id, venue_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [coachId, row.id]
    );
  }
}

function pickVenueIds(body, fallbackVenueId) {
  if (Array.isArray(body?.venue_ids)) {
    return cleanVenueList(body.venue_ids);
  }
  if (body?.venue_id) return cleanVenueList([body.venue_id]);
  if (fallbackVenueId) return cleanVenueList([fallbackVenueId]);
  return [];
}

/**
 * Task #91：套用 coach_profile 欄位（admin 在員工編輯彈窗中填入）。
 * - bio_rich_text / specialties / email：直接覆寫 coaches
 * - intro_review_status：admin 改回 'draft' 可重置流程（一般審核走 /admin/learn/intros/*）
 * 注意：此函式只更新 coach 內容欄位，不處理 is_active／場館（由上層處理）。
 */
async function applyCoachProfilePatch(client, staffId, profile) {
  if (!profile || typeof profile !== 'object') return;
  const sets = [];
  const vals = [staffId];
  function add(col, val) {
    vals.push(val);
    sets.push(`${col} = $${vals.length}`);
  }
  if (profile.bio_rich_text !== undefined) add('bio_rich_text', String(profile.bio_rich_text || ''));
  if (profile.email !== undefined) add('email', String(profile.email || ''));
  if (Array.isArray(profile.specialties)) {
    const arr = profile.specialties.map((s) => String(s).trim()).filter(Boolean);
    add('specialties', arr);
  }
  if (profile.intro_review_status !== undefined) {
    const valid = ['draft', 'pending_review', 'published', 'rejected'];
    if (!valid.includes(profile.intro_review_status)) {
      const e = new Error(`intro_review_status 不合法：${profile.intro_review_status}`);
      e.statusCode = 400;
      throw e;
    }
    add('intro_review_status', profile.intro_review_status);
  }
  if (!sets.length) return;
  sets.push(`updated_at = NOW()`);
  await client.query(
    `UPDATE coaches SET ${sets.join(', ')} WHERE ragic_employee_id = $1`,
    vals
  );
}

async function setCoachProfileActive(client, staffRow, active, opts = {}) {
  if (staffRow.role === 'coach') return;
  const desiredActive = !!active;

  if (!desiredActive) {
    await client.query(
      `UPDATE coaches
          SET is_active = FALSE,
              active_overridden_at = NOW(),
              updated_at = NOW()
        WHERE ragic_employee_id = $1`,
      [staffRow.id]
    );
    return;
  }

  const phone = String(staffRow.phone || '').trim();
  if (!phone) {
    const err = new Error('啟用教練 LIFF 身分需要員工手機');
    err.statusCode = 400;
    throw err;
  }

  // Task #91 fix：dual-role 教練啟用時 honor staff 的 is_senior / multiplier，
  // 否則第一次啟用會被強制歸 0 / 1.00，編輯彈窗改的係數 / 資深旗會被吃掉。
  const isSenior = opts.is_senior != null ? !!opts.is_senior : !!staffRow.is_senior;
  const multiplier = opts.multiplier != null
    ? Number(opts.multiplier)
    : Number(staffRow.multiplier || 1);

  const bio = `${staffRow.name || staffRow.id} 兼任行政櫃檯與基礎課程教練。`;
  const inserted = await client.query(
    `INSERT INTO coaches
       (ragic_employee_id, name, phone, email, is_senior, pricing_multiplier,
        specialties, bio_rich_text, is_active, intro_review_status, active_overridden_at)
     VALUES ($1, $2, $3, '', $4, $5, ARRAY['兼任櫃檯']::text[], $6, TRUE, 'draft', NOW())
     ON CONFLICT (ragic_employee_id) DO UPDATE SET
       name = EXCLUDED.name,
       phone = EXCLUDED.phone,
       is_senior = EXCLUDED.is_senior,
       pricing_multiplier = EXCLUDED.pricing_multiplier,
       is_active = TRUE,
       active_overridden_at = NOW(),
       updated_at = NOW()
     RETURNING id`,
    [staffRow.id, staffRow.name || staffRow.id, phone, isSenior, multiplier, bio]
  );

  const coachId = inserted.rows[0]?.id;
  // Task #90：把 staff 的多場館展開寫入 coach_venues
  const venueIds = cleanVenueList(staffRow.venue_ids).length
    ? cleanVenueList(staffRow.venue_ids)
    : cleanVenueList([staffRow.venue_id]);
  if (coachId && venueIds.length) {
    await syncCoachVenues(client, coachId, venueIds);
  }
}

// 新建 / 更新 role=coach 員工時，確保 coaches 表也有對應 row（Task #91：可一併寫入 coach_profile）
async function ensureCoachRow(client, staffRow, opts = {}) {
  const phone = String(staffRow.phone || '').trim();
  if (!phone) return; // 沒手機無法建 LIFF coach 帳號，等之後補 phone 再建
  const multiplier = Number(opts.multiplier ?? staffRow.multiplier ?? 1);
  const isSenior = !!(opts.is_senior ?? staffRow.is_senior);
  const isActive = opts.is_active != null ? !!opts.is_active : (staffRow.active != null ? !!staffRow.active : true);
  const inserted = await client.query(
    `INSERT INTO coaches
       (ragic_employee_id, name, phone, email, is_senior, pricing_multiplier,
        specialties, bio_rich_text, is_active, intro_review_status, active_overridden_at)
     VALUES ($1, $2, $3, '', $4, $5, ARRAY[]::text[], '', $6, 'draft', NOW())
     ON CONFLICT (ragic_employee_id) DO UPDATE SET
       name = EXCLUDED.name,
       phone = EXCLUDED.phone,
       is_senior = EXCLUDED.is_senior,
       pricing_multiplier = EXCLUDED.pricing_multiplier,
       is_active = EXCLUDED.is_active,
       active_overridden_at = NOW(),
       updated_at = NOW()
     RETURNING id`,
    [staffRow.id, staffRow.name || staffRow.id, phone, isSenior, multiplier, isActive]
  );
  const coachId = inserted.rows[0]?.id;
  // Task #90：把 staff 的多場館展開寫入 coach_venues（取代單筆 INSERT）
  const venueIds = cleanVenueList(staffRow.venue_ids).length
    ? cleanVenueList(staffRow.venue_ids)
    : cleanVenueList([staffRow.venue_id]);
  if (coachId && venueIds.length) {
    await syncCoachVenues(client, coachId, venueIds);
  }
  // Task #91：若同一次請求帶了 coach_profile，於同交易內套用
  if (opts.coach_profile) {
    await applyCoachProfilePatch(client, staffRow.id, opts.coach_profile);
  }
  return coachId;
}

router.get('/', requireAdminAuth, requireResource('staff'), async (req, res) => {
  try {
    // 列表只讀本地資料；自動同步統一每日 03:30，手動同步仍由專用入口觸發。

    const { status, venueId, role, name, phone, senior } = req.query;
    const roleFilter = normalizeRoleFilter(role);
    const where = [];
    const params = [];
    where.push(`s.id <> 'ZZ-CANARY'`);
    if (status === 'active') where.push(`s.active = TRUE`);
    else if (status === 'inactive') where.push(`s.active = FALSE`);
    // Task #90：場館篩選 = 「該員工的所屬場館清單 包含 venueId」
    if (venueId) {
      params.push(venueId);
      where.push(`(s.venue_id = $${params.length} OR EXISTS (
                     SELECT 1 FROM admin_staff_venues sv
                      WHERE sv.staff_id = s.id AND sv.venue_id = $${params.length}))`);
    }
    // A0 修法：篩「教練」時也要比對到雙重身份員工（role 因既有 bug/roleVal fallback
    // 落在 'staff'，但實際已有 coaches 資料列）——比照本檔案 GET /coaches 既有的
    // 「資深教練」雙重角色查法（(s.role = 'coach' OR c.is_active = TRUE)），
    // STAFF_SELECT 已 LEFT JOIN coaches AS c，這裡沿用同一個 alias。
    if (roleFilter === 'coach') {
      where.push(`(s.role = 'coach' OR c.id IS NOT NULL)`);
    } else if (roleFilter === 'lifeguard') {
      where.push(`s.is_lifeguard = TRUE`);
    } else if (roleFilter) {
      params.push(roleFilter);
      where.push(`s.role = $${params.length}`);
    }
    if (name)    { params.push(`%${name}%`);  where.push(`s.name  ILIKE $${params.length}`); }
    if (phone)   { params.push(`%${phone}%`); where.push(`s.phone ILIKE $${params.length}`); }
    if (senior === 'yes') where.push(`s.is_senior = TRUE`);
    else if (senior === 'no') where.push(`(s.is_senior IS NULL OR s.is_senior = FALSE)`);

    const sql = `${STAFF_SELECT} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY s.active DESC, s.id`;
    const r = await pool.query(sql, params);
    res.json(r.rows.map(rowToStaff));
  } catch (err) {
    console.error('[admin/staff]', err);
    res.status(500).json({ error: 'list staff failed' });
  }
});

// Task #53 沿用既有 fire-and-forget 慣例（見 routes/admin/ragicStatus.js POST /sync）：
// 立刻回 202，實際同步在背景跑並寫入 ragic_sync_log；不再讓這個 HTTP request
// 卡在 freshness-canary 重試 + 全表拉取的耗時上（docs/ragic_sync_audit.md §1）。
// _singleflight（services/ragicAdmin.js）仍會把重複觸發合併成同一個背景 Promise。
router.post('/sync', requireAdminAuth, requireResource('staff'), async (req, res) => {
  // accepted_at：前端輪詢時用來分辨「這一次」的結果與「上一次」的舊紀錄。
  // in_progress 是單一行程記憶體旗標，輪詢打到另一台實例（Autoscale）時一律是 false，
  // 沒有這個時間戳記，前端會把上一輪的成功當成這一輪「已同步 N 筆」（#12 假成功稽核）。
  const acceptedAt = new Date().toISOString();
  const alreadyRunning = isJobRunning('staff');
  setImmediate(async () => {
    try {
      await syncStaffFromRagic('manual');
    } catch (err) {
      console.warn('[admin/staff/sync] background failed:', err.message);
    }
  });
  res.status(202).json({
    ok: true,
    accepted: true,
    accepted_at: acceptedAt,
    already_running: alreadyRunning,
    message: alreadyRunning
      ? '已有一次 H01 員工同步正在背景執行中，本次觸發會併入該次結果，請至「Ragic 連線狀態」查看。'
      : '已排入背景同步，請至「Ragic 連線狀態」查看結果。',
  });
});

router.delete('/bulk', requireAdminAuth, requireResource('staff'), async (req, res) => {
  const staffIds = normalizeStaffIds(req.body?.staff_ids);
  if (!staffIds.length) return res.status(400).json({ error: 'staff_ids 不能為空' });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await ensureAuditLogsTable(client);

    const staffRes = await client.query(
      `SELECT id, name, COALESCE(is_placeholder, FALSE) AS is_placeholder
         FROM admin_staff WHERE id = ANY($1::text[]) FOR UPDATE`,
      [staffIds]
    );
    const staffRows = staffRes.rows;
    const deletedStaffIds = staffRows.map((row) => row.id);
    if (!deletedStaffIds.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: '找不到要刪除的員工' });
    }
    if (staffRows.some((row) => row.is_placeholder)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: '系統「待分配」教練不可刪除；請改派既有訂單的正式教練', code: 'PLACEHOLDER_PROTECTED' });
    }
    const counts = {};
    let coachRows = [];

    if (deletedStaffIds.length && await tableExists(client, 'coaches')) {
      const cr = await client.query(
        `SELECT id::text AS id, ragic_employee_id, name
           FROM coaches
          WHERE ragic_employee_id = ANY($1::text[])
          FOR UPDATE`,
        [deletedStaffIds]
      );
      coachRows = cr.rows;
    }
    const deletedCoachIds = coachRows.map((row) => row.id);

    await cleanupPendingOperationProposals(client, deletedStaffIds, counts);

    if (deletedStaffIds.length && await tableExists(client, 'admin_users')) {
      const columns = await getColumns(client, 'admin_users');
      const clauses = [];
      const params = [];
      if (columns.has('staff_id')) {
        params.push(deletedStaffIds);
        clauses.push(`staff_id = ANY($${params.length}::text[])`);
      }
      if (columns.has('id')) {
        params.push(deletedStaffIds.map((id) => `U_${id}`));
        clauses.push(`id = ANY($${params.length}::text[])`);
      }
      if (clauses.length) {
        await deleteWhere(client, 'admin_users', `(${clauses.join(' OR ')})`, params, counts);
      }
    }

    await deleteByOptionalTextColumn(client, 'admin_staff_venues', 'staff_id', deletedStaffIds, counts);
    await hardDeleteCoachAccountGraph(client, deletedCoachIds, counts);
    await deleteByOptionalUuidColumn(client, 'coaches', 'id', deletedCoachIds, counts);
    await deleteByOptionalTextColumn(client, 'admin_staff', 'id', deletedStaffIds, counts);

    await client.query(
      `INSERT INTO audit_logs (action, severity, admin_id, target_type, target_ids, details)
       VALUES ($1, $2, $3, $4, $5::text[], $6::jsonb)`,
      [
        'STAFF_HARD_DELETE',
        'critical',
        req.adminUser?.sub || req.adminUser?.id || req.adminUser?.username || null,
        'staff',
        deletedStaffIds,
        JSON.stringify({
          requested_staff_ids: staffIds,
          staff_ids: deletedStaffIds,
          staff: staffRows.map((row) => ({ id: row.id, name: row.name })),
          coach_ids: deletedCoachIds,
          coaches: coachRows.map((row) => ({
            id: row.id,
            ragic_employee_id: row.ragic_employee_id,
            name: row.name,
          })),
          counts,
          admin: {
            id: req.adminUser?.sub || null,
            username: req.adminUser?.username || null,
            name: req.adminUser?.name || null,
            role: req.adminUser?.role || null,
          },
        }),
      ]
    );

    await client.query('COMMIT');
    res.json({ ok: true, deleted_staff_ids: deletedStaffIds, deleted_coach_ids: deletedCoachIds, counts });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* noop */ }
    console.error('[admin/staff/bulk DELETE]', err);
    res.status(err.statusCode || 500).json({ error: err.statusCode ? err.message : 'hard delete staff failed', code: err.code });
  } finally {
    client.release();
  }
});

/**
 * Task #91：教練清單 lookup（給 EditEnrollmentModal 等需要 coaches.id UUID 的內部用途）。
 * 取代 GET /api/admin/coaches?venueId=...&status=active（後者已 410）。
 * 回 { id (coach UUID), ragic_employee_id, name, phone, is_senior, pricing_multiplier, venue_ids[], is_active, teaching_items[] }
 */
router.get('/coaches',
  requireAdminAuth,
  requireAnyBackoffice(),
  async (req, res) => {
    try {
      const { venueId, status = 'active' } = req.query;
      // Task #91 fix：包含 dual-role 兼任教練（s.role != 'coach' 但 c.id 存在且 c.is_active=TRUE）。
      // 否則「行政櫃檯啟用教練 LIFF 身分」之後，報名 / 排課的教練下拉看不到他。
      const where = [
        `c.id IS NOT NULL`,
        `(s.role = 'coach' OR c.is_active = TRUE)`,
        `(COALESCE(c.is_placeholder, FALSE) = TRUE OR TRIM(COALESCE(c.name, '')) NOT IN ('待分配', '01待分配'))`,
      ];
      const params = [];
      if (status === 'active') {
        where.push(`s.active = TRUE`);
        where.push(`c.is_active = TRUE`);
      } else if (status === 'inactive') {
        where.push(`(s.active = FALSE OR c.is_active = FALSE)`);
      }
      // 指定場館就查那一館（不在自己範圍內＝空清單）；沒指定就查自己負責的場館，admin 不限。
      const venueIds = venueId ? [venueId].filter((id) => isVenueInScope(req, id)) : getScopedVenueIds(req);
      if (venueIds) {
        params.push(venueIds);
        where.push(`(
          EXISTS (SELECT 1 FROM coach_venues cv WHERE cv.coach_id = c.id AND cv.venue_id = ANY($${params.length}::text[]))
          OR EXISTS (SELECT 1 FROM admin_staff_venues sv WHERE sv.staff_id = s.id AND sv.venue_id = ANY($${params.length}::text[]))
          OR s.venue_id = ANY($${params.length}::text[])
          ${venueId ? '' : 'OR COALESCE(c.is_placeholder, FALSE) = TRUE'}
        )`);
      }
      const sql = `
        SELECT ${COACH_STAFF_PROFILE_SELECT}
          FROM admin_staff s
          JOIN coaches c ON c.ragic_employee_id = s.id
         WHERE ${where.join(' AND ')}
         ORDER BY COALESCE(c.is_placeholder, FALSE) DESC, s.name`;
      const r = await pool.query(sql, params);
      res.json(r.rows.map((row) => ({
        id: row.id,
        ragic_employee_id: row.ragic_employee_id,
        name: row.name,
        phone: row.phone,
        is_senior: !!row.is_senior,
        pricing_multiplier: row.pricing_multiplier == null ? null : Number(row.pricing_multiplier),
        multiplier: row.pricing_multiplier == null ? null : Number(row.pricing_multiplier),
        is_active: !!row.is_active,
        is_placeholder: !!row.is_placeholder,
        venue_ids: cleanVenueList(row.venue_ids),
        // Ragic H01 教學項目：手動建檔依它預選報名項目（游泳／羽球）。
        teaching_items: Array.isArray(row.teaching_items) ? row.teaching_items : [],
      })));
    } catch (err) {
      console.error('[admin/staff/coaches]', err);
      res.status(500).json({ error: 'list coach lookup failed' });
    }
  }
);

/**
 * Task #91：單筆員工詳細（給編輯彈窗 prefetch 完整 coach_profile + bio_media）
 */
router.get('/:id', requireAdminAuth, requireResource('staff'), async (req, res) => {
  try {
    const r = await pool.query(`${STAFF_SELECT} WHERE s.id = $1`, [req.params.id]);
    if (!r.rowCount) return res.status(404).json({ error: 'staff not found' });
    const staff = rowToStaff(r.rows[0]);
    let bio_media = [];
    if (staff.coach_id) {
      const m = await pool.query(
        `SELECT id, media_type, storage_url, alt_text, sort_order
           FROM coach_bio_media WHERE coach_id = $1 ORDER BY sort_order, id`,
        [staff.coach_id]
      );
      bio_media = m.rows;
    }
    res.json({ ...staff, bio_media });
  } catch (err) {
    console.error('[admin/staff/:id GET]', err);
    res.status(500).json({ error: 'get staff failed' });
  }
});

// Task #81：新建員工（admin_staff + admin_users + 可選 coaches，一個 transaction）
router.post('/', requireAdminAuth, requireResource('staff'), async (req, res) => {
  const client = await pool.connect();
  try {
    const body = req.body || {};
    const id = String(body.id || '').trim().toUpperCase();
    const name = String(body.name || '').trim();
    const role = String(body.role || '').trim();
    const venue_ids = pickVenueIds(body);
    const venue_id = venue_ids[0] || null;  // 相容：admin_staff.venue_id 留第一筆
    const phone = String(body.phone || '').trim();
    const is_senior = role === 'coach' ? !!body.is_senior : false;
    const multiplier = role === 'coach' ? Number(body.multiplier ?? 1) : 1;
    const active = body.active !== false;
    const coachProfile = body.coach_profile || null;

    if (!/^[A-Z][0-9A-Z]{1,9}$/.test(id)) {
      return res.status(400).json({ error: '員工編號格式：英文字母開頭，共 2–10 碼' });
    }
    if (!name) return res.status(400).json({ error: '姓名必填' });
    if (!phone) return res.status(400).json({ error: '手機必填，預設密碼會使用手機號碼' });
    if (!VALID_ROLES.includes(role)) return res.status(400).json({ error: '角色不合法' });
    {
      const blocked = adminGrantBlocked(req, [role]);
      if (blocked) return res.status(403).json(blocked);
    }
    if (role === 'coach') {
      if (Number.isNaN(multiplier) || multiplier < MULTIPLIER_MIN || multiplier > MULTIPLIER_MAX) {
        return res.status(400).json({ error: `修課係數需在 ${MULTIPLIER_MIN.toFixed(2)}–${MULTIPLIER_MAX.toFixed(2)} 之間` });
      }
    }

    const dup = await client.query(`SELECT id FROM admin_staff WHERE id = $1`, [id]);
    if (dup.rowCount) return res.status(409).json({ error: `員工編號 ${id} 已存在` });

    const username = id;
    const usernameExists = await client.query(`SELECT 1 FROM admin_users WHERE username = $1`, [username]);
    if (usernameExists.rowCount) {
      return res.status(409).json({ error: `員工編號 ${username} 已被其他登入帳號使用` });
    }

    const pwdHash = await bcrypt.hash(phone, 10);
    const userId = `U_${id}`;
    // 登入帳號的角色。與 auth.js 的登入裁決用同一套優先序，不要再手寫映射 ——
    // 原本是 role === 'coach' ? 'staff' : role，那是第三套算法（另外兩套在
    // constants/roles 的 highestRole 與 auth.js 的 _effectiveLoginUser）。
    //
    // 純教練沒有任何後台身分，但 admin_users.role 有 CHECK constraint、必須有值，
    // 所以仍然落在 'staff'。真正防止他因此拿到櫃檯權限的是讀取端 ——
    // auth.js 的 _usableRole 與 rolePermissions.js 的身分過濾都會認出
    // 「這個 staff 只是保底值」。這個欄位本身擋不住，也不該由它來擋。
    const loginRole = highestRole([role].filter((r) => BACKOFFICE_ROLES.includes(r))) || 'staff';

    await client.query('BEGIN');
    await client.query(
      `INSERT INTO admin_staff (id, name, role, venue_id, phone, is_senior, multiplier, active)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, name, role, venue_id, phone, is_senior, multiplier, active]
    );
    await client.query(
      `INSERT INTO admin_users (id, username, password_hash, name, role, venue_id, is_active, staff_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [userId, username, pwdHash, name, loginRole, venue_id, active, id]
    );
    await syncStaffVenues(client, id, venue_ids);
    if (role === 'coach') {
      await ensureCoachRow(client,
        { id, name, phone, venue_id, venue_ids, active },
        { multiplier, is_senior, is_active: active, coach_profile: coachProfile });
    }
    await client.query('COMMIT');

    const after = await pool.query(`${STAFF_SELECT} WHERE s.id = $1`, [id]);
    res.status(201).json({
      ...rowToStaff(after.rows[0]),
      default_password_hint: phone,
      login_username: username,
    });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* noop */ }
    console.error('[admin/staff POST]', err);
    res.status(err.statusCode || 500).json({ error: err.statusCode ? err.message : '建立員工失敗' });
  } finally {
    client.release();
  }
});

router.patch('/:id', requireAdminAuth, requireResource('staff'), async (req, res) => {
  const client = await pool.connect();
  try {
    const { id } = req.params;
    const patch = req.body || {};
    const cur = await client.query(`SELECT * FROM admin_staff WHERE id = $1`, [id]);
    if (!cur.rowCount) return res.status(404).json({ error: 'staff not found' });
    if (cur.rows[0].is_placeholder) {
      return res.status(409).json({ error: '系統「待分配」教練不可編輯；請在訂單上改派正式教練', code: 'PLACEHOLDER_PROTECTED' });
    }

    if (patch.role && !VALID_ROLES.includes(patch.role)) {
      return res.status(400).json({ error: '角色不合法' });
    }
    // 多選身分。admin_staff.role 仍保留為「代表值」（登入與既有查詢都靠它），
    // 取這次選取集合中優先序最高的那一個；完整集合另外存進 admin_staff_roles。
    let manualRoles = null;
    if (patch.roles !== undefined) {
      if (!Array.isArray(patch.roles)) {
        return res.status(400).json({ error: 'roles 必須是陣列', code: 'ROLES_INVALID' });
      }
      manualRoles = [...new Set(patch.roles.map((r) => String(r).trim()).filter(Boolean))];
      const bad = manualRoles.filter((r) => !VALID_ROLES.includes(r));
      if (bad.length) {
        return res.status(400).json({ error: '角色不合法：' + bad.join('、'), code: 'ROLE_INVALID' });
      }
      if (!manualRoles.length) {
        return res.status(400).json({ error: '至少要選一個角色', code: 'ROLES_REQUIRED' });
      }
      // 代表值：優先序由 constants/roles 的陣列順序定義，與 Ragic 推導同一套 ——
      // 兩邊各寫一份的話，同一個人在同步與手動存檔會算出不同的主要角色。
      patch.role = highestRole(manualRoles) || manualRoles[0];
    }
    // 發出 admin、或動到一個現在就是 admin 的人，都要求呼叫者本身是 admin。
    {
      const blocked = adminGrantBlocked(req, [
        patch.role,
        ...(manualRoles || []),
        cur.rows[0] && cur.rows[0].role,
      ]);
      if (blocked) return res.status(403).json(blocked);
    }
    // Multiplier 範圍校驗：只要這次請求會讓 coach.pricing_multiplier 生效就檢查。
    // 觸發條件（涵蓋所有教練生效路徑，含序列攻擊：先存壞值 → 再啟用 coach_active）：
    //   1) patch.role === 'coach'
    //   2) patch.coach_active === true（啟用 dual-role）
    //   3) 存在 coach row（不論 is_active；可能稍後被啟用）且 patch 帶 multiplier
    //   4) patch.coach_active === true 且本次未帶 multiplier → 校驗 effective multiplier
    //      （= patch.multiplier ?? admin_staff.multiplier 現值）以避免「先 PATCH 壞值
    //      不被擋（因 coach 仍 inactive）→ 再 PATCH coach_active 啟用，繞過邏輯」
    {
      const existingCoach = await client.query(
        `SELECT id, is_active FROM coaches WHERE ragic_employee_id = $1 LIMIT 1`, [id]
      );
      const hasCoachRow = existingCoach.rowCount > 0;
      const willTakeEffect =
        patch.role === 'coach' ||
        patch.coach_active === true ||
        (hasCoachRow && patch.multiplier != null) ||
        (cur.rows[0].role === 'coach' && patch.multiplier != null);

      if (willTakeEffect) {
        const effective = patch.multiplier != null
          ? Number(patch.multiplier)
          : Number(cur.rows[0].multiplier ?? 1);
        if (Number.isNaN(effective) || effective < MULTIPLIER_MIN || effective > MULTIPLIER_MAX) {
          return res.status(400).json({
            error: `修課係數需在 ${MULTIPLIER_MIN.toFixed(2)}–${MULTIPLIER_MAX.toFixed(2)} 之間`,
            code: 'MULTIPLIER_OUT_OF_RANGE',
          });
        }
      }
    }

    // Task #95（Ragic 權威政策）：來自 Ragic 的員工（ragic_record_id 非空）其 H01 同步欄位
    // （姓名/手機/場館）一律以 Ragic 為準 — 後端直接忽略這些欄位的修改（前端 UI 已鎖定，
    // 此處為 defense-in-depth）。異動請 HR 至 Ragic 更新，下一輪同步自動帶回；
    // 否則本地改了之後，每輪同步都會把 Ragic 舊值當差異 stage 回待審核，永遠調不完。
    const ragicLocked = !!cur.rows[0].ragic_record_id;

    const existingVenuesQ = await client.query(
      `SELECT array_agg(venue_id ORDER BY venue_id) AS ids FROM admin_staff_venues WHERE staff_id = $1`,
      [id]
    );
    const existingVenueIds = cleanVenueList(existingVenuesQ.rows[0]?.ids);
    const venueIdsTouched = !ragicLocked && (Array.isArray(patch.venue_ids) || patch.venue_id !== undefined);
    const newVenueIds = venueIdsTouched
      ? pickVenueIds(patch)
      : (existingVenueIds.length ? existingVenueIds : (cur.rows[0].venue_id ? [cur.rows[0].venue_id] : []));

    const merged = {
      name: (!ragicLocked && patch.name !== undefined) ? String(patch.name).trim() : cur.rows[0].name,
      phone: (!ragicLocked && patch.phone !== undefined) ? String(patch.phone || '').trim() : cur.rows[0].phone,
      role: patch.role ?? cur.rows[0].role,
      venue_id: newVenueIds[0] || null,
      venue_ids: newVenueIds,
      is_senior: patch.is_senior != null ? !!patch.is_senior : !!cur.rows[0].is_senior,
      multiplier: patch.multiplier != null ? Number(patch.multiplier) : Number(cur.rows[0].multiplier),
      active: patch.active != null ? !!patch.active : !!cur.rows[0].active,
    };
    if (!merged.name) return res.status(400).json({ error: '姓名必填' });
    if (!ragicLocked && patch.phone !== undefined && !merged.phone) {
      return res.status(400).json({ error: '手機必填，預設密碼會使用手機號碼' });
    }
    if (merged.role === 'coach' && !merged.phone) {
      return res.status(400).json({ error: '教練角色必須有手機（用於建立教練 LIFF 紀錄）' });
    }

    const activeChanged = patch.active != null && (!!patch.active) !== !!cur.rows[0].active;
    const roleChanged = patch.role != null && patch.role !== cur.rows[0].role;
    const coachProfilePatch = patch.coach_profile || null;

    await client.query('BEGIN');
    const r = await client.query(
      `UPDATE admin_staff SET
          name = $2,
          phone = $3,
          role = $4,
          venue_id = $5,
          is_senior = $6,
          multiplier = $7,
          active = $8,
          active_overridden_at = CASE WHEN $9::boolean THEN NOW() ELSE active_overridden_at END,
          updated_at = NOW()
        WHERE id = $1
        RETURNING *`,
      [id, merged.name, merged.phone, merged.role, merged.venue_id,
       merged.is_senior, merged.multiplier, merged.active, activeChanged]
    );

    // 同上，但這裡還要把這次送出的多選身分算進去：
    // 「教練兼救生員」的代表值是 coach（優先序上 coach 在 lifeguard 之前），
    // 舊寫法會把他的登入帳號記成 'staff' —— 一個他其實沒有的身分。
    const loginRole = highestRole([merged.role, ...(manualRoles || [])]
      .filter((r) => BACKOFFICE_ROLES.includes(r))) || 'staff';
    await client.query(
      `UPDATE admin_users
          SET name = $2,
              role = $3,
              venue_id = $4,
              is_active = $5,
              active_overridden_at = CASE WHEN $6::boolean THEN NOW() ELSE active_overridden_at END,
              updated_at = NOW()
        WHERE staff_id = $1`,
      [id, merged.name, loginRole, merged.venue_id, merged.active, activeChanged]
    );

    if (venueIdsTouched) {
      await syncStaffVenues(client, id, newVenueIds);
    }

    if (merged.role === 'coach') {
      await ensureCoachRow(client,
        { ...r.rows[0], venue_ids: newVenueIds },
        { is_active: merged.active, coach_profile: coachProfilePatch });
      await client.query(
        `UPDATE coaches
            SET name = $2,
                phone = $3,
                is_senior = $4,
                pricing_multiplier = $5,
                is_active = $6,
                active_overridden_at = CASE WHEN $7::boolean THEN NOW() ELSE active_overridden_at END,
                updated_at = NOW()
          WHERE ragic_employee_id = $1`,
        [id, merged.name, merged.phone, merged.is_senior, merged.multiplier, merged.active, activeChanged]
      );
    } else if (roleChanged && cur.rows[0].role === 'coach') {
      await client.query(
        `UPDATE coaches
            SET is_active = FALSE, active_overridden_at = NOW(), updated_at = NOW()
          WHERE ragic_employee_id = $1`,
        [id]
      );
    } else if (activeChanged) {
      await client.query(
        `UPDATE coaches
            SET is_active = $2, active_overridden_at = NOW(), updated_at = NOW()
          WHERE ragic_employee_id = $1`,
        [id, merged.active]
      );
    }

    // Task #91：非 coach 角色也可由 coach_profile.is_active 翻轉 coach 身分（兼任）
    if (patch.coach_active !== undefined && merged.role !== 'coach') {
      await setCoachProfileActive(client, r.rows[0], patch.coach_active, {
        is_senior: merged.is_senior,
        multiplier: merged.multiplier,
      });
      // 啟用後若還帶了 coach_profile 內容，套用 bio / specialties 等
      if (patch.coach_active && coachProfilePatch) {
        await applyCoachProfilePatch(client, id, coachProfilePatch);
      }
    } else if (merged.role !== 'coach' && coachProfilePatch) {
      // 已有 coach 兼任身分 → 直接套 bio/specialties（不翻 is_active）
      await applyCoachProfilePatch(client, id, coachProfilePatch);
    }
    // Task #91 fix：dual-role 教練（role!='coach' 但 coach row 已存在且啟用）也要同步
    //                is_senior / multiplier 到 coaches，否則 admin 在彈窗改了不會生效。
    if (merged.role !== 'coach' && patch.coach_active === undefined) {
      const cExist = await client.query(
        `SELECT id, is_active FROM coaches WHERE ragic_employee_id = $1`, [id]
      );
      if (cExist.rowCount && cExist.rows[0].is_active &&
          (patch.is_senior !== undefined || patch.multiplier !== undefined)) {
        await client.query(
          `UPDATE coaches
              SET is_senior = $2, pricing_multiplier = $3, updated_at = NOW()
            WHERE ragic_employee_id = $1`,
          [id, merged.is_senior, merged.multiplier]
        );
      }
    }
    // Task #91 fix：介紹圖排序與刪除 — 後台改的順序 / 刪除一起在同一交易內持久化。
    // payload.bio_media: [{ id, sort_order }]，未出現在陣列中的 id 視為刪除。
    if (Array.isArray(patch.bio_media)) {
      const coachRow = await client.query(
        `SELECT id FROM coaches WHERE ragic_employee_id = $1`, [id]
      );
      const coachId = coachRow.rows[0]?.id;
      if (coachId) {
        const keepIds = patch.bio_media.map((m) => m.id).filter(Boolean);
        if (keepIds.length === 0) {
          await client.query(`DELETE FROM coach_bio_media WHERE coach_id = $1`, [coachId]);
        } else {
          await client.query(
            `DELETE FROM coach_bio_media WHERE coach_id = $1 AND id <> ALL($2::uuid[])`,
            [coachId, keepIds]
          );
          for (let i = 0; i < patch.bio_media.length; i++) {
            const m = patch.bio_media[i];
            if (!m?.id) continue;
            await client.query(
              `UPDATE coach_bio_media SET sort_order = $1
                 WHERE id = $2 AND coach_id = $3`,
              [i, m.id, coachId]
            );
          }
        }
      }
    }
    // 多選身分：整組取代。前端送來的就是畫面上的完整勾選狀態，
    // 逐項 diff 只會多一種不同步的可能。
    if (manualRoles) {
      // 角色權限 B 期：身分變更也是權限變更 —— 加一個救生員身分，
      // 等於發出救生員那一整欄的頁面。留下差異紀錄。
      const prevRoles = await client.query(
        'SELECT role FROM admin_staff_roles WHERE staff_id = $1', [id]);
      await permissionAudit.record(client, {
        actor: req.adminUser,
        targetType: 'staff_roles',
        targetId: id,
        targetLabel: cur.rows[0] && cur.rows[0].name,
        changes: permissionAudit.diff(
          permissionAudit.setToMap(prevRoles.rows.map((x) => x.role)),
          permissionAudit.setToMap(manualRoles)),
      });
      await client.query('DELETE FROM admin_staff_roles WHERE staff_id = $1', [id]);
      for (const r of manualRoles) {
        await client.query(
          `INSERT INTO admin_staff_roles (staff_id, role, updated_by)
           VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
          [id, r, req.adminUser?.name || req.adminUser?.username || 'admin']);
      }
    }
    await client.query('COMMIT');

    const after = await pool.query(`${STAFF_SELECT} WHERE s.id = $1`, [r.rows[0].id]);
    res.json(rowToStaff(after.rows[0] || r.rows[0]));
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* noop */ }
    console.error('[admin/staff/:id PATCH]', err);
    res.status(err.statusCode || 500).json({ error: err.statusCode ? err.message : 'update staff failed' });
  } finally {
    client.release();
  }
});

// Task #82：admin 重設員工密碼為手機號碼 + 推 LINE 通知
// ── POST /:id/unbind-line 解除教練的 LINE 綁定（U14）────────────────
// 為什麼需要這個：coaches.line_uid 一旦有值就無法從後台改動（本檔原本只讀不寫），
// 而 coach portal 的 link-by-name 只接受「未綁定」的教練當候選。
// 因此只要 UID 存錯（HR 在 Ragic H01 貼錯、教練換過 LINE 帳號、或被他人以姓名搶綁），
// 該教練就永久登不進教練端，且沒有任何自助或後台修復路徑，只能工程師下 SQL。
//
// 解綁後該教練回到「未綁定」狀態，下次用 LINE 登入走姓名 fallback 即可重新綁上。
// 限 admin；寫 critical 等級 audit（這是身分綁定變更，必須可追查是誰解的）。
router.post('/:id/unbind-line', requireAdminAuth, requireResource('staff'), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // 第一步只做「這是誰」的判斷，不上鎖。
    //
    // 原本這裡是 LEFT JOIN 加 FOR UPDATE OF c，但 Postgres 不允許鎖 outer join
    // 可為 null 的那一側（0A000: FOR UPDATE cannot be applied to the nullable
    // side of an outer join）。錯誤發生在跑 SQL 的當下，連下面那三個判斷都還沒
    // 執行到，所以不管傳什麼 id 一律 500 —— 這支端點從上線起沒有成功過一次。
    const r = await client.query(
      `SELECT s.id, s.name, c.id AS coach_id
         FROM admin_staff s
         LEFT JOIN coaches c ON c.ragic_employee_id = s.id
        WHERE s.id = $1`,
      [req.params.id]
    );
    const row = r.rows[0];
    if (!row) { await client.query('ROLLBACK'); return res.status(404).json({ error: '找不到該員工' }); }
    if (!row.coach_id) { await client.query('ROLLBACK'); return res.status(400).json({ error: '該員工沒有教練資料', code: 'NOT_A_COACH' }); }

    // 第二步才鎖 coaches 那一列（這時候已經確定它存在，是 inner 的語意）。
    // line_uid 一律以「鎖住之後讀到的值」為準，不用上面那次未上鎖的讀 ——
    // 兩個管理員同時按解綁時，後到的那個才會正確地拿到 NOT_BOUND，
    // 而不是兩邊都以為自己是先到的、都寫一筆 audit。
    const locked = await client.query(
      `SELECT line_uid FROM coaches WHERE id = $1 FOR UPDATE`,
      [row.coach_id]
    );
    const previous = String(locked.rows[0]?.line_uid || '').trim();
    if (!previous) { await client.query('ROLLBACK'); return res.status(400).json({ error: '該教練目前沒有綁定 LINE', code: 'NOT_BOUND' }); }

    await client.query(`UPDATE coaches SET line_uid = NULL, updated_at = NOW() WHERE id = $1`, [row.coach_id]);
    await client.query(
      `INSERT INTO audit_logs (action, severity, admin_id, target_type, target_ids, details)
       VALUES ($1, $2, $3, $4, $5::text[], $6::jsonb)`,
      [
        'COACH_LINE_UNBIND',
        'critical',
        req.adminUser?.sub || req.adminUser?.id || req.adminUser?.username || null,
        'staff',
        [String(row.id)],
        // 保留原 UID 全文供追查（audit_logs 僅 admin 可讀），日誌只印尾碼。
        JSON.stringify({ staff_id: row.id, name: row.name, coach_id: row.coach_id, previous_line_uid: previous }),
      ]
    );
    await client.query('COMMIT');
    console.warn(`[staff] 解除教練 LINE 綁定 staff=${row.id} name=${row.name} uid_tail=***${previous.slice(-4)} by=${req.adminUser?.username || 'unknown'}`);
    res.json({ ok: true, unbound: true, previous_uid_tail: previous.slice(-4) });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error('[admin/staff unbind-line]', err);
    res.status(500).json({ error: '解除綁定失敗' });
  } finally {
    client.release();
  }
});

router.post('/:id/reset-password', requireAdminAuth, requireResource('staff'), async (req, res) => {
  try {
    const { id } = req.params;
    const staffRes = await pool.query(
      `SELECT s.id, s.name, s.role, s.venue_id, s.phone, c.line_uid AS coach_line_uid
         FROM admin_staff s
         LEFT JOIN coaches c ON c.ragic_employee_id = s.id
        WHERE s.id = $1`,
      [id]
    );
    const staff = staffRes.rows[0];
    if (!staff) return res.status(404).json({ error: '找不到該員工' });
    // 重設密碼等於取得那個帳號 —— 對象是系統管理員時，呼叫者本身要是管理員。
    {
      const blocked = adminGrantBlocked(req, [staff.role]);
      if (blocked) return res.status(403).json(blocked);
    }

    const userRes = await pool.query(
      `SELECT id, line_uid FROM admin_users WHERE staff_id = $1`,
      [id]
    );
    const adminUser = userRes.rows[0];
    if (!adminUser) {
      return res.status(404).json({ error: '該員工尚無後台登入帳號' });
    }
    const defaultPassword = String(staff.phone || '').trim();
    if (!defaultPassword) {
      return res.status(400).json({ error: '該員工尚未設定手機，無法重設為預設手機密碼' });
    }
    const loginUsername = String(staff.id || '').trim();
    const usernameDup = await pool.query(
      `SELECT 1 FROM admin_users WHERE username = $1 AND id <> $2 LIMIT 1`,
      [loginUsername, adminUser.id]
    );
    if (usernameDup.rowCount) {
      return res.status(409).json({ error: `員工編號 ${loginUsername} 已被其他登入帳號使用` });
    }

    const newHash = await bcrypt.hash(defaultPassword, 10);
    await pool.query(
      `UPDATE admin_users
          SET username = $2,
              password_hash = $3,
              credentials_changed_at = NULL,
              -- 角色權限 A 期：被重設密碼的人，所有裝置上的舊憑證立即失效。
              auth_version = COALESCE(auth_version, 1) + 1,
              updated_at = NOW()
        WHERE id = $1`,
      [adminUser.id, loginUsername, newHash]
    );

    let notified = false;
    let notifyError = null;
    const lineUid = adminUser.line_uid || staff.coach_line_uid;
    if (lineUid && staff.venue_id) {
      try {
        const base = (process.env.ADMIN_URL || '').replace(/\/$/, '');
        const loginUrl = base ? `${base}/admin/login` : undefined;
        const messages = lineService.templates.adminPasswordReset({
          employeeName: staff.name,
          employeeId: staff.id,
          loginUsername,
          defaultPassword,
          loginUrl,
        });
        await lineService.pushMessage(lineUid, messages, staff.venue_id);
        notified = true;
      } catch (err) {
        notifyError = err.message || String(err);
        console.warn('[admin/staff/reset-password] LINE 推送失敗', staff.id, notifyError);
      }
    } else {
      console.warn('[admin/staff/reset-password] 該員工未綁定 LINE 或無場館，略過通知', staff.id);
    }

    res.json({
      ok: true,
      staff_id: staff.id,
      staff_name: staff.name,
      login_username: loginUsername,
      default_password_hint: defaultPassword,
      notified,
      notify_error: notifyError,
    });
  } catch (err) {
    console.error('[admin/staff/:id/reset-password]', err);
    res.status(500).json({ error: '重設密碼失敗' });
  }
});

module.exports = router;
module.exports._rowToStaff = rowToStaff;   // 供測試直接驗行為，不用起整個 router
