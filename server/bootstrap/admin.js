/**
 * Admin Phase 3 後端 bootstrap：
 * - 啟動時保證 admin_* 系列表存在（idempotent，沿用 db/migrations/002_admin_tables.sql）
 * - 第一次啟動時 seed 預設資料（員工 / 場館 / 系統設定 / 課程介紹 / 報名 / 時段）
 *   讓後台 build 加 VITE_USE_MOCK=false 後即可立即跑通。
 *
 * 密碼一律用 bcrypt hash 存 admin_users.password_hash。
 */
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { pool } = require('../models/db');
const { addCalendarDays, taipeiToday } = require('../utils/dateTime');
const { SPORTS, DEFAULT_SPORT } = require('../constants/sports');

const MIGRATION_FILE = path.join(__dirname, '..', '..', 'db', 'migrations', '002_admin_tables.sql');

function relDays(days, hh = 9, mm = 0) {
  const day = addCalendarDays(taipeiToday(), days);
  return new Date(`${day}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00+08:00`).toISOString();
}

/**
 * 預設帳號 — 為了讓 dev / staging 啟動就能登入，但「帳號 = 密碼」這種 well-known
 * credential 不得進到 production。
 *
 * 規則：
 * - non-production：使用 DEFAULT_USERS 內的弱密碼，方便開發 / demo / 自動化測試
 * - production：必須提供 ADMIN_BOOTSTRAP_PASSWORD；若沒提供，跳過 user seed
 *   且警告 operator 必須手動建立第一個帳號（避免任何 well-known credential
 *   流入 production）。
 */
const DEFAULT_USERS = [
  { id: 'U001', username: 'admin',   password: 'admin',   name: '系統管理員', role: 'admin',   venue_id: null },
  { id: 'U003', username: 'staff',   password: 'staff',   name: '小林櫃檯',   role: 'staff',   venue_id: 'B' },
];

const IS_PROD = process.env.NODE_ENV === 'production';

const DEFAULT_VENUES = [
  { id: 'B', code: 'B', name: '夢想體育學院 板橋館', address: '新北市板橋區文化路一段 188 號 3 樓',
    line_token: 'CHANNEL_TOKEN_B_xxxxxxxx', bank_institution_name: '玉山銀行', bank_branch_name: '板橋分行',
    account_holder: '駿斯運動事業股份有限公司', account_number: '0123-456-789012' },
  { id: 'C', code: 'C', name: '夢想體育學院 中和館', address: '新北市中和區景平路 268 號 B1',
    line_token: 'CHANNEL_TOKEN_C_xxxxxxxx', bank_institution_name: '國泰世華銀行', bank_branch_name: '中和分行',
    account_holder: '駿斯運動事業股份有限公司', account_number: '0987-654-321098' },
  { id: 'X', code: 'X', name: '夢想體育學院 新莊館', address: '新北市新莊區中正路 10 號 2 樓',
    line_token: '', bank_institution_name: '台新銀行', bank_branch_name: '新莊分行',
    account_holder: '駿斯運動事業股份有限公司', account_number: '5566-7788-990011' },
];

const DEFAULT_STAFF = [
  { id: 'C001', name: '王志強', role: 'coach',   venue_id: 'B', phone: '0900660770', is_senior: true,  multiplier: 1.30, active: true },
  { id: 'C002', name: '林佳穎', role: 'coach',   venue_id: 'B', phone: '0900662684', is_senior: true,  multiplier: 1.50, active: true },
  { id: 'C003', name: '張嘉豪', role: 'coach',   venue_id: 'C', phone: '0900484236', is_senior: false, multiplier: 1.00, active: true },
  { id: 'C004', name: '黃詩涵', role: 'coach',   venue_id: 'X', phone: '0900988813', is_senior: false, multiplier: 1.10, active: true },
  { id: 'M001', name: '王主管', role: 'manager', venue_id: 'B', phone: '0900403619', is_senior: false, multiplier: 1.00, active: true },
  { id: 'S001', name: '小林櫃檯', role: 'staff', venue_id: 'B', phone: '0900999607', is_senior: false, multiplier: 1.00, active: true },
];

const DEFAULT_SETTINGS = {
  sessions_per_period:    6,
  validity_days:        365,
  expiry_notice_days:    60,
  refund_fee_rate:        0.10,
  transfer_fee:         500,
  default_session_minutes: 60,
  multi_confirm_minutes:   60,
};

const DEFAULT_COURSE_INTROS = [
  { course_type: 1, title: '1 對 1 個別班', body: '完全客製化的訓練內容，最高效率提升個人技術。', image_url: '' },
  { course_type: 2, title: '1 對 2 雙人班', body: '與好友或家人共同上課，互相學習，CP 值高。',     image_url: '' },
  { course_type: 3, title: '1 對 3 三人班', body: '小團體互動性最強，適合朋友揪團、節省花費。',   image_url: '' },
];

