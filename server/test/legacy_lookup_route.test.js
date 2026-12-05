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

test('首次匯入前查詢正常，只有系統管理員能預覽或確認匯入', async (t) => {
  t.after(() => rolePermissions.invalidate());
  t.mock.method(adminSession, 'checkToken', async () => null);
  t.mock.method(pool, 'query', async (sql) => {
    if (/lookup_(?:packages|imports|records)/.test(sql)) {
      throw Object.assign(new Error('fixture relation missing'), { code: '42P01' });
    }
    return { rows: [] };
  });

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
  assert.equal(lookup.status, 200);
  assert.deepEqual((await lookup.json()).items, []);
  const summary = await fetch(`${base}/legacy-lookup/summary`, { headers });
  assert.equal(summary.status, 200);
  assert.equal((await summary.json()).imported, false);

  const form = new FormData();
  const courses = [{ id: 'synthetic-1', raw: {}, light: '綠', records: [{}], sync: { checked: false } }];
  form.append('snapshot', new Blob([JSON.stringify({ courses })]), 'fixture.json');
  const plan = await fetch(`${base}/legacy-lookup/import/plan`, { method: 'POST', headers, body: form });
  assert.equal(plan.status, 200);
  const data = await plan.json();
  assert.equal(data.source.packages, 1);
  assert.equal(data.source.records, 1);
  assert.deepEqual(data.source.lights, { 綠: 1 });

  form.append('sha256', data.sha256);
  form.set('snapshot', new Blob([JSON.stringify({ courses: [] })]), 'changed.json');
  const changed = await fetch(`${base}/legacy-lookup/import/apply`, { method: 'POST', headers, body: form });
  assert.equal(changed.status, 409);
  await changed.json();

  const staff = signToken({ sub: 'fixture-staff', role: 'staff' });
  for (const action of ['plan', 'apply']) {
    const endpoint = `${base}/legacy-lookup/import/${action}`;
    const denied = await fetch(endpoint, { method: 'POST', headers: { Authorization: `Bearer ${staff}` }, body: form });
    assert.equal(denied.status, 403);
    await denied.json();
    const unsigned = await fetch(endpoint, { method: 'POST', body: form });
    assert.equal(unsigned.status, 401);
    await unsigned.json();
  }

  const anonymous = await fetch(`${base}/legacy-lookup/search`);
  assert.equal(anonymous.status, 401);
  await anonymous.json();
});
