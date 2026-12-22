/**
 * 團購（group buy）— 家長端 API（U6）
 * 掛載於 /api/group-orders，全部需要 parent JWT。
 *
 * 流程：
 *   POST   /                       團主發起團購（status='forming'，回 join_token）
 *   GET    /mine                   我參與的團購清單（團主或成員）
 *   GET    /:id                    團購詳情（限本團成員；他家庭資料後端遮罩）
 *   GET    /by-token/:token        以邀請碼預覽要加入的團購（他家庭資料遮罩）
 *   POST   /by-token/:token/join   以邀請碼加入（帶自己學生 + 匯款證明）
 *   POST   /:id/submit             團主送審（人數需落在 [min,max]）
 *   POST   /:id/cancel             團主取消
 *
 * 不更動既有 /api/enrollments 一般報名路徑；團購是平行的新流程，
 * 待櫃檯核准後（admin/groupOrders.js）才會為每位成員產生 admin_enrollments。
 */
const express = require('express');
const crypto = require('crypto');
const { pool } = require('../models/db');
const { writeStudentAudit, parentActor: studentAuditParentActor } = require('../services/studentAudit');
const { parseProofInput } = require('../services/paymentProof');
const {
  parseInvoiceIdentityInput,
  resolveInvoiceIdentity,
} = require('../services/invoiceIdentity');
const familyScope = require('../services/familyScope');
const { requireParent, optionalParent } = require('../middlewares/parentAuth');
const { maskName, maskNames } = require('../utils/piiMask');
const { normalizeStudentIdNumber, isValidStudentIdNumber, STUDENT_ID_FORMAT_ERROR } = require('../../client/shared/studentIdNumber.cjs');
const { studentIdNumberSql } = require('../utils/studentIdNumberSql');
const ragicWriteback = require('../services/ragicWriteback');
const line = require('../services/line');
const promotions = require('../services/promotions');
const { logGroupOrderAudit } = require('../services/groupOrderAudit');
const { resolveUnitPrice, resolveCurrentUnitPrice, coursePeriodTerms, coursePeriodCount } = require('../services/coursePricing');
const routing = require('../services/lineRouting');
const {
  evaluateSubmitReadiness, isFullHouse, markSubmitted, notifyGroupSubmitted, requiredGroupSize,
} = require('../services/groupOrderSubmit');
const { getCourseConfig, CourseConfigError } = require('../services/courseConfig');
const { VENUE_OUT_OF_ZONE, isVenueOpenToParent } = require('../services/parentVenueZone');
const { rateLimitEnabled } = require('../middlewares/rateLimit');
const { checkPolicyAck } = require('../services/policyHandshake');

// 家長端操作者標記：token 只含 id/phone，櫃檯亦以手機辨識家長。
const parentActor = (req) => `家長 ${req.parent?.phone || req.parent?.id || 'unknown'}`;

const router = express.Router();

// 台灣手機格式（與 auth.js 一致）
const TW_PHONE_RE = /^09\d{8}$/;

// 草稿暫存陣列的防呆絕對上限（避免存進過大內容）；非業務上限，放寬到 20 以容納較大的團報設定。
const DRAFT_MAX_STUDENTS = 20;
// 團報人數＝組別（使用者 2026-10-14：一對三＝3 人、一對六＝6 人，不要 min／max）。
// 發起時仍把 min／max_students 落地（欄位 NOT NULL、舊畫面與報表會讀），兩者都存組別人數；
// 判斷一律走 services/groupOrderSubmit.requiredGroupSize，舊團存的 2–3 不再放寬。
// 優惠規則錯誤（services/promotions.recordUsage 丟出的 code 一律以 COUPON_ 開頭）：
// 名額已滿、券失效等「業務上不給折扣」的情況。只有這類錯誤可以降級為原價繼續；
// 其他錯誤代表系統壞了，不能偽裝成「沒折扣但成功」。
function isPromotionRuleError(err) {
  return String(err?.code || '').startsWith('COUPON_');
}

function fixedGroupBounds(courseType) {
  const size = requiredGroupSize({ course_type: courseType });
  return { min_students: size, max_students: size };
}
// 對外回傳的人數一律＝組別，舊團也一樣，畫面不再出現「需 2–3 人」。
function groupSizeFields(order) {
  const size = requiredGroupSize(order);
  return { min_students: size, max_students: size };
}
// U9：複數期數——一張團報訂單可一次購買 1–6 期（名單鎖定不變）。
const PERIOD_COUNT_MIN = 1;
const PERIOD_COUNT_MAX = 6;

// 將任意輸入正規化為合法期數（落在 [MIN,MAX]，非整數退回 1）。
function normalizePeriodCount(v) {
  if (typeof v === 'boolean') return null;
  const n = v == null || v === '' ? 1 : Number(v);
  return Number.isSafeInteger(n) ? n : null; // actual zone limits are checked with the configuration
}

// 同一筆 upload 在網路 retry / 雙擊時，第二個請求在 row lock 之後會看到第一個
// 請求的結果；只要每個已送欄位都相同，就回成功而不再寫入或報 PAYMENT_LOCKED。
function isSamePaymentPayload(member, { value: proof, last5, invoiceIdentity, clear = false, supplied = false }) {
  const hasInput = Boolean(supplied || last5 || invoiceIdentity.supplied);
  if (!hasInput) return false;
  return (clear ? member.payment_proof_url == null : (!proof || member.payment_proof_url === proof))
    && (!last5 || member.transfer_last_5 === last5)
    && (!invoiceIdentity.supplied || (
      (member.carrier || null) === invoiceIdentity.carrier
      && (member.tax_id || null) === invoiceIdentity.taxId
    ));
}

function genJoinToken() {
  return crypto.randomBytes(16).toString('hex'); // 32 hex chars
}

// per-IP in-memory rate limit（與 coachAuth / auth.js 同模式；單機 MVP，正式部署改 Redis）。
// 用於公開（免登入）端點，抑制以分享出去的 join token 暴搜電話號碼。
const RL_WINDOW_MS = 5 * 60 * 1000;
function makeRateLimiter(max, label) {
  const buckets = new Map(); // ip → { count, windowStart }
  return function rateLimit(req, res, next) {
    const ip = (req.headers['x-forwarded-for']?.split(',')[0] || req.ip || 'unknown').trim();
    const now = Date.now();
    const rec = buckets.get(ip);
    if (!rec || now - rec.windowStart > RL_WINDOW_MS) {
      if (buckets.size > 5000) {
        for (const [k, v] of buckets) if (now - v.windowStart > RL_WINDOW_MS) buckets.delete(k);
      }
      buckets.set(ip, { count: 1, windowStart: now });
      return next();
    }
    rec.count += 1;
    if (rateLimitEnabled() && rec.count > max) {
      console.warn(`[group-orders] rate-limited ${label}: ip=${ip} attempts=${rec.count}`);
      return res.status(429).json({ error: '查詢次數過多，請 5 分鐘後再試', code: 'RATE_LIMITED' });
    }
    next();
  };
}
// lookup-phone 是枚舉風險面 → 較緊（15 / 5min，足夠正常確認流程）；by-token 預覽較鬆（頁面載入/刷新）。
const lookupRateLimit = makeRateLimiter(15, 'lookup-phone');
const previewRateLimit = makeRateLimiter(60, 'by-token-preview');

// 整理前端送來的「新學員」（需建檔者）：name 必填，其餘選填
function cleanNewStudents(arr) {
  if (!Array.isArray(arr)) return [];
  return arr
    .map((s) => ({
      name: String(s?.name || '').trim(),
      id_number: normalizeStudentIdNumber(s?.id_number) || null,
      birth_date: s?.birth_date ? String(s.birth_date).trim() : null,
      gender: s?.gender ? String(s.gender).trim() : null,
      blood_type: s?.blood_type ? String(s.blood_type).trim() : null,
    }))
    .filter((s) => s.name);
}

/**
 * 在交易內把「加入者本次選的學員」解析成綁定後的 { ids, names, createdForRagic }：
 *  - studentIds：限定為 req.parent 名下（家庭帳號開啟時＝同家庭）既有學員（驗證擁有權，避免綁別人的小孩）
 *  - newStudents：在本地 students 建檔（綁到 parentId＝操作者，決策 7），收集新 id/name；
 *    去重範圍是整個家庭：家人名下已有同一個孩子就沿用，不再多建一份；
 *    回傳 createdForRagic（含本地 id）供交易提交後 best-effort 即時回寫 Ragic Z01/Z02。
 * 任一學員姓名都會進 names（供顯示），ids 收集既有 + 新建。
 */
