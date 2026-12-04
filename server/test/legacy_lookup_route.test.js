'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const test = require('node:test');
const express = require('express');
const { signToken } = require('../middlewares/adminAuth');
const { pool } = require('../models/db');
const { ADMIN_ROUTES } = require('../routeRegistry');
const adminSession = require('../services/adminSession');
const rolePermissions = require('../services/rolePermissions');

test('未設定舊庫時，已授權反查回 503，其他後台路由仍可用', async (t) => {
  const previousUrl = process.env.LEGACY_LOOKUP_DATABASE_URL;
  delete process.env.LEGACY_LOOKUP_DATABASE_URL;
  t.after(() => {
    if (previousUrl !== undefined) process.env.LEGACY_LOOKUP_DATABASE_URL = previousUrl;
    rolePermissions.invalidate();
  });
  t.mock.method(adminSession, 'checkToken', async () => null);
  t.mock.method(pool, 'query', async () => ({ rows: [] }));

  const app = express();
  const testRoutes = new Set(['/legacy-lookup', '/role-permissions']);
  for (const [prefix, load] of ADMIN_ROUTES) {
    if (testRoutes.has(prefix)) app.use(`/api/admin${prefix}`, load());
  }
  const server = app.listen(0, '127.0.0.1');
  t.after(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  await once(server, 'listening');

  const base = `http://127.0.0.1:${server.address().port}/api/admin`;
  const token = signToken({ sub: 'fixture-admin', role: 'admin' });
  const headers = { Authorization: `Bearer ${token}` };
  const permissions = await fetch(`${base}/role-permissions/mine`, { headers });
  assert.equal(permissions.status, 200);
  assert.equal((await permissions.json()).role, 'admin');

  const lookup = await fetch(`${base}/legacy-lookup/search`, { headers });
  assert.equal(lookup.status, 503);
  assert.deepEqual(await lookup.json(), { error: '舊系統資料庫尚未設定' });

  const anonymous = await fetch(`${base}/legacy-lookup/search`);
  assert.equal(anonymous.status, 401);
  await anonymous.json();
});