// 報名 + audit log seed（與 mock.js 同步）
const DEFAULT_ENROLLMENTS = [
  // ===== 待對帳 8 筆 =====
  { id: 'CP1001', parent_name: '張媽媽', parent_phone: '0900796878', students: ['張小明'],
    coach: '王志強', venue_id: 'B', course_type: 1, original_price: 11700, final_price: 11115,
    transfer_last_5: '12345', status: 'pending_payment', submitted_at: relDays(0, 9, 30),
    audit_logs: [{ at: relDays(0, 9, 30), action: '家長送出報名', by: '張媽媽' }] },
  { id: 'CP1002', parent_name: '李爸爸', parent_phone: '0900932354', students: ['李小龍', '張小美'],
    coach: '林佳穎', venue_id: 'B', course_type: 2, original_price: 9000, final_price: 8550,
    transfer_last_5: '67890', status: 'pending_payment', submitted_at: relDays(0, 10, 15),
    audit_logs: [{ at: relDays(0, 10, 15), action: '家長送出報名', by: '李爸爸' }] },
  { id: 'CP1006', parent_name: '吳爸爸', parent_phone: '0900316937', students: ['吳大寶'],
    coach: '王志強', venue_id: 'B', course_type: 1, original_price: 11700, final_price: 11115,
    transfer_last_5: '33344', status: 'pending_payment', submitted_at: relDays(-1, 14, 20),
    audit_logs: [{ at: relDays(-1, 14, 20), action: '家長送出報名', by: '吳爸爸' }] },
  { id: 'CP1007', parent_name: '林媽媽', parent_phone: '0900496827', students: ['林小綠', '林小紅'],
    coach: '張嘉豪', venue_id: 'C', course_type: 2, original_price: 6000, final_price: 5700,
    transfer_last_5: '55566', status: 'pending_payment', submitted_at: relDays(-1, 11, 5),
    audit_logs: [{ at: relDays(-1, 11, 5), action: '家長送出報名', by: '林媽媽' }] },
  { id: 'CP1008', parent_name: '蔡媽媽', parent_phone: '0900283931', students: ['蔡安安', '蔡平平', '蔡靜靜'],
    coach: '黃詩涵', venue_id: 'X', course_type: 3, original_price: 4950, final_price: 4702,
    transfer_last_5: '77788', status: 'pending_payment', submitted_at: relDays(-2, 9, 0),
    audit_logs: [{ at: relDays(-2, 9, 0), action: '家長送出報名', by: '蔡媽媽' }] },
  { id: 'CP1009', parent_name: '謝爸爸', parent_phone: '0900526401', students: ['謝小恩'],
    coach: '林佳穎', venue_id: 'B', course_type: 1, original_price: 13500, final_price: 12825,
    transfer_last_5: '88899', status: 'pending_payment', submitted_at: relDays(-2, 16, 30),
    audit_logs: [{ at: relDays(-2, 16, 30), action: '家長送出報名', by: '謝爸爸' }] },
  { id: 'CP1010', parent_name: '黃媽媽', parent_phone: '0900267623', students: ['黃小傑'],
    coach: '張嘉豪', venue_id: 'C', course_type: 1, original_price: 9000, final_price: 8550,
    transfer_last_5: '00011', status: 'pending_payment', submitted_at: relDays(-3, 13, 0),
    audit_logs: [{ at: relDays(-3, 13, 0), action: '家長送出報名', by: '黃媽媽' }] },
  { id: 'CP1011', parent_name: '楊媽媽', parent_phone: '0900166548', students: ['楊小綺', '王小華'],
    coach: '王志強', venue_id: 'B', course_type: 2, original_price: 7800, final_price: 7410,
    transfer_last_5: '22233', status: 'pending_payment', submitted_at: relDays(-3, 17, 45),
    audit_logs: [{ at: relDays(-3, 17, 45), action: '家長送出報名', by: '楊媽媽' }] },

  // ===== 已對帳尚未開課 3 筆 =====
  { id: 'CP1003', parent_name: '陳媽媽', parent_phone: '0900549610', students: ['陳小米'],
    coach: '張嘉豪', venue_id: 'C', course_type: 1, original_price: 9000, final_price: 8550,
    transfer_last_5: '24680', status: 'confirmed', submitted_at: relDays(-4, 14, 0),
    total_sessions: 6, used_sessions: 1,
    audit_logs: [
      { at: relDays(-4, 14, 0), action: '家長送出報名', by: '陳媽媽' },
      { at: relDays(-4, 15, 20), action: '對帳通過', by: '王主管' },
    ] },
  { id: 'CP1012', parent_name: '蘇爸爸', parent_phone: '0900427255', students: ['蘇小明'],
    coach: '林佳穎', venue_id: 'B', course_type: 1, original_price: 13500, final_price: 12825,
    transfer_last_5: '44455', status: 'confirmed', submitted_at: relDays(-5, 10, 30),
    total_sessions: 6, used_sessions: 0,
    audit_logs: [
      { at: relDays(-5, 10, 30), action: '家長送出報名', by: '蘇爸爸' },
      { at: relDays(-5, 11, 0), action: '對帳通過', by: '王主管' },
    ] },
  { id: 'CP1013', parent_name: '鄭媽媽', parent_phone: '0900059724', students: ['鄭小俠', '鄭小俐'],
    coach: '黃詩涵', venue_id: 'X', course_type: 2, original_price: 6600, final_price: 6270,
    transfer_last_5: '66677', status: 'confirmed', submitted_at: relDays(-6, 9, 15),
    total_sessions: 6, used_sessions: 0,
    audit_logs: [
      { at: relDays(-6, 9, 15), action: '家長送出報名', by: '鄭媽媽' },
      { at: relDays(-6, 10, 0), action: '對帳通過', by: '王主管' },
    ] },

  // ===== 進行中 7 筆 =====
  { id: 'CP1004', parent_name: '張媽媽', parent_phone: '0900796878', students: ['張小明'],
    coach: '王志強', venue_id: 'B', course_type: 1, original_price: 11700, final_price: 11115,
    transfer_last_5: '99999', status: 'active', submitted_at: relDays(-22, 9, 0),
    total_sessions: 6, used_sessions: 3,
    audit_logs: [
      { at: relDays(-22, 9, 0), action: '家長送出報名', by: '張媽媽' },
      { at: relDays(-22, 11, 0), action: '對帳通過', by: '王主管' },
    ] },
  { id: 'CP1014', parent_name: '王媽媽', parent_phone: '0900502386', students: ['王小皓'],
    coach: '林佳穎', venue_id: 'B', course_type: 1, original_price: 13500, final_price: 12825,
    transfer_last_5: '11000', status: 'active', submitted_at: relDays(-30, 9, 0),
    total_sessions: 6, used_sessions: 5,
    audit_logs: [
      { at: relDays(-30, 9, 0), action: '家長送出報名', by: '王媽媽' },
      { at: relDays(-30, 10, 0), action: '對帳通過', by: '王主管' },
    ] },
  { id: 'CP1015', parent_name: '陳爸爸', parent_phone: '0900115363', students: ['陳小宇'],
    coach: '張嘉豪', venue_id: 'C', course_type: 1, original_price: 9000, final_price: 8550,
    transfer_last_5: '22000', status: 'active', submitted_at: relDays(-15, 14, 0),
    total_sessions: 6, used_sessions: 2,
    audit_logs: [
      { at: relDays(-15, 14, 0), action: '家長送出報名', by: '陳爸爸' },
      { at: relDays(-15, 15, 0), action: '對帳通過', by: '王主管' },
    ] },
  { id: 'CP1016', parent_name: '林爸爸', parent_phone: '0900892637', students: ['林小杰', '林小妤'],
    coach: '王志強', venue_id: 'B', course_type: 2, original_price: 7800, final_price: 7410,
    transfer_last_5: '33000', status: 'active', submitted_at: relDays(-18, 16, 0),
    total_sessions: 6, used_sessions: 4,
    audit_logs: [
      { at: relDays(-18, 16, 0), action: '家長送出報名', by: '林爸爸' },
      { at: relDays(-18, 17, 0), action: '對帳通過', by: '王主管' },
    ] },
  { id: 'CP1017', parent_name: '徐媽媽', parent_phone: '0900784634', students: ['徐小柔'],
    coach: '黃詩涵', venue_id: 'X', course_type: 1, original_price: 9900, final_price: 9405,
    transfer_last_5: '44000', status: 'active', submitted_at: relDays(-25, 10, 0),
    total_sessions: 6, used_sessions: 1,
    audit_logs: [
      { at: relDays(-25, 10, 0), action: '家長送出報名', by: '徐媽媽' },
      { at: relDays(-25, 11, 0), action: '對帳通過', by: '王主管' },
    ] },
  { id: 'CP1018', parent_name: '高媽媽', parent_phone: '0900624742', students: ['高小琳'],
    coach: '林佳穎', venue_id: 'B', course_type: 1, original_price: 13500, final_price: 12825,
    transfer_last_5: '55000', status: 'active', submitted_at: relDays(-12, 9, 0),
    total_sessions: 6, used_sessions: 0,
    audit_logs: [
      { at: relDays(-12, 9, 0), action: '家長送出報名', by: '高媽媽' },
      { at: relDays(-12, 10, 0), action: '對帳通過', by: '王主管' },
    ] },
  { id: 'CP1022', parent_name: '游爸爸', parent_phone: '0900802389', students: ['游小薇', '小婷', '小芯'],
    coach: '黃詩涵', venue_id: 'X', course_type: 3, original_price: 4950, final_price: 4702,
    transfer_last_5: '99000', status: 'active', submitted_at: relDays(-20, 11, 0),
    total_sessions: 6, used_sessions: 3,
    audit_logs: [
      { at: relDays(-20, 11, 0), action: '家長送出報名', by: '游爸爸' },
      { at: relDays(-20, 12, 0), action: '對帳通過', by: '王主管' },
    ] },
  { id: 'CP1023', parent_name: '宋媽媽', parent_phone: '0900289622', students: ['宋小芳'],
    coach: '張嘉豪', venue_id: 'C', course_type: 1, original_price: 9000, final_price: 8550,
    transfer_last_5: '12300', status: 'active', submitted_at: relDays(-8, 9, 0),
    total_sessions: 6, used_sessions: 1,
    audit_logs: [
      { at: relDays(-8, 9, 0), action: '家長送出報名', by: '宋媽媽' },
      { at: relDays(-8, 10, 30), action: '對帳通過', by: '王主管' },
    ] },
  { id: 'CP1024', parent_name: '紀媽媽', parent_phone: '0900128929', students: ['紀小美', '紀小華'],
    coach: '王志強', venue_id: 'B', course_type: 2, original_price: 7800, final_price: 7410,
    transfer_last_5: '45600', status: 'active', submitted_at: relDays(-5, 16, 0),
    total_sessions: 6, used_sessions: 0,
    audit_logs: [
      { at: relDays(-5, 16, 0), action: '家長送出報名', by: '紀媽媽' },
      { at: relDays(-5, 17, 0), action: '對帳通過', by: '王主管' },
    ] },

  // ===== 取消 / 退費 4 筆 =====
  { id: 'CP1005', parent_name: '陳媽媽', parent_phone: '0900549610', students: ['陳小米'],
    coach: '黃詩涵', venue_id: 'X', course_type: 3, original_price: 4950, final_price: 4702,
    transfer_last_5: '11122', status: 'cancelled', submitted_at: relDays(-45, 8, 30),
    total_sessions: 6, used_sessions: 0,
    audit_logs: [
      { at: relDays(-45, 8, 30), action: '家長送出報名', by: '陳媽媽' },
      { at: relDays(-45, 10, 0), action: '對帳通過', by: '王主管' },
      { at: relDays(-7, 16, 0), action: '主管取消', by: '王主管' },
    ] },
  { id: 'CP1019', parent_name: '何爸爸', parent_phone: '0900586610', students: ['何小晴'],
    coach: '王志強', venue_id: 'B', course_type: 1, original_price: 11700, final_price: 11115,
    transfer_last_5: '66000', status: 'refunded', submitted_at: relDays(-50, 11, 0),
    total_sessions: 6, used_sessions: 2, refund_amount: 6669,
    audit_logs: [
      { at: relDays(-50, 11, 0), action: '家長送出報名', by: '何爸爸' },
      { at: relDays(-50, 12, 0), action: '對帳通過', by: '王主管' },
      { at: relDays(-10, 14, 30), action: '退課（理由：搬家無法繼續上課，退款 NT$ 6,669）', by: '王主管', reason: '搬家無法繼續上課', refund_amount: 6669 },
    ] },
  { id: 'CP1020', parent_name: '葉媽媽', parent_phone: '0900714593', students: ['葉小晨'],
    coach: '張嘉豪', venue_id: 'C', course_type: 1, original_price: 9000, final_price: 8550,
    transfer_last_5: '77000', status: 'refunded', submitted_at: relDays(-60, 10, 0),
    total_sessions: 6, used_sessions: 4, refund_amount: 2565,
    audit_logs: [
      { at: relDays(-60, 10, 0), action: '家長送出報名', by: '葉媽媽' },
      { at: relDays(-60, 11, 0), action: '對帳通過', by: '王主管' },
      { at: relDays(-15, 15, 0), action: '退課（理由：時間衝突，退款 NT$ 2,565）', by: '王主管', reason: '時間衝突', refund_amount: 2565 },
    ] },
  { id: 'CP1021', parent_name: '邱媽媽', parent_phone: '0900741279', students: ['邱小宸'],
    coach: '林佳穎', venue_id: 'B', course_type: 1, original_price: 13500, final_price: 12825,
    transfer_last_5: '88000', status: 'cancelled', submitted_at: relDays(-35, 13, 0),
    total_sessions: 6, used_sessions: 0,
    audit_logs: [
      { at: relDays(-35, 13, 0), action: '家長送出報名', by: '邱媽媽' },
      { at: relDays(-35, 14, 0), action: '對帳通過', by: '王主管' },
      { at: relDays(-3, 9, 0), action: '主管取消', by: '王主管' },
    ] },
];

