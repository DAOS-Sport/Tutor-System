/**
 * 報名 / 對帳 / 退費 (F-M02 / F-R02 / F-R04)
 *  GET    /api/admin/enrollments                    ?status= &search= &venueId=
 *  POST   /api/admin/enrollments/:id/reconcile      對帳通過
 *  GET    /api/admin/enrollments/:id/refund-preview 退費預覽
 *  POST   /api/admin/enrollments/:id/refund         退課退費
 *
 * mock.js enrollments() 回傳每筆：
 *   { id, parent_name, parent_phone, students[], coach, venue_id, course_type,
 *     original_price, final_price, transfer_last_5, status, submitted_at,
 *     total_sessions, used_sessions, audit_logs[] }
 */
const express = require('express');
const { randomUUID } = require('crypto');
const { pool } = require('../../models/db');
const { adminActorName } = require('../../services/studentAudit');
const { getCourseConfig, CourseConfigError } = require('../../services/courseConfig');
const { DEFAULT_SPORT, isSport, SPORT_INVALID_MESSAGE } = require('../../constants/sports');
const { requireAdminAuth, getScopedVenueIds, isVenueInScope } = require('../../middlewares/adminAuth');
// F-A06：權限改由「角色權限管理」的設定決定，不再寫死角色清單。
const { requireResource, requireAnyResource } = require('../../middlewares/requireResource');
const { enqueueReconcileMail, deliverOutbox } = require('../../services/reconcileNotify');
const ragicWriteback = require('../../services/ragicWriteback');
const promotions = require('../../services/promotions');
const { resolveParentLineDisplayName } = require('../../services/parentLineProfile');
const { pushCreatedByMe } = require('../../services/createdByFilter');
const { logGroupOrderAudit } = require('../../services/groupOrderAudit');
const { parseInvoiceIdentityInput } = require('../../services/invoiceIdentity');
const { resolveCurrentUnitPrice, resolveTrialUnitPrice, coursePeriodTerms, coursePeriodCount } = require('../../services/coursePricing');
const { REFUND_REASON_CODES, refundReasonLabel, normalizeFeeRate, calculateRefundAmounts } = require('../../services/refundReasons');
const { lockRefundPeriods, revokeRefundedPeriods, lockEnrollmentOperation } = require('../../services/courseEntitlements');
const {
  createCheckoutSession,
  readCheckout,
} = require('../../services/checkouts');
const {
  validateRequestId,
  payloadFingerprint,
  acquireRequestLock,
} = require('../../services/idempotency');
// 試上單次課的共用契約（與家長端 routes/enrollments.js 同一份，後端為權威來源）。
const {
  ORDER_KIND,
  normalizeOrderKind,
  normalizePaymentMethod,
} = require('../../services/trialEnrollment');
const {
  getSettings,
  ensureGroupCoursePeriod,
  ensureSoloCoursePeriod,
  commonPurchasedMultiplier,
} = require('../../services/periodProvisioning');

const router = express.Router();

// 一期固定 6 堂；手動建檔總堂數 > 6 → 依 ceil(N/6) 拆成多張訂單（每張一期）。
const SESSIONS_PER_PERIOD = 6;
const ADMIN_ENROLLMENT_OPERATION = 'admin_create_enrollment_checkout';

function adminEnrollmentResponse(checkout, { idempotent = false } = {}) {
  const orders = checkout?.sub_orders || [];
  const enrollmentIds = orders.map((order) => order.id).filter(Boolean);
  return {
    id: enrollmentIds[0] || null,
    first_id: enrollmentIds[0] || null,
    batch_id: checkout?.enrollment_batch_id || null,
    checkout_id: checkout?.checkout_id || null,
    count: enrollmentIds.length,
    enrollment_ids: enrollmentIds,
    status: orders[0]?.status || 'pending_payment',
    purchased_pricing_multiplier: commonPurchasedMultiplier(orders),
    idempotent,
  };
}

// 與 routes/enrollments.js 同款報名單號（E + 時戳 + 亂數），各期一筆。
function genEnrollmentId() {
  const ts = Date.now().toString(36).toUpperCase();
  const rand = Math.floor(Math.random() * 1296).toString(36).toUpperCase().padStart(2, '0');
  return `E${ts}${rand}`;
}

function tsToString(d) {
  if (!d) return null;
  if (typeof d === 'string') return d;
  // 必須保留 Z。切掉時區標記會把「明確的 UTC 時刻」變成「意義不明的本地時間」：
  // 前端 new Date("2026-08-04T10:48:34") 依規範當本地時間解讀，於是台北 18:48 的
  // 報名在畫面上顯示成 10:48 —— 送出時間、退費時間、發票時間、操作紀錄全少 8 小時。
  return new Date(d).toISOString();
}

async function readEnrollment(id, { resolveLineProfile = false, db = pool } = {}) {
  const e = await db.query(
    `SELECT ae.*, au.name AS created_by_name,
            p.line_uid AS parent_line_uid,
            plp.display_name AS line_display_name,
            plp.source AS line_profile_source
       FROM admin_enrollments ae
       LEFT JOIN admin_users au ON au.id = ae.created_by
       LEFT JOIN parents p ON p.is_active=TRUE
         AND regexp_replace(COALESCE(p.phone,''),'\\D','','g') =
             regexp_replace(COALESCE(ae.parent_phone,''),'\\D','','g')
       LEFT JOIN parent_line_profiles plp ON plp.line_uid=p.line_uid
      WHERE ae.id = $1`,
    [id]
  );
  if (!e.rowCount) return null;
  const a = await db.query(
    `SELECT at, action, by_user, reason, refund_amount FROM admin_enrollment_audit_logs
     WHERE enrollment_id = $1 ORDER BY at ASC, id ASC`,
    [id]
  );
  const row = e.rows[0];
  let lineDisplayName = row.line_display_name || '';
  let lineProfileState = lineDisplayName ? 'CACHED' : (row.parent_line_uid ? 'NOT_CACHED' : 'NOT_BOUND');
  if (resolveLineProfile && row.parent_line_uid && !lineDisplayName) {
    const profile = await resolveParentLineDisplayName({
      lineUid: row.parent_line_uid,
      venueId: row.venue_id,
    });
    lineDisplayName = profile.displayName || '';
    lineProfileState = profile.state;
  }
  return shapeEnrollmentRow(row, {
    lineDisplayName,
    lineProfileState,
    auditRows: a.rows,
  });
}

/**
 * 單列 → 前端物件。清單與詳情共用同一份，避免兩邊欄位漂移。
 *
 * auditRows 省略時不回 audit_logs：清單頁根本沒有用到它（只有詳情視窗會顯示），
 * 但每一筆都去撈一次的話，1,100 筆就是 1,100 個查詢和一大包沒人看的 JSON。
 */
function shapeEnrollmentRow(row, { lineDisplayName = '', lineProfileState = 'NOT_BOUND', auditRows = null } = {}) {
  return {
    id: row.id,
    parent_name: row.parent_name,
    parent_phone: row.parent_phone,
    line_display_name: lineDisplayName,
    line_bound: Boolean(row.parent_line_uid),
    line_profile_state: lineProfileState,
    students: row.students || [],
    coach: row.coach,
    coach_id: row.coach_id || null,
    venue_id: row.venue_id,
    course_type: row.course_type,
    sport: row.sport || DEFAULT_SPORT,
    original_price: Number(row.original_price),
    final_price: Number(row.final_price),
    transfer_last_5: row.transfer_last_5,
    carrier: row.carrier || null,
    status: row.status,
    submitted_at: tsToString(row.submitted_at),
    total_sessions: row.total_sessions,
    used_sessions: row.used_sessions,
    refund_amount: row.refund_amount != null ? Number(row.refund_amount) : undefined,
    refunded_at: tsToString(row.refunded_at),
    invoice_number: row.invoice_number || null,
    invoice_image_url: row.invoice_image_url || null,
    payment_proof_url: row.payment_proof_url || null,
    payment_method: row.payment_method || 'bank_transfer',
    order_kind: row.order_kind || 'standard',
    invoice_url: row.invoice_url || null,
    invoice_issued_at: tsToString(row.invoice_issued_at),
    extra_parent_phones: row.extra_parent_phones || [],
    notes: row.notes || null,
    external_order_no: row.external_order_no || null,
    group_order_id: row.group_order_id || null,
    is_group_shared: !!row.is_group_shared,
    period_count: Number(row.period_count) || 1,
    period_number: Number(row.period_number) || 1,
    enrollment_batch_id: row.enrollment_batch_id || null,
    created_by: row.created_by || null,
    created_by_name: row.created_by_name || null,
    ...(auditRows ? {
      audit_logs: auditRows.map((x) => ({
        at: tsToString(x.at),
        action: x.action,
        by: x.by_user,
        ...(x.reason ? { reason: x.reason } : {}),
        ...(x.refund_amount != null ? { refund_amount: Number(x.refund_amount) } : {}),
      })),
    } : {}),
  };
}

// 🧊 BEGIN 手動建檔凍結區（2026-10-15 使用者凍結令，見根目錄 CLAUDE.md）：改之前必須先取得擁有者明確同意。
/**
 * POST /api/admin/enrollments  — 櫃檯手動建檔（建立報名）
 *
 *  「報名與對帳 → 手動建檔」頁呼叫。家長/學員已先在 Z01/Z02 搜尋連結（或新建），
 *  此處只收已解析好的 parent_name/phone + students[] 名單。
 *
 *  與家長端 routes/enrollments.js 的差異：
 *    - 身份由 admin 指定（非 JWT 家長），需 admin/manager/staff，且 venue 須在可見範圍。
 *    - 金額以櫃檯輸入為準（不重算優惠）。
 *    - 嚴格拆期：1 期 = 6 堂；total_sessions > 6 → ceil(N/6) 拆成多筆 admin_enrollments
 *      （每筆 period_count=1、共用 enrollment_batch_id），原價/實收/折讓依堂數比例分攤。
 *    - 狀態一律 pending_payment（待對帳）→ 自動出現在「所有報名」與「待對帳/匯款查詢」；
 *      正式 course_period 由既有對帳流程 (reconcile) 產生。
 *    - 本路由「不寫 Ragic」。報名回寫 Ragic Z01/Z02 連結表 + webhook 雙向同步為 Phase 3/4，
 *      屆時於 COMMIT 後依 external_order_no/ragic_record_id 接上（見 011 migration 橋接欄）。
 */
