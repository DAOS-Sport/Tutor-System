'use strict';
/**
 * 定價區＝家長可以互通的場館範圍（同區各館互通，不同區分開）。
 * 沒填館別、館別已停用時無從判斷是哪一區，一律放行；還沒設定定價區的館只跟自己同區。
 */

const VENUE_OUT_OF_ZONE = {
  error: '這個場館不在您的館別可報名範圍，請先確認個人資料的館別或洽櫃檯',
  code: 'VENUE_OUT_OF_ZONE',
};

async function isVenueOpenToParent(db, parentId, venueId) {
  const r = await db.query(
    `SELECT 1
       FROM parents p
       JOIN venues home ON home.id = p.primary_venue_id AND home.is_active
       JOIN venues target ON target.id = $2
      WHERE p.id = $1
        AND target.id <> home.id
        AND (target.pricing_zone_id = home.pricing_zone_id) IS NOT TRUE`,
    [parentId, venueId]
  );
  return r.rowCount === 0;
}

// 場館（SQL 運算式）跟操作者的場館都不同區。scopeParam＝場館清單的參數位置，值為 null＝不限（恆為 false）。
const venueOutsideScopeSql = (venueExpr, scopeParam) => `EXISTS (
  SELECT 1 FROM venues xv
   WHERE xv.id = ${venueExpr} AND xv.is_active
     AND xv.id <> ALL($${scopeParam}::text[])
     AND NOT EXISTS (SELECT 1 FROM venues sv
                      WHERE sv.id = ANY($${scopeParam}::text[]) AND sv.pricing_zone_id = xv.pricing_zone_id))`;

module.exports = { VENUE_OUT_OF_ZONE, isVenueOpenToParent, venueOutsideScopeSql };
