/**
 * 首頁、體驗課入口要照家長館別查什麼。
 * venueId 為 null：沒填館別，或館別已停用（不在清單裡）→ 維持不分館的查法。
 * closed：館別所屬的區還沒設定 → 沒有課別可列，不退回顯示別區。
 */
const NO_VENUE = { venueId: null, closed: false };

export function homeVenueScope(venues, homeVenueId) {
  const home = (venues || []).find((v) => v.id === homeVenueId);
  if (!home || home.pricing_zone_id === undefined) return NO_VENUE;
  return { venueId: home.id, closed: home.pricing_zone_id === null };
}

export async function loadHomeVenueScope(listVenues, homeVenueId) {
  if (!homeVenueId) return NO_VENUE;
  return homeVenueScope(await listVenues(), homeVenueId);
}

export async function listTypesForHome(scope, listTypes) {
  return scope.closed ? [] : listTypes(scope.venueId);
}

export function coachListErrorMessage(err) {
  return err?.response?.data?.code === 'COURSE_TYPE_NOT_IN_ZONE'
    ? '這個場館沒有開設這個課別'
    : '教練清單載入失敗';
}
