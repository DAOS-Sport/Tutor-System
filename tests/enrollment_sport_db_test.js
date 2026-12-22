'use strict';
// 報名單「項目」（游泳／羽球）在真的 Postgres 上走一遍：
//   遷移（加欄、CHECK、舊庫補欄、重跑冪等）→ 手動建檔 POST → 報名明細清單 ?sport= → PATCH 改項目＋稽核
//   → 上課紀錄 ?sport= → /staff/coaches 帶教學項目 → 回填腳本 dry-run／--apply／重跑。
// 只在拋棄式資料庫上跑：連線必須是本機、庫名 daos_test／daos_audit 開頭，跑完整個 DROP。
// 全部是虛構資料；不連 Ragic、不出網路。
//
// 同一支檔案兩個身分：沒有 SPORT_DB_CHILD 時是外層（建庫、spawn 自己、DROP），有時是內層（真正的檢查）。
const assert = require('assert');
const { spawnSync } = require('child_process');
const path = require('path');

const ROOT = path.join(__dirname, '..');

async function inner() {
  const { once } = require('events');
  const express = require('../server/node_modules/express');
  const adminBootstrap = require('../server/bootstrap/admin');
  await adminBootstrap.bootstrap();
  await require('../server/bootstrap/coreSchema').bootstrap();
  const { pool } = require('../server/models/db');
  await pool.query(require('../server/services/teachingItems').SCHEMA_SQL);
  const { signToken } = require('../server/middlewares/adminAuth');

  let passed = 0;
  const step = async (label, fn) => {
    await fn();
    passed += 1;
    console.log('  ok   ' + label);
  };

  // ── 種子：定價區、場館、四位教練（羽球、游泳、兼教、沒填）─────────────
  const venueId = 'ZSP1';
  const zone = await pool.query(
    `INSERT INTO pricing_zones (name, sessions_per_period, sort_order) VALUES ('項目測試區', 6, 998) RETURNING id`);
  await pool.query(`INSERT INTO venues (id, name, is_active, pricing_zone_id) VALUES ($1, '項目測試館', TRUE, $2)`,
    [venueId, zone.rows[0].id]);
  const coaches = {};
  for (const [key, employeeId, name, items] of [
    ['badminton', 'S9101', '虛構羽球教練', ['羽球']],
    ['swim', 'S9102', '虛構游泳教練', ['游泳']],
    ['both', 'S9103', '虛構兼教教練', ['游泳', '羽球']],
    ['none', 'S9104', '虛構未填教練', []],
  ]) {
    await pool.query(
      `INSERT INTO admin_staff (id, name, role, is_coach, active) VALUES ($1, $2, 'coach', TRUE, TRUE)`,
      [employeeId, name]);
    const row = await pool.query(
      `INSERT INTO coaches (ragic_employee_id, name, phone, is_active, pricing_multiplier, teaching_items)
       VALUES ($1, $2, $3, TRUE, 1.00, $4) RETURNING id`,
      [employeeId, name, '0911000' + employeeId.slice(1), items]);
    coaches[key] = { id: row.rows[0].id, name };
  }

  const token = signToken({ sub: 'U001', username: 'admin', name: '虛構管理員', role: 'admin', venue_ids: [] });
  const app = express();
  app.use(express.json());
  app.use('/api/admin/enrollments', require('../server/routes/admin/enrollments'));
  app.use('/api/admin/sessions', require('../server/routes/admin/sessions'));
  app.use('/api/admin/staff', require('../server/routes/admin/staff'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  const call = async (method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + token },
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch { /* 空回應 */ }
    return { status: res.status, data };
  };
  const enrollmentBody = (n, coach, extra = {}) => ({
    parent_name: '虛構家長' + n, parent_phone: '09000000' + String(n).padStart(2, '0'),
    students: ['虛構學員' + n], venue_id: venueId, coach: coach.name, coach_id: coach.id,
    course_type: 1, total_sessions: 6, original_price: 6000, final_price: 6000, payment_method: '轉帳',
    request_id: 'sport-db-' + n, ...extra,
  });
  const idByPhone = async (n) => (await pool.query(
    `SELECT id, sport FROM admin_enrollments WHERE parent_phone = $1`, ['09000000' + String(n).padStart(2, '0')])).rows;

  try {
    // ── 遷移 ────────────────────────────────────────────────
    await step('欄位：sport TEXT NOT NULL DEFAULT 游泳；CHECK 擋掉清單以外的值', async () => {
      const col = (await pool.query(
        `SELECT data_type, is_nullable, column_default FROM information_schema.columns
          WHERE table_name = 'admin_enrollments' AND column_name = 'sport'`)).rows[0];
      assert.equal(col.data_type, 'text');
      assert.equal(col.is_nullable, 'NO');
      assert.match(col.column_default, /游泳/);
      await assert.rejects(
        pool.query(`UPDATE admin_enrollments SET sport = '籃球' WHERE id = (SELECT id FROM admin_enrollments LIMIT 1)`),
        (err) => err.code === '23514' && /admin_enrollments_sport_check/.test(err.message),
        '籃球必須被 CHECK 擋下');
    });

    await step('正式庫現況（CHECK 只收游泳／羽球）：bootstrap 放寬成也收網球，不動資料；再跑一次不重建', async () => {
      const rows = async () => (await pool.query(`SELECT to_jsonb(ae) AS r FROM admin_enrollments ae ORDER BY id`)).rows;
      const check = async () => (await pool.query(
        `SELECT oid::text, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'admin_enrollments_sport_check'`)).rows;
      const before = await rows();
      await pool.query(`ALTER TABLE admin_enrollments DROP CONSTRAINT admin_enrollments_sport_check`);
      await pool.query(`ALTER TABLE admin_enrollments ADD CONSTRAINT admin_enrollments_sport_check CHECK (sport IN ('游泳', '羽球'))`);
      await adminBootstrap.bootstrap();
      const widened = await check();
      assert.equal(widened.length, 1);
      for (const name of ['游泳', '羽球', '網球']) assert.ok(widened[0].def.includes(name), widened[0].def);
      assert.deepEqual(await rows(), before);
      await adminBootstrap.bootstrap();
      assert.deepEqual(await check(), widened, '第二次開機不該再重建約束');
    });

    await step('舊庫沒有這欄：bootstrap 補欄，既有報名單全部是游泳；再跑一次不重複、不改值', async () => {
      const seeded = await pool.query(`SELECT COUNT(*)::int AS n FROM admin_enrollments`);
      await pool.query(`ALTER TABLE admin_enrollments DROP CONSTRAINT admin_enrollments_sport_check`);
      await pool.query(`ALTER TABLE admin_enrollments DROP COLUMN sport`);
      await adminBootstrap.bootstrap();
      const after = await pool.query(`SELECT sport, COUNT(*)::int AS n FROM admin_enrollments GROUP BY sport`);
      assert.deepEqual(after.rows, [{ sport: '游泳', n: seeded.rows[0].n }]);
      const check = await pool.query(
        `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'admin_enrollments_sport_check'`);
      assert.equal(check.rowCount, 1);
      assert.match(check.rows[0].def, /游泳/);
      assert.match(check.rows[0].def, /羽球/);
      await pool.query(`UPDATE admin_enrollments SET sport = '羽球' WHERE id = (SELECT id FROM admin_enrollments LIMIT 1)`);
      await adminBootstrap.bootstrap();
      const again = await pool.query(`SELECT sport, COUNT(*)::int AS n FROM admin_enrollments GROUP BY sport ORDER BY sport`);
      assert.deepEqual(again.rows, [{ sport: '游泳', n: seeded.rows[0].n - 1 }, { sport: '羽球', n: 1 }],
        '第二次 bootstrap 不能把已經是羽球的單改回游泳');
      await pool.query(`UPDATE admin_enrollments SET sport = '游泳' WHERE sport = '羽球'`);
    });

    // ── 手動建檔 POST ───────────────────────────────────────
    await step('POST 沒帶項目 → 游泳（舊前端相容）', async () => {
      const res = await call('POST', '/api/admin/enrollments', enrollmentBody(1, coaches.swim));
      assert.equal(res.status, 201, JSON.stringify(res.data));
      assert.deepEqual((await idByPhone(1)).map((r) => r.sport), ['游泳']);
    });

    await step('POST 帶羽球 → 羽球；GET 明細與清單都帶 sport', async () => {
      const res = await call('POST', '/api/admin/enrollments', enrollmentBody(2, coaches.badminton, { sport: '羽球' }));
      assert.equal(res.status, 201, JSON.stringify(res.data));
      const rows = await idByPhone(2);
      assert.deepEqual(rows.map((r) => r.sport), ['羽球']);
      const detail = await call('GET', '/api/admin/enrollments/' + rows[0].id);
      assert.equal(detail.status, 200);
      assert.equal(detail.data.sport, '羽球');
    });

    await step('POST 帶網球 → 網球；清單 ?sport=網球 篩得出來', async () => {
      const res = await call('POST', '/api/admin/enrollments', enrollmentBody(7, coaches.none, { sport: '網球' }));
      assert.equal(res.status, 201, JSON.stringify(res.data));
      const rows = await idByPhone(7);
      assert.deepEqual(rows.map((r) => r.sport), ['網球']);
      const list = await call('GET', '/api/admin/enrollments?sport=' + encodeURIComponent('網球'));
      assert.equal(list.status, 200);
      assert.deepEqual((list.data.items || list.data).map((r) => r.id), rows.map((r) => r.id));
    });

    await step('POST 帶不認得的項目 → 400 SPORT_INVALID，不建單', async () => {
      const res = await call('POST', '/api/admin/enrollments', enrollmentBody(3, coaches.swim, { sport: '籃球' }));
      assert.equal(res.status, 400);
      assert.equal(res.data.code, 'SPORT_INVALID');
      assert.match(res.data.error, /游泳.*羽球.*網球/);
      assert.deepEqual(await idByPhone(3), []);
    });

    // ── 報名明細清單 ?sport= ─────────────────────────────────
    await step('清單 ?sport=：羽球只含羽球、游泳不含羽球、不帶是全部', async () => {
      const all = (await call('GET', '/api/admin/enrollments')).data;
      const badminton = (await call('GET', '/api/admin/enrollments?sport=' + encodeURIComponent('羽球'))).data;
      const swim = (await call('GET', '/api/admin/enrollments?sport=' + encodeURIComponent('游泳'))).data;
      assert.ok(badminton.length >= 1 && badminton.every((r) => r.sport === '羽球'));
      assert.ok(swim.length >= 1 && swim.every((r) => r.sport === '游泳'));
      const tennis = (await call('GET', '/api/admin/enrollments?sport=' + encodeURIComponent('網球'))).data;
      assert.equal(all.length, badminton.length + swim.length + tennis.length, '各項目合起來＝全部');
      assert.ok(all.every((r) => ['游泳', '羽球', '網球'].includes(r.sport)));
    });

    // ── PATCH 改項目＋稽核 ───────────────────────────────────
    await step('PATCH 改項目：寫入新值，稽核一筆 change_sport，前後值在 reason', async () => {
      const id = (await idByPhone(1))[0].id;
      const before = await pool.query(`SELECT COUNT(*)::int AS n FROM admin_enrollment_audit_logs WHERE enrollment_id = $1`, [id]);
      const res = await call('PATCH', '/api/admin/enrollments/' + id, { sport: '羽球' });
      assert.equal(res.status, 200, JSON.stringify(res.data));
      assert.equal((await pool.query(`SELECT sport FROM admin_enrollments WHERE id = $1`, [id])).rows[0].sport, '羽球');
      const audits = await pool.query(
        `SELECT action, by_user, reason FROM admin_enrollment_audit_logs WHERE enrollment_id = $1 AND action = 'change_sport'`, [id]);
      assert.equal(audits.rowCount, 1);
      assert.equal(audits.rows[0].reason, '項目 游泳 → 羽球');
      assert.ok(audits.rows[0].by_user);
      assert.ok(before.rows[0].n < (await pool.query(
        `SELECT COUNT(*)::int AS n FROM admin_enrollment_audit_logs WHERE enrollment_id = $1`, [id])).rows[0].n);
      const detail = await call('GET', '/api/admin/enrollments/' + id);
      assert.ok(detail.data.audit_logs.some((a) => a.action === 'change_sport'), '明細的稽核列看得到');
    });

    await step('PATCH 項目沒變或沒帶：不寫 change_sport；帶不認得的值 → 400 且不改', async () => {
      const id = (await idByPhone(1))[0].id;
      const count = async () => (await pool.query(
        `SELECT COUNT(*)::int AS n FROM admin_enrollment_audit_logs WHERE enrollment_id = $1 AND action = 'change_sport'`, [id])).rows[0].n;
      assert.equal(await count(), 1);
      assert.equal((await call('PATCH', '/api/admin/enrollments/' + id, { sport: '羽球' })).status, 200);
      assert.equal((await call('PATCH', '/api/admin/enrollments/' + id, { notes: '只改備註' })).status, 200);
      assert.equal(await count(), 1, '同值與沒帶都不再記一筆');
      const bad = await call('PATCH', '/api/admin/enrollments/' + id, { sport: '籃球' });
      assert.equal(bad.status, 400);
      assert.equal(bad.data.code, 'SPORT_INVALID');
      assert.equal((await pool.query(`SELECT sport FROM admin_enrollments WHERE id = $1`, [id])).rows[0].sport, '羽球');
      assert.equal((await call('PATCH', '/api/admin/enrollments/' + id, { sport: '游泳' })).status, 200);
      assert.equal(await count(), 2, '改回游泳又是一筆');
      assert.equal((await pool.query(`SELECT sport FROM admin_enrollments WHERE id = $1`, [id])).rows[0].sport, '游泳');
    });

    // ── 上課紀錄 ?sport= ────────────────────────────────────
    await step('上課紀錄：回傳 sport（來自報名單；沒有報名單與舊示範表視為游泳），?sport= 篩得出來', async () => {
      const badmintonEnrollment = (await idByPhone(2))[0].id;
      const swimEnrollment = (await idByPhone(1))[0].id;
      const seeded = {};
      for (const [key, enrollmentId, coach] of [
        ['badminton', badmintonEnrollment, coaches.badminton],
        ['swim', swimEnrollment, coaches.swim],
        ['orphan', null, coaches.none],
      ]) {
        const period = await pool.query(
          `INSERT INTO course_periods (coach_id, venue_id, course_type, expires_at, original_price, final_price, status, admin_enrollment_id)
           VALUES ($1, $2, 1, DATE '2027-06-30', 6000, 6000, 'active', $3) RETURNING id`,
          [coach.id, venueId, enrollmentId]);
        const session = await pool.query(
          `INSERT INTO course_sessions (course_period_id, scheduled_at, duration_minutes, status)
           VALUES ($1, TIMESTAMPTZ '2026-11-10 10:00:00+08', 60, 'confirmed') RETURNING id::text AS id`,
          [period.rows[0].id]);
        seeded[key] = session.rows[0].id;
      }
      await pool.query(
        `INSERT INTO admin_today_sessions (id, date, start_time, end_time, venue_id, coach, students, course_type)
         VALUES ('sport-demo-legacy', DATE '2026-11-11', '09:00', '10:00', $1, '虛構示範教練', ARRAY['虛構示範學員'], 1)`,
        [venueId]);

      const range = '?from=2026-11-01&to=2026-11-30&venueIds=' + venueId;
      const list = (await call('GET', '/api/admin/sessions' + range)).data;
      const sportOfLesson = (id) => list.find((l) => l.id === id || (l.merged_session_ids || []).includes(id))?.sport;
      assert.equal(sportOfLesson(seeded.badminton), '羽球');
      assert.equal(sportOfLesson(seeded.swim), '游泳');
      assert.equal(sportOfLesson(seeded.orphan), '游泳', '沒有報名單的課堂');
      assert.equal(list.find((l) => l.id === 'sport-demo-legacy')?.sport, '游泳', '舊示範表那一半的 UNION');
      assert.equal(list.length, 4);

      const only = async (sport) => (await call('GET', '/api/admin/sessions' + range + '&sport=' + encodeURIComponent(sport))).data;
      const badminton = await only('羽球');
      assert.deepEqual(badminton.map((l) => l.id), [seeded.badminton]);
      const swim = await only('游泳');
      assert.deepEqual(swim.map((l) => l.id).sort(), [seeded.swim, seeded.orphan, 'sport-demo-legacy'].sort());
      assert.deepEqual(await only('籃球'), [], '不認得的項目就是沒有符合的課堂');
    });

    // ── /staff/coaches 帶教學項目 ───────────────────────────
    await step('/api/admin/staff/coaches 帶 teaching_items（手動建檔預選項目用）', async () => {
      const res = await call('GET', '/api/admin/staff/coaches');
      assert.equal(res.status, 200, JSON.stringify(res.data));
      const byName = Object.fromEntries(res.data.map((c) => [c.name, c.teaching_items]));
      assert.deepEqual(byName['虛構羽球教練'], ['羽球']);
      assert.deepEqual(byName['虛構游泳教練'], ['游泳']);
      assert.deepEqual(byName['虛構兼教教練'], ['游泳', '羽球']);
      assert.deepEqual(byName['虛構未填教練'], []);
    });

    // ── 回填腳本 ────────────────────────────────────────────
    await step('回填：dry-run 只印筆數不寫；--apply 只改「只教羽球的教練」的單；重跑 0 筆', async () => {
      const insert = async (id, coachKey, sport) => pool.query(
        `INSERT INTO admin_enrollments (id, parent_name, parent_phone, students, coach, coach_id, venue_id, course_type,
                                        original_price, final_price, status, submitted_at, sport)
         VALUES ($1, '虛構家長', '0900000099', ARRAY['虛構學員'], $2, $3, $4, 1, 6000, 6000, 'paid', NOW(), $5)`,
        [id, coachKey ? coaches[coachKey].name : '虛構無教練', coachKey ? coaches[coachKey].id : null, venueId, sport]);
      await insert('BF-B1', 'badminton', '游泳'); // 要改
      await insert('BF-B2', 'badminton', '游泳'); // 要改
      await insert('BF-B3', 'badminton', '羽球'); // 已經是羽球：不算
      await insert('BF-S1', 'swim', '游泳'); // 只教游泳：不動
      await insert('BF-X1', 'both', '游泳'); // 兩個都教：不動
      await insert('BF-N1', 'none', '游泳'); // 沒填教學項目：不動
      await insert('BF-O1', null, '游泳'); // 沒有 coach_id：不動
      // 另一位只教羽球的教練，教學項目寫成別的順序，確認不靠陣列位置
      const second = await pool.query(
        `INSERT INTO coaches (ragic_employee_id, name, phone, is_active, pricing_multiplier, teaching_items)
         VALUES ('S9105', '虛構羽球教練二', '0911000105', TRUE, 1.00, ARRAY['羽球', '網球']) RETURNING id`);
      coaches.second = { id: second.rows[0].id, name: '虛構羽球教練二' };
      await insert('BF-B4', 'second', '游泳'); // 要改
      await insert('BF-T1', 'second', '網球'); // 已經是網球：不動

      const snapshot = async () => (await pool.query(
        `SELECT id, to_jsonb(ae) - 'sport' AS rest, sport FROM admin_enrollments ae ORDER BY id`)).rows;
      const run = (...args) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'backfill-enrollment-sport.js'), ...args],
        { cwd: ROOT, encoding: 'utf8', timeout: 60000, env: { ...process.env } });
      const sportOf = (rows, id) => rows.find((r) => r.id === id).sport;

      const before = await snapshot();
      const expected = ['BF-B1', 'BF-B2', 'BF-B4'];

      const dry = run();
      assert.equal(dry.status, 0, dry.stdout + dry.stderr);
      assert.match(dry.stdout, /dry-run/);
      assert.match(dry.stdout, new RegExp(`${expected.length} 筆（來自 2 位`));
      assert.deepEqual(await snapshot(), before, 'dry-run 不能寫任何東西');

      const apply = run('--apply');
      assert.equal(apply.status, 0, apply.stdout + apply.stderr);
      assert.match(apply.stdout, new RegExp(`已寫入：${expected.length} 筆`));
      const after = await snapshot();
      for (const id of expected) assert.equal(sportOf(after, id), '羽球', id);
      for (const id of ['BF-B3']) assert.equal(sportOf(after, id), '羽球', id);
      for (const id of ['BF-S1', 'BF-X1', 'BF-N1', 'BF-O1']) assert.equal(sportOf(after, id), '游泳', id);
      assert.deepEqual(after.map((r) => [r.id, r.rest]), before.map((r) => [r.id, r.rest]), '除了 sport 欄，其他欄位一個字都不動');
      const changed = after.filter((r, i) => r.sport !== before[i].sport).map((r) => r.id).sort();
      assert.deepEqual(changed, expected);

      const again = run('--apply');
      assert.equal(again.status, 0, again.stdout + again.stderr);
      assert.match(again.stdout, /0 筆/);
      assert.match(again.stdout, /沒有需要回填/);
      assert.deepEqual(await snapshot(), after, '重跑冪等');
      const dryAgain = run();
      assert.match(dryAgain.stdout, /0 筆/);
    });
  } finally {
    server.close();
    await pool.end();
  }
  console.log(`enrollment_sport_db_test: ${passed} 項全部通過`);
}

async function outer() {
  const { Client } = require('../server/node_modules/pg');
  const url = new URL(process.env.TEST_DATABASE_URL || '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'TEST_DATABASE_URL 必須是本機');
  assert.match(url.pathname, /^\/daos_(audit|test)/);
  const name = 'daos_test_sport_' + process.pid;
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
        NODE_ENV: 'test', DATABASE_URL: url.toString(), JWT_SECRET: 'enrollment-sport-db-test-secret',
        HOME: process.env.HOME, SPORT_DB_CHILD: '1',
      },
    });
    process.stdout.write(run.stdout || '');
    assert.equal(run.status, 0, (run.stdout || '') + (run.stderr || ''));
  } finally {
    if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    await admin.end();
  }
}

(process.env.SPORT_DB_CHILD ? inner() : outer()).catch((err) => { console.error(err); process.exitCode = 1; });
