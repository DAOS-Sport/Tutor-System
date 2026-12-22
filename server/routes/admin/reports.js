/**
 * 報表 (F-M01)
 *   GET /api/admin/reports/revenue          ?from=&to=&coachId=&venueId=&courseType=
 *   GET /api/admin/reports/sessions         ?from=&to=&venueId=&coachId=
 *   GET /api/admin/reports/discounts        ?from=&to=&venueId=
 *   GET /api/admin/reports/mgm-conversion   ?from=&to=&venueId=
 *   GET /api/admin/reports/learning-completion  ?from=&to=&venueId=
 *
 * 預設區間：最近 30 天。staff 強制鎖自己 venue。
 */
const express = require('express');
const { pool } = require('../../models/db');
const { requireAdminAuth, getScopedVenueIds } = require('../../middlewares/adminAuth');
// F-A06：權限改由「角色權限管理」的設定決定，不再寫死角色清單。
const { requireResource } = require('../../middlewares/requireResource');
const { formatPlainDate, taipeiToday } = require('../../utils/dateTime');
// 報表區間一律以台北日曆日切（Issue #11）。`created_at::date` 與 CURRENT_DATE 吃的是
// DB 連線的 TimeZone：models/db.js 有釘 Asia/Taipei，但那是連線設定不是查詢語意，
// 任何沒釘的連線（psql、報表腳本、其他雲端環境）就會把台北 00:00–08:00 的單算到前一天。
const { taipeiDate: tpDate, taipeiToday: tpTodaySql } = require('../../utils/sessionDateSql');

const router = express.Router();
router.use(requireAdminAuth, requireResource('reports'));

function parseRange(q) {
  const to = q.to || taipeiToday();
  const from = q.from || (() => {
    const d = new Date(`${to}T00:00:00+08:00`); d.setUTCDate(d.getUTCDate() - 30);
    return formatPlainDate(d);
  })();
  return { from, to };
}

/**
 * Task #90：回傳 { venueIds: string[] | null }
 *  - null → admin 未指定 venueId（不過濾）
 *  - 陣列 → 套 WHERE xxx.venue_id = ANY($n::text[])
 *  manager/staff 鎖自己所屬全部場館；admin 可在 query.venueId 縮小成單筆。
 */
function venueScope(req) {
  const scope = getScopedVenueIds(req);
  if (!scope) {
    if (req.query.venueId) return [String(req.query.venueId)];
    return null;
  }
  if (req.query.venueId && scope.includes(String(req.query.venueId))) {
    return [String(req.query.venueId)];
  }
  return scope;
}