router.post('/', requireAdminAuth, requireAnyResource('manual-enroll', 'enrollments'), async (req, res) => {
  const b = req.body || {};
  const requestCheck = validateRequestId(b.request_id || req.get('Idempotency-Key'));
  if (requestCheck.error) {
    return res.status(requestCheck.status).json({ error: requestCheck.error, code: requestCheck.code });
  }
  const idempotencyKey = requestCheck.requestId;
  const actorId = String(req.adminUser?.sub || req.adminUser?.username || '').trim();
  if (!actorId) return res.status(403).json({ error: '無法確認建檔操作人員', code: 'ACTOR_REQUIRED' });

  const parentName  = String(b.parent_name || '').trim();
  const parentPhone = String(b.parent_phone || '').trim();
  const venueId     = String(b.venue_id || '').trim();
  let coachName = typeof b.coach === 'string' ? b.coach.trim() : '';
  if (!coachName || coachName === '[object Object]') {
    return res.status(400).json({ error: '教練名稱必須是有效文字', code: 'COACH_NAME_INVALID' });
  }
  const courseType  = Number(b.course_type);
  const students    = Array.isArray(b.students)
    ? b.students.map((s) => String(s || '').trim()).filter(Boolean) : [];
  const totalSessions = Number.parseInt(b.total_sessions, 10);

  // 訂單類型。試上（order_kind='trial'）＝單堂體驗課，契約與家長端一致：
  //   堂數固定 1、付款一律現場付費（on_site）。
  // 後端強制覆寫而不是相信前端：櫃檯若誤填 6 堂，對帳時 admin/enrollments.js
  // 的 `total = order_kind === 'trial' ? 1 : perPeriod * periodCount` 會算成 1，
  // 但 admin_enrollments.total_sessions 已經寫成 6，兩邊對不起來。
  // 付款方式存英文 'on_site'（不是中文「現金」）—— ReconcilePage 的
  // 「試上・現場付費」徽章是比對 payment_method === 'on_site'。
  const orderKind = normalizeOrderKind(b.order_kind);
  const isTrial = orderKind === ORDER_KIND.TRIAL;
  const sessions = isTrial ? 1 : totalSessions;
  let sessionsPerPeriod = SESSIONS_PER_PERIOD; // legacy manual/import contract only

  // 新櫃檯表單明示整筆期數與計價模式；舊入口仍保留原有手動總額契約。
  // purchase_multiplier 是本單選擇，purchased_pricing_multiplier 仍是後端產生的快照。
  const hasPurchasePricing = ['purchase_multiplier', 'purchase_period_count', 'pricing_mode']
    .some((key) => Object.prototype.hasOwnProperty.call(b, key));
  const purchasePeriods = hasPurchasePricing ? Number(b.purchase_period_count) : null;
  const pricingMode = hasPurchasePricing ? b.pricing_mode : null;
  const hasMultiplierSelection = b.purchase_multiplier !== undefined;
  const multiplierSelection = hasMultiplierSelection ? Number(b.purchase_multiplier) : null;
  if (hasPurchasePricing && (!['automatic', 'manual'].includes(pricingMode)
      || !['number', 'string'].includes(typeof b.purchase_period_count)
      || !Number.isSafeInteger(purchasePeriods) || purchasePeriods < 1
      || (isTrial && purchasePeriods !== 1))) {
    return res.status(400).json({ error: '請填寫整數期數，堂數必須與期數一致', code: 'PURCHASE_PERIOD_INVALID' });
  }
  if (hasPurchasePricing && ((!isTrial && !hasMultiplierSelection)
       || (hasMultiplierSelection && (!['number', 'string'].includes(typeof b.purchase_multiplier)
         || !Number.isFinite(multiplierSelection) || multiplierSelection <= 0)))) {
    return res.status(400).json({ error: '請選擇有效的本單修課係數', code: 'PURCHASE_MULTIPLIER_INVALID' });
  }

  if (!parentName || !parentPhone) return res.status(400).json({ error: '請填寫家長姓名與電話', code: 'PARENT_REQUIRED' });
  if (!venueId) return res.status(400).json({ error: '請選擇館別', code: 'VENUE_REQUIRED' });
  if (!coachName) return res.status(400).json({ error: '請填寫授課教練', code: 'COACH_REQUIRED' });
  if (!Number.isInteger(courseType) || courseType < 1) return res.status(400).json({ error: '請選擇課程組別', code: 'COURSE_TYPE_INVALID' });
  if (!students.length) return res.status(400).json({ error: '請填寫至少一位學員', code: 'STUDENT_REQUIRED' });
  if (!Number.isInteger(totalSessions) || totalSessions < 1) return res.status(400).json({ error: '請填寫有效的總堂數', code: 'SESSIONS_INVALID' });
  // 項目（游泳／羽球）：專案擁有者 2026-12-08 同意手動建檔只加這個欄位。沒帶就是游泳；不在清單內回 400。
  const sport = b.sport === undefined || b.sport === null || b.sport === '' ? DEFAULT_SPORT : b.sport;
  if (!isSport(sport)) return res.status(400).json({ error: '項目只能是「游泳」、「羽球」、「網球」', code: 'SPORT_INVALID' });

  // 場館權限（manager/staff 只能建自己館；admin 全部）。
  if (!isVenueInScope(req, venueId)) return res.status(403).json({ error: '無此館別的建檔權限', code: 'VENUE_OUT_OF_SCOPE' });

  // 付款：轉帳須有末 5 碼格式；現金可空。試上一律現場付費（後端覆寫前端值）。
  const paymentMethod = isTrial
    ? normalizePaymentMethod(b.payment_method, orderKind)
    : (String(b.payment_method || '').trim() || null);
  const last5 = String(b.transfer_last_5 || '').trim();
  if (last5 && !/^\d{5}$/.test(last5)) return res.status(400).json({ error: '轉帳末 5 碼格式錯誤', code: 'TRANSFER_LAST5_INVALID' });

  // 金額（櫃檯輸入為準，整筆 N 堂的原價 / 實收 / 折讓）。
  const originalPrice  = Number(b.original_price);
  const finalPrice     = Number(b.final_price);
  const allowanceTotal = b.allowance_amount != null && b.allowance_amount !== '' ? Number(b.allowance_amount) : 0;
  if (!Number.isFinite(originalPrice) || originalPrice < 0
      || !Number.isFinite(finalPrice) || finalPrice < 0
      || !Number.isFinite(allowanceTotal) || allowanceTotal < 0) {
    return res.status(400).json({ error: '金額格式不正確', code: 'PRICE_INVALID' });
  }

  // 選填的報名表外觀欄位（同一筆購買，落在每張拆分訂單上）。NaN 一律降為 NULL（避免寫壞數值欄）。
  const unitPriceRaw = b.unit_price != null && b.unit_price !== '' ? Number(b.unit_price) : null;
  const unitPrice = Number.isFinite(unitPriceRaw) ? unitPriceRaw : null;
  const payer      = String(b.payer || '').trim() || null;       // 收款人
  const className  = String(b.class_name || '').trim() || null;  // 班級名稱
  const invoiceIdentity = parseInvoiceIdentityInput(b);
  if (invoiceIdentity.error) {
    return res.status(400).json({ error: invoiceIdentity.error, code: invoiceIdentity.code });
  }
  const taxId      = invoiceIdentity.value.taxId;      // 統一編號
  const levelNote  = String(b.level_note || '').trim() || null;  // 程度說明
  const workType   = String(b.work_type || '').trim() || null;   // 作業型態
  const carrier    = invoiceIdentity.value.carrier || null;     // 載具
  if (taxId && carrier) {
    return res.status(400).json({ error: '統一編號與電子發票載具只能擇一填寫', code: 'INVOICE_IDENTITY_CONFLICT' });
  }
  const fullSessionsRaw = b.full_sessions != null && b.full_sessions !== '' ? Number.parseInt(b.full_sessions, 10) : null;
  const fullSessions = Number.isInteger(fullSessionsRaw) ? fullSessionsRaw : null;
  const submittedAt = b.submitted_at ? new Date(b.submitted_at) : new Date();
  if (Number.isNaN(submittedAt.getTime())) return res.status(400).json({ error: '報名日期格式不正確', code: 'SUBMITTED_AT_INVALID' });
  const byUser = req.adminUser?.name || req.adminUser?.username || req.adminUser?.sub || 'admin';
  // C-6：資料建立人一律從登入 token 決定（FK 到 admin_users.id），不接受前端傳值。
  const createdBy = req.adminUser?.sub || null;
  const fingerprint = payloadFingerprint({
    parent_name: parentName,
    parent_phone: parentPhone,
    students,
    venue_id: venueId,
    coach: coachName,
    coach_id: b.coach_id ? String(b.coach_id).trim() : null,
    course_type: courseType,
    order_kind: orderKind,
    // 用強制後的堂數：試上不論前端送 1 還是 6，都是同一張單，重送要視為同一筆。
    total_sessions: sessions,
    original_price: originalPrice,
    final_price: finalPrice,
    allowance_amount: allowanceTotal,
    payment_method: paymentMethod,
    transfer_last_5: last5 || null,
    unit_price: unitPrice,
    payer,
    class_name: className,
    tax_id: taxId,
    level_note: levelNote,
    work_type: workType,
    full_sessions: fullSessions,
    carrier,
    submitted_at: b.submitted_at ? submittedAt.toISOString() : null,
    ...(hasPurchasePricing ? {
      purchase_multiplier: multiplierSelection,
      purchase_period_count: purchasePeriods,
      pricing_mode: pricingMode,
    } : {}),
  });

  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // 與家長報名相同：actor/request advisory lock → ledger → business rows。
    // 同一 request 的重送在任何 checkout/order/audit 副作用前即完成序列化。
    await acquireRequestLock(client, {
      actorId,
      operation: ADMIN_ENROLLMENT_OPERATION,
      requestId: idempotencyKey,
    });
    const prior = await client.query(
      `SELECT payload_fingerprint, result_entity_id, status
         FROM request_idempotency_ledger
        WHERE actor_type = 'admin' AND actor_id = $1
          AND operation = $2 AND normalized_request_id = $3
        FOR UPDATE`,
      [actorId, ADMIN_ENROLLMENT_OPERATION, idempotencyKey]
    );
    if (prior.rowCount) {
      const ledger = prior.rows[0];
      if (ledger.payload_fingerprint !== fingerprint) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: '相同 request ID 已用於不同建檔內容',
          code: 'IDEMPOTENCY_PAYLOAD_MISMATCH',
        });
      }
      if (ledger.status !== 'completed' || !ledger.result_entity_id) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: '此 request ID 正在處理，請稍後以相同內容重試',
          code: 'IDEMPOTENCY_IN_PROGRESS',
        });
      }
      const existingCheckout = await readCheckout(client, ledger.result_entity_id);
      if (!existingCheckout?.sub_orders?.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: '此 request ID 的原始建檔結果不存在，請聯繫管理員',
          code: 'IDEMPOTENCY_RESULT_MISSING',
        });
      }
      await client.query('COMMIT');
      return res.json(adminEnrollmentResponse(existingCheckout, { idempotent: true }));
    }
    await client.query(
      `INSERT INTO request_idempotency_ledger
         (normalized_request_id, actor_type, actor_id, operation, payload_fingerprint, status)
       VALUES ($1,'admin',$2,$3,$4,'processing')`,
      [idempotencyKey, actorId, ADMIN_ENROLLMENT_OPERATION, fingerprint]
    );

    // 場館須存在；停用館仍允許（補登歷史 / 舊資料匯入）。
    const vr = await client.query(`SELECT id FROM venues WHERE id = $1`, [venueId]);
    if (!vr.rowCount) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: '館別不存在', code: 'VENUE_NOT_FOUND' });
    }

    // F-A07 試上開關：課程品項未開放試上時拒絕建單（fail-closed），與家長端
    // routes/enrollments.js 同一條守門。櫃檯不給例外 —— 開放與否應該在
    // 「課程需求管理」統一調整，而不是靠某個入口繞過。
    if (isTrial) {
      // F-A08：試上開關依「場館所屬定價區」的設定，同一課別可以在某一區開、另一區不開。
      let trialCfg = null;
      try {
        trialCfg = await getCourseConfig(client, { venueId, courseType });
      } catch (err) {
        if (!(err instanceof CourseConfigError)) throw err;
      }
      if (!trialCfg || trialCfg.trial_enabled !== true) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: `課程品項「${(trialCfg && trialCfg.label) || courseType}」在此館未開放試上，請先於「課程需求管理」開啟`,
          code: 'TRIAL_NOT_ENABLED',
        });
      }
    }
    // 教練：可帶 coach_id（active coaches）取代自由文字；否則僅存名稱（對帳時再反查）。
    let coachId = null;
    let purchasedMultiplier = null;
    const rawCoachId = b.coach_id ? String(b.coach_id).trim() : '';
    if (rawCoachId) {
      const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (!UUID_RE.test(rawCoachId)) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'coach_id 格式不正確', code: 'COACH_ID_INVALID' });
      }
      // New pricing payloads use the same staff-first current value as /staff/coaches.
      // Legacy callers keep their existing coaches-only snapshot contract.
      const coachSql = hasPurchasePricing
        ? `SELECT c.id, c.name, COALESCE(s.multiplier, c.pricing_multiplier) AS pricing_multiplier
             FROM coaches c
             LEFT JOIN admin_staff s ON s.id = c.ragic_employee_id
            WHERE c.id = $1 AND c.is_active = TRUE`
        : `SELECT id, name, pricing_multiplier FROM coaches WHERE id = $1 AND is_active = TRUE`;
      const cr = await client.query(coachSql, [rawCoachId]);
      if (!cr.rowCount) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: '教練不存在或已停用', code: 'COACH_ID_INVALID' });
      }
      coachId = rawCoachId;
      coachName = cr.rows[0].name;
      const authoritativeMultiplier = Number(cr.rows[0].pricing_multiplier);
      purchasedMultiplier = Number.isFinite(authoritativeMultiplier) && authoritativeMultiplier > 0
        ? authoritativeMultiplier
        : null;
      if (hasPurchasePricing && purchasedMultiplier === null) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: '教練修課係數尚未設定', code: 'COACH_MULTIPLIER_UNAVAILABLE' });
      }
      if (hasPurchasePricing && hasMultiplierSelection) {
        const allowed = [1, 1.2, 1.5, purchasedMultiplier].filter((value) => value !== null);
        if (!allowed.includes(multiplierSelection)) {
          await client.query('ROLLBACK');
          return res.status(400).json({ error: '本單修課係數只可選1.00、1.20、1.50或教練目前值', code: 'PURCHASE_MULTIPLIER_INVALID' });
        }
        purchasedMultiplier = multiplierSelection;
      }
    }

    if (hasPurchasePricing) {
      if (!coachId) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: '請選擇本館授課教練後再設定修課係數', code: 'COACH_ID_REQUIRED' });
      }
      let cfg;
      try { cfg = await getCourseConfig(client, { venueId, courseType }); }
      catch (error) {
        if (!(error instanceof CourseConfigError)) throw error;
        await client.query('ROLLBACK');
        return res.status(409).json({ error: '本館課程價格已變更，請重新選擇課程需求', code: 'PURCHASE_PRICING_CHANGED' });
      }
      if (cfg.is_active !== true || cfg.zone.is_active === false || (isTrial && cfg.trial_enabled !== true)) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: '本館課程需求已停用，請重新選擇', code: 'PURCHASE_PRICING_CHANGED' });
      }
      const terms = coursePeriodTerms(cfg);
      if (!terms || (!isTrial && (coursePeriodCount(purchasePeriods, terms) === null
          || sessions !== purchasePeriods * terms.sessionsPerPeriod))) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: '期數與本館每期堂數不符', code: 'PURCHASE_PERIOD_INVALID' });
      }
      sessionsPerPeriod = terms.sessionsPerPeriod;
      const price = isTrial
        ? resolveTrialUnitPrice({ basePrice: cfg.base_price, multiplier: purchasedMultiplier, tierPrices: cfg.tier_prices,
            trialPrice: cfg.trial_price, sessionsPerPeriod })
        : resolveCurrentUnitPrice(cfg.base_price, purchasedMultiplier, cfg.tier_prices);
      const expectedTotal = price * students.length * purchasePeriods;
      if (price === null || !Number.isFinite(price) || price < 0 || !Number.isSafeInteger(expectedTotal)
          || (pricingMode === 'automatic' && originalPrice !== expectedTotal)) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: '金額與每人每期價格 × 人數 × 期數不符，請重新帶入價格', code: 'PURCHASE_PRICING_CHANGED' });
      }
    }

    // 依本單每期堂數拆期（新版取 zone，舊匯入沿原六堂），原價／實收／折讓尾差補最後一筆。
    // 試上固定 1 堂 → numPeriods 必為 1，不會走到拆期分支。
    const numPeriods = Math.ceil(sessions / sessionsPerPeriod);
    const batchId = randomUUID();
    const enrollmentIds = [];
    let origAlloc = 0, finalAlloc = 0, allowAlloc = 0;
    const parentMatch = await client.query(`SELECT id FROM parents WHERE phone = $1 LIMIT 1`, [parentPhone]);
    const checkout = await createCheckoutSession(client, {
      parentId: parentMatch.rows[0]?.id || null,
      enrollmentBatchId: batchId,
      totalAmount: finalPrice,
      transferLast5: last5 || null,
      carrier,
      by: byUser,
      // Standard manual orders retain the checkout service's bank-transfer contract.
      paymentMethod: isTrial ? paymentMethod : 'bank_transfer',
      orderKind,
      requestFingerprint: fingerprint,
    });

    for (let i = 0; i < numPeriods; i += 1) {
      const isLast = i === numPeriods - 1;
      const periodSessions = isLast ? (sessions - sessionsPerPeriod * (numPeriods - 1)) : sessionsPerPeriod;
      const po = isLast ? (originalPrice - origAlloc)  : Math.round(originalPrice * periodSessions / sessions);
      const pf = isLast ? (finalPrice - finalAlloc)    : Math.round(finalPrice * periodSessions / sessions);
      const pa = isLast ? (allowanceTotal - allowAlloc) : Math.round(allowanceTotal * periodSessions / sessions);
      if (!isLast) { origAlloc += po; finalAlloc += pf; allowAlloc += pa; }

      const eid = genEnrollmentId();
      enrollmentIds.push(eid);
      await client.query(
        `INSERT INTO admin_enrollments
           (id, parent_name, parent_phone, students, coach, coach_id, venue_id, course_type,
            original_price, final_price, transfer_last_5, status, submitted_at,
            total_sessions, used_sessions, period_count, period_number, enrollment_batch_id,
             checkout_id, payment_method, payer, class_name, allowance_amount, tax_id, level_note,
             unit_price, work_type, full_sessions, carrier, sync_source, created_by, order_kind,
             purchased_pricing_multiplier, sport)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'pending_payment',$12,
                  $13,0,1,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,'replit',$27,$28,$29,$30)`,
        [
          eid, parentName, parentPhone, students, coachName, coachId, venueId, courseType,
          po, pf, last5 || null, submittedAt,
          periodSessions, i + 1, batchId, checkout.checkoutId,
          paymentMethod, payer, className, pa, taxId, levelNote,
          unitPrice, workType, fullSessions, carrier, createdBy, orderKind, purchasedMultiplier, sport,
        ]
      );
      await client.query(
        `INSERT INTO admin_enrollment_audit_logs (enrollment_id, action, by_user)
         VALUES ($1, $2, $3)`,
        [eid, (numPeriods > 1 ? `櫃檯手動建檔（第 ${i + 1}/${numPeriods} 期）` : '櫃檯手動建檔')
          + (hasPurchasePricing && !isTrial ? `；購入修課係數 ${purchasedMultiplier.toFixed(2)}` : ''), byUser]
      );
    }

    await client.query(
      `UPDATE request_idempotency_ledger
          SET result_entity_id = $4, status = 'completed', completed_at = NOW()
        WHERE actor_type = 'admin' AND actor_id = $1
          AND operation = $2 AND normalized_request_id = $3`,
      [actorId, ADMIN_ENROLLMENT_OPERATION, idempotencyKey, checkout.checkoutId]
    );

    await client.query('COMMIT');
    res.status(201).json({
      id: enrollmentIds[0],
      first_id: enrollmentIds[0],
      batch_id: batchId,
      checkout_id: checkout.checkoutId,
      count: numPeriods,
      enrollment_ids: enrollmentIds,
      status: 'pending_payment',
      purchased_pricing_multiplier: purchasedMultiplier,
    });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('[admin/enrollments create]', { code: err?.code || 'UNEXPECTED' });
    res.status(500).json({ error: '手動建檔失敗', code: 'CREATE_FAILED' });
  } finally {
    client.release();
  }
});
// 🧊 END 手動建檔凍結區

