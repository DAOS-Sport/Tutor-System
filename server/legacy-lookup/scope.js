'use strict';
const VENUE_ALIASES = Object.freeze({
  '三重館': '三重商工', '商工課程': '三重商工',
  '新北館': '新北高中', '新北課程': '新北高中',
  '三民館': '三民高中', '三民課程': '三民高中',
});
// 竹科的包由另一份資料匯入（id 都是 hsinchu- 開頭），三蘆的整份匯入與核對都不碰它。
const OWN_IMPORT_SQL = "id NOT LIKE 'hsinchu-%'";
function scopeBranch(course) {
  const branch = String(course.branch || '').trim();
  return branch || VENUE_ALIASES[String(course.oldBranch || '').trim()] || null;
}
function filterOrderVisibility(row, allowedIds, allowedRefs) {
  const ids = new Set([row.match.enrollment_id, ...row.match.candidates].filter(Boolean).map(String));
  const match = { ...row.match, enrollment_id: allowedIds.has(String(row.match.enrollment_id)) ? row.match.enrollment_id : null,
    candidates: row.match.candidates.filter((id) => allowedIds.has(String(id))),
    hiddenOrderCount: [...ids].filter((id) => !allowedIds.has(id)).length };
  const rawOrder = row.raw?.['新系統訂單編號'];
  const hideRaw = (row.newOrderId && !allowedRefs.has(String(row.newOrderId))) || (rawOrder && !allowedRefs.has(String(rawOrder)));
  return hideRaw ? { ...row, match, newOrderId: null, raw: { ...row.raw, '新系統訂單編號': null }, legacyOrderHidden: true } : { ...row, match };
}
module.exports = { OWN_IMPORT_SQL, scopeBranch, filterOrderVisibility };
