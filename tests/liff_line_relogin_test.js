const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const src = path.join(__dirname, '../client/liff/src');
const memory = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, v) }; };
const fakeLiff = (extra = {}) => { const calls = []; return { id: 'fixture', calls, login: (o) => calls.push(o.redirectUri), ...extra }; };

(async () => {
  const { startLineLogin } = await import(pathToFileURL(path.join(src, 'utils/lineRelogin.mjs')).href);
  const href = 'https://example.test/liff/login';

  // 一般瀏覽器留著過期登入資料：LIFF 已初始化、LINE 未登入 → 要轉去 LINE 登入
  const liff = fakeLiff({ isLoggedIn: () => false });
  const storage = memory();
  assert.equal(startLineLogin(liff, { storage, href }), true);
  assert.deepEqual(liff.calls, [href]);
  assert.equal(startLineLogin(liff, { storage, href }), false, '自動轉址只做一次');
  assert.equal(startLineLogin(liff, { storage, href, byUser: true }), true, '使用者按按鈕可以再試');

  // demo／mock 沒跑 liff.init：不可轉址
  const demo = fakeLiff({ id: null });
  assert.equal(startLineLogin(demo, { storage: memory(), href, byUser: true }), false);
  assert.deepEqual(demo.calls, []);
  // SDK 丟錯：回 false，由頁面顯示錯誤
  assert.equal(startLineLogin(fakeLiff({ login() { throw new Error('x'); } }), { storage: memory(), href }), false);

  // 畫面沒有元件測試環境，只能查有沒有接上：自動流程一次、兩個送出按鈕各一次
  const page = fs.readFileSync(path.join(src, 'pages/LoginPage.jsx'), 'utf8');
  assert.equal(page.match(/if \(tryRefreshLineToken\(\{ byUser: true \}\)\) return;/g)?.length, 2);
  console.log('liff_line_relogin_test: ok');
})().catch((err) => { console.error(err); process.exitCode = 1; });
