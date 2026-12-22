/**
 * 推薦連結要帶入報名頁的場館。
 * 家長有館別時，只換到教練在同一個定價區任教的場館；沒有的話留在自己館別並回 blocked。
 * 沒填館別、館別已停用（不在清單裡）、後端沒回定價區欄位、教練沒有場館資料：
 * 沿用教練的場館清單決定（不在清單就取第一個）。
 */
export function referralVenue(venues, homeVenueId, coachVenueIds) {
  const to = (venueId, blocked = false) => ({ venueId, blocked });
  const homeId = homeVenueId || '';
  if (!coachVenueIds.length || coachVenueIds.includes(homeId)) return to(homeId);
  const zoneOf = (id) => (venues || []).find((v) => v.id === id)?.pricing_zone_id;
  const zone = zoneOf(homeId);
  if (zone === undefined) return to(coachVenueIds[0]);
  const sameZone = zone === null ? undefined : coachVenueIds.find((id) => zoneOf(id) === zone);
  return sameZone ? to(sameZone) : to(homeId, true);
}
