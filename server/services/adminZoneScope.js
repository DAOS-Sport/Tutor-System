'use strict';
/**
 * 後台左上角的「地區」切換：管理職選了某個定價區，讀取範圍就縮到那一區的場館。
 * 只縮小、不放寬，也只影響讀取；寫入仍照帳號原本的權限判斷。
 */
const { pool } = require('../models/db');
const { cleanVenueList } = require('./coachVenueScope');

const ZONE_HEADER = 'x-admin-zone';
const ZONE_ROLES = ['admin', 'manager'];

/** 這次請求所選地區的場館；null＝沒有切換。選了不存在的區回空陣列。 */
async function selectedZoneVenueIds(req) {
  const zone = String(req.headers[ZONE_HEADER] || '').trim();
  if (!zone || !['GET', 'HEAD'].includes(req.method) || !ZONE_ROLES.includes(req.adminUser.role)) return null;
  const r = await pool.query('SELECT id FROM venues WHERE pricing_zone_id::text = $1', [zone]);
  return r.rows.map((v) => v.id).filter((id) => ownsVenue(req.adminUser, id));
}

/** 這個帳號可以切換的地區：有場館、而且至少一館是自己負責的。非管理職沒有。 */
async function zoneOptions(user) {
  if (!ZONE_ROLES.includes(user.role)) return [];
  const r = await pool.query(
    `SELECT z.id, z.name, array_agg(v.id ORDER BY v.id) AS venue_ids
       FROM pricing_zones z JOIN venues v ON v.pricing_zone_id = z.id
      GROUP BY z.id, z.name, z.sort_order
      ORDER BY z.sort_order, z.id`
  );
  return r.rows
    .filter((z) => z.venue_ids.some((id) => ownsVenue(user, id)))
    .map(({ id, name }) => ({ id, name }));
}

function ownsVenue(user, venueId) {
  return user.role === 'admin' || cleanVenueList(user.venue_ids).includes(venueId);
}

module.exports = { selectedZoneVenueIds, zoneOptions };