function todayISO() {
  return taipeiToday();
}

const DEFAULT_TODAY_SESSIONS = [
  { id: 'SE001', date: todayISO(), start_time: '14:00', end_time: '15:00', venue_id: 'B', coach: '王志強', students: ['張小明'], course_type: 1, checkin_status: 'checked_in' },
  { id: 'SE002', date: todayISO(), start_time: '15:00', end_time: '16:00', venue_id: 'B', coach: '林佳穎', students: ['張小美', '李小龍'], course_type: 2, checkin_status: 'not_yet' },
  { id: 'SE003', date: todayISO(), start_time: '17:00', end_time: '18:00', venue_id: 'C', coach: '張嘉豪', students: ['陳小米'], course_type: 1, checkin_status: 'not_yet' },
  { id: 'SE004', date: todayISO(), start_time: '18:00', end_time: '19:00', venue_id: 'X', coach: '黃詩涵', students: ['Lulu', 'Tom', 'Amy'], course_type: 3, checkin_status: 'absent' },
];

const DEFAULT_CANCELLED_SESSIONS = [
  { id: 'SX001', date: '2026-04-22', start_time: '15:00', period_id: 'CP1004', parent_name: '張媽媽', coach: '王志強', venue_id: 'B', refunded: false },
  { id: 'SX002', date: '2026-04-25', start_time: '17:00', period_id: 'CP1005', parent_name: '陳媽媽', coach: '黃詩涵', venue_id: 'X', refunded: true },
];