router.get('/', requireAdminAuth, requireAnyResource('enrollments', 'refund', 'reconcile', 'manual-enroll'), async (req, res) => {
  try {
    const { status, search } = req.query;
    // Task #90：場館範圍 — staff/manager 鎖在自己所屬全部場館；admin 可帶 venueId 自由查
    const scope = getScopedVenueIds(req);
    const where = [];
    const args = [];
    // 手動建檔的「建檔記錄」：createdBy=me 只列登入帳號自己建的單（2026-11-03）。
    if (!pushCreatedByMe(req, args, where)) return res.status(403).json({ error: '無法確認登入帳號', code: 'ACTOR_REQUIRED' });
    if (status) { args.push(status); where.push(`ae.status = $${args.length}`); }
    // 項目（?sport=游泳｜羽球｜網球）：不帶就是全部。
    if (req.query.sport) { args.push(String(req.query.sport)); where.push(`ae.sport = $${args.length}`); }
    if (scope) {
      args.push(scope);
      where.push(`ae.venue_id = ANY($${args.length}::text[])`);
      // manager 可在自己場館範圍內再用 venueId 縮小
      if (req.query.venueId && scope.includes(String(req.query.venueId))) {
        args.push(String(req.query.venueId));
        where.push(`ae.venue_id = $${args.length}`);
      }
    } else if (req.query.venueId) {
      args.push(req.query.venueId);
      where.push(`ae.venue_id = $${args.length}`);
    }
    if (search) {
      args.push(`%${search.toLowerCase()}%`);
      const idx = args.length;
      // 加了 JOIN 之後這些欄位必須指名 ae：admin_users 與 parents 都有 name 之類的同名欄，
      // 不加前綴會變成「模稜兩可的欄位參照」而整支查詢失敗。
      // 場館比對的是「名稱」而不是 ae.venue_id：venue_id 存的是 'AA'/'B' 這種代碼，
      // 使用者打的一定是「士林國小」。退費頁的搜尋原本在前端做、比對的是場館名稱，
      // 改成後端查詢之後若少了這一條，那個既有能力會安靜消失 —— 而畫面只會說「找不到」。
      // venues.id 是 primary key，LEFT JOIN 不會讓 ae 的列數變多。
      where.push(`(
        LOWER(ae.parent_name) LIKE $${idx} OR
        ae.parent_phone LIKE $${idx} OR
        LOWER(ae.coach) LIKE $${idx} OR
        LOWER(ae.id) LIKE $${idx} OR
        LOWER(COALESCE(v.name,'')) LIKE $${idx} OR
        EXISTS (SELECT 1 FROM unnest(ae.students) s WHERE LOWER(s) LIKE $${idx})
      )`);
    }
    // 分頁（選填）。不帶就照舊回全部，避免既有呼叫端行為改變；
    // 帶了才截斷，給之後的清單頁做無限捲動或分頁用。
    const rawLimit = Number(req.query.limit);
    const rawOffset = Number(req.query.offset);
    const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 1000) : null;
    const offset = Number.isInteger(rawOffset) && rawOffset > 0 ? rawOffset : 0;
    let tail = '';
    if (limit !== null) {
      args.push(limit); tail += ` LIMIT $${args.length}`;
      args.push(offset); tail += ` OFFSET $${args.length}`;
    }

    // 一次撈完，不再逐筆 readEnrollment。
    // 原本是「先查 id 清單、再對每個 id 各打 2 次查詢」，而且是序列 await ——
    // 正式庫 1,100 多筆就是一次開頁 2,200 個往返，超時與連線耗盡都由此而來。
    // 這裡用同一組 JOIN 一次取完；audit_logs 不放進清單（只有詳情視窗會用）。
    const sql = `SELECT ae.*, au.name AS created_by_name,
                        p.line_uid AS parent_line_uid,
                        plp.display_name AS line_display_name,
                        plp.source AS line_profile_source
                   FROM admin_enrollments ae
                   LEFT JOIN admin_users au ON au.id = ae.created_by
                   LEFT JOIN parents p ON p.is_active=TRUE
                     AND regexp_replace(COALESCE(p.phone,''),'\\D','','g') =
                         regexp_replace(COALESCE(ae.parent_phone,''),'\\D','','g')
                   LEFT JOIN parent_line_profiles plp ON plp.line_uid=p.line_uid
                   LEFT JOIN venues v ON v.id = ae.venue_id
                 ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                 ORDER BY ae.submitted_at DESC${tail}`;
    const r = await pool.query(sql, args);
    res.json(r.rows.map((row) => {
      const name = row.line_display_name || '';
      return shapeEnrollmentRow(row, {
        lineDisplayName: name,
        lineProfileState: name ? 'CACHED' : (row.parent_line_uid ? 'NOT_CACHED' : 'NOT_BOUND'),
        // auditRows 不傳 → 清單不含 audit_logs
      });
    }));
  } catch (err) {
    console.error('[admin/enrollments]', err);
    res.status(500).json({ error: 'list enrollments failed' });
  }
});

