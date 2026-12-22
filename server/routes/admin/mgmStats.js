/**
 * /api/admin/mgm-stats — F-M10 MGM 統計報表
 *   GET /                 ?coachId= &venueId= &from=YYYY-MM-DD &to=YYYY-MM-DD
 *      → { total, byStatus, conversionRate, coachRanking[] }
 *   非 admin 只算歸屬自己場館的推薦：體驗課報名館別 → 被推薦家長主館 → 推薦家長主館，
 *   三者都沒有才看教練任教館。
 */
const express = require('express');
const { pool } = require('../../models/db');
const { requireAdminAuth, getScopedVenueIds, isVenueInScope } = require('../../middlewares/adminAuth');
// F-A06：權限改由「角色權限管理」的設定決定，不再寫死角色清單。
const { requireResource } = require('../../middlewares/requireResource');
const { taipeiDayStart } = require('../../utils/sessionDateSql');

const router = express.Router();
router.use(requireAdminAuth, requireResource('mgm-stats'));

function isISO(d) { return /^\d{4}-\d{2}-\d{2}$/.test(String(d || '')); }

// 一筆推薦歸屬哪個場館。用子查詢而非 JOIN，跨館教練的紀錄不會重複計算。
const referralInVenuesSql = (n) => `(SELECT CASE WHEN x.venue_id IS NOT NULL THEN x.venue_id = ANY($${n}::text[])
    ELSE EXISTS (SELECT 1 FROM coach_venues cv WHERE cv.coach_id = rr.coach_id AND cv.venue_id = ANY($${n}::text[])) END
  FROM (SELECT COALESCE(
    (SELECT ae.venue_id FROM admin_enrollments ae WHERE ae.id = rr.experience_enrollment_id),
    (SELECT p.primary_venue_id FROM parents p WHERE p.id = rr.referee_parent_id),
    (SELECT p.primary_venue_id FROM parents p WHERE p.id = rr.referrer_parent_id)
  ) AS venue_id) x)`;

router.get('/', async (req, res) => {
  try {
    const { coachId, venueId, from, to } = req.query || {};
    const where = ['1=1'];
    const args = [];
    if (coachId) { args.push(coachId); where.push(`rr.coach_id = $${args.length}`); }
    // 起訖日是台北日曆日：轉成台北 00:00 的絕對時刻再比，不吃 DB 連線 TimeZone（Issue #11）。
    if (isISO(from)) { args.push(from); where.push(`rr.created_at >= ${taipeiDayStart(`$${args.length}`)}`); }
    if (isISO(to))   { args.push(to);   where.push(`rr.created_at <  ${taipeiDayStart(`$${args.length}::date + 1`)}`); }
    let venueJoin = '';
    const scope = getScopedVenueIds(req);
    if (scope) {
      // 指定範圍外的場館 → 空陣列，什麼都對不到。
      let venues = scope;
      if (venueId) venues = isVenueInScope(req, venueId) ? [String(venueId)] : [];
      args.push(venues);
      where.push(referralInVenuesSql(args.length));
    } else if (venueId) {
      args.push(venueId);
      venueJoin = `JOIN coach_venues cv ON cv.coach_id = rr.coach_id AND cv.venue_id = $${args.length}`;
    }

    const total = await pool.query(
      `SELECT COUNT(*)::int AS n FROM referral_records rr ${venueJoin} WHERE ${where.join(' AND ')}`,
      args
    );
    const byStatus = await pool.query(
      `SELECT rr.status, COUNT(*)::int AS n FROM referral_records rr ${venueJoin}
        WHERE ${where.join(' AND ')} GROUP BY rr.status`,
      args
    );
    const ranking = await pool.query(
      `SELECT c.id AS coach_id, c.name AS coach_name,
              COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE rr.status = 'reward_issued')::int AS rewarded
         FROM referral_records rr
         JOIN coaches c ON c.id = rr.coach_id
         ${venueJoin}
        WHERE ${where.join(' AND ')}
     GROUP BY c.id, c.name
     ORDER BY total DESC, rewarded DESC
        LIMIT 50`,
      args
    );

    const counts = byStatus.rows.reduce((m, x) => { m[x.status] = x.n; return m; }, {});
    const t = total.rows[0].n;
    const issued = counts.reward_issued || 0;
    res.json({
      total: t,
      byStatus: {
        pending: counts.pending || 0,
        registered: counts.registered || 0,
        trial_paid: counts.trial_paid || 0,
        checked_in: counts.checked_in || 0,
        reward_issued: issued,
      },
      conversionRate: t > 0 ? Math.round((issued / t) * 1000) / 10 : 0, // %
      coachRanking: ranking.rows,
    });
  } catch (err) {
    console.error('[admin/mgm-stats]', err);
    res.status(500).json({ error: 'mgm-stats failed' });
  }
});

module.exports = router;