// 給報表頁的篩選下拉用：manager 可呼叫的輕量教練清單（admin staff 端點需 admin role）
router.get('/coach-options', async (req, res) => {
  try {
    // 非 admin 只列自己場館的教練（歸屬條件同 staff.js 的 GET /coaches）。
    // 報表一律排除待分配教練，選單也不列。
    const scope = getScopedVenueIds(req);
    const r = await pool.query(
      `SELECT c.id, c.name FROM coaches c
        WHERE c.is_active IS NOT FALSE AND COALESCE(c.is_placeholder, FALSE) = FALSE
          ${scope ? `AND (
            EXISTS (SELECT 1 FROM coach_venues cv WHERE cv.coach_id = c.id AND cv.venue_id = ANY($1::text[]))
            OR EXISTS (SELECT 1 FROM admin_staff s
                        WHERE s.id = c.ragic_employee_id
                          AND (s.venue_id = ANY($1::text[])
                               OR EXISTS (SELECT 1 FROM admin_staff_venues sv
                                           WHERE sv.staff_id = s.id AND sv.venue_id = ANY($1::text[]))))
          )` : ''}
        ORDER BY c.name`,
      scope ? [scope] : []
    );
    res.json(r.rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/revenue', async (req, res) => {
  try {
    const { from, to } = parseRange(req.query);
    const venueIds = venueScope(req);
    const conds = [`${tpDate('cp.created_at')} BETWEEN $1::date AND $2::date`, `COALESCE(co.is_placeholder, FALSE) = FALSE`];
    const args = [from, to];
    if (venueIds) { args.push(venueIds); conds.push(`cp.venue_id = ANY($${args.length}::text[])`); }
    if (req.query.coachId) { args.push(req.query.coachId); conds.push(`cp.coach_id = $${args.length}`); }
    if (req.query.courseType) { args.push(Number(req.query.courseType)); conds.push(`cp.course_type = $${args.length}`); }
    const r = await pool.query(
      `SELECT cp.venue_id, cp.coach_id, co.name AS coach_name, cp.course_type,
              COUNT(*)::int AS period_count,
              COALESCE(SUM(cp.original_price),0)::numeric AS original_total,
              COALESCE(SUM(cp.final_price),0)::numeric    AS final_total
         FROM course_periods cp
         JOIN coaches co ON co.id = cp.coach_id
        WHERE ${conds.join(' AND ')}
        GROUP BY cp.venue_id, cp.coach_id, co.name, cp.course_type
        ORDER BY final_total DESC`,
      args
    );
    res.json({ from, to, rows: r.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/sessions', async (req, res) => {
  try {
    const { from, to } = parseRange(req.query);
    const venueIds = venueScope(req);
    const conds = [`${tpDate('cp.created_at')} <= $2::date`, `COALESCE(co.is_placeholder, FALSE) = FALSE`];
    const args = [from, to];
    if (venueIds) { args.push(venueIds); conds.push(`cp.venue_id = ANY($${args.length}::text[])`); }
    if (req.query.coachId) { args.push(req.query.coachId); conds.push(`cp.coach_id = $${args.length}`); }
    const r = await pool.query(
      `SELECT cp.venue_id, cp.coach_id, co.name AS coach_name,
              SUM(cp.used_sessions)::int AS used,
              SUM(cp.total_sessions - cp.used_sessions)::int AS remaining,
              SUM(CASE WHEN cp.expires_at < ${tpTodaySql()} THEN (cp.total_sessions - cp.used_sessions) ELSE 0 END)::int AS expired,
              SUM(CASE WHEN ${tpDate('cp.created_at')} BETWEEN $1::date AND $2::date THEN cp.total_sessions ELSE 0 END)::int AS new_this_period
         FROM course_periods cp JOIN coaches co ON co.id = cp.coach_id
        WHERE ${conds.join(' AND ')}
        GROUP BY cp.venue_id, cp.coach_id, co.name
        ORDER BY used DESC`,
      args
    );
    res.json({ from, to, rows: r.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/discounts', async (req, res) => {
  try {
    const { from, to } = parseRange(req.query);
    const venueIds = venueScope(req);
    const conds = [`${tpDate('pu.created_at')} BETWEEN $1::date AND $2::date`];
    const args = [from, to];
    if (venueIds) {
      args.push(venueIds);
      // Task #90：scoped users（manager/staff）只能看歸屬於自己場館的折抵；
      // venue 未知（cp.venue_id IS NULL）→ 視為跨範圍資料，僅 admin 看得到。
      conds.push(`cp.venue_id = ANY($${args.length}::text[])`);
    }
    const r = await pool.query(
      `SELECT p.id, p.name, p.coupon_code, p.type,
              COUNT(*)::int AS use_count,
              COALESCE(SUM(pu.discount_amount),0)::int AS discount_total,
              COALESCE(SUM(pu.original_price),0)::int  AS original_total,
              COALESCE(SUM(pu.final_price),0)::int     AS final_total
         FROM promotion_usages pu
         JOIN promotions p ON p.id = pu.promotion_id
         LEFT JOIN course_periods cp ON cp.id = pu.course_period_id
        WHERE ${conds.join(' AND ')}
        GROUP BY p.id, p.name, p.coupon_code, p.type
        ORDER BY use_count DESC`,
      args
    );
    res.json({ from, to, rows: r.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/mgm-conversion', async (req, res) => {
  try {
    const { from, to } = parseRange(req.query);
    const venueIds = venueScope(req);
    const args = [from, to];
    const conds = [];
    if (req.query.coachId) { args.push(req.query.coachId); conds.push(`rr.coach_id = $${args.length}`); }
    if (venueIds) {
      args.push(venueIds);
      // venue 由 referee enrollment 對應 admin_enrollments.venue_id 推得
      conds.push(`EXISTS (SELECT 1 FROM admin_enrollments ae
                            WHERE ae.id = rr.experience_enrollment_id AND ae.venue_id = ANY($${args.length}::text[]))`);
    }
    const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';
    const r = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE ${tpDate('rr.created_at')} BETWEEN $1::date AND $2::date)::int AS total_links,
         COUNT(*) FILTER (WHERE ${tpDate('rr.registered_at')} BETWEEN $1::date AND $2::date)::int AS registered,
         COUNT(*) FILTER (WHERE ${tpDate('rr.trial_paid_at')} BETWEEN $1::date AND $2::date)::int AS trial_paid,
         COUNT(*) FILTER (WHERE ${tpDate('rr.checked_in_at')} BETWEEN $1::date AND $2::date)::int AS checked_in,
         COUNT(*) FILTER (WHERE ${tpDate('rr.reward_issued_at')} BETWEEN $1::date AND $2::date)::int AS rewarded
       FROM referral_records rr
       ${where}`,
      args
    );
    const k = r.rows[0];
    const safe = (n, d) => (d > 0 ? Number((n / d * 100).toFixed(1)) : 0);
    res.json({
      from, to,
      kpis: k,
      conversion: {
        register_rate: safe(k.registered, k.total_links),
        trial_rate:    safe(k.trial_paid, k.registered),
        checkin_rate:  safe(k.checked_in, k.trial_paid),
        reward_rate:   safe(k.rewarded,   k.checked_in),
      },
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/learning-completion', async (req, res) => {
  try {
    const { from, to } = parseRange(req.query);
    const venueIds = venueScope(req);
    const conds = [
      `${tpDate('cp.created_at')} BETWEEN $1::date AND $2::date`,
      `co.is_senior = TRUE`,
      `COALESCE(co.is_placeholder, FALSE) = FALSE`,
    ];
    const args = [from, to];
    if (venueIds) { args.push(venueIds); conds.push(`cp.venue_id = ANY($${args.length}::text[])`); }
    if (req.query.coachId) { args.push(req.query.coachId); conds.push(`cp.coach_id = $${args.length}`); }
    const r = await pool.query(
      `SELECT cp.coach_id, co.name AS coach_name,
              COUNT(DISTINCT cp.id)::int AS periods,
              COUNT(DISTINCT lp.course_period_id) FILTER (WHERE lp.status='published')::int AS plans_published,
              COUNT(cs.id)::int AS sessions_count,
              COUNT(sr.id) FILTER (WHERE sr.status='submitted')::int AS records_submitted
         FROM course_periods cp
         JOIN coaches co ON co.id = cp.coach_id
         LEFT JOIN lesson_plans lp ON lp.course_period_id = cp.id
         LEFT JOIN course_sessions cs ON cs.course_period_id = cp.id AND cs.status IN ('completed','confirmed')
         LEFT JOIN session_records sr ON sr.course_session_id = cs.id
        WHERE ${conds.join(' AND ')}
        GROUP BY cp.coach_id, co.name
        ORDER BY records_submitted DESC`,
      args
    );
    const rows = r.rows.map((x) => ({
      ...x,
      plan_rate: x.periods > 0 ? Number((x.plans_published / x.periods * 100).toFixed(1)) : 0,
      record_rate: x.sessions_count > 0 ? Number((x.records_submitted / x.sessions_count * 100).toFixed(1)) : 0,
    }));
    res.json({ from, to, rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
