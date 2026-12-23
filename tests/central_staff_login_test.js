/**
 * 員工中央登入接到後台：身分對應、拒絕條件、舊登入不受影響、WebSocket。
 *
 * 真的 express、真的 vendor 元件與 adminAuth；資料庫換成假的 pool，
 * 登入中心換成本機假站（只回 discovery 與撤銷名單）。不連任何外部服務。
 */
'use strict';
const assert = require('assert');
const http = require('http');
const path = require('path');
const { createRequire } = require('module');

const SERVER = path.join(__dirname, '..', 'server');
const serverRequire = createRequire(path.join(SERVER, 'index.js'));

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = 'central-test-jwt-secret-0123456789';

const row = (over = {}) => ({
  id: 'U_T001', username: 'T001', name: '測試櫃台', role: 'staff', venue_id: 'V1', is_active: true,
  auth_version: 1, staff_id: 'T001', staff_role: 'staff', is_counter: true, is_coach: false,
  is_lifeguard: false, manual_roles: [], venue_ids: ['V1'], ...over,
});
const ROWS = {
  T001: row(),
  T002: row({ id: 'U_T002', staff_id: 'T002', is_active: false }),
  T003: row({ id: 'U_T003', staff_id: 'T003', is_counter: false, is_coach: true }),
};
const writes = [];
const pool = {
  query: async (sql, params = []) => {
    if (!/^\s*SELECT/i.test(sql)) writes.push(sql);
    if (/FROM admin_users u/.test(sql)) {
      const found = /WHERE u\.id = \$1/.test(sql)
        ? Object.values(ROWS).find((r) => r.id === params[0])
        : ROWS[String(params[0]).toUpperCase()];
      return { rows: found ? [found] : [], rowCount: found ? 1 : 0 };
    }
    return { rows: [], rowCount: 0 };
  },
};
const dbPath = require.resolve(path.join(SERVER, 'models', 'db'));
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: { pool }, children: [] };

const express = serverRequire('express');
const WebSocket = serverRequire('ws');
const lib = require(path.join(SERVER, 'vendor', 'daos-auth-client', 'daos-auth-client.cjs'));
const { installDaosAuth } = require(path.join(SERVER, 'bootstrap', 'daosAuth'));
const { requireAdminAuth, signToken } = require(path.join(SERVER, 'middlewares', 'adminAuth'));
const { initWebSocket } = require(path.join(SERVER, 'services', 'websocket'));

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
const COOKIE_SECRET = 'central-test-cookie-secret-0123456789ab';
const revoked = [];
const servers = [];
let auth;

async function start(env) {
  const app = express();
  app.use(express.json());
  const installed = installDaosAuth(app, env, { revocationPollMs: 50 });
  app.use('/api/admin/auth', require(path.join(SERVER, 'routes', 'admin', 'auth')));
  app.all('/api/probe', requireAdminAuth, (req, res) => res.json(req.adminUser));
  const server = http.createServer(app);
  initWebSocket(server, app.locals);
  servers.push(server);
  return { url: await listen(server), installed };
}