// 明細才 best-effort 取 LINE display name；清單絕不會對 LINE API 產生 N+1 calls。
/**
 * 儀表板的計數。只回兩個整數，不回列。
 *
 * 為什麼要有這支：首頁只要四個數字，原本卻用 enrollmentsApi.list({}) 把正式庫
 * 1,140 筆（含 4 個 LEFT JOIN 與 students 陣列）整包送進瀏覽器，只為了
 * .filter(...).length 算出 768。付出一次全表掃描加上幾 MB 傳輸，換回兩個整數；
 * 連線一慢，第一個看到轉圈或超時的就是登入後的首頁。
 *
 * 場館範圍走跟清單同一套 getScopedVenueIds：staff / manager 看到的計數必須只含
 * 自己的場館。少了這一段，首頁就會變成一道「越權看到全公司數字」的縫 —— 而且
 * 是最不容易被發現的那種，因為畫面上只是一個數字，沒有任何列可以讓人察覺不對。
 *
 * 註冊位置必須在 '/:id' 之前：Express 依序比對，排在後面的話 'stats' 會被當成 id。
 */
router.get('/stats', requireAdminAuth, requireAnyResource('enrollments', 'refund', 'reconcile', 'manual-enroll'), async (req, res) => {
  try {
    const scope = getScopedVenueIds(req);
    const where = [];
    const args = [];
    if (scope) {
      args.push(scope);
      where.push(`ae.venue_id = ANY($${args.length}::text[])`);
      if (req.query.venueId && scope.includes(String(req.query.venueId))) {
        args.push(String(req.query.venueId));
        where.push(`ae.venue_id = $${args.length}`);
      }
    } else if (req.query.venueId) {
      args.push(req.query.venueId);
      where.push(`ae.venue_id = $${args.length}`);
    }
    const r = await pool.query(
      `SELECT (COUNT(*) FILTER (WHERE ae.status = 'pending_payment'))::int AS pending,
              (COUNT(*) FILTER (WHERE ae.status IN ('active','confirmed')))::int AS active
         FROM admin_enrollments ae
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''}`, args);
    res.json({ pending: r.rows[0].pending, active: r.rows[0].active });
  } catch (err) {
    console.error('[admin/enrollments/stats]', err);
    res.status(500).json({ error: 'enrollment stats failed' });
  }
});

router.get('/:id', requireAdminAuth, requireAnyResource('enrollments', 'refund', 'reconcile'), async (req, res) => {
  try {
    const basic = await readEnrollment(req.params.id);
    if (!basic) return res.status(404).json({ error: '報名不存在' });
    if (!isVenueInScope(req, basic.venue_id)) return res.status(403).json({ error: '無權限查看此報名' });
    return res.json(await readEnrollment(req.params.id, { resolveLineProfile: true }));
  } catch (err) {
    console.error('[admin/enrollments/:id]', err);
    return res.status(500).json({ error: 'read enrollment failed' });
  }
});

/**
 * PATCH /api/admin/enrollments/:id  — 後台編輯報名基本資料
 * 可編輯欄位：parent_name, parent_phone, students[], coach, course_type,
 *             original_price, final_price, transfer_last_5,
 *             extra_parent_phones[], notes, sport（游泳／羽球／網球，改了會寫一筆 change_sport 稽核）
 * 不可在 cancelled / refunded 狀態下修改（業務資料已結案）。
 */
