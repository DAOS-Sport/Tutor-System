// 後台左上角的「地區」切換。選項來自「課程需求管理」的定價區，新增一區並指定場館就會自動出現。
export const ZONE_HEADER = 'X-Admin-Zone';
export const canSwitchZone = (role) => role === 'admin' || role === 'manager';

// 跟著切換的頁面。設定類頁面不在內：它們要列出全部場館才能正確存檔。
const ZONE_PAGES = [
  '/dashboard', '/reports',
  '/customer-parents', '/customer-students', '/ragic-z03',
  '/manual-enroll', '/reconcile', '/enrollments', '/group-orders', '/refund', '/transfers',
  '/sessions', '/checkin', '/checkin-modes', '/manual-deduction', '/revive',
];

export function isZonePage(pathname) {
  const p = String(pathname || '').replace(/^\/admin(?=\/|$)/, '');
  return ZONE_PAGES.some((page) => p === page || p.startsWith(`${page}/`));
}

// 記在瀏覽器分頁裡、分帳號存：兩個分頁可以各看一區，從通知連結新開的分頁一律從「全部」開始。
const keyOf = (userId) => `daos.admin.zone.${userId}`;

export function readZone(storage, userId) {
  try { return storage.getItem(keyOf(userId)) || ''; } catch { return ''; }
}

export function saveZone(storage, userId, zone) {
  try {
    if (zone) storage.setItem(keyOf(userId), String(zone));
    else storage.removeItem(keyOf(userId));
  } catch { /* 瀏覽器擋儲存 */ }
}

/** 這個請求要帶的地區；空字串＝不帶。 */
export function zoneHeaderFor({ user, zone, method = 'get', pathname }) {
  if (!zone || !canSwitchZone(user?.role) || String(method).toLowerCase() !== 'get') return '';
  return isZonePage(pathname) ? zone : '';
}

/** 內容區的重掛鍵：地區一變就重新載入；不分地區的頁面不重掛，填到一半的表單才不會消失。 */
export function contentKey(pathname, zone) {
  return isZonePage(pathname) ? zone : '';
}

/** 切換器的樣子：兩區以上可以切；只有一區顯示名稱；沒有就不顯示。 */
export function zoneView(zones, zone) {
  if (!zones.length) return { mode: 'none', zone: '', name: '' };
  if (zones.length === 1) return { mode: 'label', zone: '', name: zones[0].name };
  const hit = zones.find((z) => String(z.id) === String(zone));
  return { mode: 'switch', zone: hit ? String(hit.id) : '', name: hit ? hit.name : '全部地區' };
}
