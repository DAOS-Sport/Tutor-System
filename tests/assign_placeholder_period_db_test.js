'use strict';
// 「待分配」訂單補派教練：整期都算新教練（含已上過的課），家庭共班的兄弟單也找得到同一期。
// 對照組：真人教練換真人教練，仍只改未來的課、已上過的保留原教練。
// 只在拋棄式資料庫上跑：連線必須是本機、庫名 daos_test／daos_audit 開頭，跑完整個 DROP。全部是虛構資料。
//
// 同一支檔案兩個身分：沒有 ASSIGN_DB_CHILD 時是外層（建庫、spawn 自己、DROP），有時是內層（真正的檢查）。
const assert = require('assert');
const { spawnSync } = require('child_process');
const path = require('path');

const ROOT = path.join(__dirname, '..');

async function inner() {
  const { once } = require('events');
  const express = require('../server/node_modules/express');
  await require('../server/bootstrap/admin').bootstrap();
  await require('../server/bootstrap/coreSchema').bootstrap();
  const { pool } = require('../server/models/db');
  const { ensureUnassignedCoach } = require('../server/services/unassignedCoach');
  const { signToken } = require('../server/middlewares/adminAuth');
  await ensureUnassignedCoach();
  const placeholderId = (await pool.query(`SELECT id FROM coaches WHERE is_placeholder = TRUE LIMIT 1`)).rows[0].id;

  let passed = 0;
  const step = async (label, fn) => { await fn(); passed += 1; console.log('  ok   ' + label); };

  const venueId = 'ZAP1';
  const zone = await pool.query(
    `INSERT INTO pricing_zones (name, sessions_per_period, sort_order) VALUES ('改派測試區', 6, 997) RETURNING id`);
  await pool.query(`INSERT INTO venues (id, name, is_active, pricing_zone_id) VALUES ($1, '改派測試館', TRUE, $2)`,
    [venueId, zone.rows[0].id]);
  const coaches = {};
  for (const [key, employeeId, name] of [['a', 'S9201', '虛構甲教練'], ['b', 'S9202', '虛構乙教練'], ['sub', 'S9203', '虛構代課教練']]) {
    await pool.query(`INSERT INTO admin_staff (id, name, role, is_coach, active) VALUES ($1, $2, 'coach', TRUE, TRUE)`,
      [employeeId, name]);
    const row = await pool.query(
      `INSERT INTO coaches (ragic_employee_id, name, phone, is_active, pricing_multiplier)
       VALUES ($1, $2, $3, TRUE, 1.00) RETURNING id`, [employeeId, name, '0911000' + employeeId.slice(1)]);
    coaches[key] = { id: row.rows[0].id, name };
    await pool.query(`INSERT INTO coach_venues (coach_id, venue_id) VALUES ($1, $2)`, [row.rows[0].id, venueId]);
  }
  for (const v of [placeholderId]) {
    await pool.query(`INSERT INTO coach_venues (coach_id, venue_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [v, venueId]);
  }

  const parent = (await pool.query(
    `INSERT INTO parents (phone, name, primary_venue_id) VALUES ('0900000201', '虛構家長', $1) RETURNING id`, [venueId])).rows[0].id;
  const kid = async (name) => (await pool.query(
    `INSERT INTO students (parent_id, name) VALUES ($1, $2) RETURNING id`, [parent, name])).rows[0].id;
  const kid1 = await kid('虛構大寶');
  const kid2 = await kid('虛構二寶');
  const kid3 = await kid('虛構三寶');

  const order = (id, student, coach, batch = null) => pool.query(
    `INSERT INTO admin_enrollments (id, parent_name, parent_phone, students, coach, coach_id, venue_id, course_type,
                                    original_price, final_price, status, submitted_at, enrollment_batch_id, period_number)
     VALUES ($1, '虛構家長', '0900000201', ARRAY[$2]::text[], $3, $4, $5, 2, 6000, 6000, 'confirmed', NOW(), $6, 1)`,
    [id, student, coach.name, coach.id, venueId, batch]);
  const period = async (coachId, linkedOrder, batch, students) => {
    const p = (await pool.query(
      `INSERT INTO course_periods (coach_id, venue_id, course_type, expires_at, original_price, final_price,
                                   admin_enrollment_id, enrollment_batch_id, period_number)
       VALUES ($1, $2, 2, CURRENT_DATE + 365, 6000, 6000, $3, $4, 1) RETURNING id`,
      [coachId, venueId, linkedOrder, batch])).rows[0].id;
    for (const s of students) {
      await pool.query(`INSERT INTO course_period_enrollments (course_period_id, student_id) VALUES ($1, $2)`, [p, s]);
    }
    return p;
  };
  const session = async (periodId, coachId, daysFromNow, status) => (await pool.query(
    `INSERT INTO course_sessions (course_period_id, coach_id, scheduled_at, status)
     VALUES ($1, $2, NOW() + ($3 || ' days')::interval, $4) RETURNING id`,
    [periodId, coachId, String(daysFromNow), status])).rows[0].id;
  const sessionRow = async (id) => (await pool.query(
    `SELECT coach_id, reassigned_from_coach_id, status FROM course_sessions WHERE id = $1`, [id])).rows[0];

  const placeholder = { id: placeholderId, name: '待分配' };
  // 家庭共班：兩張兄弟單共用一期，那一期只連到第一張單
  const batch = '6b3c1f7e-0000-4000-8000-000000000001';
  await order('AP-S1', '虛構大寶', placeholder, batch);
  await order('AP-S2', '虛構二寶', placeholder, batch);
  const shared = await period(placeholderId, 'AP-S1', batch, [kid1, kid2]);
  const sPast = await session(shared, placeholderId, -3, 'completed');
  const sPastNull = await session(shared, null, -1, 'completed');
  const sSub = await session(shared, coaches.sub.id, -2, 'completed');
  const sCancelled = await session(shared, placeholderId, -5, 'cancelled_normal');
  const sFuture = await session(shared, placeholderId, 4, 'confirmed');

  // 對照組：真人教練換真人教練
  await order('AP-R1', '虛構三寶', coaches.a);
  const real = await period(coaches.a.id, 'AP-R1', null, [kid3]);
  const rPast = await session(real, coaches.a.id, -3, 'completed');
  const rFuture = await session(real, coaches.a.id, 4, 'confirmed');

  const token = signToken({ sub: 'U001', username: 'admin', name: '虛構管理員', role: 'admin', venue_ids: [] });
  const app = express();
  app.use(express.json());
  app.use('/api/admin/enrollments', require('../server/routes/admin/enrollments'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const patch = async (id, body) => {
    const res = await fetch(`${base}/api/admin/enrollments/${id}`, {
      method: 'PATCH', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  };

  try {
    await step('兄弟單（沒直接連到那一期）補派教練：整期改成新教練，含已上過與沒記教練的課', async () => {
      const res = await patch('AP-S2', { coach_id: coaches.a.id });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const p = (await pool.query(`SELECT coach_id FROM course_periods WHERE id = $1`, [shared])).rows[0];
      assert.equal(p.coach_id, coaches.a.id, '那一期的教練');
      for (const [label, sid] of [['已上過', sPast], ['沒記教練', sPastNull], ['已取消', sCancelled], ['未來', sFuture]]) {
        const r = await sessionRow(sid);
        assert.equal(r.coach_id, coaches.a.id, label);
        assert.equal(r.reassigned_from_coach_id, null, `${label}：待分配不是原教練，不記 reassigned_from`);
      }
      assert.equal(res.body._transfer.reassigned_sessions, 4);
    });

    await step('代課教練上的那堂保留原樣', async () => {
      assert.equal((await sessionRow(sSub)).coach_id, coaches.sub.id);
    });

    await step('同班另一張兄弟單也跟著改成同一位教練，兩張都有稽核紀錄', async () => {
      const rows = (await pool.query(
        `SELECT id, coach, coach_id FROM admin_enrollments WHERE id IN ('AP-S1','AP-S2') ORDER BY id`)).rows;
      for (const r of rows) {
        assert.equal(r.coach_id, coaches.a.id, r.id);
        assert.equal(r.coach, coaches.a.name, r.id);
      }
      const logs = (await pool.query(
        `SELECT enrollment_id, reason FROM admin_enrollment_audit_logs
          WHERE action = 'transfer_coach' AND enrollment_id IN ('AP-S1','AP-S2') ORDER BY enrollment_id`)).rows;
      assert.deepEqual(logs.map((l) => l.enrollment_id), ['AP-S1', 'AP-S2']);
      assert.match(logs[0].reason, /同班兄弟單 AP-S2 改派/);
      assert.match(logs[1].reason, /整期 4 堂改為新教練（原為待分配，含已上過的課）/);
    });

    await step('已派好的班再換教練：回到一般規則，只改未來的課', async () => {
      const res = await patch('AP-S1', { coach_id: coaches.b.id });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal((await sessionRow(sPast)).coach_id, coaches.a.id, '已上過的留在甲教練');
      const f = await sessionRow(sFuture);
      assert.equal(f.coach_id, coaches.b.id);
      assert.equal(f.reassigned_from_coach_id, coaches.a.id);
    });

    await step('對照組：真人換真人，已上過的保留、未來的改並記原教練', async () => {
      const res = await patch('AP-R1', { coach_id: coaches.b.id });
      assert.equal(res.status, 200, JSON.stringify(res.body));
      assert.equal((await sessionRow(rPast)).coach_id, coaches.a.id);
      const f = await sessionRow(rFuture);
      assert.equal(f.coach_id, coaches.b.id);
      assert.equal(f.reassigned_from_coach_id, coaches.a.id);
      assert.equal(res.body._transfer.reassigned_sessions, 1);
    });
  } finally {
    server.close();
    await pool.end();
  }
  console.log(`assign_placeholder_period_db_test: ${passed} 項全部通過`);
}

async function outer() {
  const { Client } = require('../server/node_modules/pg');
  const url = new URL(process.env.TEST_DATABASE_URL || '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'TEST_DATABASE_URL 必須是本機');
  assert.match(url.pathname, /^\/daos_(audit|test)/);
  const name = 'daos_test_assign_' + process.pid;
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
        PATH: process.env.PATH, NODE_PATH: path.join(ROOT, 'server', 'node_modules'),
        NODE_ENV: 'test', DATABASE_URL: url.toString(), JWT_SECRET: 'assign-placeholder-db-test-secret',
        HOME: process.env.HOME, ASSIGN_DB_CHILD: '1',
      },
    });
    process.stdout.write(run.stdout || '');
    assert.equal(run.status, 0, (run.stdout || '') + (run.stderr || ''));
  } finally {
    if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    await admin.end();
  }
}

(process.env.ASSIGN_DB_CHILD ? inner() : outer()).catch((err) => { console.error(err); process.exitCode = 1; });
