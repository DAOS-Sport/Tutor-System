// 員工中央登入的前端部分。伺服器沒啟用時 /session 回 centralLogin:false，畫面行為不變。
const ATTEMPT_KEY = 'daos.admin.centralLoginAt';
const LOOP_WINDOW_MS = 15_000;

export async function fetchCentralSession() {
  try {
    const res = await fetch('/api/admin/auth/session', { credentials: 'include', cache: 'no-store' });
    return { status: res.status, body: await res.json().catch(() => null) };
  } catch {
    return { status: 0, body: null };
  }
}

export const centralLoginUrl = (appPath) =>
  `/__auth/login?return_to=${encodeURIComponent(`/admin${appPath}`)}`;

/** 回 false 表示剛剛才導過（避免一直跳轉），由畫面顯示說明。 */
export function startCentralLogin(appPath) {
  if (Date.now() - Number(sessionStorage.getItem(ATTEMPT_KEY) || 0) < LOOP_WINDOW_MS) return false;
  sessionStorage.setItem(ATTEMPT_KEY, String(Date.now()));
  window.location.replace(centralLoginUrl(appPath));
  return true;
}

export const clearCentralAttempt = () => sessionStorage.removeItem(ATTEMPT_KEY);

/** 登出要用表單換頁；fetch 會跨網域轉址，中央那邊登不出去。 */
export function submitCentralLogout() {
  localStorage.removeItem('daos.admin.user');
  const form = document.createElement('form');
  form.method = 'post';
  form.action = '/__auth/logout';
  document.body.appendChild(form);
  form.submit();
}
