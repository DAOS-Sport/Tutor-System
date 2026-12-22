'use strict';
// 家長端首頁依場館：優惠清單可帶 ?venue=；課別清單與基本價照該場館的定價區。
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
  const { pool } = require('../server/models/db');

  const zone = async (name) => (await pool.query(
    'INSERT INTO pricing_zones (name) VALUES ($1) RETURNING id', [name])).rows[0].id;
  const north = await zone('虛構北區');
  const east = await zone('虛構東區');
  const empty = await zone('虛構未開區');
  await pool.query(`INSERT INTO venues (id, name, is_active, pricing_zone_id) VALUES
    ('ZN1', '虛構北一館', TRUE, $1), ('ZN2', '虛構北二館', TRUE, $1),
    ('ZE1', '虛構東館', TRUE, $2), ('ZX1', '虛構未開館', TRUE, $3)`, [north, east, empty]);
  for (const [z, ct, price, trial] of [[north, 1, 9000, 800], [north, 2, 6000, null], [east, 1, 12000, 1100]]) {
    await pool.query(
      `INSERT INTO course_type_configs
         (pricing_zone_id, course_type, label, max_students, base_price, is_active, sort_order, trial_enabled, trial_price)
       VALUES ($1, $2, '虛構課別', $2, $3, TRUE, $2, $4::numeric IS NOT NULL, $4)`, [z, ct, price, trial]);
  }
  for (const [name, venues] of [['虛構全館', null], ['虛構空陣列', []], ['虛構北區限定', ['ZN1', 'ZN2']], ['虛構東館限定', ['ZE1']]]) {
    await pool.query(
      `INSERT INTO promotions (name, type, discount_value, applicable_venue_ids, start_date, end_date, status)
       VALUES ($1, 'FIXED_AMOUNT', 100, $2, NOW() - INTERVAL '1 day', NOW() + INTERVAL '1 day', 'active')`,
      [name, venues]);
  }

  const app = express();
  app.use('/promotions', require('../server/routes/promotions'));
  app.use('/courses', require('../server/routes/courses'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (url) => {
    const res = await fetch(base + url);
    return { status: res.status, data: await res.json().catch(() => null) };
  };

  let passed = 0;
  const step = async (label, fn) => { await fn(); passed += 1; console.log('  ok   ' + label); };

  try {
    const titles = async (query = '') => {
      const r = await get('/promotions' + query);
      assert.equal(r.status, 200, JSON.stringify(r.data));
      return r.data.map((p) => p.title).filter((t) => t.startsWith('虛構')).sort();
    };
    await step('優惠清單帶場館：只回全館適用與包含該館的', async () => {
      assert.deepEqual(await titles('?venue=ZN2'), ['虛構全館', '虛構空陣列', '虛構北區限定'].sort());
      assert.deepEqual(await titles('?venue=ZE1'), ['虛構全館', '虛構空陣列', '虛構東館限定'].sort());
    });
    await step('優惠清單沒帶場館：維持原本全部列出', async () => {
      const all = ['虛構全館', '虛構空陣列', '虛構北區限定', '虛構東館限定'].sort();
      assert.deepEqual(await titles(), all);
      assert.deepEqual(await titles('?venue='), all);
    });

    const types = async (venue) => (await get('/courses/types?venue=' + venue)).data
      .map((t) => [t.course_type, t.base_price, t.trial_price]);
    await step('課別清單照定價區：同區跨館一樣，另一區是另一套，沒有課別的區回空清單', async () => {
      assert.deepEqual(await types('ZN1'), [[1, 9000, 800], [2, 6000, null]]);
      assert.deepEqual(await types('ZN2'), await types('ZN1'));
      assert.deepEqual(await types('ZE1'), [[1, 12000, 1100]]);
      assert.deepEqual(await types('ZX1'), []);
    });
    await step('該區沒開的課別：基本價回 COURSE_TYPE_NOT_IN_ZONE', async () => {
      const r = await get('/courses/base-price?courseType=2&venue=ZE1');
      assert.equal(r.status, 400);
      assert.equal(r.data.code, 'COURSE_TYPE_NOT_IN_ZONE');
    });
  } finally {
    server.close();
    server.closeAllConnections?.();
    await pool.end();
  }
  console.log(`venue_scope_parent_home_db_test: ${passed} passed`);
}

async function outer() {
  const { Client } = require('../server/node_modules/pg');
  const url = new URL(process.env.TEST_DATABASE_URL || '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'TEST_DATABASE_URL 必須是本機');
  assert.match(url.pathname, /^\/daos_(audit|test)/);
  const name = 'daos_test_parent_home_' + process.pid;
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
