'use strict';
// 後台優惠管理的場館範圍：非 admin 只看得到全館或含自己場館的優惠，只能改完全屬於自己場館的；admin 不受限。
// 只在拋棄式資料庫上跑：連線必須是本機、庫名 daos_test／daos_audit 開頭，跑完整個 DROP。全部是虛構資料。
// 沒有 VENUE_SCOPE_DB_CHILD 時是外層（建庫、spawn 自己、DROP），有時是內層（真正的檢查）。
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const DENIED = '全部場館或含其他場館的優惠只能由管理員修改';
const BAD_VENUE = '請選擇自己負責的場館';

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

  await pool.query(`INSERT INTO venues (id, name, is_active) VALUES
    ('ZV1', '虛構東館', TRUE), ('ZV2', '虛構西館', TRUE)`);

  const token = async (key, role, venues) => {
    const id = `scope-${key}`;
    await pool.query(
      `INSERT INTO admin_users (id, username, password_hash, name, role) VALUES ($1, $1, 'x', '虛構人員', $2)`,
      [id, role]);
    return signToken({ sub: id, username: id, name: '虛構人員', role, venue_ids: venues });
  };
  const east = await token('east', 'manager', ['ZV1']);
  const west = await token('west', 'manager', ['ZV2']);
  const none = await token('none', 'manager', []);
  const admin = await token('admin', 'admin', []);

  const app = express();
  app.use(express.json());
  app.use('/promotions', require('../server/routes/admin/promotions'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}/promotions`;
  const call = async (tk, method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: { Authorization: `Bearer ${tk}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  };

  let passed = 0;
  let failed = 0;
  const step = async (label, fn) => {
    try { await fn(); passed += 1; console.log('  ok   ' + label); }
    catch (e) { failed += 1; console.log('  FAIL ' + label + '\n       ' + String(e.message).split('\n').slice(0, 6).join('\n       ')); }
  };

  const SCOPES = { all: null, east: ['ZV1'], west: ['ZV2'], both: ['ZV1', 'ZV2'] };
  const seed = async (key, status = 'draft') => (await pool.query(
    `INSERT INTO promotions (name, type, discount_value, applicable_venue_ids, start_date, end_date, status)
     VALUES ($1, 'FIXED_AMOUNT', 100, $2, NOW() - INTERVAL '1 day', NOW() + INTERVAL '30 days', $3) RETURNING id`,
    [`虛構${key}`, SCOPES[key], status])).rows[0].id;
  const rowOf = async (id) => (await pool.query('SELECT * FROM promotions WHERE id = $1', [id])).rows[0];
  const body = (extra) => ({
    name: '虛構新優惠', type: 'FIXED_AMOUNT', discount_value: 100,
    start_date: '2030-01-01T00:00:00+08:00', end_date: '2030-01-31T23:59:59+08:00', ...extra,
  });
  const namesOf = (r) => r.data.map((p) => p.name).sort();
  const want = (...keys) => keys.map((k) => `虛構${k}`).sort();
  const WRITES = [
    ['draft', 'PATCH', '', { name: '虛構竄改' }],
    ['draft', 'DELETE', '', null],
    ['draft', 'POST', '/activate', {}],
    ['draft', 'POST', '/submit', {}],
    ['pending_review', 'POST', '/approve', {}],
    ['pending_review', 'POST', '/reject', { note: '虛構原因' }],
    ['draft', 'POST', '/archive', {}],
  ];

  try {
    const ids = {};
    for (const key of Object.keys(SCOPES)) ids[key] = await seed(key, 'active');

    await step('列表與進行中列表只含全館或與自己場館有交集的優惠', async () => {
      for (const url of ['/', '/active', '/?status=active&q=虛構']) {
        assert.deepEqual(namesOf(await call(east, 'GET', url)), want('all', 'east', 'both'), `east ${url}`);
        assert.deepEqual(namesOf(await call(west, 'GET', url)), want('all', 'west', 'both'), `west ${url}`);
        assert.deepEqual(namesOf(await call(none, 'GET', url)), want('all'), `none ${url}`);
        assert.deepEqual(namesOf(await call(admin, 'GET', url)), want('all', 'east', 'west', 'both'), `admin ${url}`);
      }
    });

    await step('單筆：範圍外回 404，跨館優惠的場館欄位照原樣', async () => {
      for (const [tk, key, status] of [
        [east, 'all', 200], [east, 'east', 200], [east, 'both', 200], [east, 'west', 404],
        [west, 'west', 200], [west, 'east', 404], [none, 'all', 200], [none, 'east', 404], [none, 'both', 404],
        [admin, 'west', 200], [admin, 'east', 200],
      ]) {
        assert.equal((await call(tk, 'GET', `/${ids[key]}`)).status, status, key);
      }
      assert.deepEqual((await call(east, 'GET', `/${ids.both}`)).data.applicable_venue_ids, ['ZV1', 'ZV2']);
    });

    await step('單筆使用次數與折扣總額：非 admin 只算自己場館', async () => {
      const parentId = (await pool.query(
        `INSERT INTO parents (name, phone, is_active) VALUES ('虛構家長', '0900000501', TRUE) RETURNING id`)).rows[0].id;
      for (const [eid, venue, amount] of [['ZE-EAST', 'ZV1', 10], ['ZE-WEST', 'ZV2', 200]]) {
        await pool.query(
          `INSERT INTO admin_enrollments (id, parent_name, parent_phone, students, coach, venue_id, course_type,
                                          original_price, final_price, status, submitted_at)
           VALUES ($1, '虛構家長', '0900000501', ARRAY['虛構學員'], '虛構教練', $2, 2, 6000, 6000, 'confirmed', NOW())`,
          [eid, venue]);
        await pool.query(
          `INSERT INTO promotion_usages (promotion_id, admin_enrollment_id, original_price, discount_amount, final_price)
           VALUES ($1, $2, 6000, $3, 5000)`, [ids.both, eid, amount]);
      }
      const coachId = (await pool.query(
        `INSERT INTO coaches (ragic_employee_id, name, phone, is_active) VALUES ('ZC501', '虛構教練', '0900000502', TRUE) RETURNING id`)).rows[0].id;
      const periodId = (await pool.query(
        `INSERT INTO course_periods (coach_id, venue_id, course_type, expires_at, original_price, final_price)
         VALUES ($1, 'ZV1', 2, '2030-12-31', 6000, 5000) RETURNING id`, [coachId])).rows[0].id;
      const groupId = (await pool.query(
        `INSERT INTO group_orders (leader_parent_id, venue_id, course_type, join_token)
         VALUES ($1, 'ZV2', 2, 'scope-group') RETURNING id`, [parentId])).rows[0].id;
      await pool.query(
        `INSERT INTO promotion_usages (promotion_id, course_period_id, original_price, discount_amount, final_price)
         VALUES ($1, $2, 6000, 3, 5000)`, [ids.both, periodId]);
      await pool.query(
        `INSERT INTO promotion_usages (promotion_id, group_order_id, original_price, discount_amount, final_price)
         VALUES ($1, $2, 6000, 4000, 2000)`, [ids.both, groupId]);
      await pool.query(
        `INSERT INTO promotion_usages (promotion_id, original_price, discount_amount, final_price)
         VALUES ($1, 6000, 50000, 0)`, [ids.both]);
      await pool.query('UPDATE promotions SET current_uses = 5 WHERE id = $1', [ids.both]);
      const usage = async (tk) => (await call(tk, 'GET', `/${ids.both}`)).data.usage;
      assert.deepEqual(await usage(east), { used: 2, total_discount: 13 });
      assert.deepEqual(await usage(west), { used: 2, total_discount: 4200 });
      assert.deepEqual(await usage(admin), { used: 5, total_discount: 54213 });
      const listed = (await call(east, 'GET', '/')).data.find((p) => p.id === ids.both);
      assert.equal(listed.current_uses, 5, '列表的 current_uses 用來判斷額度，維持全部');
    });

    await step('新增：沒選場館或選到範圍外回 400；admin 不受限', async () => {
      const before = (await pool.query('SELECT COUNT(*)::int AS n FROM promotions')).rows[0].n;
      for (const [tk, venues] of [
        [east, undefined], [east, []], [east, null], [east, ['ZV2']], [east, ['ZV1', 'ZV2']], [none, ['ZV1']], [none, []],
      ]) {
        const r = await call(tk, 'POST', '/', body({ applicable_venue_ids: venues }));
        assert.equal(r.status, 400, JSON.stringify(venues));
        assert.equal(r.data.error, BAD_VENUE, JSON.stringify(venues));
      }
      assert.equal((await pool.query('SELECT COUNT(*)::int AS n FROM promotions')).rows[0].n, before);
      for (const [tk, venues] of [[east, ['ZV1']], [west, ['ZV2']], [admin, []], [admin, ['ZV1', 'ZV2']]]) {
        const r = await call(tk, 'POST', '/', body({ applicable_venue_ids: venues }));
        assert.equal(r.status, 201, JSON.stringify(r.data));
      }
    });

    await step('寫入：看得到但不能改回 403，看不到回 404，資料都不動', async () => {
      for (const [status, method, suffix, payload] of WRITES) {
        for (const [tk, key, expected] of [
          [east, 'all', 403], [east, 'both', 403], [east, 'west', 404],
          [west, 'all', 403], [west, 'both', 403], [west, 'east', 404],
          [none, 'all', 403], [none, 'east', 404], [none, 'both', 404],
        ]) {
          const id = await seed(key, status);
          const before = await rowOf(id);
          const r = await call(tk, method, `/${id}${suffix}`, payload);
          const label = `${method} ${suffix} ${key}`;
          assert.equal(r.status, expected, label);
          if (expected === 403) assert.equal(r.data.error, DENIED, label);
          assert.deepEqual(await rowOf(id), before, label);
        }
      }
    });

    await step('寫入：完全屬於自己場館的可以改；admin 什麼都能改', async () => {
      for (const [status, method, suffix, payload] of WRITES) {
        for (const [tk, key] of [[east, 'east'], [west, 'west'], [admin, 'all'], [admin, 'both'], [admin, 'west']]) {
          const id = await seed(key, status);
          const r = await call(tk, method, `/${id}${suffix}`, payload);
          assert.equal(r.status, 200, `${method} ${suffix} ${key} ${JSON.stringify(r.data)}`);
        }
      }
    });

    await step('修改後的場館也要在自己範圍內', async () => {
      const id = await seed('east');
      for (const venues of [[], null, ['ZV2'], ['ZV1', 'ZV2']]) {
        const r = await call(east, 'PATCH', `/${id}`, { applicable_venue_ids: venues });
        assert.equal(r.status, 400, JSON.stringify(venues));
        assert.equal(r.data.error, BAD_VENUE);
      }
      assert.deepEqual((await rowOf(id)).applicable_venue_ids, ['ZV1']);
      assert.equal((await call(east, 'PATCH', `/${id}`, { applicable_venue_ids: ['ZV1'] })).status, 200);
      assert.equal((await call(admin, 'PATCH', `/${id}`, { applicable_venue_ids: [] })).status, 200);
    });
  } finally {
    server.close();
    server.closeAllConnections?.();
    await pool.end();
  }
  console.log(`venue_scope_promotions_db_test: ${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
}

async function outer() {
  const { Client } = require('../server/node_modules/pg');
  const url = new URL(process.env.TEST_DATABASE_URL || '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'TEST_DATABASE_URL 必須是本機');
  assert.match(url.pathname, /^\/daos_(audit|test)/);
  const name = 'daos_test_venue_promo_' + process.pid;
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
    assert.equal(run.status, 0, (run.stdout || '') + (run.stderr || ''));
  } finally {
    if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    await admin.end();
  }
}

(process.env.VENUE_SCOPE_DB_CHILD ? inner() : outer()).catch((err) => { console.error(err); process.exitCode = 1; });
