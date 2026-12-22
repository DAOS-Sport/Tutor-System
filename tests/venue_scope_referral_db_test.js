'use strict';
// 家長端教練清單與推薦連結的館別範圍：
//   GET /api/coaches 的 venueId 是場館代號時只用代號查；推薦連結不把有館別的家長換到別的定價區。
// 只在拋棄式資料庫上跑：連線必須是本機、庫名 daos_test／daos_audit 開頭，跑完整個 DROP。全部是虛構資料。
// 沒有 VENUE_SCOPE_DB_CHILD 時是外層（建庫、spawn 自己、DROP），有時是內層（真正的檢查）。
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..');

async function inner() {
  const { once } = require('node:events');
  const express = require('../server/node_modules/express');
  await require('../server/bootstrap/admin').bootstrap();
  await require('../server/bootstrap/coreSchema').bootstrap();
  const { pool } = require('../server/models/db');
  await pool.query(require('../server/services/teachingItems').SCHEMA_SQL);

  // ZE 的館名刻意含有 ZB 這個代號。
  await pool.query(`INSERT INTO venues (id, name, is_active) VALUES
    ('ZB', '虛構三蘆一館', TRUE), ('ZE', '虛構竹科ZB館', TRUE)`);
  for (const [staffId, name, venue] of [['ZT901', '虛構教練甲', 'ZB'], ['ZT902', '虛構教練乙', 'ZE']]) {
    await pool.query(`INSERT INTO admin_staff (id, name, role, active, venue_id) VALUES ($1, $2, 'coach', TRUE, $3)`,
      [staffId, name, venue]);
    await pool.query(`INSERT INTO coaches (ragic_employee_id, name, phone, is_active) VALUES ($1, $2, $3, TRUE)`,
      [staffId, name, '0900000' + staffId.slice(-3)]);
  }

  const app = express();
  app.use('/coaches', require('../server/routes/coaches'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const token = require('../server/node_modules/jsonwebtoken').sign(
    { type: 'parent', parentId: '00000000-0000-4000-8000-000000000001', lineUid: 'Utest-parent' },
    process.env.JWT_SECRET, { expiresIn: '5m' });
  const names = async (venueId) => {
    const q = venueId === undefined ? '' : `?venueId=${encodeURIComponent(venueId)}`;
    const res = await fetch(`http://127.0.0.1:${server.address().port}/coaches${q}`,
      { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200);
    return (await res.json()).map((c) => c.name).filter((n) => n.startsWith('虛構教練')).sort();
  };

  const step = async (label, fn) => {
    try { await fn(); console.log('  ok   ' + label); }
    catch (err) { console.error('  FAIL ' + label + '\n' + err.message); process.exitCode = 1; }
  };

  try {
    await step('venueId 是場館代號：只用該代號查，不比對館名', async () => {
      assert.deepEqual(await names('ZB'), ['虛構教練甲']);
      assert.deepEqual(await names('ZE'), ['虛構教練乙']);
    });

    await step('venueId 不是代號、或沒帶：維持原行為', async () => {
      assert.deepEqual(await names('虛構竹科'), ['虛構教練乙']);
      assert.deepEqual(await names('虛構'), ['虛構教練乙', '虛構教練甲'].sort());
      assert.deepEqual(await names(undefined), ['虛構教練乙', '虛構教練甲'].sort());
    });

    await step('推薦連結帶入的場館', async () => {
      const { referralVenue } = await import(pathToFileURL(
        path.join(ROOT, 'client/liff/src/utils/referralVenue.mjs')).href);
      const venues = [
        { id: 'B', pricing_zone_id: 1 }, { id: 'K', pricing_zone_id: 1 }, { id: 'L', pricing_zone_id: 1 },
        { id: 'E', pricing_zone_id: 2 }, { id: 'N', pricing_zone_id: null },
      ];
      const pick = (home, coach) => referralVenue(venues, home, coach);
      const to = (venueId) => ({ venueId, blocked: false });
      assert.deepEqual(pick('B', ['E', 'B']), to('B'), '教練在自己館別任教');
      assert.deepEqual(pick('B', ['K']), to('K'), '同一定價區：照舊換到教練的場館');
      assert.deepEqual(pick('K', ['E', 'L']), to('L'), '跨區教練：換到同區那一館');
      assert.deepEqual(pick('B', ['E']), { venueId: 'B', blocked: true }, '不在同區任教：留在自己館別');
      assert.deepEqual(pick('E', ['B', 'K']), { venueId: 'E', blocked: true }, '反方向也一樣');
      assert.deepEqual(pick('N', ['B']), { venueId: 'N', blocked: true }, '館別還沒有定價區：不換到別館');
      assert.deepEqual(pick('', ['E']), to('E'), '沒填館別：維持原行為');
      assert.deepEqual(pick(undefined, ['E']), to('E'), '沒填館別：維持原行為');
      assert.deepEqual(pick('CLOSED', ['E']), to('E'), '館別停用（不在清單）：維持原行為');
      assert.deepEqual(pick('B', []), to('B'), '教練沒有場館資料：維持原行為');
      assert.deepEqual(pick('', []), to(''), '兩邊都沒有場館');
      assert.deepEqual(referralVenue([{ id: 'B' }, { id: 'E' }], 'B', ['E']), to('E'),
        '後端沒回定價區欄位（舊版）：維持原行為');
    });
  } finally {
    server.close();
    await pool.end();
  }
}

async function outer() {
  const { Client } = require('../server/node_modules/pg');
  const url = new URL(process.env.TEST_DATABASE_URL || '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'TEST_DATABASE_URL 必須是本機');
  assert.match(url.pathname, /^\/daos_(audit|test)/);
  const name = 'daos_test_venue_referral_' + process.pid;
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
        JWT_SECRET: 'venue-referral-db-test-secret', VENUE_SCOPE_DB_CHILD: '1',
      },
    });
    process.stdout.write(run.stdout || '');
    assert.equal(run.status, 0, (run.stdout || '') + (run.stderr || ''));
    console.log('venue_scope_referral_db_test: ok');
  } finally {
    if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    await admin.end();
  }
}

(process.env.VENUE_SCOPE_DB_CHILD ? inner() : outer()).catch((err) => { console.error(err); process.exitCode = 1; });
