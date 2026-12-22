/**
 * 家長選場館時可以選的清單：已開放報名，而且跟自己的館別同一個定價區。
 * 館別所屬的區還沒設定（pricing_zone_id 為 null）時回空清單，不退回顯示別區。
 * 沒填館別、或館別已停用（不在清單裡）時無從判斷是哪一區，全部列出。
 */
export function venuesForParent(venues, homeVenueId) {
  const all = venues || [];
  const open = all.filter((v) => v.purchasable !== false);
  const home = all.find((v) => v.id === homeVenueId);
  if (!home || home.pricing_zone_id === undefined) return open;
  if (home.pricing_zone_id === null) return [];
  return open.filter((v) => v.pricing_zone_id === home.pricing_zone_id);
}

/** 網址帶來的場館（舊連結、別人轉傳）是不是跟自己的館別不同區；判斷不了就當作可以。 */
export function venueOutOfParentZone(venues, venueId, homeVenueId) {
  if (!homeVenueId || venueId === homeVenueId) return false;
  const find = (id) => (venues || []).find((v) => v.id === id);
  const home = find(homeVenueId);
  const target = find(venueId);
  if (!home || !target || home.pricing_zone_id === undefined) return false;
  return home.pricing_zone_id === null || home.pricing_zone_id !== target.pricing_zone_id;
}