async function ensureSchema() {
  const sql = fs.readFileSync(MIGRATION_FILE, 'utf8');
  await pool.query(sql);
  // Task #32 補強：admin_venues 加 is_active，與 LIFF venues.is_active 對齊，
  // 讓 syncVenuesFromRagic 能對兩表一致軟下架。
  await pool.query(
    `ALTER TABLE admin_venues ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE`
  );
  // Task #39：對帳時記錄發票資訊
  await pool.query(`ALTER TABLE admin_enrollments ADD COLUMN IF NOT EXISTS invoice_number VARCHAR(20)`);
  await pool.query(`ALTER TABLE admin_enrollments ADD COLUMN IF NOT EXISTS invoice_image_url TEXT`);
  await pool.query(`ALTER TABLE admin_enrollments ADD COLUMN IF NOT EXISTS invoice_url TEXT`);
  await pool.query(`ALTER TABLE admin_enrollments ADD COLUMN IF NOT EXISTS invoice_issued_at TIMESTAMPTZ`);
  // 多組家庭：額外家長手機（供 LIFF 課程查詢 OR 條件）
  await pool.query(`ALTER TABLE admin_enrollments ADD COLUMN IF NOT EXISTS extra_parent_phones TEXT[] NOT NULL DEFAULT '{}'`);
  // 後台備注欄
  await pool.query(`ALTER TABLE admin_enrollments ADD COLUMN IF NOT EXISTS notes TEXT`);
  // 體驗課簽到時間：admin/checkins.js 的簽到清單無條件讀這欄，原本只在第一次體驗簽到時
  // 由 admin/sessions.js 補建，全新庫在那之前 GET /api/admin/checkins 會 500（42703）。
  await pool.query(`ALTER TABLE admin_enrollments ADD COLUMN IF NOT EXISTS experience_checked_in_at TIMESTAMPTZ`);
  // 家長端報名記下「實際學員 id」：對帳開通時直接用，不再靠（購買人＋姓名）比對。家庭帳號下，
  // 爸爸幫媽媽名下的孩子報名時，舊的姓名比對會在爸爸名下多建一個同名孩子（規格第二階段）。
  await pool.query(`ALTER TABLE admin_enrollments ADD COLUMN IF NOT EXISTS student_ids UUID[]`);
  // F-R01：保存實際下單時使用的教練定價係數；舊單不猜值，維持 NULL。
  await pool.query(`ALTER TABLE admin_enrollments ADD COLUMN IF NOT EXISTS purchased_pricing_multiplier NUMERIC(5,2)`);
  // 報名項目（游泳／羽球／網球）：F-R01 匯出要把各項目分開對照，教練費由核算人員在系統外算。
  // 放在報名單、不放教練身上（同一位教練可能不只教一項）；舊單與沒帶項目的新單一律是游泳。
  // 清單增加項目時，舊約束少了新項目就換成新的；已經齊全則不動。
  await pool.query(`ALTER TABLE admin_enrollments ADD COLUMN IF NOT EXISTS sport TEXT NOT NULL DEFAULT '${DEFAULT_SPORT}'`);
  await pool.query(`
    DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_constraint
                      WHERE conname = 'admin_enrollments_sport_check'
                        AND conrelid = 'admin_enrollments'::regclass
                        AND ${SPORTS.map((s) => `strpos(pg_get_constraintdef(oid), '${s}') > 0`).join(' AND ')}) THEN
        ALTER TABLE admin_enrollments DROP CONSTRAINT IF EXISTS admin_enrollments_sport_check;
        ALTER TABLE admin_enrollments ADD CONSTRAINT admin_enrollments_sport_check
          CHECK (sport IN (${SPORTS.map((s) => `'${s}'`).join(', ')}));
      END IF;
    END $$`);

  // Task #53：admin_users 增加 is_active + 覆寫旗標（停用 admin login）
  await pool.query(`ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS is_active BOOLEAN NOT NULL DEFAULT TRUE`);
  await pool.query(`ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS active_overridden_at TIMESTAMPTZ`);
  await pool.query(`ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS credentials_changed_at TIMESTAMPTZ`);
  // 角色權限 A 期：憑證版本。改密碼、被重設密碼時 +1，舊憑證立即失效
  // （登入時把這個值簽進 JWT 的 av，requireAdminAuth 每次請求比對）。
  await pool.query(`ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS auth_version INTEGER NOT NULL DEFAULT 1`);
  // 角色權限 B 期：權限變更紀錄（只增不改）。結構定義在 services/permissionAudit.js。
  await pool.query(require('../services/permissionAudit').SCHEMA_SQL);
  // 家長認領嘗試紀錄（冷靜期與櫃台反查用）。結構定義在 services/claimAttempts.js。
  await pool.query(require('../services/claimAttempts').SCHEMA_SQL);
  // Task #81：admin_users 加 staff_id 連回 admin_staff（單一事實來源）
  // 之前舊資料以 name 對應，這裡 backfill；新建員工會直接帶 staff_id。
  await pool.query(`ALTER TABLE admin_users ADD COLUMN IF NOT EXISTS staff_id TEXT`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_admin_users_staff_id ON admin_users(staff_id)`);
  // 安全 backfill：只在「staff 那邊有唯一同名」且「user 這邊也只有一筆同名」時才連動，
  // 避免把同名員工 / 同名帳號互相錯接（Task #81 code review fix）。
  await pool.query(`
    UPDATE admin_users u
       SET staff_id = s.id
      FROM admin_staff s
     WHERE u.staff_id IS NULL
       AND u.name = s.name
       AND (SELECT COUNT(*) FROM admin_staff  s2 WHERE s2.name = u.name) = 1
       AND (SELECT COUNT(*) FROM admin_users  u2 WHERE u2.name = u.name) = 1
  `);
  // Task #53：admin_staff 增加覆寫旗標（後台勾啟用後 Ragic 不再覆蓋）
  await pool.query(`ALTER TABLE admin_staff ADD COLUMN IF NOT EXISTS active_overridden_at TIMESTAMPTZ`);

  // Workstream A（救生員疊加身份 + A0/A0.5 既有雙重身份 bug 修復）：
  // is_coach / is_counter / is_lifeguard 各自獨立追蹤 Ragic 應徵職務關鍵字命中情形，
  // 不互相覆蓋（見 server/services/ragicAdmin.js ROLE_MATCH 判斷）。
  // lifeguard_active / lifeguard_active_overridden_at 僅保留舊 schema 相容；救生員不另設啟用狀態。
  await pool.query(`ALTER TABLE admin_staff ADD COLUMN IF NOT EXISTS is_coach BOOLEAN NOT NULL DEFAULT FALSE`);
  await pool.query(`ALTER TABLE admin_staff ADD COLUMN IF NOT EXISTS is_counter BOOLEAN NOT NULL DEFAULT FALSE`);
  await pool.query(`ALTER TABLE admin_staff ADD COLUMN IF NOT EXISTS is_lifeguard BOOLEAN NOT NULL DEFAULT FALSE`);
  await pool.query(`ALTER TABLE admin_staff ADD COLUMN IF NOT EXISTS lifeguard_active BOOLEAN NOT NULL DEFAULT FALSE`);
  await pool.query(`ALTER TABLE admin_staff ADD COLUMN IF NOT EXISTS lifeguard_active_overridden_at TIMESTAMPTZ`);
  await pool.query(`ALTER TABLE admin_staff ADD COLUMN IF NOT EXISTS line_uid TEXT`);

  // Task #54：admin_venues 增加欄位級覆寫旗標 — 後台手動編輯過的欄位，
  // Ragic 同步（POST /venues/sync-ragic）第二階段寫入時會跳過。
  // line_token 不在 Ragic 範圍，免追蹤。
  for (const f of ['name','address','bank_institution_name','bank_branch_name','account_holder','account_number','is_active']) {
    await pool.query(`ALTER TABLE admin_venues ADD COLUMN IF NOT EXISTS ${f}_overridden_at TIMESTAMPTZ`);
  }

  // Task #53：載入效能 — 列表常依 active / venue 過濾
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_admin_staff_active ON admin_staff(active)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_admin_staff_venue ON admin_staff(venue_id)`);
  await pool.query(`
    DO $$
    BEGIN
      WITH ranked AS (
        SELECT id, ROW_NUMBER() OVER (
                 PARTITION BY line_uid ORDER BY updated_at DESC NULLS LAST, id
               ) AS rn
          FROM admin_staff
         WHERE NULLIF(TRIM(line_uid), '') IS NOT NULL
      )
      UPDATE admin_staff SET line_uid = NULL, last_synced_at = NOW()
       WHERE id IN (SELECT id FROM ranked WHERE rn > 1);

      IF NOT EXISTS (
        SELECT line_uid FROM admin_staff WHERE NULLIF(TRIM(line_uid), '') IS NOT NULL
        GROUP BY line_uid HAVING COUNT(*) > 1
      ) THEN
        CREATE UNIQUE INDEX IF NOT EXISTS uq_admin_staff_line_uid
          ON admin_staff(line_uid) WHERE NULLIF(TRIM(line_uid), '') IS NOT NULL;
      END IF;
    END $$;
  `);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_admin_users_active ON admin_users(is_active)`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_admin_users_active_venue ON admin_users(is_active, venue_id)`);

  // Task #90：admin_staff_venues 中間表（一員工 ↔ 多場館），idempotent
  await pool.query(`
    CREATE TABLE IF NOT EXISTS admin_staff_venues (
      staff_id TEXT NOT NULL REFERENCES admin_staff(id) ON DELETE CASCADE,
      venue_id TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (staff_id, venue_id)
    )`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_admin_staff_venues_venue ON admin_staff_venues(venue_id)`);
  // 一次性 backfill：把 admin_staff.venue_id 既有單筆值帶進中間表（idempotent）
  await pool.query(`
    INSERT INTO admin_staff_venues (staff_id, venue_id)
    SELECT s.id, s.venue_id
      FROM admin_staff s
     WHERE s.venue_id IS NOT NULL AND s.venue_id <> ''
       AND NOT EXISTS (
         SELECT 1 FROM admin_staff_venues sv
          WHERE sv.staff_id = s.id AND sv.venue_id = s.venue_id
       )
  `);

  // Ragic Webhook 每一次請求的紀錄（含被拒的），見 services/ragicWebhookAttempts.js。
  // 2026-09-23 發布後在 Ragic 改資料卻「沒進來」，被拒的請求又不留痕跡，分不出沒送還是被擋。
  // 不存密碼與內容本身。發布前要先在 dev 庫建好，否則下次 Publish 會提議 DROP。
  await pool.query(`
    CREATE TABLE IF NOT EXISTS ragic_webhook_attempts (
      id           BIGSERIAL PRIMARY KEY,
      received_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      method       TEXT NOT NULL,
      sheet_code   TEXT,
      status       INTEGER NOT NULL,
      outcome      TEXT NOT NULL,
      content_type TEXT,
      body_kind    TEXT,
      body_bytes   INTEGER,
      id_count     INTEGER,
      user_agent   TEXT
    )`);
  await pool.query(`CREATE INDEX IF NOT EXISTS idx_ragic_webhook_attempts_received ON ragic_webhook_attempts(received_at DESC)`);
}

async function seedIfEmpty() {
  // Users — 在 production 必須提供 ADMIN_BOOTSTRAP_PASSWORD（由 operator 設定的強密碼），
  // 不允許 well-known 弱密碼帶進 production。
  const u = await pool.query('SELECT COUNT(*)::int AS n FROM admin_users');
  if (u.rows[0].n === 0) {
    const bootstrapPwd = process.env.ADMIN_BOOTSTRAP_PASSWORD;
    if (IS_PROD && !bootstrapPwd) {
      console.warn(
        '[admin bootstrap] SKIPPED admin_users seed in production: ' +
        '請在 Replit Secrets 設定 ADMIN_BOOTSTRAP_PASSWORD（將會套用到 admin/staff 兩個 seed 帳號）後再重新啟動。' +
        '若已透過其他方式建立第一個 admin 帳號，可忽略此警告。'
      );
    } else {
      // Task #68：ADMIN_BOOTSTRAP_PASSWORD 只在 production 套用，避免 dev DB 被
      // 強密碼覆寫造成「admin/admin 進不去」的混淆。dev 永遠用 DEFAULT_USERS 內的
      // 弱密碼（admin/staff = 帳號）方便開發 / 自動化測試。
      const useEnvPwd = IS_PROD && !!bootstrapPwd;
      for (const x of DEFAULT_USERS) {
        const pwd = useEnvPwd ? bootstrapPwd : x.password;
        const hash = await bcrypt.hash(pwd, 10);
        await pool.query(
          `INSERT INTO admin_users (id, username, password_hash, name, role, venue_id)
           VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING`,
          [x.id, x.username, hash, x.name, x.role, x.venue_id]
        );
      }
      if (useEnvPwd) {
        console.log('[admin bootstrap] seeded admin_users (2 accounts, password = ADMIN_BOOTSTRAP_PASSWORD)');
      } else {
        console.log('[admin bootstrap] seeded admin_users (2 dev accounts: admin/staff with weak passwords — NODE_ENV != production)');
      }
    }
  }

  // Venues
  const v = await pool.query('SELECT COUNT(*)::int AS n FROM admin_venues');
  if (v.rows[0].n === 0) {
    for (const x of DEFAULT_VENUES) {
      await pool.query(
        `INSERT INTO admin_venues (id, code, name, address, line_token, bank_institution_name, bank_branch_name, account_holder, account_number)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (id) DO NOTHING`,
        [x.id, x.code, x.name, x.address, x.line_token, x.bank_institution_name, x.bank_branch_name, x.account_holder, x.account_number]
      );
    }
    console.log('[admin bootstrap] seeded admin_venues (3 venues)');
  }

  // Staff
  const s = await pool.query('SELECT COUNT(*)::int AS n FROM admin_staff');
  if (s.rows[0].n === 0) {
    for (const x of DEFAULT_STAFF) {
      await pool.query(
        `INSERT INTO admin_staff (id, name, role, venue_id, phone, is_senior, multiplier, active)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING`,
        [x.id, x.name, x.role, x.venue_id, x.phone, x.is_senior, x.multiplier, x.active]
      );
    }
    console.log('[admin bootstrap] seeded admin_staff (6 records)');
  }

  // Settings
  const st = await pool.query('SELECT COUNT(*)::int AS n FROM admin_settings');
  if (st.rows[0].n === 0) {
    for (const [k, val] of Object.entries(DEFAULT_SETTINGS)) {
      await pool.query(
        `INSERT INTO admin_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING`,
        [k, val]
      );
    }
    console.log('[admin bootstrap] seeded admin_settings (7 keys)');
  }

  // Course intros
  const c = await pool.query('SELECT COUNT(*)::int AS n FROM admin_course_intros');
  if (c.rows[0].n === 0) {
    for (const x of DEFAULT_COURSE_INTROS) {
      await pool.query(
        `INSERT INTO admin_course_intros (course_type, title, body, image_url)
         VALUES ($1,$2,$3,$4) ON CONFLICT (course_type) DO NOTHING`,
        [x.course_type, x.title, x.body, x.image_url]
      );
    }
    console.log('[admin bootstrap] seeded admin_course_intros (3 types)');
  }

  // Enrollments + audit logs — 假資料一律不得進 production：即使 admin_enrollments
  // 因故清空（如清理測試資料後），也不該在正式站重新塞入 24 筆假客戶報名紀錄。
  if (IS_PROD) {
    console.log('[admin bootstrap] SKIPPED admin_enrollments demo seed (NODE_ENV=production)');
  } else {
    const e = await pool.query('SELECT COUNT(*)::int AS n FROM admin_enrollments');
    if (e.rows[0].n === 0) {
      for (const x of DEFAULT_ENROLLMENTS) {
        await pool.query(
          `INSERT INTO admin_enrollments
           (id, parent_name, parent_phone, students, coach, venue_id, course_type,
            original_price, final_price, transfer_last_5, status, submitted_at,
            total_sessions, used_sessions, refund_amount)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
           ON CONFLICT (id) DO NOTHING`,
          [x.id, x.parent_name, x.parent_phone, x.students, x.coach, x.venue_id, x.course_type,
           x.original_price, x.final_price, x.transfer_last_5, x.status, x.submitted_at,
           x.total_sessions || null, x.used_sessions || null, x.refund_amount || null]
        );
        for (const a of x.audit_logs) {
          await pool.query(
            `INSERT INTO admin_enrollment_audit_logs (enrollment_id, at, action, by_user, reason, refund_amount)
             VALUES ($1,$2,$3,$4,$5,$6)`,
            [x.id, a.at, a.action, a.by, a.reason || null, a.refund_amount || null]
          );
        }
      }
      console.log(`[admin bootstrap] seeded admin_enrollments (${DEFAULT_ENROLLMENTS.length} records)`);
    }
  }

  // Today / Cancelled sessions demo 種子：僅限非 production（U13 修正——這兩張舊示範表
  // 先前無條件在空表時種 demo 列，正式環境的「上課記錄查詢／扣課復活」因此永遠顯示
  // 測試殘留）。production 改為反向清除既有 demo 固定 id（idempotent，重啟即自動消失）。
  if (IS_PROD) {
    const delT = await pool.query(
      `DELETE FROM admin_today_sessions WHERE id IN ('SE001','SE002','SE003','SE004')`
    );
    const delC = await pool.query(
      `DELETE FROM admin_cancelled_sessions WHERE id IN ('SX001','SX002')`
    );
    if (delT.rowCount || delC.rowCount) {
      console.log(`[admin bootstrap] removed legacy demo sessions (today=${delT.rowCount}, cancelled=${delC.rowCount}) — NODE_ENV=production`);
    }
  } else {
    // Today sessions
    const ts = await pool.query('SELECT COUNT(*)::int AS n FROM admin_today_sessions');
    if (ts.rows[0].n === 0) {
      for (const x of DEFAULT_TODAY_SESSIONS) {
        await pool.query(
          `INSERT INTO admin_today_sessions (id, date, start_time, end_time, venue_id, coach, students, course_type, checkin_status)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (id) DO NOTHING`,
          [x.id, x.date, x.start_time, x.end_time, x.venue_id, x.coach, x.students, x.course_type, x.checkin_status]
        );
      }
      console.log('[admin bootstrap] seeded admin_today_sessions (4 sessions)');
    }

    // Cancelled sessions
    const cs = await pool.query('SELECT COUNT(*)::int AS n FROM admin_cancelled_sessions');
    if (cs.rows[0].n === 0) {
      for (const x of DEFAULT_CANCELLED_SESSIONS) {
        await pool.query(
          `INSERT INTO admin_cancelled_sessions (id, date, start_time, period_id, parent_name, coach, venue_id, refunded)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING`,
          [x.id, x.date, x.start_time, x.period_id, x.parent_name, x.coach, x.venue_id, x.refunded]
        );
      }
      console.log('[admin bootstrap] seeded admin_cancelled_sessions (2 records)');
    }
  }
}

async function bootstrap() {
  try {
    await ensureSchema();
    await seedIfEmpty();
    console.log('[admin bootstrap] ready (admin_* tables verified)');
  } catch (err) {
    console.error('[admin bootstrap] FAILED:', err.message);
    throw err;
  }
}

module.exports = { bootstrap };