router.patch('/:id', requireAdminAuth, requireResource('enrollments'), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { id } = req.params;
    const body = req.body || {};
    await lockEnrollmentOperation(client, id);
    const cur = await client.query(`SELECT * FROM admin_enrollments WHERE id = $1 FOR UPDATE`, [id]);
    if (!cur.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: '報名不存在' });
    }

    const row = cur.rows[0];
    if (!isVenueInScope(req, row.venue_id)) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: '此報名不在您的場館範圍內' });
    }
    if (['cancelled', 'refunded'].includes(row.status)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `狀態 ${row.status} 的報名不可再編輯` });
    }

    // 允許部分更新，未傳的欄位保留原值
    const parentName       = body.parent_name       !== undefined ? String(body.parent_name).trim()   : row.parent_name;
    const parentPhone      = body.parent_phone      !== undefined ? String(body.parent_phone).trim()  : row.parent_phone;
    const students         = Array.isArray(body.students)         ? body.students.map((s) => String(s).trim()).filter(Boolean) : row.students;
    const courseType       = body.course_type       !== undefined ? Number(body.course_type)           : row.course_type;
    const originalPrice    = body.original_price    !== undefined ? Number(body.original_price)        : row.original_price;
    const finalPrice       = body.final_price       !== undefined ? Number(body.final_price)           : row.final_price;
    const transferLast5    = body.transfer_last_5   !== undefined ? String(body.transfer_last_5).trim() : row.transfer_last_5;
    const extraPhones      = Array.isArray(body.extra_parent_phones)
      ? body.extra_parent_phones.map((p) => String(p).trim()).filter(Boolean)
      : (row.extra_parent_phones || []);
    const notes            = body.notes             !== undefined ? (body.notes ? String(body.notes).trim() : null) : row.notes;

    // venue / coach 變更：venue_id 走 admin_venues 驗證；coach_id 走 coaches + coach_venues 驗證
    let venueId  = row.venue_id;
    let venueName = null;
    let coachId   = row.coach_id || null;
    let coachName = row.coach;

    if (body.venue_id !== undefined) {
      venueId = String(body.venue_id).trim();
      // Task #90：變更場館時，目標場館必須在自己所屬範圍內（manager 不能把報名搬到別館）
      if (!isVenueInScope(req, venueId)) {
        await client.query('ROLLBACK');
        return res.status(403).json({ error: '目標場館不在您的場館範圍內' });
      }
      const vr = await client.query(`SELECT id, name FROM admin_venues WHERE id = $1`, [venueId]);
      if (!vr.rowCount) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: `場館不存在：${venueId}` });
      }
      venueName = vr.rows[0].name;
    }
    if (body.coach_id !== undefined && body.coach_id) {
      coachId = String(body.coach_id).trim();
      const cr = await client.query(
        `SELECT c.id, c.name FROM coaches c WHERE c.id = $1 AND c.is_active = TRUE`,
        [coachId]
      );
      if (!cr.rowCount) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: '教練不存在或已停用' });
      }
      coachName = cr.rows[0].name;
      // 驗證該教練屬於目標場館
      const cv = await client.query(
        `SELECT 1 FROM coach_venues WHERE coach_id = $1 AND venue_id = $2`,
        [coachId, venueId]
      );
      if (!cv.rowCount) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: '此教練不在所選場館' });
      }
    } else if (body.coach !== undefined) {
      // 向後相容：純文字編輯（不指定 coach_id）
      if (typeof body.coach !== 'string' || body.coach.trim() === '[object Object]') {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: '教練名稱必須是有效文字', code: 'COACH_NAME_INVALID' });
      }
      coachName = body.coach.trim();
    }

    if (!parentName) { await client.query('ROLLBACK'); return res.status(400).json({ error: '家長姓名必填' }); }
    if (!parentPhone) { await client.query('ROLLBACK'); return res.status(400).json({ error: '家長手機必填' }); }
    if (!students || students.length === 0) { await client.query('ROLLBACK'); return res.status(400).json({ error: '學員名稱必填' }); }
    if (!coachName) { await client.query('ROLLBACK'); return res.status(400).json({ error: '教練必填' }); }
    // 一致性硬規則：venue_id 變更時必須在同一 request 顯式帶 coach_id
    // （避免直接打 API 只改場館卻沿用舊教練 → venue/coach 不匹配）
    if (venueId !== row.venue_id && (body.coach_id === undefined || !body.coach_id)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: '變更場館時必須同時指定該場館的教練（coach_id）' });
    }

    // 項目：未傳＝不動；傳了必須在清單內。
    const oldSport = row.sport || DEFAULT_SPORT;
    let sport = oldSport;
    if (body.sport !== undefined) {
      if (!isSport(body.sport)) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: SPORT_INVALID_MESSAGE, code: 'SPORT_INVALID' });
      }
      sport = body.sport;
    }

    await client.query(
      `UPDATE admin_enrollments SET
         parent_name        = $2,
         parent_phone       = $3,
         students           = $4,
         coach              = $5,
         coach_id           = $6,
         venue_id           = $7,
         course_type        = $8,
         original_price     = $9,
         final_price        = $10,
         transfer_last_5    = $11,
         extra_parent_phones = $12,
         notes              = $13,
         sport              = $14,
         updated_at         = NOW()
       WHERE id = $1`,
      [id, parentName, parentPhone, students, coachName, coachId, venueId, courseType,
       originalPrice, finalPrice, transferLast5, extraPhones, notes, sport]
    );

    const by = req.adminUser?.name || req.adminUser?.username || 'unknown';
    const oldCoachName  = row.coach;
    const oldVenueId    = row.venue_id;
    const venueChanged  = venueId !== oldVenueId;
    const coachChanged  = (coachId && coachId !== row.coach_id) || (coachName !== oldCoachName);
    let reassignedSessions = 0;
    let fromPlaceholderTransfer = false;

    // 教練 / 場館變更 → 同步未來尚未上課的 sessions（best-effort）
    // 透過 course_periods.admin_enrollment_id 軟連結；舊資料無連結時，這裡用
    // (parent_phone + 舊 coach + 舊 venue) 做一次 lazy backfill，讓首次轉教練也能生效。
    if ((coachChanged || venueChanged) && coachId) {
      // Resolve 舊 coach UUID（admin_enrollments.coach_id 在升級前可能為 NULL，靠名稱反查）
      let oldCoachUuid = row.coach_id;
      if (!oldCoachUuid && row.coach && row.venue_id) {
        const r2 = await client.query(
          `SELECT c.id FROM coaches c
             JOIN coach_venues cv ON cv.coach_id = c.id
            WHERE c.name = $1 AND cv.venue_id = $2 LIMIT 1`,
          [row.coach, row.venue_id]
        );
        if (r2.rowCount) oldCoachUuid = r2.rows[0].id;
      }
      // Lazy backfill admin_enrollment_id（嚴格安全模式）：
      //   只有在 (parent_phone + 舊 coach + 舊 venue + course_type) 命中且
      //   ① 該 parent 在系統內僅有一筆同條件之 admin_enrollment（即本筆）
      //   ② 命中的 period 也尚未被任何其他 admin_enrollment_id 連結
      //   時才執行，避免多筆同手機/同教練的報名互相錯置。
      if (oldCoachUuid) {
        const ambiguity = await client.query(
          `SELECT COUNT(*)::int AS n FROM admin_enrollments
            WHERE parent_phone = $1 AND course_type = $2
              AND COALESCE(coach_id, '00000000-0000-0000-0000-000000000000'::uuid) = $3
              AND venue_id = $4`,
          [row.parent_phone, row.course_type, oldCoachUuid, row.venue_id]
        );
        if (ambiguity.rows[0].n <= 1) {
          await client.query(
            `UPDATE course_periods cp
                SET admin_enrollment_id = $1
              WHERE cp.admin_enrollment_id IS NULL
                AND cp.coach_id = $2
                AND cp.venue_id = $3
                AND cp.course_type = $5
                AND EXISTS (
                  SELECT 1 FROM course_period_enrollments cpe
                    JOIN students s ON s.id = cpe.student_id
                    JOIN parents  p ON p.id = s.parent_id
                   WHERE cpe.course_period_id = cp.id AND p.phone = $4
                )`,
            [id, oldCoachUuid, row.venue_id, row.parent_phone, row.course_type]
          );
        }
      }
      // 家庭共班（一對二以上）的兄弟單共用一個 course_period，它只連到其中一張單
      // （admin_enrollment_id），其餘兄弟單要用 (enrollment_batch_id, period_number) 找到同一期。
      const periods = await client.query(
        `SELECT id FROM course_periods
          WHERE admin_enrollment_id = $1
             OR ($2::uuid IS NOT NULL AND enrollment_batch_id = $2::uuid AND period_number = $3)`,
        [id, row.enrollment_batch_id || null, row.period_number ?? null]
      );
      const periodIds = periods.rows.map((r) => r.id);
      // 原教練是「待分配」：櫃台常在上過一兩堂後才補派教練。這種情況整期都算新教練，
      // 已上過的課也一併改過去；「待分配」不是真的原教練，不記進 reassigned_from_coach_id。
      const fromPlaceholder = oldCoachUuid
        ? (await client.query(
          `SELECT COALESCE(is_placeholder, FALSE) AS p FROM coaches WHERE id = $1`, [oldCoachUuid])).rows[0]?.p === true
        : false;
      fromPlaceholderTransfer = fromPlaceholder;
      if (periodIds.length > 0 && fromPlaceholder) {
        await client.query(
          `UPDATE course_periods SET coach_id = $2, venue_id = $3, updated_at = NOW()
             WHERE id = ANY($1::uuid[])`,
          [periodIds, coachId, venueId]
        );
        const upd = await client.query(
          `UPDATE course_sessions cs
              SET coach_id = $2, updated_at = NOW()
            WHERE cs.course_period_id = ANY($1::uuid[])
              AND (cs.coach_id IS NULL
                   OR cs.coach_id IN (SELECT id FROM coaches WHERE COALESCE(is_placeholder, FALSE)))`,
          [periodIds, coachId]
        );
        reassignedSessions = upd.rowCount || 0;
        // 同班兄弟單還掛「待分配」的，跟著改成同一位教練（同一班只會有一位教練）。
        if (row.enrollment_batch_id) {
          const sib = await client.query(
            `UPDATE admin_enrollments ae
                SET coach = $4, coach_id = $5, updated_at = NOW()
              WHERE ae.enrollment_batch_id = $1::uuid AND ae.period_number = $2 AND ae.id <> $3
                AND ae.coach_id IN (SELECT id FROM coaches WHERE COALESCE(is_placeholder, FALSE))
                AND ae.status NOT IN ('cancelled', 'refunded')
            RETURNING ae.id, ae.coach_id`,
            [row.enrollment_batch_id, row.period_number ?? null, id, coachName, coachId]
          );
          for (const s of sib.rows) {
            await client.query(
              `INSERT INTO admin_enrollment_audit_logs
                 (enrollment_id, action, by_user, reason, before_coach_id, after_coach_id, before_coach, after_coach,
                  before_venue_id, after_venue_id)
               VALUES ($1, 'transfer_coach', $2, $3, $4, $5, $6, $7, $8, $8)`,
              [s.id, by, `同班兄弟單 ${id} 改派，教練 ${oldCoachName} → ${coachName}`,
               oldCoachUuid, coachId, oldCoachName || null, coachName, row.venue_id || null]
            );
          }
        }
      } else if (periodIds.length > 0) {
        // 既有課堂若沒有 session.coach_id，查詢會以 course_periods.coach_id 代入；
        // 先把它們固定為原教練，避免中途換教練後過去紀錄整批跑到新教練名下。
        if (oldCoachUuid) {
          await client.query(
            `UPDATE course_sessions
                SET coach_id = $2, updated_at = NOW()
              WHERE course_period_id = ANY($1::uuid[])
                AND coach_id IS NULL`,
            [periodIds, oldCoachUuid]
          );
        }
        // 1) 更新 period 主檔（讓教練 LIFF 的「我的學員 / 今日課程」立即看到）
        await client.query(
          `UPDATE course_periods SET coach_id = $2, venue_id = $3, updated_at = NOW()
             WHERE id = ANY($1::uuid[])`,
          [periodIds, coachId, venueId]
        );
        // 2) 只覆寫未來尚未上課的 sessions 之 coach_id（已上課保留原值）。
        //    F2：同時把「轉走前的原教練」存進 reassigned_from_coach_id（RHS coach_id 為更新前舊值），
        //    COALESCE 確保多次轉派仍保留最初的原教練，供新教練端顯示「原授課教練」。
        const upd = await client.query(
          `UPDATE course_sessions
              SET reassigned_from_coach_id = COALESCE(reassigned_from_coach_id, coach_id),
                  coach_id = $2, updated_at = NOW()
            WHERE course_period_id = ANY($1::uuid[])
              AND scheduled_at > NOW()
              AND status IN ('confirmed','pending_group_confirm')
              AND coach_id IS DISTINCT FROM $2`,
          [periodIds, coachId]
        );
        reassignedSessions = upd.rowCount || 0;
      }
    }

    // Audit log
    if (coachChanged || venueChanged) {
      const reasonParts = [];
      if (venueChanged) reasonParts.push(`場館 ${oldVenueId} → ${venueId}`);
      if (coachChanged) reasonParts.push(`教練 ${oldCoachName} → ${coachName}`);
      if (reassignedSessions > 0) reasonParts.push(fromPlaceholderTransfer
        ? `整期 ${reassignedSessions} 堂改為新教練（原為待分配，含已上過的課）`
        : `重新指派 ${reassignedSessions} 堂未來課程`);
      await client.query(
        `INSERT INTO admin_enrollment_audit_logs
           (enrollment_id, action, by_user, reason,
            before_coach_id, after_coach_id, before_coach, after_coach,
            before_venue_id, after_venue_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [id, 'transfer_coach', by, reasonParts.join('；'),
         row.coach_id || null, coachId || null, oldCoachName || null, coachName || null,
         oldVenueId || null, venueId || null]
      );
    } else {
      await client.query(
        `INSERT INTO admin_enrollment_audit_logs (enrollment_id, action, by_user) VALUES ($1, $2, $3)`,
        [id, '後台編輯報名資料', by]
      );
    }
    if (sport !== oldSport) {
      await client.query(
        `INSERT INTO admin_enrollment_audit_logs (enrollment_id, action, by_user, reason) VALUES ($1, $2, $3, $4)`,
        [id, 'change_sport', by, `項目 ${oldSport} → ${sport}`]
      );
    }

    await client.query('COMMIT');
    const out = await readEnrollment(id);
    res.json({ ...out, _transfer: { coach_changed: coachChanged, venue_changed: venueChanged, reassigned_sessions: reassignedSessions } });
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[admin/enrollments patch]', err);
    res.status(500).json({ error: 'update failed' });
  } finally {
    client.release();
  }
});

// 付款單是原子操作單位：任一子訂單不在操作者場館範圍（含未填場館）就不能寫。
async function checkoutInScope(client, req, checkoutId) {
  const { rows } = await client.query('SELECT venue_id FROM admin_enrollments WHERE checkout_id = $1', [checkoutId]);
  return rows.every((row) => isVenueInScope(req, row.venue_id));
}

// 對帳改由「行政櫃檯(staff)」處理（原僅 admin/manager）。退費(F-R04) 不在此調整範圍。
router.post('/:id/reconcile', requireAdminAuth, requireResource('reconcile'), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { id } = req.params;
    const body = req.body || {};
    const by = body.by || req.adminUser?.name || req.adminUser?.username || 'unknown';

    // Task #39：發票號碼 + 圖片 URL 為必填
    const invoiceNumber = (body.invoice_number || '').trim();
    const invoiceImageUrl = (body.invoice_image_url || '').trim();
    const invoiceUrl = (body.invoice_url || '').trim();

    if (!invoiceNumber) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: '發票號碼必填' });
    }
    if (!/^[A-Z]{2}\d{8}$/.test(invoiceNumber)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: '發票號碼格式錯誤（應為 2 大寫英文 + 8 數字）' });
    }
    if (!invoiceImageUrl) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: '發票照片必填' });
    }

    await lockEnrollmentOperation(client, id);
    const cur = await client.query(`SELECT * FROM admin_enrollments WHERE id = $1 FOR UPDATE`, [id]);
    if (!cur.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'enrollment not found' });
    }
    if (!isVenueInScope(req, cur.rows[0].venue_id)) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: '此報名不在您的場館範圍內' });
    }
    // 對帳會一併寫付款單層級的發票與狀態：同一付款單的子訂單要全部在範圍內。
    if (cur.rows[0].checkout_id && !(await checkoutInScope(client, req, cur.rows[0].checkout_id))) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: '此付款單含有您無權對帳的場館' });
    }
    if (cur.rows[0].status !== 'pending_payment') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: '此筆狀態非待對帳' });
    }
    // 雅正轉（SPEC YZM-08）：舊系統轉移只能走待對帳清單（checkouts reconcile），才會帶入舊包堂數、補舊紀錄、記舊單號。
    if (String(cur.rows[0].payment_method || '').trim() === '舊系統轉移') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: '舊系統轉移請到待對帳清單對帳', code: 'LEGACY_USE_CHECKOUT_RECONCILE' });
    }

    // Sold session counts are transaction snapshots, never current zone quotations.
    const total = cur.rows[0].order_kind === 'trial' ? 1 : Number(cur.rows[0].total_sessions);
    if (!Number.isSafeInteger(total) || total <= 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: '原訂單堂數缺失，請先核對成交資料', code: 'PURCHASE_SESSION_SNAPSHOT_MISSING' });
    }

    await client.query(
      `UPDATE admin_enrollments
         SET status = 'confirmed',
             total_sessions = $2,
             used_sessions = 0,
             invoice_number = $3,
             invoice_image_url = $4,
             invoice_url = $5,
             invoice_issued_at = NOW(),
             updated_at = NOW()
       WHERE id = $1`,
      [id, total, invoiceNumber, invoiceImageUrl, invoiceUrl || null]
    );
    await client.query(
      `INSERT INTO admin_enrollment_audit_logs (enrollment_id, action, by_user)
       VALUES ($1, $2, $3)`,
      [id, `對帳通過（發票 ${invoiceNumber}）`, by]
    );
    if (cur.rows[0].checkout_id) {
      await client.query(
        `INSERT INTO checkout_invoices
           (checkout_id, order_id, family_key, buyer_name, amount, invoice_number, invoice_image_url, invoice_url, issued_at)
         VALUES ($1, NULL, NULL, $2, $3, $4, $5, $6, NOW())
         ON CONFLICT (checkout_id) WHERE order_id IS NULL AND family_key IS NULL
         DO UPDATE SET buyer_name = EXCLUDED.buyer_name,
                       amount = EXCLUDED.amount,
                       invoice_number = EXCLUDED.invoice_number,
                       invoice_image_url = EXCLUDED.invoice_image_url,
                       invoice_url = EXCLUDED.invoice_url,
                       issued_at = EXCLUDED.issued_at,
                       updated_at = NOW()`,
        [cur.rows[0].checkout_id, cur.rows[0].parent_name, cur.rows[0].final_price, invoiceNumber, invoiceImageUrl, invoiceUrl || null]
      );
      await client.query(
        `UPDATE checkout_sessions cs
            SET payment_status = CASE
                  WHEN NOT EXISTS (
                    SELECT 1 FROM admin_enrollments ae
                     WHERE ae.checkout_id = cs.checkout_id
                       AND ae.status NOT IN ('confirmed','active','cancelled','refunded')
                  ) THEN 'paid'
                  ELSE cs.payment_status
                END,
                current_route_state = CASE
                  WHEN NOT EXISTS (
                    SELECT 1 FROM admin_enrollments ae
                     WHERE ae.checkout_id = cs.checkout_id
                       AND ae.status NOT IN ('confirmed','active','cancelled','refunded')
                  ) THEN 'paid'
                  ELSE cs.current_route_state
                END,
                updated_at = NOW()
          WHERE cs.checkout_id = $1`,
        [cur.rows[0].checkout_id]
      );
    }

    // U10 修補：團報對帳通過 → 回寫該成員 group_order_members.payment_confirmed。
    //   家長端團報狀態頁（GroupStatusPage 讀 group_order_members.payment_confirmed）原本只認
    //   payment_proof_url（顯示「已上傳，待確認」），但對帳只動 admin_enrollments.status，
    //   兩者從未同步 → 成員永遠卡「待確認」。這裡以 (group_order_id, parent_id) 對應成員
    //   （parent_id 由報名手機反查，與 ensureGroupCoursePeriod 一致），對帳成功時標記為已確認。
    //   一般報名（group_order_id 為 NULL）不受影響；payment_confirmed=FALSE 守門確保冪等。
    if (cur.rows[0].group_order_id) {
      const gconf = await client.query(
        `UPDATE group_order_members gom
            SET payment_confirmed = TRUE,
                payment_confirmed_at = NOW(),
                payment_confirmed_by = $3
          FROM parents p
          WHERE p.id = gom.parent_id
            AND gom.group_order_id = $1
            AND p.phone = $2
            AND gom.payment_confirmed = FALSE`,
        [cur.rows[0].group_order_id, cur.rows[0].parent_phone, String(by).slice(0, 50)]
      );
      if (!gconf.rowCount) {
        console.warn('[reconcile/group] 對帳通過但未回寫 payment_confirmed（找不到對應成員或已是已確認）:',
          cur.rows[0].id, 'group:', cur.rows[0].group_order_id);
      } else {
        await logGroupOrderAudit(client, {
          groupOrderId: cur.rows[0].group_order_id,
          action: `櫃檯確認帳款（${cur.rows[0].parent_name}／${cur.rows[0].parent_phone}，報名 ${cur.rows[0].id} 對帳通過，發票 ${invoiceNumber}）`,
          by,
        });
      }
    }

    // ── U9 團報橋：對帳通過＝v7「立即自動開通」→ 為團報 get-or-create 一個共用 course_period，
    //    並把本成員的學員加入 course_period_enrollments，教練端課表（讀 course_periods/sessions）才看得到。
    //    僅針對團報（group_order_id 有值）；一般報名維持原行為（不在本任務範圍）。
    await ensureGroupCoursePeriod(client, cur.rows[0], total);
    // U11 一般報名橋：非團報對帳通過也自動開通 course_period（補回家長/教練/聊天室/學習歷程
    // 讀正式課期的缺口）。與上方團報橋以 group_order_id 守門互斥，不重複建。
    const reconcileCreatedStudentIds = (await ensureSoloCoursePeriod(client, cur.rows[0], total, { byUser: adminActorName(req), byRole: req.adminUser?.role })) || [];

    // 家長通知信排進 outbox（COMMIT 前，理由同 checkouts.js）。
    // 這支是 legacy 單筆入口，等同 checkout 版 N=1 的退化情形。
    const venueNameRow = await client.query(`SELECT name FROM admin_venues WHERE id = $1`, [cur.rows[0].venue_id]);
    const mailOutboxId = await enqueueReconcileMail(client, {
      refId: String(id),
      orders: [cur.rows[0]],
      invoice: { invoiceNumber, invoiceImageUrl, amount: cur.rows[0].final_price },
      venueId: cur.rows[0].venue_id,
      venueName: venueNameRow.rows[0]?.name || cur.rows[0].venue_id,
      parentPhone: cur.rows[0].parent_phone,
      parentName: cur.rows[0].parent_name,
    });

    await client.query('COMMIT');

    // get-or-create 出來的新學員 → 即時回寫 Ragic（best-effort、fire-and-forget）；
    // 新列 last_synced_at 預設 NULL，回寫失敗由每日備份排程重試。
    if (reconcileCreatedStudentIds.length) {
      ragicWriteback.scheduleWriteback({ studentIds: reconcileCreatedStudentIds, reason: 'enrollment-reconcile' });
    }

    // 對帳通過 = 等同此筆轉「進行中」→ 立即補對應 course_period 的 chat_room
    try {
      const chatRooms = require('../../services/chatRooms');
      await chatRooms.backfillRoomsForActivePeriods();
    } catch (e) {
      console.warn('[reconcile] backfill chat rooms failed:', e.message);
    }

    // 家長端改走 Email（Owner 決定：家長不用 LINE）。
    await deliverOutbox([mailOutboxId]);

    res.json(await readEnrollment(id));
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[admin/enrollments/:id/reconcile]', err);
    res.status(500).json({ error: 'reconcile failed' });
  } finally {
    client.release();
  }
});

/**
 * @param {string} id
 * @param {number|null} feeRateOverride 0–1 的比率。給了就用它算，沒給就用全域設定。
 *   Owner 2026-08-12 決定手續費率可由櫃檯逐筆調整（下拉預設值＋可自填）。
 *   偏離全域設定時，退費端點會把「原定 X% → 實用 Y%」寫進 audit log。
 */
async function computeRefundPreview(id, feeRateOverride = null, feeAmountOverride = null, db = pool) {
  const enrollment = await readEnrollment(id, { db });
  if (!enrollment) return null;
  const settings = await getSettings(db);
  const default_fee_rate = settings.refund_fee_rate ?? 0.1;
  const override = normalizeFeeRate(feeRateOverride);
  const fee_rate = override === null ? default_fee_rate : override;

  // U12 家庭共班退費＝「整班整期」處理（營運規則：不會有單一小孩中途退出）。
  // 此報名若屬共用 period（同批同期多筆兄弟訂單、period 掛 enrollment_batch_id），
  // 預覽與退費都以本期「全部兄弟訂單」為單位：
  //   - 已用堂數＝共用 period 有簽到的堂（DISTINCT session，班級層級，同堂多孩不重複計）
  //   - 退款＝各兄弟訂單 final_price 按同一剩餘比例逐筆計算後加總（逐筆入庫，帳能對回發票）
  // 試上比照正式課（使用者 2026-10-14）：同批同堂的試上共用課期（period 掛 batch id）同樣整班整期退。
  // 2026-10-14 以前的試上是每人一張課期、不掛 batch id，下方查詢自然落空，仍走單筆比例公式。
  if (!enrollment.group_order_id && enrollment.enrollment_batch_id) {
    const sp = await db.query(
      `SELECT cp.id, cp.total_sessions,
              (SELECT COUNT(DISTINCT cs.id)::int
                 FROM course_sessions cs
                 JOIN checkin_records cr ON cr.course_session_id = cs.id
                WHERE cs.course_period_id = cp.id
                  AND cs.status::text NOT LIKE 'cancelled%'
                  AND cr.attendance_status = 'ATTENDED') AS used_sessions
         FROM course_periods cp
        WHERE cp.enrollment_batch_id = $1 AND cp.period_number = $2
        LIMIT 1`,
      [enrollment.enrollment_batch_id, enrollment.period_number || 1]
    );
    if (sp.rowCount) {
      const siblings = await db.query(
        `SELECT id, final_price::float8 AS final_price
           FROM admin_enrollments
          WHERE enrollment_batch_id = $1 AND COALESCE(period_number, 1) = $2
            AND group_order_id IS NULL AND status NOT IN ('cancelled','refunded')
          ORDER BY submitted_at, id`,
        [enrollment.enrollment_batch_id, enrollment.period_number || 1]
      );
      // 只要共用 period 存在（有 enrollment_batch_id 就是共班），退費一律整期處理；
      // rowCount 可能因舊版部署期間的單筆退費而少於原班人數，剩幾筆就整批退幾筆。
      if (siblings.rowCount >= 1) {
        const total = sp.rows[0].total_sessions || settings.sessions_per_period || 6;
        const used = sp.rows[0].used_sessions || 0;
        const remainRatio = Math.max(0, (total - used) / total);
        const amounts = calculateRefundAmounts(siblings.rows, remainRatio, default_fee_rate, feeRateOverride, feeAmountOverride);
        const { sibling_refunds } = amounts;
        return {
          enrollment, total, used, remainRatio, fee_rate, default_fee_rate,
          ...amounts,
          family_shared: true,
          course_period_id: sp.rows[0].id,
          sibling_refunds,
          sibling_ids: sibling_refunds.map((row) => row.id),
          batch_final_price: sibling_refunds.reduce((sum, row) => sum + row.final_price, 0),
        };
      }
    }
  }

  // 團報整團一起退（使用者 2026-10-14：團報沒有單一家退費，要退就整團一起退，之後再各自個別報名）。
  // 以「同團同期」（group_order_id＋period_number）全部有效訂單為單位，比照上方家庭共班整期退：
  //   - 已用堂數＝團報共用 period 有出席的堂（DISTINCT session，同堂多人不重複計）
  //   - 已付款的家庭各自按同一剩餘比例算退款（逐筆入庫，帳能對回各家發票）
  //   - 尚未付款（pending_payment）的家庭沒有款項可退，退費時一併改為取消
  // 多期團報每期各自一批訂單，這裡只退本期（與家庭共班「整班整期」一致）。
  // 只剩本筆一張有效訂單（其他家已退／已取消）時走下方原單筆公式，結果相同。
  if (enrollment.group_order_id && enrollment.status !== 'pending_payment') {
    const groupPeriodNumber = enrollment.period_number || 1;
    const members = await db.query(
      `SELECT id, status, parent_name, final_price::float8 AS final_price
         FROM admin_enrollments
        WHERE group_order_id = $1 AND COALESCE(period_number, 1) = $2
          AND status NOT IN ('cancelled','refunded')
        ORDER BY submitted_at, id`,
      [enrollment.group_order_id, groupPeriodNumber]
    );
    if (members.rowCount > 1) {
      const gp = await db.query(
        `SELECT cp.id, cp.total_sessions,
                (SELECT COUNT(DISTINCT cs.id)::int
                   FROM course_sessions cs
                   JOIN checkin_records cr ON cr.course_session_id = cs.id
                  WHERE cs.course_period_id = cp.id
                    AND cs.status::text NOT LIKE 'cancelled%'
                    AND cr.attendance_status = 'ATTENDED') AS used_sessions
           FROM course_periods cp
          WHERE cp.group_order_id = $1 AND COALESCE(cp.period_number, 1) = $2`,
        [enrollment.group_order_id, groupPeriodNumber]
      );
      if (gp.rowCount > 1) throw Object.assign(new Error('報名對應多筆課程權益，請先人工核對'), { status: 409, code: 'REFUND_PERIOD_AMBIGUOUS' });
      const total = gp.rows[0]?.total_sessions || enrollment.total_sessions || settings.sessions_per_period || 6;
      const used = gp.rows[0]?.used_sessions ?? enrollment.used_sessions ?? 0;
      const remainRatio = Math.max(0, (total - used) / total);
      const paid = members.rows.filter((row) => row.status !== 'pending_payment');
      const unpaid = members.rows.filter((row) => row.status === 'pending_payment');
      const amounts = calculateRefundAmounts(paid, remainRatio, default_fee_rate, feeRateOverride, feeAmountOverride);
      const parentNames = new Map(members.rows.map((row) => [row.id, row.parent_name || '']));
      const siblingRefunds = amounts.sibling_refunds.map((row) => ({ ...row, parent_name: parentNames.get(row.id) }));
      return {
        enrollment, total, used, remainRatio, fee_rate, default_fee_rate,
        ...amounts,
        group_shared: true,
        course_period_id: gp.rows[0]?.id || null,
        sibling_refunds: siblingRefunds,
        sibling_ids: siblingRefunds.map((row) => row.id),
        cancel_ids: unpaid.map((row) => row.id),
        cancel_members: unpaid.map((row) => ({ id: row.id, parent_name: row.parent_name || '' })),
        batch_final_price: siblingRefunds.reduce((sum, row) => sum + row.final_price, 0),
      };
    }
  }

  const realUsage = await db.query(
    `SELECT cp.total_sessions, COUNT(DISTINCT cs.id) FILTER (
        WHERE cs.status::text NOT LIKE 'cancelled%' AND cr.attendance_status = 'ATTENDED')::int AS used_sessions
       FROM course_periods cp
       LEFT JOIN course_sessions cs ON cs.course_period_id = cp.id
       LEFT JOIN checkin_records cr ON cr.course_session_id = cs.id
      WHERE cp.admin_enrollment_id = $1
         OR ($2::uuid IS NOT NULL AND cp.group_order_id = $2 AND COALESCE(cp.period_number,1) = $3)
      GROUP BY cp.id`, [id, enrollment.group_order_id || null, enrollment.period_number || 1]);
  if (realUsage.rowCount > 1) throw Object.assign(new Error('報名對應多筆課程權益，請先人工核對'), { status: 409, code: 'REFUND_PERIOD_AMBIGUOUS' });
  const total = realUsage.rows[0]?.total_sessions || enrollment.total_sessions || settings.sessions_per_period || 6;
  const used = realUsage.rows[0]?.used_sessions ?? enrollment.used_sessions ?? 0;
  const remainRatio = Math.max(0, (total - used) / total);
  const amounts = calculateRefundAmounts([enrollment], remainRatio, default_fee_rate, feeRateOverride, feeAmountOverride);
  // default_fee_rate 一併回傳：前端要能顯示「原定 10%」，也才能判斷這次有沒有被調過。
  return { enrollment, total, used, remainRatio, fee_rate, default_fee_rate, ...amounts };
}

// 退費試算與執行都開放 staff（櫃檯）。兩支必須一起開 —— 只開 refund 不開 preview 的話
// 櫃檯打得開頁面但看不到試算金額，等於功能沒開。
router.get('/:id/refund-preview', requireAdminAuth, requireResource('refund'), async (req, res) => {
  try {
    // 試算與執行共用同一個手續費驗證及金額計算。
    const preview = await computeRefundPreview(req.params.id, req.query.fee_rate, req.query.fee_amount);
    if (!preview) return res.status(404).json({ error: 'enrollment not found' });
    if (!isVenueInScope(req, preview.enrollment.venue_id)) {
      return res.status(403).json({ error: '此報名不在您的場館範圍內' });
    }
    res.json(preview);
  } catch (err) {
    if (err.status !== 400) console.error('[admin/enrollments/:id/refund-preview]', err);
    res.status([400, 409].includes(err.status) ? err.status : 500).json({ error: [400, 409].includes(err.status) ? err.message : 'preview failed', ...(err.status === 409 ? { code: err.code } : {}) });
  }
});

router.post('/:id/refund', requireAdminAuth, requireResource('refund'), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { id } = req.params;
    const body = req.body || {};

    // ── 申請原因：分類（必填、白名單）＋ 詳述（必填）──
    // Owner 2026-08-12 對齊 Ragic 表單。分類讓退費原因可彙總，詳述保留現場細節。
    // 舊呼叫端只送 reason 一個字串，仍然接受（否則部署期間新舊前端交錯會全部退不了）。
    const category = String(body.reason_category || '').trim();
    const detail = String(body.reason_detail || '').trim();
    const legacyReason = String(body.reason || '').trim();

    if (category) {
      if (!REFUND_REASON_CODES.includes(category)) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: '申請原因不在允許清單內' });
      }
      if (!detail) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: '詳述原因必填' });
      }
    } else if (!legacyReason) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: '請選擇申請原因並填寫詳述' });
    }

    // 寫進 audit log 的那一行：分類與詳述併成人看得懂的一句，
    // 之後要拆回來統計時 label 前綴是穩定的。
    const reason = category ? `${refundReasonLabel(category)}｜${detail}` : legacyReason;

    const by = req.adminUser?.name || req.adminUser?.username || 'unknown';

    // ── 手續費率覆寫 ──
    // 櫃檯可逐筆調整（Owner 決定：下拉預設值＋可自填）。這會直接改變退款金額，
    // 所以偏離全域設定時一定要在 audit log 留下痕跡與操作者。
    const refundPeriods = await lockRefundPeriods(client, id);
    const preview = await computeRefundPreview(id, body.fee_rate, body.fee_amount, client);
    // 手續費率被調過時，audit log 的 action 要看得出「原定多少、實際用多少」。
    // 只比對 preview 回來的兩個值，不信任前端送的數字。
    const pct = (r) => `${Math.round(Number(r) * 1000) / 10}%`;
    const feeNote = preview?.fee_mode === 'amount'
      ? `，固定手續費 ${preview.fee_amount} 元（整期一次，由 ${by} 調整）`
      : preview && preview.fee_rate !== preview.default_fee_rate
      ? `，手續費率 ${pct(preview.default_fee_rate)} → ${pct(preview.fee_rate)}（由 ${by} 調整）`
      : '';
    if (!preview) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'enrollment not found' });
    }
    if (!isVenueInScope(req, preview.enrollment.venue_id)) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: '此報名不在您的場館範圍內' });
    }
    if (['refunded', 'cancelled'].includes(preview.enrollment.status)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `狀態 ${preview.enrollment.status} 的報名不可退費` });
    }

    if (body.expected_refund_amount !== undefined && body.expected_refund_amount !== preview.refund_amount) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: '退款金額已變動，請重新試算後確認' });
    }
    if (preview.family_shared) {
      // U12 家庭共班：退費一律「整班整期」——本期全部兄弟訂單同交易一起退，
      // 共用 period 轉 refunded、未來未上課的課堂取消並釋出教練時段。
      // 不支援退單一小孩（營運規則：不會有單一小孩中途退出）。
      // FOR UPDATE 鎖住全批兄弟訂單：並發重複退費會 block 到前一筆 COMMIT，
      // 重讀後已退的列被剔除，不會二次入帳。
      const locked = await client.query(
        `SELECT id, status FROM admin_enrollments WHERE id = ANY($1::text[]) FOR UPDATE`,
        [preview.sibling_ids]
      );
      const refundable = new Set(
        locked.rows
          .filter((row) => !['refunded', 'cancelled'].includes(row.status))
          .map((row) => row.id)
      );
      if (!refundable.size) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: '本期兄弟訂單皆已退費/取消，無可退項目' });
      }
      if (refundable.size !== preview.sibling_ids.length) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: '本期訂單已變動，請重新試算後確認' });
      }
      const applied = preview.sibling_refunds.filter((row) => refundable.has(row.id));
      const appliedTotal = applied.reduce((sum, row) => sum + row.refund_amount, 0);
      for (const sib of applied) {
        await client.query(
          `UPDATE admin_enrollments SET status = 'refunded', refund_amount = $2, used_sessions = $3, refunded_at = NOW(), updated_at = NOW() WHERE id = $1`,
          [sib.id, sib.refund_amount, preview.used]
        );
        await promotions.revertUsage({ adminEnrollmentId: sib.id }, client);
        await client.query(
          `INSERT INTO admin_enrollment_audit_logs (enrollment_id, action, by_user, reason, refund_amount)
           VALUES ($1, $2, $3, $4, $5)`,
          [sib.id,
           `退課（家庭共班整期退費，理由：${reason}，本筆退款 NT$ ${sib.refund_amount.toLocaleString()}，整期合計 NT$ ${appliedTotal.toLocaleString()}${feeNote}）`,
           by, reason, sib.refund_amount]
        );
      }
      await revokeRefundedPeriods(client, refundPeriods);
      await client.query('COMMIT');

      const updated = await readEnrollment(id);
      return res.json({
        ...updated,
        refund_amount: appliedTotal,
        family_shared: true,
        refunded_enrollment_ids: applied.map((row) => row.id),
        sibling_refunds: applied,
      });
    }

    if (preview.group_shared) {
      // 團報整團一起退（使用者 2026-10-14）：同團同期全部有效訂單同一交易處理——
      // 已付款→退費（各自金額）、未付款→取消。FOR UPDATE 鎖住整批，並發重複退費會等前一筆
      // COMMIT；試算後名單有任何變動（有人已退／已取消／新加入／付款狀態改變）一律 409 請櫃檯重算。
      const groupPeriodNumber = preview.enrollment.period_number || 1;
      const expectedIds = [...preview.sibling_ids, ...preview.cancel_ids];
      const locked = await client.query(
        `SELECT id, status, checkout_id FROM admin_enrollments WHERE id = ANY($1::text[]) FOR UPDATE`,
        [expectedIds]
      );
      const current = await client.query(
        `SELECT id FROM admin_enrollments
          WHERE group_order_id = $1 AND COALESCE(period_number, 1) = $2
            AND status NOT IN ('cancelled','refunded')`,
        [preview.enrollment.group_order_id, groupPeriodNumber]
      );
      const lockedById = new Map(locked.rows.map((row) => [row.id, row]));
      const unchanged = locked.rowCount === expectedIds.length
        && current.rowCount === expectedIds.length
        && preview.sibling_ids.every((sid) => {
          const row = lockedById.get(sid);
          return row && !['refunded', 'cancelled', 'pending_payment'].includes(row.status);
        })
        && preview.cancel_ids.every((cid) => lockedById.get(cid)?.status === 'pending_payment');
      if (!unchanged) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: '本團訂單已變動，請重新試算後確認' });
      }
      const groupTotal = preview.sibling_refunds.reduce((sum, row) => sum + row.refund_amount, 0);
      for (const sib of preview.sibling_refunds) {
        await client.query(
          `UPDATE admin_enrollments SET status = 'refunded', refund_amount = $2, used_sessions = $3, refunded_at = NOW(), updated_at = NOW() WHERE id = $1`,
          [sib.id, sib.refund_amount, preview.used]
        );
        await promotions.revertUsage({ adminEnrollmentId: sib.id }, client);
        await client.query(
          `INSERT INTO admin_enrollment_audit_logs (enrollment_id, action, by_user, reason, refund_amount)
           VALUES ($1, $2, $3, $4, $5)`,
          [sib.id,
           `退課（團報整團退費，理由：${reason}，本筆退款 NT$ ${sib.refund_amount.toLocaleString()}，全團合計 NT$ ${groupTotal.toLocaleString()}${feeNote}）`,
           by, reason, sib.refund_amount]
        );
      }
      for (const cid of preview.cancel_ids) {
        await client.query(`UPDATE admin_enrollments SET status = 'cancelled', updated_at = NOW() WHERE id = $1`, [cid]);
        // 與 POST /:id/cancel 相同：付款單底下已無有效訂單時，付款單一併轉取消。
        const checkoutId = lockedById.get(cid)?.checkout_id;
        if (checkoutId) {
          await client.query(
            `UPDATE checkout_sessions cs
                SET payment_status = CASE
                      WHEN NOT EXISTS (
                        SELECT 1 FROM admin_enrollments ae
                         WHERE ae.checkout_id = cs.checkout_id AND ae.id <> $2 AND ae.status <> 'cancelled'
                      ) THEN 'cancelled' ELSE cs.payment_status END,
                    current_route_state = CASE
                      WHEN NOT EXISTS (
                        SELECT 1 FROM admin_enrollments ae
                         WHERE ae.checkout_id = cs.checkout_id AND ae.id <> $2 AND ae.status <> 'cancelled'
                      ) THEN 'cancelled' ELSE cs.current_route_state END,
                    updated_at = NOW()
              WHERE cs.checkout_id = $1`,
            [checkoutId, cid]
          );
        }
        await client.query(
          `INSERT INTO admin_enrollment_audit_logs (enrollment_id, action, by_user, reason)
           VALUES ($1, $2, $3, $4)`,
          [cid, `取消報名（團報整團退費時尚未付款，理由：${reason}）`, by, reason]
        );
      }
      await revokeRefundedPeriods(client, refundPeriods);
      await client.query('COMMIT');

      const updated = await readEnrollment(id);
      return res.json({
        ...updated,
        refund_amount: groupTotal,
        group_shared: true,
        refunded_enrollment_ids: preview.sibling_ids,
        cancelled_enrollment_ids: preview.cancel_ids,
        sibling_refunds: preview.sibling_refunds,
      });
    }

    const refunded = await client.query(
      `UPDATE admin_enrollments SET status = 'refunded', refund_amount = $2, used_sessions = $3, refunded_at = NOW(), updated_at = NOW() WHERE id = $1 AND status NOT IN ('refunded','cancelled') RETURNING id`,
      [id, preview.refund_amount, preview.used]
    );
    if (!refunded.rowCount) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: '訂單已退費或取消，請重新整理' });
    }
    // 退費即釋放此報名占用的優惠用量（同交易內，以 admin_enrollment_id 冪等；無 usage 則 no-op）。
    await revokeRefundedPeriods(client, refundPeriods);
    await promotions.revertUsage({ adminEnrollmentId: id }, client);
    await client.query(
      `INSERT INTO admin_enrollment_audit_logs (enrollment_id, action, by_user, reason, refund_amount)
       VALUES ($1, $2, $3, $4, $5)`,
      [id, `退課（理由：${reason}，退款 NT$ ${preview.refund_amount.toLocaleString()}${feeNote}）`, by, reason, preview.refund_amount]
    );
    await client.query('COMMIT');

    const updated = await readEnrollment(id);
    res.json({ ...updated, refund_amount: preview.refund_amount });
  } catch (err) {
    await client.query('ROLLBACK');
    if (err.status !== 400) console.error('[admin/enrollments/:id/refund]', err);
    res.status([400, 409].includes(err.status) ? err.status : 500).json({ error: [400, 409].includes(err.status) ? err.message : 'refund failed', ...(err.status === 409 ? { code: err.code } : {}) });
  } finally {
    client.release();
  }
});

/**
 * POST /api/admin/enrollments/:id/cancel  — F-M02 待對帳清單的「取消」操作
 * 僅能取消仍在待對帳（pending_payment）狀態的報名；已對帳/已退費/已取消不可重複取消。
 */
router.post('/:id/cancel', requireAdminAuth, requireResource('reconcile'), async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const { id } = req.params;
    const reason = (req.body && req.body.reason || '').trim();
    const by = (req.body && req.body.by) || req.adminUser?.name || req.adminUser?.username || 'unknown';

    const cur = await client.query(`SELECT * FROM admin_enrollments WHERE id = $1 FOR UPDATE`, [id]);
    if (!cur.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'enrollment not found' });
    }
    if (!isVenueInScope(req, cur.rows[0].venue_id)) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: '此報名不在您的場館範圍內' });
    }
    if (cur.rows[0].status !== 'pending_payment') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `狀態 ${cur.rows[0].status} 的報名不可取消` });
    }

    await client.query(
      `UPDATE admin_enrollments SET status = 'cancelled', updated_at = NOW() WHERE id = $1`,
      [id]
    );
    if (cur.rows[0].checkout_id) {
      await client.query(
        `UPDATE checkout_sessions cs
            SET payment_status = CASE
                  WHEN NOT EXISTS (
                    SELECT 1 FROM admin_enrollments ae
                     WHERE ae.checkout_id = cs.checkout_id
                       AND ae.id <> $2
                       AND ae.status <> 'cancelled'
                  ) THEN 'cancelled'
                  ELSE cs.payment_status
                END,
                current_route_state = CASE
                  WHEN NOT EXISTS (
                    SELECT 1 FROM admin_enrollments ae
                     WHERE ae.checkout_id = cs.checkout_id
                       AND ae.id <> $2
                       AND ae.status <> 'cancelled'
                  ) THEN 'cancelled'
                  ELSE cs.current_route_state
                END,
                updated_at = NOW()
          WHERE cs.checkout_id = $1`,
        [cur.rows[0].checkout_id, id]
      );
    }
    await client.query(
      `INSERT INTO admin_enrollment_audit_logs (enrollment_id, action, by_user, reason)
       VALUES ($1, $2, $3, $4)`,
      [id, reason ? `取消報名（原因：${reason}）` : '取消報名', by, reason || null]
    );
    await client.query('COMMIT');

    res.json(await readEnrollment(id));
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('[admin/enrollments/:id/cancel]', err);
    res.status(500).json({ error: 'cancel failed' });
  } finally {
    client.release();
  }
});

// ── POST /:id/return-for-fix 退回補件（U14）──────────────────
// 與 /cancel 的差別：
//   cancel         → cancelled（終態，家長無法續作）— 行為完全不變
//   return-for-fix → pending_payment（可續作）— 家長回去補付款資料後繼續完成
// 兩種入口都支援：
//   ① 單還在 pending_payment、但付款資料有問題 → 清空供重填
//   ② 單已被 cancelled → 復活回 pending_payment（使用者訴求的「不要直接刪掉」）
// 清空付款欄位是必要的：courses.js 的 payment-proof 對「末 5 碼＋證明皆已送出」
// 是鎖死的（PAYMENT_LOCKED），不清空家長改不了。
// 付款資料屬 checkout 層級（見 courses.js payment-proof 的 updateEnrollmentWhere），
// 故有 checkout_id 時一併把該 checkout 的付款欄位與狀態退回。
router.post('/:id/return-for-fix', requireAdminAuth, requireResource('reconcile'), async (req, res) => {
  const reason = (req.body && typeof req.body.reason === 'string') ? req.body.reason.trim() : '';
  if (!reason) return res.status(400).json({ error: '請填寫退回原因', code: 'REASON_REQUIRED' });
  const by = req.adminUser?.name || req.adminUser?.username || 'unknown';

  const client = await pool.connect();
  let notify = null;
  try {
    await client.query('BEGIN');
    const cur = await client.query(`SELECT * FROM admin_enrollments WHERE id = $1 FOR UPDATE`, [req.params.id]);
    if (!cur.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'enrollment not found' });
    }
    const row = cur.rows[0];
    if (!isVenueInScope(req, row.venue_id)) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: '此報名不在您的場館範圍內' });
    }
    // 退回補件會一併清掉付款單的付款資料：同一付款單的子訂單要全部在範圍內。
    if (row.checkout_id && !(await checkoutInScope(client, req, row.checkout_id))) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: '此付款單含有您無權退回補件的場館' });
    }
    // 已對帳成立（confirmed）或已退費的單不可退回補件——那要走退費流程，不是補件。
    if (!['pending_payment', 'cancelled'].includes(row.status)) {
      await client.query('ROLLBACK');
      return res.status(400).json({
        error: `狀態 ${row.status} 的報名不可退回補件`, code: 'NOT_RETURNABLE',
      });
    }

    await client.query(
      `UPDATE admin_enrollments
          SET status = 'pending_payment',
              cancel_reason = $2, returned_at = NOW(), returned_by = $3,
              payment_proof_url = NULL, transfer_last_5 = NULL,
              updated_at = NOW()
        WHERE id = $1`,
      [row.id, reason, by]
    );
    if (row.checkout_id) {
      await client.query(
        `UPDATE checkout_sessions
            SET payment_status = 'pending_payment',
                current_route_state = 'pending_payment',
                payment_proof_url = NULL, transfer_last_5 = NULL,
                updated_at = NOW()
          WHERE checkout_id = $1`,
        [row.checkout_id]
      );
    }
    await client.query(
      `INSERT INTO admin_enrollment_audit_logs (enrollment_id, action, by_user, reason)
       VALUES ($1, $2, $3, $4)`,
      [row.id, `退回補件（原狀態 ${row.status} → pending_payment，付款資料已清空供重填）`, by, reason]
    );

    const p = await client.query(
      `SELECT id FROM parents WHERE phone = $1 AND line_uid IS NOT NULL LIMIT 1`,
      [row.parent_phone]
    );
    // 發給全家（家庭帳號，規格 §6：成員也能補傳付款證明）；開關沒開＝原本的家長
    const recipients = p.rowCount
      ? await require('../../services/familyScope').familyRecipients([p.rows[0].id], client)
      : [];
    notify = { uids: recipients.map((x) => x.line_uid).filter(Boolean), venueId: row.venue_id, enrollmentId: row.id };

    await client.query('COMMIT');
    res.json(await readEnrollment(row.id));
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error('[admin/enrollments/:id/return-for-fix]', { code: err?.code || 'UNEXPECTED' });
    return res.status(500).json({ error: '退回補件失敗' });
  } finally {
    client.release();
  }

  // best-effort 通知家長（交易外；失敗只記 log，不影響已落地的退回結果）
  // line 沿用本檔既有的 lazy require 慣例（見 reconcile 內），不動模組載入順序。
  if (notify && notify.uids && notify.uids.length) {
    const line = require('../../services/line');
    const liffUrl = `${process.env.LIFF_URL_PARENT || process.env.LIFF_URL || 'https://liff.line.me/-'}/enroll-status/${notify.enrollmentId}`;
    for (const uid of notify.uids) {
      line.pushMessage(uid, line.templates.returnedForFix({
        title: '您的報名已退回補件',
        reason,
        hint: '原本的轉帳末 5 碼與匯款證明已清空，請重新填寫並上傳。',
        liffUrl,
      }), notify.venueId).catch((e) => console.warn('[enrollment return-for-fix push]', e.message));
    }
  }
});

router._lineProfileInternals = { readEnrollment };

module.exports = router;