(async () => {
  const issuer = http.createServer((req, res) => {
    const base = `http://127.0.0.1:${issuer.address().port}`;
    res.setHeader('Content-Type', 'application/json');
    if (req.url.startsWith('/api/revocations')) {
      return res.end(JSON.stringify({ cursor: 1, sessions: [], employees: revoked, full: true }));
    }
    return res.end(JSON.stringify({ issuer: base, authorization_endpoint: `${base}/auth`, token_endpoint: `${base}/token` }));
  });
  servers.push(issuer);
  const issuerUrl = await listen(issuer);
  const env = {
    DAOS_AUTH_ISSUER: issuerUrl, DAOS_AUTH_CLIENT_SECRET: 'x'.repeat(32),
    DAOS_AUTH_COOKIE_SECRET: COOKIE_SECRET, DAOS_AUTH_BASE_URL: 'http://127.0.0.1:1',
  };
  const SITE = 'http://127.0.0.1:1';
  const key = lib.deriveCookieSigningKey(COOKIE_SECRET, lib.STAFF_COOKIE_KEY_LABEL,
    { issuer: issuerUrl, clientId: 'tutoring', baseUrl: env.DAOS_AUTH_BASE_URL });
  const cookie = (code, exp = Date.now() + 3600e3) => `daos_auth=${lib.signStaffCookie(
    { e: code, sid: `sid-${code}`, exp, r: ['行政櫃台'], v: [], n: '中央姓名', p: { employmentStatus: '在職', accountStatus: null, employmentType: null, grade: null } }, key)}`;
  const legacy = `Bearer ${signToken({ sub: 'U_T001', role: 'staff', venue_ids: ['V1'], av: 1 })}`;

  // 四個變數全沒設、只設一部分：不掛元件，cookie 不影響舊登入。
  for (const partial of [{}, { DAOS_AUTH_ISSUER: issuerUrl }]) {
    const off = await start(partial);
    assert.strictEqual(off.installed, undefined);
    assert.strictEqual((await fetch(`${off.url}/__auth/login`)).status, 404);
    assert.deepStrictEqual(await (await fetch(`${off.url}/api/admin/auth/session`)).json(), { centralLogin: false });
    assert.strictEqual((await fetch(`${off.url}/api/probe`, { headers: { authorization: legacy, cookie: cookie('T002') } })).status, 200);
    assert.strictEqual((await fetch(`${off.url}/api/probe`)).status, 401);
  }

  const on = await start(env);
  auth = on.installed;
  assert.ok(auth, '四個變數齊全要掛上');
  const call = async (headers, init = {}, route = '/api/probe') => {
    const res = await fetch(`${on.url}${route}`, { ...init, headers, redirect: 'manual' });
    return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
  };

  // 對到既有列：角色、場館、sub 沿用該列；姓名用該列的。
  const ok = await call({ cookie: cookie('T001') });
  assert.strictEqual(ok.status, 200);
  assert.deepStrictEqual(ok.body, { sub: 'U_T001', username: 'T001', name: '測試櫃台', role: 'staff', venue_id: 'V1', venue_ids: ['V1'], staff_id: 'T001' });

  // 沒列、停用、只有教練身分 → 403，不建列不改列。
  for (const code of ['T999', 'T002', 'T003']) {
    const denied = await call({ cookie: cookie(code), authorization: legacy });
    assert.strictEqual(denied.status, 403, code);
    assert.strictEqual(denied.body.error, '尚未在家教系統開通，請主管開通');
  }
  assert.deepStrictEqual(writes, []);

  // 帶中央 cookie 不落回舊 JWT：到期、亂簽、撤銷。
  assert.strictEqual((await call({ cookie: cookie('T001', Date.now() - 1000), authorization: legacy })).status, 401);
  assert.strictEqual((await call({ cookie: 'daos_auth=junk', authorization: legacy })).status, 401);
  // 沒有中央 cookie：舊登入照常。
  assert.strictEqual((await call({ authorization: legacy })).status, 200);

  // 寫入要同站；讀取不檢查。
  assert.strictEqual((await call({ cookie: cookie('T001') }, { method: 'POST' })).status, 403);
  assert.strictEqual((await call({ cookie: cookie('T001'), origin: 'https://other.example' }, { method: 'POST' })).status, 403);
  assert.strictEqual((await call({ cookie: cookie('T001'), origin: SITE }, { method: 'POST' })).status, 200);

  // 前端查詢接口。
  const session = await call({ cookie: cookie('T001') }, {}, '/api/admin/auth/session');
  assert.strictEqual(session.body.user.id, 'U_T001');
  assert.strictEqual(session.body.user.central, true);
  assert.strictEqual((await call({ authorization: legacy }, {}, '/api/admin/auth/session')).status, 401);
  assert.strictEqual((await call({ cookie: cookie('T999') }, {}, '/api/admin/auth/session')).status, 403);

  // 登入前先確認中央；登出清 cookie，跨站登出被擋。
  // fetch 會帶 sec-fetch-mode: cors，元件當成非換頁請求；用 http.get 模擬瀏覽器換頁。
  const login = await new Promise((resolve) => http.get(`${on.url}/__auth/login?return_to=%2Fadmin%2Fdashboard`, (res) => { res.resume(); resolve(res); }));
  assert.strictEqual(login.statusCode, 302);
  assert.ok(login.headers.location.startsWith(`${issuerUrl}/auth?`));
  assert.ok(login.headers.location.includes('client_id=tutoring'));
  assert.strictEqual((await fetch(`${on.url}/__auth/logout`, { method: 'POST', redirect: 'manual' })).status, 403);
  const out = await fetch(`${on.url}/__auth/logout`, { method: 'POST', headers: { origin: SITE }, redirect: 'manual' });
  assert.strictEqual(out.status, 303);
  assert.ok(/daos_auth=;/.test(out.headers.get('set-cookie')));
  const badCallback = await fetch(`${on.url}/__auth/callback`, { redirect: 'manual' });
  assert.strictEqual(badCallback.headers.get('location'), '/admin/login');
  const down = await start({ ...env, DAOS_AUTH_ISSUER: 'http://127.0.0.1:9' });
  const downLogin = await fetch(`${down.url}/__auth/login`, { redirect: 'manual' });
  assert.strictEqual(downLogin.headers.get('location'), '/admin/login?central=down');
  down.installed.close();

  // 後台即時通知：中央身分可連；帶 cookie 但未開通、跨站一律關閉，舊憑證也不行。
  const socket = (route, headers) => new Promise((resolve) => {
    const ws = new WebSocket(`${on.url.replace('http', 'ws')}${route}`, { headers });
    let timer;
    ws.on('open', () => { timer = setTimeout(() => { ws.close(); resolve('open'); }, 300); });
    ws.on('close', (code) => { clearTimeout(timer); resolve(code); });
    ws.on('error', () => resolve('error'));
  });
  const token = legacy.slice(7);
  assert.strictEqual(await socket('/ws/admin?token=central', { cookie: cookie('T001'), origin: SITE }), 'open');
  assert.strictEqual(await socket(`/ws/admin?token=${token}`, { cookie: cookie('T999'), origin: SITE }), 4001);
  assert.strictEqual(await socket(`/ws/admin?token=${token}`, { cookie: cookie('T001'), origin: 'https://other.example' }), 4001);
  assert.strictEqual(await socket(`/ws?token=${token}&room=r1`, { cookie: cookie('T001'), origin: SITE }), 4001);
  assert.strictEqual(await socket(`/ws/admin?token=${token}`, {}), 'open');

  // 撤銷後立即 401，同時帶有效舊 JWT 也一樣。
  revoked.push('T001');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.strictEqual((await call({ cookie: cookie('T001'), authorization: legacy })).status, 401);

  console.log('central_staff_login_test: PASS');
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
}).finally(() => {
  auth?.close();
  for (const s of servers) { s.closeAllConnections?.(); s.close(); }
});
