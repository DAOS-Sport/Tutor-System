/**
 * 地區專用網址：?area=場館代號（例如竹科的 E）。
 * 從這個網址進來，註冊時只能選同一個定價區的場館，還沒填館別的家長也只看到這一區。
 * 存 sessionStorage：換頁與 LINE 驗證轉回來時網址參數會不見，關掉視窗就失效。
 */
import { venueOutOfParentZone } from './venueZone.mjs';

const KEY = 'daos.liff.area';

export function captureArea(search, storage = globalThis.sessionStorage) {
  const area = new URLSearchParams(search || '').get('area') || '';
  if (!/^[\w-]{1,10}$/.test(area)) return;
  try { storage.setItem(KEY, area); } catch { /* 存不進去就當一般網址 */ }
}

export function readArea(storage) {
  try { return (storage || globalThis.sessionStorage).getItem(KEY) || ''; } catch { return ''; }
}

export function clearArea(storage) {
  try { (storage || globalThis.sessionStorage).removeItem(KEY); } catch { /* noop */ }
}

/** 帳號已有館別時以帳號為準：後端下單也是照帳號的館別擋不同區。 */
export const homeOrArea = (homeVenueId, area = readArea()) => homeVenueId || area || null;

/** 館別選單：只留網址那一區，外加家長目前的館別。網址沒帶、打錯或該館沒設定地區時照原本全列。 */
export function areaVenues(venues, area = readArea(), keepId = '') {
  const zone = (venues || []).find((v) => v.id === area)?.pricing_zone_id;
  if (zone == null) return venues || [];
  return venues.filter((v) => v.pricing_zone_id === zone || v.id === keepId);
}

/** 家長的館別跟網址不同區時回兩邊的館名；同區或判斷不了回 null。 */
export function areaMismatch(venues, homeVenueId, area = readArea()) {
  if (!area || !homeVenueId || !venueOutOfParentZone(venues, area, homeVenueId)) return null;
  const name = (id) => venues.find((v) => v.id === id).name;
  return { area: name(area), home: name(homeVenueId) };
}