async function resolveBoundStudents(client, parentId, studentIds, newStudents, familyIds = [parentId]) {
  const scopeIds = [...new Set([parentId, ...(familyIds || [])].filter(Boolean).map(String))];
  const ids = [];
  const names = [];
  const createdForRagic = [];

  const wantIds = Array.isArray(studentIds)
    ? [...new Set(studentIds.map((x) => String(x || '').trim()).filter(Boolean))]
    : [];
  if (wantIds.length) {
    const r = await client.query(
      `SELECT id, name FROM students
        WHERE parent_id::text = ANY($1::text[]) AND id = ANY($2::uuid[]) AND COALESCE(is_active, TRUE) = TRUE`,
      [scopeIds, wantIds]
    );
    if (r.rowCount !== wantIds.length) {
      const err = new Error('所選學員不存在或不屬於您');
      err.code = 'STUDENT_NOT_OWNED';
      throw err;
    }
    for (const row of r.rows) { ids.push(row.id); names.push(row.name); }
  }

  for (const s of newStudents || []) {
    // 同家庭（沒有家庭＝同 parent）以 id_number 或 name+birth 去重，避免重複建檔
    let matched = null;
    if (s.id_number) {
      const m = await client.query(
        `SELECT id, name, to_char(birth_date, 'YYYY-MM-DD') AS birth_date, parent_id FROM students
          WHERE parent_id::text = ANY($1::text[]) AND ${studentIdNumberSql('id_number')} = $2 AND COALESCE(is_active, TRUE) = TRUE`,
        [scopeIds, s.id_number]
      );
      const valid = isValidStudentIdNumber(s.id_number);
      if (valid && m.rows.length === 1) {
        matched = m.rows[0];
      } else if (m.rows.length) {
        const confirmed = m.rows.filter((row) => s.birth_date && row.birth_date === s.birth_date
          && String(row.name || '').trim() === s.name);
        const first = confirmed[0];
        if (!first || (confirmed.length > 1 && (!valid || confirmed.some((row) => row.name !== first.name)))) {
          throw Object.assign(new Error('無法確認是哪一筆學員資料，請核對姓名及生日，或聯絡櫃台協助。'),
            { code: 'STUDENT_IDENTITY_AMBIGUOUS' });
        }
        // 等同家庭副本優先沿用自己的資料，其次用固定主鍵順序。
        const ownCopies = confirmed.filter((row) => String(row.parent_id) === String(parentId));
        matched = (ownCopies.length ? ownCopies : confirmed).reduce((earliest, row) => row.id < earliest.id ? row : earliest);
      }
      if (!matched && !valid) {
        throw Object.assign(new Error(STUDENT_ID_FORMAT_ERROR), { code: 'STUDENT_ID_NUMBER_INVALID' });
      }
    }
    if (!matched) {
      const m = await client.query(
        `SELECT id, name FROM students
          WHERE parent_id::text = ANY($1::text[]) AND name = $2
            AND ($3::date IS NULL OR birth_date = $3::date)
            AND COALESCE(is_active, TRUE) = TRUE
          LIMIT 1`,
        [scopeIds, s.name, s.birth_date || null]
      );
      matched = m.rows[0] || null;
    }
    if (matched) {
      if (!ids.includes(matched.id)) { ids.push(matched.id); names.push(matched.name); }
      continue;
    }
    const ins = await client.query(
      `INSERT INTO students (parent_id, name, birth_date, gender, id_number, blood_type)
       VALUES ($1, $2, $3::date, NULLIF($4,''), NULLIF($5,''), NULLIF($6,''))
       RETURNING id, name`,
      [parentId, s.name, s.birth_date || null, s.gender || '', s.id_number || '', s.blood_type || '']
    );
    await writeStudentAudit(client, ins.rows[0].id, 'create', studentAuditParentActor(parentId, 'group-order-student-create'));
    ids.push(ins.rows[0].id);
    names.push(ins.rows[0].name);
    createdForRagic.push({ ...s, id: ins.rows[0].id }); // 新列 last_synced_at 預設 NULL（待同步）
  }

  return { ids, names, createdForRagic };
}

/**
 * best-effort 把新建學員即時回寫 Ragic Z01/Z02（services/ragicWriteback）。
 * 失敗只記 log、不拋錯（本地已建檔，加入動作不該因 Ragic 卡住）；
 * 新列 last_synced_at 預設 NULL，回寫失敗由每日備份排程重試。
 * （舊版只 best-effort 附加 Z01 子表格、且家長沒 ragic_record_id 就整批略過，
 *   Z02 從未落地 → 改走與家長端編輯相同的 Z01+Z02 嚴格路徑。）
 */
async function syncNewStudentsToRagic(parentId, createdForRagic) {
  if (!createdForRagic || !createdForRagic.length) return;
  ragicWriteback.scheduleWriteback({
    studentIds: createdForRagic.map((s) => s.id),
    reason: 'group-order-join',
  });
}

// 將一筆 member row 整形為對外格式；isSelf=false 時遮罩姓名。
// perStudent：單期單生價（base_price × coach 倍率），用來算每家應繳金額。
function shapeMember(m, isSelf, perStudent, periodCount) {
  const studentCount = (m.student_names || []).length;
  return {
    id: m.id,
    parent_id: isSelf ? m.parent_id : null,
    is_leader: m.is_leader,
    is_self: isSelf,
    parent_name: isSelf ? m.parent_name : maskName(m.parent_name),
    student_names: isSelf ? (m.student_names || []) : maskNames(m.student_names || []),
    student_count: studentCount,
    // U10：每家應繳金額 = 單生價 × 該家學生數 × 期數
    // U14：有促銷的新團在「加入當下」就把金額落地到 member 列（final_amount），
    //      之後一律以落地值為準，任何後續變動都不會改到已轉帳家庭的金額。
    //      既有團的 final_amount 為 NULL → COALESCE 退回原本的動態計算，行為完全不變。
    amount_due: m.final_amount != null ? Number(m.final_amount) : perStudent * studentCount * periodCount,
    original_amount: m.original_amount != null ? Number(m.original_amount) : perStudent * studentCount * periodCount,
    discount_amount: Number(m.discount_amount) || 0,
    transfer_last_5: isSelf ? (m.transfer_last_5 || '') : '',
    carrier: isSelf ? (m.carrier || '') : '',
    tax_id: isSelf ? (m.tax_id || '') : '',
    has_payment_proof: !!m.payment_proof_url,
    // 送審守門用：末 5 碼 + 匯款證明「皆備」才算付款資料完成。
    // 只回布林，不外露他家的實際末 5 碼／證明網址（transfer_last_5 仍僅 isSelf 可見）。
    has_payment_info: !!(m.payment_proof_url && String(m.transfer_last_5 || '').trim()),
    proof_uploaded_at: m.proof_uploaded_at || null,
    payment_confirmed: !!m.payment_confirmed,
    status: m.status,
    joined_at: m.joined_at,
  };
}

// 讀單一團購 + 成員（join parents 取姓名）；附 base_price + coach 倍率、場館匯款資料供金額/付款顯示。
// 匯款帳戶以 admin_venues（F-A03 場館設定，各館各自維護）為準；該館尚未設定時才退回 venues 表
// 既有值（現行「統一帳號」），避免顯示空白（Task: 匯款帳戶對應館別）。
// 回 { order, members(raw) } 或 null
async function loadOrderWithMembers(client, orderId) {
  const o = await client.query(
    `SELECT go.*, ctc.base_price, ctc.tier_prices, COALESCE(co.pricing_multiplier, 1) AS multiplier,
            co.name AS coach_name,
            v.name AS venue_name,
            COALESCE(NULLIF(av.account_holder, ''), v.account_holder) AS account_holder,
            COALESCE(NULLIF(av.account_number, ''), v.account_number) AS account_number,
            COALESCE(NULLIF(av.bank_institution_name, ''), v.bank_institution_name) AS bank_institution_name,
            COALESCE(NULLIF(av.bank_branch_name, ''), v.bank_branch_name) AS bank_branch_name
       FROM group_orders go
       LEFT JOIN course_type_configs ctc
              ON ctc.course_type = go.course_type
             AND ctc.pricing_zone_id = (SELECT pricing_zone_id FROM venues WHERE id = go.venue_id)
       LEFT JOIN coaches co ON co.id = go.coach_id
       LEFT JOIN venues v ON v.id = go.venue_id
       LEFT JOIN admin_venues av ON av.id = go.venue_id
      WHERE go.id = $1`,
    [orderId]
  );
  if (!o.rowCount) return null;
  const ms = await client.query(
    `SELECT m.*, p.name AS parent_name
       FROM group_order_members m
       JOIN parents p ON p.id = m.parent_id
      WHERE m.group_order_id = $1
      ORDER BY m.is_leader DESC, m.joined_at ASC`,
    [orderId]
  );
  return { order: o.rows[0], members: ms.rows };
}

