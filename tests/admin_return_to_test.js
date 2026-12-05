/**
 * 後台「登入後回原頁」的路徑守門。
 *
 * 缺口：未登入（或 API 回 401）時，連結上的 query（例如 /reconcile/legacy-lookup?order=…）
 * 在登入後會整個掉光。補法有兩條 —— RequireAuth 把 pathname + search 放進 router state；
 * client.js 的 401 是整頁硬導，改先把「app 內路徑＋search」存進 sessionStorage。
 * 兩條最後都過 safeAppPath：路徑是使用者可控的，不檢查就是開放式轉址。
 *
 * 這支測的是真行為（utils/returnTo.js 直接 import），再加三處接線的原始碼斷言
 * （接線被改掉時，行為測試不會知道）。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function memoryStorage(initial = {}) {
  const data = { ...initial };
  return {
    getItem: (k) => (Object.hasOwn(data, k) ? data[k] : null),
    setItem: (k, v) => { data[k] = String(v); },
    removeItem: (k) => { delete data[k]; },
    dump: () => ({ ...data }),
  };
}

(async () => {
  const mod = await import(require('node:url').pathToFileURL(path.join(root, 'client/admin/src/utils/returnTo.js')).href);
  const { safeAppPath, appPathFromLocation, rememberReturnTo, peekStoredReturnTo, clearStoredReturnTo, pickReturnTo, RETURN_TO_KEY } = mod;

  // 1. 只收 app 內路徑
  for (const ok of [
    '/dashboard',
    '/enrollments?id=E123',
    '/reconcile/legacy-lookup?order=course-606&foo=bar',
    '/customer-parents?phone=0900000000',
    '/',
  ]) assert.equal(safeAppPath(ok), ok, 'should accept ' + ok);

  for (const bad of [
    '//evil.com',
    '//evil.com/path',
    'https://evil.com',
    'http://evil.com/x',
    'evil.com',
    '/redirect?to=https://evil.com',
    '/a://b',
    '/\\evil.com',
    '/\\/evil.com',
    '/foo\\bar',
    '/foo\nbar',
    '/foo\tbar',
    '/login',
    '/login?x=1',
    '/login/x',
    '',
    null,
    undefined,
    42,
    {},
    '/' + 'a'.repeat(2100),
  ]) assert.equal(safeAppPath(bad), null, 'should reject ' + JSON.stringify(bad));
  assert.equal(safeAppPath('/loginx'), '/loginx', '/loginx 不是登入頁，不該被誤擋');

  // 2. window.location → router 路徑（去掉 /admin 前綴、保留 search）
  assert.equal(appPathFromLocation({ pathname: '/admin/reconcile/legacy-lookup', search: '?order=course-1&foo=bar' }),
    '/reconcile/legacy-lookup?order=course-1&foo=bar');
  assert.equal(appPathFromLocation({ pathname: '/admin/enrollments', search: '' }), '/enrollments');
  assert.equal(appPathFromLocation({ pathname: '/admin', search: '' }), '/');
  assert.equal(appPathFromLocation({ pathname: '/admin/', search: '' }), '/');
  assert.equal(appPathFromLocation({ pathname: '/admin/login', search: '' }), null);
  assert.equal(appPathFromLocation({ pathname: '/administrator/x', search: '' }), null);
  assert.equal(appPathFromLocation({ pathname: '/liff/x', search: '' }), null);
  assert.equal(appPathFromLocation({ pathname: '/admin//evil.com', search: '' }), null);
  assert.equal(appPathFromLocation({ pathname: '/admin/\\evil.com', search: '' }), null);
  assert.equal(appPathFromLocation(null), null);

  // 3. 記下、讀取、清掉
  const store = memoryStorage();
  rememberReturnTo({ pathname: '/admin/reconcile/legacy-lookup', search: '?order=course-9' }, store);
  assert.equal(store.dump()[RETURN_TO_KEY], '/reconcile/legacy-lookup?order=course-9');
  assert.equal(peekStoredReturnTo(store), '/reconcile/legacy-lookup?order=course-9');
  assert.equal(peekStoredReturnTo(store), '/reconcile/legacy-lookup?order=course-9', 'peek 不清除');
  clearStoredReturnTo(store);
  assert.equal(peekStoredReturnTo(store), null);

  // 拿不到合法路徑時要清掉舊值，免得登入後跳去很久以前的頁面
  rememberReturnTo({ pathname: '/admin/enrollments', search: '' }, store);
  rememberReturnTo({ pathname: '/somewhere/else', search: '' }, store);
  assert.equal(peekStoredReturnTo(store), null);

  // 被竄改的 sessionStorage 值也不能繞過檢查
  assert.equal(peekStoredReturnTo(memoryStorage({ [RETURN_TO_KEY]: '//evil.com' })), null);
  assert.equal(peekStoredReturnTo(memoryStorage({ [RETURN_TO_KEY]: 'https://evil.com' })), null);

  // 4. 登入後去哪：state.from 優先 → sessionStorage → /dashboard；不合法的一律回 /dashboard
  const stored = memoryStorage({ [RETURN_TO_KEY]: '/enrollments?id=E1' });
  assert.equal(pickReturnTo('/reconcile?x=1', stored), '/reconcile?x=1');
  assert.equal(pickReturnTo(undefined, stored), '/enrollments?id=E1');
  assert.equal(pickReturnTo('//evil.com', stored), '/enrollments?id=E1', 'state 不合法時退回 sessionStorage');
  assert.equal(pickReturnTo('//evil.com', memoryStorage()), '/dashboard');
  assert.equal(pickReturnTo('https://evil.com', memoryStorage({ [RETURN_TO_KEY]: '//evil.com' })), '/dashboard');
  assert.equal(pickReturnTo(undefined, memoryStorage()), '/dashboard');

  // 5. 接線（原始碼斷言）
  const requireAuth = read('client/admin/src/components/RequireAuth.jsx');
  assert.ok(requireAuth.includes('state={{ from: loc.pathname + loc.search }}'),
    'RequireAuth 轉登入時要連 search 一起帶');

  const client = read('client/admin/src/api/client.js');
  const rememberAt = client.indexOf('rememberReturnTo(window.location)');
  const hardRedirectAt = client.indexOf("window.location.href = '/admin/login'");
  assert.ok(rememberAt > 0 && hardRedirectAt > 0 && rememberAt < hardRedirectAt,
    'client.js 的 401 硬導向之前必須先 rememberReturnTo');

  const login = read('client/admin/src/pages/LoginPage.jsx');
  assert.ok(/pickReturnTo\(loc\.state\?\.from\)/.test(login), 'LoginPage 登入成功要用 pickReturnTo');
  assert.ok(/clearStoredReturnTo\(\)/.test(login), 'LoginPage 用完要清掉 sessionStorage 的值');
  assert.ok(!/nav\(from,/.test(login), 'LoginPage 不可再直接導向未檢查的 state.from');

  console.log('PASS: admin return-to path guard');
})().catch((e) => { console.error(e); process.exit(1); });
