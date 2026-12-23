export const TOKEN_REFRESH_KEY = 'daos.liff.tokenRefreshed';

/**
 * 拿不到可用的 LINE 身分憑證時，轉去 LINE 登入取一顆新的。回傳 true 表示已啟動轉址。
 * 自動觸發每個分頁只做一次，避免無限跳轉；使用者自己按按鈕時（byUser）不受此限。
 * liff.id 有值才代表 liff.init 跑過；demo 與 mock 沒有，不會被轉去 LINE。
 * 一般瀏覽器留著過期登入資料時，main.jsx 會跳過 LINE 登入，所以「未登入 LINE」也要能轉。
 */
export function startLineLogin(liff, { storage, href, byUser = false }) {
  try {
    if (!liff?.id || typeof liff.login !== 'function') return false;
    if (!byUser && storage.getItem(TOKEN_REFRESH_KEY)) return false;
    storage.setItem(TOKEN_REFRESH_KEY, '1');
    liff.login({ redirectUri: href });
    return true;
  } catch { return false; }
}
