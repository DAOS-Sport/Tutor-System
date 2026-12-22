'use strict';
// 後台「地區」切換：管理職選了一個定價區，讀到的只剩那一區；不能拿來看原本看不到的場館，一般員工帶了也沒用。
// 只在拋棄式資料庫上跑：連線必須是本機、庫名 daos_test／daos_audit 開頭，跑完整個 DROP。全部是虛構資料。
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');

async function inner() {
  const { once } = require('node:events');
  const express = require('../server/node_modules/express');
  await require('../server/bootstrap/admin').bootstrap();
  await require('../server/bootstrap/coreSchema').bootstrap();
  await require('../server/bootstrap/familySchema').bootstrap();
  await require('../server/models/db').pool.query(require('../server/services/teachingItems').SCHEMA_SQL);
  const { pool } = require('../server/models/db');
  const stub = (file, exports) => {
    const id = require.resolve(file);
    require.cache[id] = { id, filename: id, loaded: true, exports };
  };
  stub('../server/services/adminSession', { checkToken: async () => null, invalidate: () => {}, snapshot: async () => null });
  stub('../server/services/rolePermissions', {
    ...require('../server/services/rolePermissions'), canUserAccess: async () => true, canUserDo: async () => true,
  });
  const { signToken } = require('../server/middlewares/adminAuth');

  const zone = async (name) => (await pool.query(
    'INSERT INTO pricing_zones (name) VALUES ($1) RETURNING id', [name])).rows[0].id;
  const north = await zone('虛構北區');
  const south = await zone('虛構南區');
  await zone('虛構空區');
  const venues = [['ZN1', '虛構北一館', north], ['ZN2', '虛構北二館', north], ['ZS1', '虛構南館', south], ['ZX1', '虛構無區館', null]];
  for (const [id, name, zoneId] of venues) {
    await pool.query('INSERT INTO venues (id, name, is_active, pricing_zone_id) VALUES ($1,$2,TRUE,$3)', [id, name, zoneId]);
    await pool.query('INSERT INTO admin_venues (id, code, name) VALUES ($1,$1,$2) ON CONFLICT (id) DO NOTHING', [id, name]);
    await pool.query(
      `INSERT INTO parents (name, phone, primary_venue_id) VALUES ($1, $2, $3)`,
      [`家長${id}`, `09000004${venues.findIndex((v) => v[0] === id)}0`, id]);
    await pool.query(
      `INSERT INTO admin_enrollments (id, parent_name, parent_phone, students, coach, venue_id, course_type, period_count, original_price, final_price, status, submitted_at)
       VALUES ($1, $2, '0900000499', '{}', '虛構教練', $3, 1, 1, 100, 100, 'pending_payment', NOW())`, [`ENR-${id}`, `家長${id}`, id]);
  }

  const token = (role, ids) => signToken({ sub: `zone-${role}-${ids.join('')}`, username: 'x', name: '虛構人員', role, venue_ids: ids });
  const admin = token('admin', []);
  const manager = token('manager', ['ZN1', 'ZS1']);
  const southManager = token('manager', ['ZS1']);
  const staff = token('staff', ['ZN1', 'ZS1']);

  const app = express();
  app.use(express.json());
  const mount = {
    '/pricing-zones': 'pricingZones', '/venues': 'venues', '/enrollments': 'enrollments', '/customer-parents': 'customerParents',
    '/customer-students': 'customerStudents', '/checkouts': 'checkouts', '/group-orders': 'groupOrders', '/transfers': 'transfers',
    '/sessions': 'sessions', '/checkins': 'checkins', '/periods': 'periods', '/manual-deductions': 'manualDeductions', '/ragic-z03': 'ragicZ03',
    '/families': 'families',
  };
  for (const [url, file] of Object.entries(mount)) app.use(url, require(`../server/routes/admin/${file}`));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (tk, url, zoneId, method = 'GET', body) => {
    const headers = { Authorization: `Bearer ${tk}`, 'Content-Type': 'application/json' };
    if (zoneId !== undefined) headers['X-Admin-Zone'] = String(zoneId);
    const res = await fetch(base + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, data: await res.json().catch(() => null) };
  };
  const rowsOf = (r) => (Array.isArray(r.data) ? r.data : r.data.rows || r.data.items || r.data.list);
  const venuesIn = async (tk, zoneId) => {
    const r = await call(tk, '/enrollments', zoneId);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    const mine = rowsOf(r).filter((x) => x.id.startsWith('ENR-Z')).map((x) => x.venue_id).sort();
    if (zoneId) assert.equal(rowsOf(r).length, mine.length, '選了地區就不該混進別區的示範資料');
    return mine;
  };

  let passed = 0;
  const step = async (label, fn) => { await fn(); passed += 1; console.log('  ok   ' + label); };
  try {
    await step('選項取自定價區：只列帳號看得到、而且有場館的區；一般員工不給', async () => {
      const names = async (tk) => (await call(tk, '/pricing-zones/options')).data.map((z) => z.name).filter((n) => n.startsWith('虛構'));
      assert.deepEqual(await names(admin), ['虛構北區', '虛構南區']);
      assert.deepEqual(await names(manager), ['虛構北區', '虛構南區']);
      assert.deepEqual(await names(southManager), ['虛構南區']);
      assert.deepEqual((await call(staff, '/pricing-zones/options')).data, []);
    });

    await step('新增一個區並指定場館後，選項自動多一個，選了就生效', async () => {
      const added = await zone('虛構新區');
      await pool.query("UPDATE venues SET pricing_zone_id = $1 WHERE id = 'ZX1'", [added]);
      const list = (await call(admin, '/pricing-zones/options')).data;
      assert.ok(list.some((z) => z.id === added && z.name === '虛構新區'));
      assert.deepEqual(await venuesIn(admin, added), ['ZX1']);
      await pool.query("UPDATE venues SET pricing_zone_id = NULL WHERE id = 'ZX1'");
    });

    await step('報名清單：沒選看全部，選了只剩那一區', async () => {
      assert.deepEqual(await venuesIn(admin), ['ZN1', 'ZN2', 'ZS1', 'ZX1']);
      assert.deepEqual(await venuesIn(admin, ''), ['ZN1', 'ZN2', 'ZS1', 'ZX1']);
      assert.deepEqual(await venuesIn(admin, north), ['ZN1', 'ZN2']);
      assert.deepEqual(await venuesIn(admin, south), ['ZS1']);
    });

    await step('主管只會縮小，不會多看到自己沒負責的場館', async () => {
      assert.deepEqual(await venuesIn(manager, north), ['ZN1']);
      assert.deepEqual(await venuesIn(southManager, north), []);
    });

    await step('不存在或亂填的區：什麼都看不到，不退回全部', async () => {
      for (const bad of ['999999', 'abc', '1 OR 1=1', '99999999999999999999']) assert.deepEqual(await venuesIn(admin, bad), [], bad);
    });

    await step('一般員工帶了也不影響', async () => {
      assert.deepEqual(await venuesIn(staff, south), ['ZN1', 'ZS1']);
    });

    await step('場館選單與家長清單跟著縮小', async () => {
      const ids = async (z) => (await call(admin, '/venues', z)).data.map((v) => v.id).filter((id) => id.startsWith('Z')).sort();
      assert.deepEqual(await ids(), ['ZN1', 'ZN2', 'ZS1', 'ZX1']);
      assert.deepEqual(await ids(south), ['ZS1']);
      const names = async (z) => rowsOf(await call(admin, '/customer-parents', z)).map((p) => p.name).filter((n) => n.startsWith('家長Z')).sort();
      assert.deepEqual(await names(south), ['家長ZS1']);
      assert.equal((await names()).length, 4);
    });

    await step('單筆：別區的看不到，本區的看得到', async () => {
      assert.equal((await call(admin, '/enrollments/ENR-ZN1', south)).status, 403);
      assert.equal((await call(admin, '/enrollments/ENR-ZS1', south)).status, 200);
    });

    await step('加家人用手機查帳號：照帳號權限，不因為切了地區就說查無', async () => {
      await pool.query("UPDATE parents SET line_uid = 'U' || repeat('a', 32) WHERE name = '家長ZN1'");
      const phone = (await pool.query("SELECT phone FROM parents WHERE name = '家長ZN1'")).rows[0].phone;
      const hit = await call(admin, `/families/lookup?phone=${phone}`, south);
      assert.equal(hit.status, 200, JSON.stringify(hit.data));
      assert.equal((await call(southManager, `/families/lookup?phone=${phone}`)).status, 404, '沒權限的主管仍然查不到');
    });

    await step('家長清單的家庭欄：照帳號權限，不因為切了地區就說由其他場館管理', async () => {
      const id = async (name) => (await pool.query('SELECT id FROM parents WHERE name = $1', [name])).rows[0].id;
      const owner = await id('家長ZN1');
      const member = await id('家長ZS1');
      const family = (await pool.query('INSERT INTO families (owner_parent_id) VALUES ($1) RETURNING id', [owner])).rows[0].id;
      await pool.query("INSERT INTO family_members (family_id, parent_id, role, line_uid) VALUES ($1, $2, 'owner', 'U' || repeat('a', 32)), ($1, $3, 'member', 'U' || repeat('b', 32))", [family, owner, member]);
      const cell = async (tk, z) => rowsOf(await call(tk, '/customer-parents', z)).find((p) => p.id === member).family;
      assert.equal((await cell(admin, south)).owner_name, '家長ZN1');
      assert.equal((await cell(manager, south)).owner_name, '家長ZN1');
      assert.equal((await cell(southManager)).managed_elsewhere, true, '沒權限的主管照舊看不到');
    });

    await step('寫入不受切換影響，權限照舊', async () => {
      const { requireAdminAuth, getScopedVenueIds } = require('../server/middlewares/adminAuth');
      const probe = async (tk, method) => {
        const req = { method, headers: { authorization: `Bearer ${tk}`, 'x-admin-zone': String(south) } };
        await new Promise((resolve, reject) => { requireAdminAuth(req, { status: (s) => ({ json: () => reject(new Error(String(s))) }) }, resolve); });
        return getScopedVenueIds(req);
      };
      assert.equal(await probe(admin, 'POST'), null);
      assert.deepEqual((await probe(manager, 'PATCH')).sort(), ['ZN1', 'ZS1']);
      assert.deepEqual(await probe(manager, 'GET'), ['ZS1']);
    });

    await step('側欄各頁的清單在切換後都正常回應', async () => {
      const day = '2026-12-22';
      for (const url of ['/enrollments/stats', '/customer-students', '/checkouts', '/group-orders', '/transfers', '/sessions/today',
        `/sessions?from=${day}&to=${day}`, '/sessions/cancelled', `/checkins?date=${day}`, '/periods/checkin-modes',
        '/manual-deductions?q=0900000499', '/ragic-z03?status=all', '/ragic-z03/stats']) {
        const r = await call(admin, url, south);
        assert.equal(r.status, 200, `${url} ${r.status} ${JSON.stringify(r.data)}`);
      }
    });
  } finally {
    server.close();
    server.closeAllConnections?.();
    await pool.end();
  }
  console.log(`admin_zone_switch_db_test: ${passed} passed`);
}

async function outer() {
  const { Client } = require('../server/node_modules/pg');
  const url = new URL(process.env.TEST_DATABASE_URL || '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'TEST_DATABASE_URL 必須是本機');
  assert.match(url.pathname, /^\/daos_(audit|test)/);
  const name = 'daos_test_zone_switch_' + process.pid;
  const admin = new Client({ connectionString: url.toString() });
  await admin.connect();
  let created = false;
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    created = true;
    url.pathname = '/' + name;
    const run = spawnSync(process.execPath, [__filename], {
      cwd: ROOT, encoding: 'utf8', timeout: 180000,
      env: {
        PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'test', DATABASE_URL: url.toString(),
        JWT_SECRET: 'zone-switch-db-test-secret', ZONE_SWITCH_DB_CHILD: '1',
      },
    });
    process.stdout.write(run.stdout || '');
    assert.equal(run.status, 0, (run.stdout || '') + (run.stderr || ''));
  } finally {
    if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    await admin.end();
  }
}

(process.env.ZONE_SWITCH_DB_CHILD ? inner() : outer()).catch((err) => { console.error(err); process.exitCode = 1; });
