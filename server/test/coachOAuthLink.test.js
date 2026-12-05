'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { test } = require('node:test');
const express = require('express');
const { pool } = require('../models/db');
const oauth = require('../services/coachOAuth');
const router = require('../routes/coachPortal');

test('coach OAuth link preserves one-time state and supports a browser-login retry', async (t) => {
  const saved = Object.fromEntries(['LINE_LOGIN_CHANNEL_ID', 'LINE_LOGIN_CHANNEL_SECRET', 'PUBLIC_ORIGIN']
    .map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.LINE_LOGIN_CHANNEL_ID = '1000000000';
  process.env.LINE_LOGIN_CHANNEL_SECRET = 'offline-fixture';
  process.env.PUBLIC_ORIGIN = 'https://tutor.example.test';

  const states = new Map();
  t.mock.method(pool, 'query', async (sql, [state, kind, value]) => {
    if (sql.includes('INSERT INTO coach_oauth_states')) {
      states.set(state, JSON.parse(value));
      return { rowCount: 1 };
    }
    assert.match(sql, /DELETE FROM coach_oauth_states/);
    assert.equal(kind, 'csrf');
    const data = states.get(state);
    if (!data || (data.browserToken || '') !== (value || '')) return { rowCount: 0, rows: [] };
    states.delete(state);
    return { rowCount: 1, rows: [{ data }] };
  });
  const exchange = t.mock.method(oauth, 'exchangeCodeForToken', async () => ({}));
  t.mock.method(oauth, 'getProfile', async () => null);

  const app = express();
  app.use(express.json(), router);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${server.address().port}`;
  const path = '/auth/line';
  const get = (pathname, headers) => fetch(origin + pathname, { headers, redirect: 'manual' });
  const post = (body) => fetch(origin + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });

  const legacy = await get(path);
  assert.equal(legacy.status, 302);
  assert.equal(new URL(legacy.headers.get('location')).searchParams.has('disable_auto_login'), false);
  assert.equal(legacy.headers.get('set-cookie'), null);

  const initial = await post({});
  assert.equal(initial.status, 200);
  assert.equal(initial.headers.get('cache-control'), 'no-store');
  const firstUrl = new URL((await initial.json()).authorizeUrl);
  assert.equal(firstUrl.origin + firstUrl.pathname, 'https://access.line.me/oauth2/v2.1/authorize');
  assert.equal(firstUrl.searchParams.get('redirect_uri'), 'https://tutor.example.test/api/coach-portal/auth/line/callback');
  assert.equal(firstUrl.searchParams.has('disable_auto_login'), false);
  const firstState = firstUrl.searchParams.get('state');
  const setCookie = initial.headers.get('set-cookie');
  assert.match(setCookie, /; HttpOnly; Secure; SameSite=Lax/);
  const cookie = setCookie.split(';')[0];

  const retry = await post({ disableAutoLogin: true });
  assert.equal(retry.status, 200);
  const retryUrl = new URL((await retry.json()).authorizeUrl);
  assert.equal(retryUrl.searchParams.get('disable_auto_login'), 'true');
  assert.notEqual(retryUrl.searchParams.get('state'), firstState);

  const callback = `${path}/callback?code=fixture&state=${firstState}`;
  assert.match((await get(callback)).headers.get('location'), /error=bad_state$/);
  assert.equal(exchange.mock.callCount(), 0);
  assert.match((await get(callback, { Cookie: cookie })).headers.get('location'), /error=no_profile$/);
  assert.equal(exchange.mock.callCount(), 1);
  assert.match((await get(callback, { Cookie: cookie })).headers.get('location'), /error=bad_state$/);
  assert.equal(exchange.mock.callCount(), 1);
});