// 單期單生價（四捨五入），供每家金額計算。新團一律使用建立時已解析並保存的
// purchased_unit_price；只有升級前的舊團沒有快照時，才維持原本的動態顯示/核准行為。
function perStudentPrice(order) {
  if (order.purchased_unit_price !== null && order.purchased_unit_price !== undefined) {
    const snapshot = Number(order.purchased_unit_price);
    if (Number.isFinite(snapshot) && snapshot >= 0) return snapshot;
    const err = new Error('團購購買價快照無效，請洽櫃檯核對');
    err.code = 'GROUP_PRICING_SNAPSHOT_INVALID';
    throw err;
  }
  return resolveUnitPrice(order.base_price, order.multiplier, order.tier_prices);
}

/**
 * U14：依團購鎖定的促銷快照，算出「單一家庭」的原價／折抵／應付。
 *
 * 為什麼是每家獨立算，而不是「折總額再按人數攤分」：
 *   攤分的分母（全團學生數）會隨新成員加入而變動 → 已經照畫面金額轉完帳的家庭金額會被改掉。
 *   各家的 amount_due 本來就互相獨立（單價不隨團的人數變動），折扣照樣獨立即可保證
 *   「看到的金額 = 轉帳的金額 = 核准的金額」。
 *
 * 折抵一律走 promotions 的 computeDiscount（已 export 於 _internal，註明供重用），
 * 避免這裡自己重寫一套百分比／定額規則而與報名路徑產生分歧。
 */
function computeMemberAmount(order, studentCount) {
  const perStudent = perStudentPrice(order);
  const periodCount = order.period_count || 1;
  const original = perStudent * (Number(studentCount) || 0) * periodCount;
  const snap = order.promotion_snapshot || null;
  if (!order.promotion_id || !snap || !snap.type) {
    return { original, discount: 0, final: original };
  }
  const discount = Math.min(original, Math.max(0, promotions._internal.computeDiscount(snap, original)));
  return { original, discount, final: original - discount };
}

function totalStudents(members) {
  return members.reduce((n, m) => n + ((m.student_names || []).length), 0);
}

// 對外整形整張團購單（含成員，依 viewerParentId 決定遮罩）
// familyParentIds：家庭帳號時的全家家長 id；家人那一戶跟自己一樣不遮罩（規格 §5，全家看得到彼此的訂單）
function shapeOrder(order, members, viewerParentId, extra = {}, familyParentIds = null) {
  const mine = (pid) => pid === viewerParentId || (Array.isArray(familyParentIds) && familyParentIds.includes(pid));
  const total = totalStudents(members);
  const periodCount = order.period_count || 1;
  const perStudent = perStudentPrice(order);
  return {
    id: order.id,
    status: order.status,
    venue_id: order.venue_id,
    venue: {
      id: order.venue_id,
      name: order.venue_name || order.venue_id,
      account_holder: order.account_holder || '',
      account_number: order.account_number || '',
      bank_institution_name: order.bank_institution_name || '',
      bank_branch_name: order.bank_branch_name || '',
    },
    course_type: order.course_type,
    coach_id: order.coach_id,
    coach_name: order.coach_name || '',
    period_count: periodCount,
    ...groupSizeFields(order),
    note: order.note || null,
    total_students: total,
    member_count: members.length,
    per_student_price: perStudent,
    is_leader: order.leader_parent_id === viewerParentId,
    roster_approved: !!order.roster_approved,
    reject_reason: order.reject_reason || null,
    submitted_at: order.submitted_at,
    created_at: order.created_at,
    members: members.map((m) => shapeMember(m, mine(m.parent_id), perStudent, periodCount)),
    ...extra,
  };
}

// ═══════════════════════════════════════════════════════════
// 公開（免登入）路由：分享出去的加入連結，點開先唯讀看狀態 + 電話查詢
// optionalParent：有帶 parent JWT 就解析（用來判斷 already_member / is_self），沒有也放行
// ═══════════════════════════════════════════════════════════

// ── GET /by-token/:token 預覽要加入的團購（唯讀，他家庭資料遮罩） ──
router.get('/by-token/:token', previewRateLimit, optionalParent, async (req, res) => {
  try {
    const o = await pool.query(`SELECT * FROM group_orders WHERE join_token = $1`, [req.params.token]);
    if (!o.rowCount) return res.status(404).json({ error: '邀請碼無效' });
    const loaded = await loadOrderWithMembers(pool, o.rows[0].id);
    const viewerId = req.parent?.id || null;
    const viewerFamily = viewerId ? (await familyScope.actingParentIds(req)).map(String) : [];
    const alreadyMember = viewerId ? loaded.members.some((m) => m.parent_id === viewerId) : false;
    // 家人已在團內：一樣不能加入（決策 6），前端顯示「您的家人已加入此團」
    const familyJoined = !alreadyMember && loaded.members.some((m) => viewerFamily.includes(String(m.parent_id)));
    res.json(shapeOrder(loaded.order, loaded.members, viewerId, {
      already_member: alreadyMember || familyJoined,
      family_member_joined: familyJoined,
      joinable: loaded.order.status === 'forming' && !alreadyMember && !familyJoined,
    }, viewerFamily));
  } catch (err) {
    console.error('[group-orders GET /by-token]', err);
    res.status(500).json({ error: '載入失敗' });
  }
});

// ── POST /by-token/:token/lookup-phone 以電話查詢「這支電話名下學生 + 在本團狀態」 ──
//    用途：加入者輸入家長電話，確認掛在下面的學生與目前團報狀態無誤後再加入。
//    隱私：學生／家長姓名一律遮罩；查無此電話 → found:false（前端引導註冊）。
router.post('/by-token/:token/lookup-phone', lookupRateLimit, optionalParent, async (req, res) => {
  const phone = String(req.body?.phone || '').trim();
  if (!TW_PHONE_RE.test(phone)) {
    return res.status(400).json({ error: '手機格式錯誤（需 09xxxxxxxx）', code: 'PHONE_FORMAT_INVALID' });
  }
  try {
    const o = await pool.query(`SELECT * FROM group_orders WHERE join_token = $1`, [req.params.token]);
    if (!o.rowCount) return res.status(404).json({ error: '邀請碼無效' });
    const order = o.rows[0];

    const pr = await pool.query(`SELECT id, name FROM parents WHERE phone = $1 LIMIT 1`, [phone]);
    if (!pr.rowCount) {
      return res.json({ found: false, order_status: order.status });
    }
    const parent = pr.rows[0];
    const sr = await pool.query(`SELECT name FROM students WHERE parent_id = $1 ORDER BY created_at ASC`, [parent.id]);
    const mm = await pool.query(
      `SELECT 1 FROM group_order_members WHERE group_order_id = $1 AND parent_id = $2`,
      [order.id, parent.id]
    );
    res.json({
      found: true,
      parent_name: maskName(parent.name),
      students: maskNames(sr.rows.map((r) => r.name)),
      student_count: sr.rowCount,
      already_member: mm.rowCount > 0,
      is_self: req.parent?.id === parent.id,
      order_status: order.status,
      joinable: order.status === 'forming' && mm.rowCount === 0,
    });
  } catch (err) {
    console.error('[group-orders lookup-phone]', err);
    res.status(500).json({ error: '查詢失敗' });
  }
});

// ═══════════════════════════════════════════════════════════
// 以下皆需 parent JWT
// ═══════════════════════════════════════════════════════════
router.use(requireParent);

// ═══════════════════════════════════════════════════════════
// 團報草稿暫存（客人端填到一半不流失）
//   每位家長一筆「進行中」草稿；正式建立團購成功後會自動刪除。
//   注意：/draft 為字面路由，必須定義在 /:id 之前，否則會被當成 id。
// ═══════════════════════════════════════════════════════════

