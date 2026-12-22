'use strict';
/**
 * Z03 整理表的場館範圍。館別存的是 Ragic 原文（venue_raw，通常是館名），
 * 要先對應到本地場館代號才能跟後台帳號的 venue_ids 比；對不到場館的只有 admin 看得到。
 */
const { pool } = require('../models/db');
const { getScopedVenueIds, isVenueInScope } = require('../middlewares/adminAuth');
const { loadVenuesMap, resolveVenueId } = require('./parentSync');

async function venueRawInScope(req, venueRaw) {
  return isVenueInScope(req, await resolveVenueId(pool, venueRaw));
}

/** 目前帳號看得到的館別原文；admin 回 null（不限）。 */
async function scopedVenueRaws(req) {
  if (getScopedVenueIds(req) === null) return null;
  const venues = await loadVenuesMap(pool);
  const { rows } = await pool.query('SELECT DISTINCT venue_raw FROM ragic_z03_records WHERE venue_raw IS NOT NULL');
  const raws = [];
  for (const { venue_raw: raw } of rows) {
    if (isVenueInScope(req, await resolveVenueId(pool, raw, venues))) raws.push(raw);
  }
  return raws;
}

/** 這些記錄是否都存在而且在範圍內；admin 不查。 */
async function recordsInScope(req, ids) {
  const raws = await scopedVenueRaws(req);
  if (raws === null) return true;
  const wanted = [...new Set(ids.map(String))];
  if (!wanted.every((id) => /^\d{1,18}$/.test(id))) return false;
  const r = await pool.query(
    'SELECT COUNT(*)::int AS n FROM ragic_z03_records WHERE id = ANY($1::bigint[]) AND venue_raw = ANY($2::text[])',
    [wanted, raws]
  );
  return r.rows[0].n === wanted.length;
}

module.exports = { venueRawInScope, scopedVenueRaws, recordsInScope };
