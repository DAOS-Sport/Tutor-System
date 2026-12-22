'use strict';
// 伺服器端的跨區判斷：家長報名、發起團購、加入團購只能在自己館別的定價區；共用的課程介紹只有管理員能改。
// 只在拋棄式資料庫上跑：連線必須是本機、庫名 daos_test／daos_audit 開頭，跑完整個 DROP。全部是虛構資料。
// 沒有 VENUE_SCOPE_DB_CHILD 時是外層（建庫、spawn 自己、DROP），有時是內層（真正的檢查）。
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
  const { pool } = require('../server/models/db');

  const adminSessionPath = require.resolve('../server/services/adminSession');
  require.cache[adminSessionPath] = {
    id: adminSessionPath, filename: adminSessionPath, loaded: true,
    exports: { checkToken: async () => null, invalidate: () => {}, snapshot: async () => null },
  };
  const permissionsPath = require.resolve('../server/services/rolePermissions');
  require.cache[permissionsPath] = {
    id: permissionsPath, filename: permissionsPath, loaded: true,
    exports: { ...require('../server/services/rolePermissions'), canUserAccess: async () => true, canUserDo: async () => true },
  };
  const { signToken } = require('../server/middlewares/adminAuth');
  const { signParentToken } = require('../server/middlewares/parentAuth');
  const { REFUND_POLICY_VERSION } = require('../server/services/policyHandshake');

  await pool.query('DELETE FROM course_type_configs');
  const zone = async (name) => (await pool.query(
    'INSERT INTO pricing_zones (name) VALUES ($1) RETURNING id', [name])).rows[0].id;
  const [north, east] = [await zone('虛構北區'), await zone('虛構東區')];
  await pool.query(`INSERT INTO venues (id, name, is_active, pricing_zone_id) VALUES
    ('ZN1', '虛構北一館', TRUE, $1), ('ZN2', '虛構北二館', TRUE, $1), ('ZE1', '虛構東館', TRUE, $2),
    ('ZU1', '虛構未設區館', TRUE, NULL), ('ZC1', '虛構停用館', FALSE, $2)`, [north, east]);

  const app = express();
  app.use(express.json());
  app.use('/enrollments', require('../server/routes/enrollments'));
  app.use('/group-orders', require('../server/routes/groupOrders'));
  app.use('/course-intros', require('../server/routes/admin/courseIntros'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (token, method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  };

  let passed = 0;
  let failed = 0;
  const step = async (label, fn) => {
    try { await fn(); passed += 1; console.log('  ok   ' + label); }
    catch (err) { failed += 1; console.log('  FAIL ' + label + '\n       ' + String(err.message).split('\n').slice(0, 6).join('\n       ')); }
  };

  try {
    let seq = 700;
    const parent = async (venue) => {
      seq += 1;
      const phone = '0900000' + seq;
      const id = (await pool.query(
        `INSERT INTO parents (name, phone, primary_venue_id, is_active) VALUES ('虛構家長', $1, $2, TRUE) RETURNING id`,
        [phone, venue])).rows[0].id;
      return { id, token: signParentToken({ parentId: id, phone }) };
    };
    const leader = await parent('ZN1');
    // 初始化會放示範訂單，所以比前後數量。
    const rows = async () => (await pool.query(
      `SELECT (SELECT COUNT(*) FROM admin_enrollments)::int AS orders, (SELECT COUNT(*) FROM group_order_members)::int AS members`)).rows[0];
    const rowsBefore = await rows();
    const joinToken = async (venue) => {
      seq += 1;
      const token = 'zone-entry-' + seq;
      await pool.query(
        `INSERT INTO group_orders (leader_parent_id, venue_id, course_type, join_token) VALUES ($1, $2, 2, $3)`,
        [leader.id, venue, token]);
      return token;
    };
    const ack = { policy_ack: REFUND_POLICY_VERSION };
    const kids = { new_students: [{ name: '虛構學員', birth_date: '2016-01-01', gender: 'male', id_number: 'A100000001' }] };
    const ENTRIES = {
      報名: (p, venue) => call(p.token, 'POST', '/enrollments', {
        ...ack, request_id: `zone-entry-req-${seq += 1}`, coach: { id: 'none' }, venue: { id: venue }, course_type: 2, students: [{ id: 'none' }],
      }),
      發起團購: (p, venue) => call(p.token, 'POST', '/group-orders', { ...ack, ...kids, venue_id: venue, course_type: 2, period_count: 1 }),
      加入團購: async (p, venue) => call(p.token, 'POST', `/group-orders/by-token/${await joinToken(venue)}/join`, { ...ack, ...kids }),
    };

    // 刻意不建課別設定：通過場館判斷的請求會停在下一關「這區沒有這個課別」，不會真的建單。
    for (const [label, enter] of Object.entries(ENTRIES)) {
      await step(`${label}：館別跟目標場館不同區 → 403，不建單`, async () => {
        for (const [home, target] of [['ZE1', 'ZN1'], ['ZN1', 'ZE1'], ['ZU1', 'ZN1'], ['ZN1', 'ZU1']]) {
          const r = await enter(await parent(home), target);
          assert.equal(r.status, 403, `${home}→${target} ${JSON.stringify(r.data)}`);
          assert.equal(r.data.code, 'VENUE_OUT_OF_ZONE');
        }
      });
      await step(`${label}：同館、同區別館、沒填館別、館別停用 → 通過場館判斷`, async () => {
        for (const [home, target] of [['ZN1', 'ZN1'], ['ZN1', 'ZN2'], [null, 'ZE1'], ['ZC1', 'ZN1']]) {
          const r = await enter(await parent(home), target);
          assert.equal(r.data.code, 'COURSE_TYPE_NOT_IN_ZONE', `${home}→${target} ${r.status} ${JSON.stringify(r.data)}`);
        }
      });
    }
    await step('以上都沒有留下訂單', async () => {
      assert.deepEqual(await rows(), rowsBefore);
    });

    for (const [z, ct, price] of [[north, 1, 9000], [north, 2, 6000], [east, 1, 12000], [east, 3, 7000]]) {
      await pool.query(
        `INSERT INTO course_type_configs (pricing_zone_id, course_type, label, max_students, base_price, is_active, sort_order)
         VALUES ($1, $2, '虛構課別', $2, $3, TRUE, $2)`, [z, ct, price]);
    }
    const staff = (role, venues) => signToken({ sub: `zone-${role}`, username: `zone-${role}`, name: '虛構人員', role, venue_ids: venues });
    const manager = staff('manager', ['ZE1']);
    const admin = staff('admin', []);

    await step('課程介紹清單：主管只看到自己區的課別與價格，管理員全部', async () => {
      const seen = async (token) => (await call(token, 'GET', '/course-intros')).data.map((x) => [x.course_type, x.base_price]);
      assert.deepEqual(await seen(manager), [[1, 12000], [3, 7000]]);
      assert.deepEqual(await seen(staff('manager', [])), []);
      // 介紹文案每個課別只有一份，管理員每個課別只看到一張卡；各區價格不同時回最低與最高。
      const all = (await call(admin, 'GET', '/course-intros')).data;
      assert.deepEqual(all.map((x) => x.course_type), [1, 2, 3]);
      const prices = (await pool.query(
        `SELECT course_type, MIN(base_price)::float8 AS lo, MAX(base_price)::float8 AS hi
           FROM course_type_configs GROUP BY 1 ORDER BY 1`)).rows;
      assert.deepEqual(all.map((x) => [x.course_type, x.base_price, x.base_price_max]),
        prices.map((x) => [x.course_type, x.lo, x.hi]));
    });
    await step('課程介紹修改：別區也有的課別主管不能改，只有自己區有的可以，管理員都可以', async () => {
      const save = (token, ct) => call(token, 'PATCH', `/course-intros/${ct}`, { body: '虛構介紹' });
      const denied = await save(manager, 1);
      assert.equal(denied.status, 403, JSON.stringify(denied.data));
      assert.equal(denied.data.code, 'COURSE_INTRO_SHARED');
      assert.equal((await pool.query(`SELECT 1 FROM admin_course_intros WHERE body = '虛構介紹'`)).rowCount, 0);
      assert.equal((await save(manager, 2)).status, 403);
      assert.equal((await save(manager, 3)).status, 200);
      const saved = await save(admin, 1);
      assert.equal(saved.status, 200);
      assert.equal('base_price' in saved.data, false, '儲存介紹不回價格，避免帶到別區的價');
    });
  } finally {
    server.close();
    server.closeAllConnections?.();
    await pool.end();
  }
  console.log(`venue_scope_zone_entry_db_test: ${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
}

async function outer() {
  const { Client } = require('../server/node_modules/pg');
  const url = new URL(process.env.TEST_DATABASE_URL || '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'TEST_DATABASE_URL 必須是本機');
  assert.match(url.pathname, /^\/daos_(audit|test)/);
  const name = 'daos_test_zone_entry_' + process.pid;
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
        JWT_SECRET: 'venue-scope-db-test-secret', VENUE_SCOPE_DB_CHILD: '1',
      },
    });
    process.stdout.write(run.stdout || '');
    assert.equal(run.status, 0, run.stderr || '內層檢查未通過');
  } finally {
    if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    await admin.end();
  }
}

(process.env.VENUE_SCOPE_DB_CHILD ? inner() : outer()).catch((err) => { console.error(err.message); process.exitCode = 1; });
