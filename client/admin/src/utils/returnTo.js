// 登入後要回到哪一頁。
//
// 兩個來源：
//   1. RequireAuth 轉登入時放在 router state 的 from（完整路徑＋search）。
//   2. API 回 401 時 client.js 是整頁硬導到 /admin/login，router state 帶不過去，
//      所以導向前把「目前 app 內路徑＋search」存進 sessionStorage，登入成功後取用並清掉。
//
// 兩個來源最後都要過 safeAppPath：路徑是使用者可控的（網址列、state），
// 登入後的導向若不檢查就是開放式轉址。

export const RETURN_TO_KEY = 'daos.admin.returnTo';
export const DEFAULT_RETURN_PATH = '/dashboard';

// 只接受 app 內路徑：單一 / 開頭，不是 //，不含 ://。
// 另外擋反斜線與控制字元（瀏覽器會把 /\host 當成 //host），以及回登入頁本身（會繞圈）。
export function safeAppPath(path) {
  if (typeof path !== 'string' || path.length === 0 || path.length > 2000) return null;
  if (path[0] !== '/' || path[1] === '/') return null;
  if (path.includes('://')) return null;
  if (/[\\\u0000-\u001f\u007f]/.test(path)) return null;
  if (/^\/login(?:[/?#]|$)/.test(path)) return null;
  return path;
}

// window.location → router 內的路徑（去掉 /admin 前綴，保留 search）。不在 /admin 底下回 null。
export function appPathFromLocation(loc) {
  const pathname = String(loc?.pathname || '');
  if (pathname !== '/admin' && !pathname.startsWith('/admin/')) return null;
  const rest = pathname.slice('/admin'.length) || '/';
  return safeAppPath(rest + String(loc?.search || ''));
}

function defaultStorage() {
  try { return typeof sessionStorage === 'undefined' ? null : sessionStorage; } catch { return null; }
}

// 401 整頁導向前呼叫：記下目前所在頁。拿不到合法路徑就清掉舊值，免得登入後跳去很久以前的頁面。
export function rememberReturnTo(loc, storage) {
  const store = storage || defaultStorage();
  if (!store) return;
  try {
    const path = appPathFromLocation(loc || (typeof window !== 'undefined' ? window.location : null));
    if (path) store.setItem(RETURN_TO_KEY, path);
    else store.removeItem(RETURN_TO_KEY);
  } catch { /* noop */ }
}

// 只讀不清：給 render 期間用（render 不該有副作用）。
export function peekStoredReturnTo(storage) {
  const store = storage || defaultStorage();
  if (!store) return null;
  try { return safeAppPath(store.getItem(RETURN_TO_KEY)); } catch { return null; }
}

export function clearStoredReturnTo(storage) {
  const store = storage || defaultStorage();
  if (!store) return;
  try { store.removeItem(RETURN_TO_KEY); } catch { /* noop */ }
}

// 登入成功後要去哪：router state 的 from 優先，沒有就用 sessionStorage 的值，都沒有或不合法回 /dashboard。
export function pickReturnTo(fromState, storage) {
  return safeAppPath(fromState) || peekStoredReturnTo(storage) || DEFAULT_RETURN_PATH;
}
