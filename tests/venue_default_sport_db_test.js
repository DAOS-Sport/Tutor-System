'use strict';
// 沒有人選項目的三個自動建單入口（家長報名、團購核准、舊課自動轉入）：竹科（E）記成網球，其他場館維持游泳。
// 只在拋棄式資料庫上跑：連線必須是本機、庫名 daos_test／daos_audit 開頭，跑完整個 DROP。全部是虛構資料。
// 沒有 VENUE_SPORT_DB_CHILD 時是外層（建庫、spawn 自己、DROP），有時是內層（真正的檢查）。
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const EXPECTED = { E: '網球', B: '游泳' };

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
  const { signToken } = require('../server/middlewares/adminAuth');
  const { signParentToken } = require('../server/middlewares/parentAuth');
  const { REFUND_POLICY_VERSION } = require('../server/services/policyHandshake');

  const zone = (await pool.query(`INSERT INTO pricing_zones (name) VALUES ('虛構測試區') RETURNING id`)).rows[0].id;
  await pool.query(
    `INSERT INTO venues (id, name, is_active, pricing_zone_id) VALUES ('E', '虛構東館', TRUE, $1), ('B', '虛構北館', TRUE, $1)
     ON CONFLICT (id) DO UPDATE SET is_active = TRUE, pricing_zone_id = EXCLUDED.pricing_zone_id`, [zone]);
  await pool.query(
    `INSERT INTO course_type_configs (pricing_zone_id, course_type, label, max_students, base_price, is_active, sort_order)
     VALUES ($1, 1, '虛構一對一', 1, 9000, TRUE, 1), ($1, 2, '虛構一對二', 2, 6000, TRUE, 2)`, [zone]);
  const coach = { name: '虛構預設項目教練' };
  coach.id = (await pool.query(
    `INSERT INTO coaches (ragic_employee_id, name, phone, is_active, pricing_multiplier) VALUES ('S9201', $1, '0900000801', TRUE, 1) RETURNING id`,
    [coach.name])).rows[0].id;

  const app = express();
  app.use(express.json());
  app.use('/enrollments', require('../server/routes/enrollments'));
  app.use('/admin/group-orders', require('../server/routes/admin/groupOrders'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const call = async (token, url, body) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${url}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  };

  let passed = 0;
  let failed = 0;
  const step = async (label, fn) => {
    try { await fn(); passed += 1; console.log('  ok   ' + label); }
    catch (err) { failed += 1; console.log('  FAIL ' + label + '\n       ' + String(err.message).split('\n').slice(0, 6).join('\n       ')); }
  };
  let seq = 810;
  const family = async (kidName) => {
    seq += 1;
    const phone = '0900000' + seq;
    const id = (await pool.query(
      `INSERT INTO parents (name, phone, line_uid, is_active) VALUES ('虛構家長', $1, $2, TRUE) RETURNING id`,
      [phone, `TEST_sport_${seq}`])).rows[0].id;
    const kid = (await pool.query(
      `INSERT INTO students (parent_id, name, is_active) VALUES ($1, $2, TRUE) RETURNING id`, [id, kidName])).rows[0].id;
    return { id, phone, kid, kidName, token: signParentToken({ parentId: id, phone }) };
  };
  const sports = async (where, value) => (await pool.query(
    `SELECT sport FROM admin_enrollments WHERE ${where} = $1`, [value])).rows.map((r) => r.sport);

  try {
    for (const [venue, sport] of Object.entries(EXPECTED)) {
      await step(`家長報名：場館 ${venue} → ${sport}`, async () => {
        const p = await family('虛構報名學員');
        const r = await call(p.token, '/enrollments', {
          policy_ack: REFUND_POLICY_VERSION, request_id: `venue-sport-${venue}`, coach: { id: coach.id }, venue: { id: venue },
          course_type: 1, students: [{ id: p.kid }], period_count: 1, transfer_last_5: '12345',
        });
        assert.equal(r.status, 201, JSON.stringify(r.data));
        assert.deepEqual(await sports('parent_phone', p.phone), [sport]);
      });

      await step(`團購核准：場館 ${venue} → 每家的單都是${sport}`, async () => {
        const families = [await family('虛構團購甲'), await family('虛構團購乙')];
        const group = (await pool.query(
          `INSERT INTO group_orders (leader_parent_id, venue_id, course_type, coach_id, status, join_token, min_students, max_students, period_count)
           VALUES ($1, $2, 2, $3, 'submitted', $4, 2, 2, 1) RETURNING id`,
          [families[0].id, venue, coach.id, `venue-sport-${venue}`])).rows[0].id;
        for (const [i, f] of families.entries()) {
          await pool.query(
            `INSERT INTO group_order_members (group_order_id, parent_id, student_names, student_ids, transfer_last_5, is_leader)
             VALUES ($1, $2, $3, $4, '12345', $5)`, [group, f.id, [f.kidName], [f.kid], i === 0]);
        }
        const admin = signToken({ sub: 'U001', username: 'admin', name: '虛構管理員', role: 'admin', venue_ids: [] });
        const r = await call(admin, `/admin/group-orders/${group}/approve`, { request_id: `venue-sport-approve-${venue}` });
        assert.equal(r.status, 200, JSON.stringify(r.data));
        assert.deepEqual(await sports('group_order_id', group), [sport, sport]);
      });

      await step(`舊課自動轉入：場館 ${venue} → ${sport}`, async () => {
        const p = await family('虛構舊課學員');
        const pkg = String(990300 + seq);
        await pool.query(
          `INSERT INTO yz_legacy_packages (seq, coach, student_names, course_name, course_type, total_sessions, remaining_sessions,
                                           used_sessions, uses, purchase_date, snapshot_at)
           VALUES ($1, $2, $3, '家教1VS1', 1, 6, 6, 0, '[]', '2025-08-21', NOW())`, [pkg, coach.name, [p.kidName]]);
        await pool.query(
          `INSERT INTO yz_legacy_package_meta (seq, phone, venue_id, light, expired_sessions) VALUES ($1, $2, $3, '綠', 0)`,
          [pkg, p.phone, venue]);
        const r = await require('../server/services/yazhengAutoTransfer').runAutoTransfer();
        assert.deepEqual(r.transferred, [pkg], JSON.stringify(r.rows));
        assert.deepEqual(await sports('external_order_no', `ABLEPOS:${pkg}`), [sport]);
      });
    }
  } finally {
    server.close();
    server.closeAllConnections?.();
    await pool.end();
  }
  console.log(`venue_default_sport_db_test: ${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
}

async function outer() {
  const { Client } = require('../server/node_modules/pg');
  const url = new URL(process.env.TEST_DATABASE_URL || '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'TEST_DATABASE_URL 必須是本機');
  assert.match(url.pathname, /^\/daos_(audit|test)/);
  const name = 'daos_test_venue_sport_' + process.pid;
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
        JWT_SECRET: 'venue-sport-db-test-secret', VENUE_SPORT_DB_CHILD: '1',
      },
    });
    process.stdout.write(run.stdout || '');
    assert.equal(run.status, 0, run.stderr || '內層檢查未通過');
  } finally {
    if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    await admin.end();
  }
}

(process.env.VENUE_SPORT_DB_CHILD ? inner() : outer()).catch((err) => { console.error(err.message); process.exitCode = 1; });