// 整理草稿 payload：只收白名單欄位、限制大小，避免存進髒資料/過大內容。
async function cleanDraftPayload(body) {
  const b = body && typeof body === 'object' ? body : {};
  const courseType = parseInt(b.course_type, 10);
  const studentIds = Array.isArray(b.student_ids)
    ? b.student_ids.map((x) => String(x || '').trim()).filter(Boolean).slice(0, DRAFT_MAX_STUDENTS)
    : [];
  const proofInput = await parseProofInput(b, { field: 'proof_url' });
  if (proofInput.error) return { error: proofInput };
  return { payload: {
    venue_id: b.venue_id ? String(b.venue_id).trim().slice(0, 10) : null,
    coach_id: b.coach_id ? String(b.coach_id).trim().slice(0, 64) : null,
    course_type: Number.isInteger(courseType) && courseType >= 2 ? courseType : null,
    period_count: normalizePeriodCount(b.period_count),
    student_ids: studentIds,
    new_students: cleanNewStudents(b.new_students).slice(0, DRAFT_MAX_STUDENTS),
    proof_url: proofInput.value,
    note: typeof b.note === 'string' ? b.note.trim().slice(0, 500) : null,
  } };
}

// ── GET /draft 取回我目前的團報草稿（沒有則回 {draft:null}） ──
router.get('/draft', async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT payload, updated_at FROM group_order_drafts WHERE parent_id = $1`,
      [req.parent.id]
    );
    if (!r.rowCount) return res.json({ draft: null });
    res.json({ draft: r.rows[0].payload, updated_at: r.rows[0].updated_at });
  } catch (err) {
    console.error('[group-orders GET /draft]', err);
    res.status(500).json({ error: '載入草稿失敗' });
  }
});

// ── PUT /draft 暫存（upsert）我目前的團報草稿 ──
router.put('/draft', async (req, res) => {
  try {
    const cleaned = await cleanDraftPayload(req.body);
    if (cleaned.error) {
      return res.status(cleaned.error.status).json({
        error: cleaned.error.error,
        code: cleaned.error.code,
      });
    }
    const payload = cleaned.payload;
    const r = await pool.query(
      `INSERT INTO group_order_drafts (parent_id, payload, updated_at)
         VALUES ($1, $2::jsonb, NOW())
       ON CONFLICT (parent_id)
         DO UPDATE SET payload = EXCLUDED.payload, updated_at = NOW()
       RETURNING updated_at`,
      [req.parent.id, JSON.stringify(payload)]
    );
    res.json({ ok: true, draft: payload, updated_at: r.rows[0].updated_at });
  } catch (err) {
    console.error('[group-orders PUT /draft]', err);
    res.status(500).json({ error: '暫存草稿失敗' });
  }
});

// ── DELETE /draft 清除我的團報草稿 ──
router.delete('/draft', async (req, res) => {
  try {
    await pool.query(`DELETE FROM group_order_drafts WHERE parent_id = $1`, [req.parent.id]);
    res.json({ ok: true });
  } catch (err) {
    console.error('[group-orders DELETE /draft]', err);
    res.status(500).json({ error: '清除草稿失敗' });
  }
});

// ── POST / 發起團購 ──────────────────────────────────────────
router.post('/', async (req, res) => {
  const p = req.body || {};
  // 握手：團主沒勾選同意使用期限及退費說明（或條文已改版）就不發起。
  const ackError = checkPolicyAck(p);
  if (ackError) return res.status(ackError.status).json(ackError.body);
  const courseType = parseInt(p.course_type, 10);
  const venueId = p.venue_id ? String(p.venue_id).trim() : '';
  const coachId = p.coach_id ? String(p.coach_id).trim() : null;
  const studentIds = Array.isArray(p.student_ids) ? p.student_ids : [];
  const newStudents = cleanNewStudents(p.new_students);
  const note = typeof p.note === 'string' ? p.note.trim().slice(0, 500) : null;
  const periodCount = normalizePeriodCount(p.period_count);
  // U14：團主發起時可輸入折價券；空字串視為未輸入（走自動套用路徑）。
  const couponCode = typeof p.coupon_code === 'string' ? p.coupon_code.trim().toUpperCase() : '';
  // U10：證明改為「送審後各家自行上傳」，發起時不再要求；若前端仍帶（向後相容）則沿用。
  const proofInput = await parseProofInput(p);
  if (proofInput.error) {
    return res.status(proofInput.status).json({ error: proofInput.error, code: proofInput.code });
  }
  const proof = proofInput.value;

  if (isNaN(courseType) || courseType < 1) return res.status(400).json({ error: 'course_type 無效' });
  // 一對一（1V1, course_type===1）不開放團購：團報是「揪多位家長一起上課」流程，
  // 與前端拔掉發起鈕一致，API 層也擋掉，避免邏輯不一致。
  if (courseType === 1) return res.status(400).json({ error: '一對一課程不提供團購', code: 'GROUP_NOT_ALLOWED_1V1' });
  if (!venueId) return res.status(400).json({ error: '請選擇場館' });
  if (!studentIds.length && !newStudents.length) return res.status(400).json({ error: '請選擇或填寫至少一位學生' });

  const client = await pool.connect();
  let createdForRagic = [];
  try {
    await client.query('BEGIN');

    // F-A08：場館先驗、再讀價。價格與人數上下限都由「場館所屬的定價區」決定，
    // 場館還沒確認就沒有「哪一區的設定」可言；原本的順序等於先取一份設定再驗場館。
    const vr = await client.query(`SELECT id, is_active FROM venues WHERE id = $1 FOR SHARE`, [venueId]);
    if (!vr.rowCount || vr.rows[0].is_active === false) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: '場館不存在或已停用', code: 'VENUE_NOT_AVAILABLE' });
    }
    if (!(await isVenueOpenToParent(client, req.parent.id, venueId))) {
      await client.query('ROLLBACK');
      return res.status(403).json(VENUE_OUT_OF_ZONE);
    }
    let cfgRow;
    try {
      cfgRow = await getCourseConfig(client, { venueId, courseType });
    } catch (err) {
      if (err instanceof CourseConfigError) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: '此場館未開放此課程需求', code: err.code });
      }
      throw err;
    }
    if (cfgRow.is_active === false || cfgRow.zone.is_active === false) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: '此課程需求不可用' });
    }
    // 團購人數＝組別人數；計數一律以「學生數」為準（一個家庭可帶多位）。
    const { min_students, max_students } = fixedGroupBounds(courseType);


    const terms = coursePeriodTerms(cfgRow);
    if (!terms || periodCount === null || coursePeriodCount(periodCount, terms) === null) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: '期數或定價區堂數設定不正確', code: 'PURCHASE_PERIOD_INVALID' });
    }
    let coachMultiplier = null;
    if (coachId) {
      const cr = await client.query(`SELECT c.id, c.is_active, COALESCE(s.multiplier, c.pricing_multiplier) AS pricing_multiplier
        FROM coaches c LEFT JOIN admin_staff s ON s.id = c.ragic_employee_id WHERE c.id = $1`, [coachId]);
      if (!cr.rowCount) { await client.query('ROLLBACK'); return res.status(400).json({ error: '教練不存在' }); }
      // 教練需在職，與個人報名同一條件（D18／GitHub #13）。
      if (cr.rows[0].is_active === false) {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: '此教練已停用，請改選其他教練', code: 'COACH_INACTIVE' });
      }
      if (cr.rows[0].pricing_multiplier != null) coachMultiplier = Number(cr.rows[0].pricing_multiplier);
    }
    if (!Number.isFinite(coachMultiplier) || coachMultiplier <= 0) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: '請選擇已設定修課係數的教練', code: 'COACH_MULTIPLIER_UNAVAILABLE' });
    }

    let bound;
    try {
      // 交易內一律走同一個 client，不另向 pool 借連線（GitHub #10：並發 ≥ 連線池上限會互等卡死）。
      bound = await resolveBoundStudents(client, req.parent.id, studentIds, newStudents, await familyScope.actingParentIds(req, client));
    } catch (e) {
      await client.query('ROLLBACK');
      return res.status(e.code === 'STUDENT_NOT_OWNED' ? 403 : 400).json({ error: e.message, code: e.code });
    }
    if (!bound.names.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: '請選擇或填寫至少一位學生' });
    }
    if (bound.names.length > max_students) {
      await client.query('ROLLBACK');
      // 帶 code 與加入端（OVER_CAPACITY）一致，前端與測試不必比對中文字串（D18／GitHub #13）。
      return res.status(400).json({ error: `學生人數已超過上限（最多 ${max_students} 人）`, code: 'OVER_CAPACITY' });
    }
    createdForRagic = bound.createdForRagic;

    // ── U14 團購優惠：發起時驗券並「鎖定快照」，之後每家加入時依快照各自打折 ──
    // 之所以在發起時就鎖定：團購是先轉帳後審核，家長在 forming 階段就照畫面金額付款，
    // 折扣不能等到核准才算（那時錢已經匯出去了）。快照落地後，即使促銷被下架或改內容，
    // 本團金額也不會變 —— 保證「看到的 = 轉的 = 核准的」。
    const perStudentAtCreate = resolveCurrentUnitPrice(cfgRow.base_price, coachMultiplier, cfgRow.tier_prices);
    if (perStudentAtCreate === null || !Number.isSafeInteger(perStudentAtCreate * bound.names.length * periodCount)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: '課程價格設定無法安全計算', code: 'PRICE_CALCULATION_INVALID' });
    }
    const leaderOriginal = perStudentAtCreate * bound.names.length * periodCount;
    let promoId = null;
    let promoSnapshot = null;
    try {
      const preview = await promotions.previewBestDiscount({
        originalPrice: leaderOriginal,
        courseType,
        venueId,
        periodCount,
        couponCode: couponCode || null,
        parentId: req.parent.id,
        coachMultiplier,
        isGroupOrder: true,
        db: client,
      });
      if (preview.promotion && preview.discountAmount > 0) {
        promoId = preview.promotion.id;
        promoSnapshot = {
          id: preview.promotion.id,
          name: preview.promotion.name,
          coupon_code: preview.promotion.coupon_code || null,
          type: preview.promotion.type,
          discount_value: preview.promotion.discount_value,
        };
      }
    } catch (e) {
      // 與一般報名（enrollments.js）相同的降級策略：
      //  - 家長「明確輸入券碼」失敗 → 整筆退回，讓他知道券不能用，而不是默默用原價成團。
      //  - 「自動套用」失敗（沒輸碼、名額剛好被搶完）→ 降級為無折扣，不中止發起。
      if (couponCode) {
        await client.query('ROLLBACK');
        return res.status(400).json({
          error: e.publicMessage || e.message ? (e.message || '折價券不可用') : '折價券不可用',
          code: e.code || 'COUPON_INVALID',
        });
      }
      console.warn('[group-orders create] 自動套用優惠失敗，降級為原價:', e.code || e.message);
    }

    const token = genJoinToken();
    const o = await client.query(
      `INSERT INTO group_orders
         (leader_parent_id, venue_id, course_type, coach_id, status, join_token,
          min_students, max_students, note, period_count, promotion_id, promotion_snapshot,
          purchased_pricing_multiplier, purchased_unit_price, purchased_sessions_per_period)
       VALUES ($1,$2,$3,$4,'forming',$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13,$14)
       RETURNING *`,
      [req.parent.id, venueId, courseType, coachId, token, min_students, max_students, note, periodCount,
       promoId, promoSnapshot ? JSON.stringify(promoSnapshot) : null, coachMultiplier, perStudentAtCreate, terms.sessionsPerPeriod]
    );
    const order = o.rows[0];
    // 團主及之後加入者都從同一張團的購買價快照計價；教練日後調價不改既有團。
    const leaderAmt = computeMemberAmount(order, bound.names.length);
    const lm = await client.query(
      `INSERT INTO group_order_members
         (group_order_id, parent_id, student_names, student_ids, payment_proof_url, proof_uploaded_at, is_leader, status,
          original_amount, discount_amount, final_amount)
       VALUES ($1,$2,$3,$4,$5,${'CASE WHEN $5::text IS NOT NULL THEN NOW() ELSE NULL END'},TRUE,'joined',$6,$7,$8)
       RETURNING id`,
      [order.id, req.parent.id, bound.names, bound.ids, proof,
       leaderAmt.original, leaderAmt.discount, leaderAmt.final]
    );
    // 名額在「加入當下」就扣（此時該家已看到折扣價、準備轉帳），取消／退回時由 revertUsage 回沖。
    // 同 join：用 SAVEPOINT 隔離，preview 到 recordUsage 之間若名額被別人搶走（race），
    // 團主這家降級為原價並清掉快照，整團就不帶折扣，而不是整筆發起失敗。
    if (promoId && leaderAmt.discount > 0) {
      await client.query('SAVEPOINT promo_create');
      try {
        await promotions.recordUsage({
          promotionId: promoId,
          parentId: req.parent.id,
          originalPrice: leaderAmt.original,
          discountAmount: leaderAmt.discount,
          finalPrice: leaderAmt.final,
          requestPeriods: periodCount,
          groupOrderId: order.id,
          groupOrderMemberId: lm.rows[0].id,
        }, client);
        await client.query('RELEASE SAVEPOINT promo_create');
      } catch (e) {
        await client.query('ROLLBACK TO SAVEPOINT promo_create');
        // 只有「優惠規則不允許」（名額滿、券失效等，code 一律 COUPON_*）才降級為原價。
        // 其他錯誤（DB 斷線、語法錯）以前也被吞成「本團不帶折扣」→ 家長看到建立成功，
        // 優惠卻無聲消失。改成照實往外丟、整筆回 500 讓家長重試（#12 假成功稽核）。
        if (!isPromotionRuleError(e)) throw e;
        console.warn('[group-orders create] 優惠名額已滿，本團不帶折扣:', e.code || e.message);
        await client.query(
          `UPDATE group_order_members SET discount_amount = 0, final_amount = original_amount WHERE id = $1`,
          [lm.rows[0].id]
        );
        await client.query(
          `UPDATE group_orders SET promotion_id = NULL, promotion_snapshot = NULL WHERE id = $1`,
          [order.id]
        );
        order.promotion_id = null;
        order.promotion_snapshot = null;
      }
    }
    await logGroupOrderAudit(client, {
      groupOrderId: order.id,
      action: `發起團購（學生：${bound.names.join('、')}${periodCount > 1 ? `；${periodCount} 期` : ''}）`,
      by: parentActor(req),
    });

    await client.query('COMMIT');
    await syncNewStudentsToRagic(req.parent.id, createdForRagic); // best-effort，失敗不阻擋
    // 團購已正式建立 → 清掉該家長的「進行中」草稿（best-effort，失敗不阻擋）
    pool.query(`DELETE FROM group_order_drafts WHERE parent_id = $1`, [req.parent.id])
      .catch((e) => console.warn('[group-orders draft cleanup]', e.message));
    const loaded = await loadOrderWithMembers(pool, order.id);
    res.status(201).json({
      ...shapeOrder(loaded.order, loaded.members, req.parent.id),
      join_token: token, // 團主可拿到邀請碼分享
    });
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error('[group-orders POST]', err);
    res.status(500).json({ error: '發起團購失敗' });
  } finally {
    client.release();
  }
});

// ── GET /mine 我參與的團購 ───────────────────────────────────
router.get('/mine', async (req, res) => {
  try {
    const r = await pool.query(
      `SELECT go.*,
              (SELECT COUNT(*) FROM group_order_members m WHERE m.group_order_id = go.id) AS member_count,
              (SELECT COALESCE(SUM(COALESCE(array_length(m.student_names,1),0)),0)
                 FROM group_order_members m WHERE m.group_order_id = go.id) AS total_students
         FROM group_orders go
        WHERE go.id IN (SELECT group_order_id FROM group_order_members WHERE parent_id::text = ANY($1::text[]))
        ORDER BY go.created_at DESC`,
      // 家人參與的團也列出（規格 §5）；團主身分與邀請碼仍只給團主本人
      [(await familyScope.actingParentIds(req)).map(String)]
    );
    res.json(r.rows.map((go) => ({
      id: go.id,
      status: go.status,
      venue_id: go.venue_id,
      course_type: go.course_type,
      coach_id: go.coach_id,
      period_count: go.period_count || 1,
      ...groupSizeFields(go),
      member_count: Number(go.member_count),
      total_students: Number(go.total_students),
      is_leader: go.leader_parent_id === req.parent.id,
      join_token: go.leader_parent_id === req.parent.id ? go.join_token : null,
      created_at: go.created_at,
    })));
  } catch (err) {
    console.error('[group-orders GET /mine]', err);
    res.status(500).json({ error: '載入失敗' });
  }
});

// ── GET /:id 團購詳情（限本團成員） ─────────────────────────
router.get('/:id', async (req, res) => {
  try {
    const loaded = await loadOrderWithMembers(pool, req.params.id);
    if (!loaded) return res.status(404).json({ error: '找不到此團購' });
    const familyIds = await familyScope.actingParentIds(req);
    const isMember = loaded.members.some((m) => familyIds.includes(m.parent_id));
    if (!isMember) return res.status(403).json({ error: '無權檢視此團購' });
    const isLeader = loaded.order.leader_parent_id === req.parent.id;
    res.json(shapeOrder(loaded.order, loaded.members, req.parent.id,
      isLeader ? { join_token: loaded.order.join_token } : {}, familyIds));
  } catch (err) {
    console.error('[group-orders GET /:id]', err);
    res.status(500).json({ error: '載入失敗' });
  }
});

// ── POST /by-token/:token/join 加入團購（綁定本人學員 + best-effort 回寫 Ragic）──
router.post('/by-token/:token/join', async (req, res) => {
  const p = req.body || {};
  // 握手：每一家加入時都要自己勾選同意，不能沿用團主的同意。
  const ackError = checkPolicyAck(p);
  if (ackError) return res.status(ackError.status).json(ackError.body);
  const studentIds = Array.isArray(p.student_ids) ? p.student_ids : [];
  const newStudents = cleanNewStudents(p.new_students);
  // U10：證明改送審後上傳，加入時不再要求；若帶了則沿用。
  const proofInput = await parseProofInput(p);
  if (proofInput.error) {
    return res.status(proofInput.status).json({ error: proofInput.error, code: proofInput.code });
  }
  const proof = proofInput.value;
  if (!studentIds.length && !newStudents.length) return res.status(400).json({ error: '請選擇或填寫至少一位學生' });

  const client = await pool.connect();
  let createdForRagic = [];
  try {
    await client.query('BEGIN');
    // 鎖住此團購，避免並發加入超過上限
    const o = await client.query(
      `SELECT * FROM group_orders WHERE join_token = $1 FOR UPDATE`, [req.params.token]
    );
    if (!o.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: '邀請碼無效' }); }
    const order = o.rows[0];
    if (order.status !== 'forming') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: '此團購已不在揪團中，無法加入', code: 'NOT_FORMING' });
    }

    const venue = await client.query(
      `SELECT id, is_active FROM venues WHERE id = $1 FOR SHARE`, [order.venue_id]
    );
    if (!venue.rowCount || venue.rows[0].is_active === false) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: '場館不存在或已停用', code: 'VENUE_NOT_AVAILABLE' });
    }

    if (!(await isVenueOpenToParent(client, req.parent.id, order.venue_id))) {
      await client.query('ROLLBACK');
      return res.status(403).json(VENUE_OUT_OF_ZONE);
    }

    // 加入時重查組別與教練（D18／GitHub #13）：發起後組別被停用、定價區不再提供，或教練離職，
    // 就不再接受新家庭加入（與個人報名同一套條件）。已在團內的家庭與後台核准流程不受影響。
    try {
      const cfgNow = await getCourseConfig(client, { venueId: order.venue_id, courseType: order.course_type });
      if (cfgNow.is_active === false || cfgNow.zone.is_active === false) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: '此課程組別已停用，無法再加入，請洽櫃檯', code: 'COURSE_TYPE_INACTIVE' });
      }
    } catch (err) {
      if (err instanceof CourseConfigError) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: '此場館已不提供此課程組別，無法再加入，請洽櫃檯', code: err.code });
      }
      throw err;
    }
    if (order.coach_id) {
      const coachNow = await client.query(`SELECT is_active FROM coaches WHERE id = $1`, [order.coach_id]);
      if (!coachNow.rowCount || coachNow.rows[0].is_active === false) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: '此團的教練已停用，無法再加入，請洽櫃檯', code: 'COACH_INACTIVE' });
      }
    }

    // 決策 6：同一個家庭在同一團只算一戶 —— 家人已經在團裡，就不能再用另一個帳號加入（不會拿到第二份優惠）
    const joinFamilyIds = (await familyScope.actingParentIds(req, client)).map(String); // 交易內不另借連線（GitHub #10）
    const dup = await client.query(
      `SELECT parent_id FROM group_order_members WHERE group_order_id = $1 AND parent_id::text = ANY($2::text[])`,
      [order.id, joinFamilyIds]
    );
    if (dup.rows.some((row) => String(row.parent_id) === String(req.parent.id))) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: '您已加入此團購', code: 'ALREADY_MEMBER' });
    }
    if (dup.rowCount) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: '您的家人已經參加這個團。同一個家庭在同一團只算一戶，不能再用另一個帳號加入；要幫家人上傳付款，請到「我的團購」操作。',
        code: 'FAMILY_ALREADY_MEMBER',
      });
    }

    let bound;
    try {
      bound = await resolveBoundStudents(client, req.parent.id, studentIds, newStudents, joinFamilyIds);
    } catch (e) {
      await client.query('ROLLBACK');
      return res.status(e.code === 'STUDENT_NOT_OWNED' ? 403 : 400).json({ error: e.message, code: e.code });
    }
    if (!bound.names.length) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: '請選擇或填寫至少一位學生' });
    }
    createdForRagic = bound.createdForRagic;

    const cur = await client.query(
      `SELECT COALESCE(SUM(COALESCE(array_length(student_names,1),0)),0) AS total
         FROM group_order_members WHERE group_order_id = $1`,
      [order.id]
    );
    const curTotal = Number(cur.rows[0].total);
    const groupSize = requiredGroupSize(order);
    if (curTotal + bound.names.length > groupSize) {
      await client.query('ROLLBACK');
      return res.status(409).json({
        error: `加入後將超過人數（此團需 ${groupSize} 人，目前 ${curTotal} 人）`,
        code: 'OVER_CAPACITY',
      });
    }

    // U14：新團沿用建立時已保存的單生單期價；舊團沒有快照時才查現行設定，
    // 僅維持既有相容行為，且不因此產生可信的購買係數快照。
    let pricingOrder = order;
    if (order.purchased_unit_price === null || order.purchased_unit_price === undefined) {
      const pr = await client.query(
        `SELECT ctc.base_price, ctc.tier_prices, COALESCE(co.pricing_multiplier, 1) AS multiplier
           FROM group_orders go
           LEFT JOIN course_type_configs ctc
                  ON ctc.course_type = go.course_type
                 AND ctc.pricing_zone_id = (SELECT pricing_zone_id FROM venues WHERE id = go.venue_id)
           LEFT JOIN coaches co ON co.id = go.coach_id
          WHERE go.id = $1`,
        [order.id]
      );
      pricingOrder = { ...order, base_price: pr.rows[0]?.base_price, multiplier: pr.rows[0]?.multiplier, tier_prices: pr.rows[0]?.tier_prices };
    }
    const joinAmt = computeMemberAmount(pricingOrder, bound.names.length);
    const jm = await client.query(
      `INSERT INTO group_order_members
         (group_order_id, parent_id, student_names, student_ids, payment_proof_url, proof_uploaded_at, is_leader, status,
          original_amount, discount_amount, final_amount)
       VALUES ($1,$2,$3,$4,$5,${'CASE WHEN $5::text IS NOT NULL THEN NOW() ELSE NULL END'},FALSE,'joined',$6,$7,$8)
       RETURNING id`,
      [order.id, req.parent.id, bound.names, bound.ids, proof,
       joinAmt.original, joinAmt.discount, joinAmt.final]
    );
    // 名額不足時「這一家照原價加入」，不擋下加入、也不改其他家庭的金額。
    // 誠實優先：家長在轉帳前就知道自己沒吃到折扣，而不是事後被改價。
    // 用 SAVEPOINT 隔離：recordUsage 若在 SQL 層失敗（撞 unique / 名額 UPDATE 影響 0 列），
    // 整個 transaction 會進入 aborted 狀態，後續語句一律失敗 —— 必須先 ROLLBACK TO SAVEPOINT
    // 才能繼續把這家改成原價。（同 parentSync upsert 的既有處理方式。）
    let promotionUnavailable = false;
    if (order.promotion_id && joinAmt.discount > 0) {
      await client.query('SAVEPOINT promo_join');
      try {
        await promotions.recordUsage({
          promotionId: order.promotion_id,
          parentId: req.parent.id,
          originalPrice: joinAmt.original,
          discountAmount: joinAmt.discount,
          finalPrice: joinAmt.final,
          requestPeriods: order.period_count || 1,
          groupOrderId: order.id,
          groupOrderMemberId: jm.rows[0].id,
        }, client);
        await client.query('RELEASE SAVEPOINT promo_join');
      } catch (e) {
        await client.query('ROLLBACK TO SAVEPOINT promo_join');
        // 同發起團購：只有 COUPON_* 規則錯誤才降級原價，其他錯誤照實回 500（#12）。
        if (!isPromotionRuleError(e)) throw e;
        console.warn('[group-orders join] 優惠名額不足，此家庭照原價加入:', e.code || e.message);
        await client.query(
          `UPDATE group_order_members
              SET discount_amount = 0, final_amount = original_amount
            WHERE id = $1`,
          [jm.rows[0].id]
        );
        promotionUnavailable = true;
      }
    }
    await logGroupOrderAudit(client, {
      groupOrderId: order.id,
      action: `加入團購（學生：${bound.names.join('、')}${promotionUnavailable ? '；優惠名額已滿，照原價' : ''}）`,
      by: parentActor(req),
    });
    await client.query('COMMIT');
    await syncNewStudentsToRagic(req.parent.id, createdForRagic); // best-effort，失敗不阻擋

    const loaded = await loadOrderWithMembers(pool, order.id);
    res.status(201).json(shapeOrder(loaded.order, loaded.members, req.parent.id));

    // best-effort：LINE 推播通知團主「有人加入，可前往送審」（不阻塞回應；失敗只記 log）
    if (order.leader_parent_id && order.leader_parent_id !== req.parent.id) {
      try {
        const ld = await pool.query(
          `SELECT line_uid, line_login_channel_id FROM parents WHERE id = $1`, [order.leader_parent_id]);
        const leaderUid = ld.rows[0]?.line_uid;
        if (leaderUid) {
          const total = totalStudents(loaded.members);
          const me = loaded.members.find((m) => m.parent_id === req.parent.id);
          const liffUrl = (process.env.LIFF_URL_PARENT || process.env.LIFF_URL || 'https://liff.line.me/-') + `/group/${order.id}`;
          line.pushMessage(leaderUid, line.templates.groupMemberJoined({
            memberName: maskName(me?.parent_name || ''),
            total, min: requiredGroupSize(order), max: requiredGroupSize(order),
            reachedMin: total >= requiredGroupSize(order), liffUrl,
          }), (await routing.resolveChannel({ kind: 'parent', venueId: order.venue_id })).channel,
            { event: 'group_member_joined', refId: 'j:' + order.id + ':' + req.parent.id, recipientKind: 'parent' })
            .catch((e) => console.warn('[group join push]', e.message));
        }
      } catch (e) { console.warn('[group join push prep]', e.message); }
    }
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error('[group-orders join]', err);
    if (err?.code === 'GROUP_PRICING_SNAPSHOT_INVALID') {
      return res.status(409).json({ error: err.message, code: err.code });
    }
    res.status(500).json({ error: '加入失敗' });
  } finally {
    client.release();
  }
});

// ── POST /:id/my-proof 成員上傳/更新自己的轉帳證明（U10） ──────
//    團報流程：揪團中(forming)或送審後(submitted)皆可由各家自行轉帳並上傳付款資料，
//    讓家長不必等團主送審就能先付款、避免遺忘或重複報名（送審只鎖定名單，不影響收款）。
//    限本團成員、限上傳自己那筆；櫃檯已「確認帳款」後不可再改（避免改掉已查核的證明）。
router.post('/:id/my-proof', async (req, res) => {
  const proofInput = await parseProofInput(req.body, { allowClear: true });
  if (proofInput.error) {
    return res.status(proofInput.status).json({ error: proofInput.error, code: proofInput.code });
  }
  const proof = proofInput.value;
  const last5 = String(req.body?.transfer_last_5 || '').trim();
  const identityInput = parseInvoiceIdentityInput(req.body);
  if (identityInput.error) {
    return res.status(400).json({ error: identityInput.error, code: identityInput.code });
  }
  if (last5 && !/^\d{5}$/.test(last5)) {
    return res.status(400).json({ error: '轉帳末 5 碼需為 5 位數字', code: 'TRANSFER_LAST5_INVALID' });
  }
  if (!proofInput.supplied && !last5 && !identityInput.value.carrier && !identityInput.value.taxId) {
    return res.status(400).json({ error: '請填寫轉帳末 5 碼、發票資訊或上傳匯款／轉帳證明', code: 'PAYMENT_INFO_REQUIRED' });
  }

  const client = await pool.connect();
  let committed = false;
  try {
    // 鎖 group → member 的順序與 submit/cancel 一致。這樣雙擊、網路 retry 和
    // 櫃檯確認不會在「先讀後寫」的空窗互相覆蓋付款證明。
    await client.query('BEGIN');
    const o = await client.query(`SELECT * FROM group_orders WHERE id = $1 FOR UPDATE`, [req.params.id]);
    if (!o.rowCount) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: '找不到此團購' });
    }
    const order = o.rows[0];
    if (!['forming', 'submitted'].includes(order.status)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: '此團購狀態無法上傳付款資料', code: 'NOT_UPLOADABLE' });
    }
    // 家人可以幫忙付款（規格 §2）：自己在團內就付自己那一戶，否則付家人那一戶
    const familyIds = await familyScope.actingParentIds(req, client); // 交易內不另借連線（GitHub #10）
    const m = await client.query(
      `SELECT id, payment_confirmed, transfer_last_5, carrier, tax_id, payment_proof_url
         FROM group_order_members
        WHERE group_order_id = $1 AND parent_id::text = ANY($2::text[])
        ORDER BY (parent_id::text = $3) DESC, id
        LIMIT 1
        FOR UPDATE`,
      [req.params.id, familyIds.map(String), String(req.parent.id)]
    );
    if (!m.rowCount) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: '您不是此團購的成員' });
    }
    const member = m.rows[0];
    const resolvedIdentity = resolveInvoiceIdentity(identityInput.value, {
      carrier: member.carrier,
      taxId: member.tax_id,
    });
    if (resolvedIdentity.error) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: resolvedIdentity.error, code: resolvedIdentity.code });
    }
    const invoiceIdentity = { ...resolvedIdentity.value, supplied: identityInput.value.supplied };

    // 先辨識同 payload retry：第一筆已寫完後，第二筆安全地回目前資料，
    // 不會被已確認／已鎖定狀態誤判成失敗，也不會更新 proof_uploaded_at。
    const idempotent = isSamePaymentPayload(member, { ...proofInput, last5, invoiceIdentity });
    if (idempotent) {
      await client.query('COMMIT');
      committed = true;
      const loaded = await loadOrderWithMembers(pool, req.params.id);
      return res.json({
        ...shapeOrder(loaded.order, loaded.members, req.parent.id,
          loaded.order.leader_parent_id === req.parent.id ? { join_token: loaded.order.join_token } : {}, familyIds),
        idempotent: true,
      });
    }

    if (member.payment_confirmed) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: '櫃檯已確認您的帳款，如需更換請聯繫櫃檯', code: 'ALREADY_CONFIRMED' });
    }
    // 末碼＋證明皆已送出 → 鎖定唯讀，成員不可自行重編（需聯繫櫃檯）。
    const completingMissingInvoiceIdentity = (invoiceIdentity.carrier || invoiceIdentity.taxId)
      && !member.carrier && !member.tax_id
      && (!last5 || last5 === member.transfer_last_5)
      && !proofInput.supplied;
    if (member.transfer_last_5 && member.payment_proof_url && !proofInput.clear && !completingMissingInvoiceIdentity) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: '付款資料已送出，如需更改請聯繫櫃檯', code: 'PAYMENT_LOCKED' });
    }

    // 付款資料一旦在此成員 row 落地就不可由另一個 stale tab 覆寫成不同值。
    // 現行 UI 只會在同一次送出帶 proof + last5，這個防線額外保護舊頁面/API retry。
    if (!proofInput.clear && proof && member.payment_proof_url && member.payment_proof_url !== proof) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: '匯款證明已上傳，如需更換請聯繫櫃檯', code: 'PAYMENT_PROOF_LOCKED' });
    }
    if (last5 && member.transfer_last_5 && member.transfer_last_5 !== last5) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: '轉帳末 5 碼已送出，如需更換請聯繫櫃檯', code: 'TRANSFER_LAST5_LOCKED' });
    }
    if (identityInput.value.supplied && member.carrier
        && (invoiceIdentity.carrier !== member.carrier || invoiceIdentity.taxId !== (member.tax_id || null))) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: '發票載具已送出，如需更換請聯繫櫃檯', code: 'CARRIER_LOCKED' });
    }
    if (identityInput.value.supplied && member.tax_id
        && (invoiceIdentity.carrier !== (member.carrier || null) || invoiceIdentity.taxId !== member.tax_id)) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: '統一編號已送出，如需更換請聯繫櫃檯', code: 'TAX_ID_LOCKED' });
    }

    await client.query(
      `UPDATE group_order_members
          SET payment_proof_url = CASE
                WHEN $4 THEN NULL
                WHEN $5 THEN $2
                ELSE payment_proof_url
              END,
              proof_uploaded_at = CASE
                WHEN $4 THEN NULL
                WHEN $5 THEN NOW()
                ELSE proof_uploaded_at
              END,
              transfer_last_5 = COALESCE($3, transfer_last_5),
              carrier = $6,
              tax_id = $7
        WHERE id = $1`,
      [member.id, proof, last5 || null, proofInput.clear, proofInput.supplied,
        invoiceIdentity.carrier, invoiceIdentity.taxId]
    );
    // 冪等重送已在前面提早 return，走到這裡必有實際變更。
    const proofActions = [];
    if (proofInput.clear) proofActions.push('刪除匯款證明');
    else if (proofInput.supplied) proofActions.push('上傳匯款證明');
    if (last5) proofActions.push(`填寫轉帳末 5 碼 ${last5}`);
    if (invoiceIdentity.carrier) proofActions.push('填寫電子發票載具');
    if (invoiceIdentity.taxId) proofActions.push('填寫統一編號');
    await logGroupOrderAudit(client, {
      groupOrderId: req.params.id,
      action: `更新付款資料（${proofActions.join('、') || '無變更'}）`,
      by: parentActor(req),
    });
    // 全團付款資料齊備且已滿團 → 系統自動送審，團主不必再按一次。
    // 「最後一家上傳」是唯一會讓條件由不成立翻成成立的時點，所以判定放這裡；
    // group 列在本交易開頭已 FOR UPDATE，判定與轉換同一交易，
    // 兩家幾乎同時上傳也只會有一邊送出（markSubmitted 是條件式 UPDATE）。
    let autoSubmittedTotal = 0;
    if (order.status === 'forming') {
      const readiness = await evaluateSubmitReadiness(client, order);
      if (readiness.ok && isFullHouse(order, readiness.total)) {
        const autoSubmitted = await markSubmitted(client, order, {
          action: `全團付款資料齊備，系統自動送審（共 ${readiness.total} 位學生）`,
          by: '系統自動',
        });
        if (autoSubmitted) autoSubmittedTotal = readiness.total;
      }
    }
    await client.query('COMMIT');
    committed = true;
    const loaded = await loadOrderWithMembers(pool, req.params.id);
    res.json(shapeOrder(loaded.order, loaded.members, req.parent.id,
      loaded.order.leader_parent_id === req.parent.id ? { join_token: loaded.order.join_token } : {}, familyIds));

    // 自動送審成功才通知，且在回應之後：推播失敗不該影響已 COMMIT 的送審。
    if (autoSubmittedTotal) {
      notifyGroupSubmitted(req.params.id, autoSubmittedTotal)
        .catch((e) => console.warn('[group auto-submit push]', e.message));
    }
  } catch (err) {
    if (!committed) await client.query('ROLLBACK').catch(() => {});
    console.error('[group-orders my-proof]', { code: err?.code || 'UNEXPECTED' });
    res.status(500).json({ error: '上傳失敗' });
  } finally {
    client.release();
  }
});


// ── POST /:id/submit 團主送審 ───────────────────────────────
router.post('/:id/submit', async (req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const o = await client.query(`SELECT * FROM group_orders WHERE id = $1 FOR UPDATE`, [req.params.id]);
    if (!o.rowCount) { await client.query('ROLLBACK'); return res.status(404).json({ error: '找不到此團購' }); }
    const order = o.rows[0];
    if (order.leader_parent_id !== req.parent.id) {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: '只有團主可以送審' });
    }
    if (order.status !== 'forming') {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: '此團購狀態無法送審', code: 'NOT_FORMING' });
    }
    // 資格判定與狀態轉換都走 services/groupOrderSubmit —— 與「自動送審」、
    // 「櫃檯代為送審」共用同一份條件，三條路徑不會各自漂移。
    const readiness = await evaluateSubmitReadiness(client, order);
    if (!readiness.ok) {
      await client.query('ROLLBACK');
      if (readiness.code === 'BELOW_MIN') {
        return res.status(400).json({
          error: `人數未滿，不能送審（此團需 ${readiness.required} 人，目前 ${readiness.total} 人）`,
          code: 'BELOW_MIN',
        });
      }
      if (readiness.code === 'OVER_CAPACITY') {
        return res.status(400).json({ error: `超過此團人數（需 ${readiness.required} 人，目前 ${readiness.total} 人）`, code: 'OVER_CAPACITY' });
      }
      return res.status(400).json({
        error: '仍有家庭未完成付款資料（需轉帳末 5 碼 + 匯款證明），請補齊後再送審',
        code: 'MISSING_PAYMENT_PROOF',
        // 姓名遮罩：團主看得到「誰還沒交」，但看不到其他家庭的完整個資。
        pending_members: readiness.unpaid.map((x) => ({
          member_id: x.id,
          parent_name: maskName(x.parent_name),
        })),
      });
    }
    const total = readiness.total;
    const submitted = await markSubmitted(client, order, {
      action: `團主送審（共 ${total} 位學生）`,
      by: parentActor(req),
    });
    if (!submitted) {
      await client.query('ROLLBACK');
      return res.status(409).json({ error: '此團購狀態無法送審', code: 'NOT_FORMING' });
    }
    await client.query('COMMIT');
    const loaded = await loadOrderWithMembers(pool, submitted.id);
    res.json(shapeOrder(loaded.order, loaded.members, req.parent.id));

    // 全團付款備齊、團主送審成功 → 通知每個家庭。
    // 在回應之後才做，best-effort：送審已經 COMMIT，推播失敗不該影響它。
    notifyGroupSubmitted(order.id, total).catch((e) => console.warn('[group submit push]', e.message));
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_) {}
    console.error('[group-orders submit]', err);
    res.status(500).json({ error: '送審失敗' });
  } finally {
    client.release();
  }
});

// ── POST /:id/cancel 團主取消 ───────────────────────────────
router.post('/:id/cancel', async (req, res) => {
  const client = await pool.connect();
  let committed = false;
  try {
    const o = await client.query(`SELECT leader_parent_id FROM group_orders WHERE id = $1`, [req.params.id]);
    if (!o.rowCount) return res.status(404).json({ error: '找不到此團購' });
    if (o.rows[0].leader_parent_id !== req.parent.id) return res.status(403).json({ error: '只有團主可以取消' });
    await client.query('BEGIN');
    // 原子轉換：只在 forming/submitted 時可取消，避免覆蓋已核准/已退回的終態。
    // 以 CTE 讓「狀態變更 + 操作紀錄」同一語句落地，不會取消成功卻漏記稽核。
    const r = await client.query(
      `WITH upd AS (
         UPDATE group_orders SET status='cancelled', updated_at=NOW()
          WHERE id=$1 AND status IN ('forming','submitted') RETURNING id
       )
       INSERT INTO group_order_audit_logs (group_order_id, action, by_user)
       SELECT id, '團主取消', $2 FROM upd
       RETURNING group_order_id`,
      [req.params.id, parentActor(req)]
    );
    if (!r.rowCount) {
      await client.query('ROLLBACK');
      committed = true;
      return res.status(409).json({ error: '此團購狀態無法取消' });
    }
    // U14：團購取消 → 回沖整團已扣的優惠名額（冪等：沒有 usage 就刪 0 筆不報錯）。
    // 與取消同一交易（#12 假成功稽核）：以前是 COMMIT 後 best-effort、失敗只記 log，
    // 畫面顯示「團購已取消」但優惠名額永遠被佔著，沒有人會發現。其他取消／退費路徑
    // （checkout.js、courses.js、admin/checkouts.js、admin/enrollments.js）早就同交易回沖，這裡補齊。
    await promotions.revertUsage({ groupOrderId: req.params.id }, client);
    await client.query('COMMIT');
    committed = true;
    res.json({ ok: true });
  } catch (err) {
    if (!committed) await client.query('ROLLBACK').catch(() => {});
    console.error('[group-orders cancel]', err);
    res.status(500).json({ error: '取消失敗' });
  } finally {
    client.release();
  }
});

// 純函式只供不連 DB 的 regression test 使用；路由對外行為不受影響。
router.__test__ = { parseProofInput, isSamePaymentPayload, resolveBoundStudents, isPromotionRuleError };

module.exports = router;
