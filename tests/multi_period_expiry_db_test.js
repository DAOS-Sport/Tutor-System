'use strict';
// 一次購買多期的到期日依期數累加（條款：每期自付款日起一年，多期依期數累加）。
// 對帳時每期各開一個課期，第 n 期＝對帳日＋365×n 天；單人、家庭共班、團報三條路都一樣，試上維持 30 天。
// 只在拋棄式資料庫上跑，整支包在一個交易裡，結束 ROLLBACK；全部是虛構資料。
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

const url = new URL(process.env.TEST_DATABASE_URL || '');
assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'TEST_DATABASE_URL 必須是本機');
assert.match(url.pathname, /^\/daos_(audit|test)/);
process.env.DATABASE_URL = url.toString();

const { pool } = require('../server/models/db');
const { ensureSoloCoursePeriod, ensureGroupCoursePeriod } = require('../server/services/periodProvisioning');

let failures = 0;

async function main() {
  const db = await pool.connect();
  const one = async (sql, args) => (await db.query(sql, args)).rows[0];
  const check = async (name, fn) => {
    await db.query('SAVEPOINT t');
    try { await fn(); console.log('  ok   ' + name); } catch (e) { failures += 1; console.error('  FAIL ' + name + '\n       ' + e.message); }
    await db.query('ROLLBACK TO SAVEPOINT t');
  };
  const daysOf = async (where, args) => (await db.query(
    `SELECT period_number AS n, expires_at - NOW()::date AS days FROM course_periods WHERE ${where} ORDER BY period_number`, args,
  )).rows.map((r) => [r.n, r.days]);

  try {
    await db.query('BEGIN');
    const zone = await one(`INSERT INTO pricing_zones (name, sessions_per_period, sort_order) VALUES ('到期日測試區', 6, 997) RETURNING id`);
    await db.query(`INSERT INTO venues (id, name, is_active, pricing_zone_id) VALUES ('ZEX1', '到期日測試館', TRUE, $1)`, [zone.id]);
    await db.query(
      `INSERT INTO course_type_configs (pricing_zone_id, course_type, label, min_students, max_students, sort_order, base_price, is_active)
       VALUES ($1, 1, '一對一', 1, 1, 1, 6000, TRUE), ($1, 2, '一對二', 2, 2, 2, 5000, TRUE)`, [zone.id]);
    const coach = await one(`INSERT INTO coaches (ragic_employee_id, name, phone, is_active) VALUES ('S9201', '虛構教練', '0900009100', TRUE) RETURNING id`);
    const parents = [];
    for (const n of [1, 2]) {
      parents.push(await one(
        `INSERT INTO parents (phone, name, is_active, line_uid) VALUES ($1, $2, TRUE, $3) RETURNING id, phone`,
        ['090000920' + n, '虛構家長' + n, 'Utest-expiry-' + n]));
    }

    let seq = 0;
    const order = async ({ period, batch, student = '虛構學員', parent = parents[0], type = 1, kind = 'standard', count = 1, group = null, checkout = null }) => {
      seq += 1;
      return one(
        `INSERT INTO admin_enrollments
           (id, parent_name, parent_phone, students, coach, coach_id, venue_id, course_type, original_price, final_price,
            status, submitted_at, order_kind, period_number, period_count, enrollment_batch_id, group_order_id, is_group_shared, checkout_id)
         VALUES ($1, '虛構家長', $2, ARRAY[$3], '虛構教練', $4, 'ZEX1', $5, 6000, 6000, 'confirmed', NOW(), $6, $7, $8, $9, $10::uuid, $10::uuid IS NOT NULL, $11)
         RETURNING *`,
        ['EXP-' + seq, parent.phone, student, coach.id, type, kind, period, count, batch, group, checkout]);
    };

    await check('單人買 3 期：365／730／1095 天', async () => {
      const batch = randomUUID();
      const ids = [];
      for (const period of [1, 2, 3]) {
        const row = await order({ period, batch });
        ids.push(row.id);
        await ensureSoloCoursePeriod(db, row, 6);
      }
      assert.deepEqual(await daysOf('admin_enrollment_id = ANY($1::text[])', [ids]), [[1, 365], [2, 730], [3, 1095]]);
    });

    await check('家庭共班買 2 期：每期一個共用課期，365／730 天', async () => {
      const batch = randomUUID();
      const rows = [];
      for (const period of [1, 2]) for (const student of ['虛構甲', '虛構乙']) rows.push(await order({ period, batch, student, type: 2 }));
      for (const row of rows) await ensureSoloCoursePeriod(db, row, 6);
      assert.deepEqual(await daysOf('enrollment_batch_id = $1', [batch]), [[1, 365], [2, 730]]);
    });

    await check('團報買 2 期：365／730 天', async () => {
      const group = await one(
        `INSERT INTO group_orders (leader_parent_id, venue_id, course_type, coach_id, status, join_token, min_students, max_students, roster_approved)
         VALUES ($1, 'ZEX1', 2, $2, 'approved', $3, 2, 2, TRUE) RETURNING id`, [parents[0].id, coach.id, 'expiry-' + randomUUID()]);
      const batches = [];
      for (const [i, parent] of parents.entries()) {
        const student = await one(`INSERT INTO students (parent_id, name) VALUES ($1, $2) RETURNING id`, [parent.id, '團報學員' + i]);
        await db.query(
          `INSERT INTO group_order_members (group_order_id, parent_id, student_names, student_ids, is_leader, status)
           VALUES ($1, $2, ARRAY[$3], ARRAY[$4]::uuid[], $5, 'joined')`, [group.id, parent.id, '團報學員' + i, student.id, i === 0]);
        const batch = randomUUID();
        const checkout = await one(
          `INSERT INTO checkout_sessions (parent_id, enrollment_batch_id, total_amount, payment_status, current_route_state)
           VALUES ($1, $2, 12000, 'paid', 'paid') RETURNING checkout_id`, [parent.id, batch]);
        batches.push({ parent, batch, checkout: checkout.checkout_id });
      }
      const rows = [];
      for (const period of [1, 2]) for (const b of batches) rows.push(await order({ period, type: 2, group: group.id, ...b }));
      for (const row of rows) await ensureGroupCoursePeriod(db, row, 6);
      assert.deepEqual(await daysOf('group_order_id = $1', [group.id]), [[1, 365], [2, 730]]);
    });

    await check('試上：第 2 堂仍是 30 天（單人與家庭共班）', async () => {
      const solo = randomUUID();
      const ids = [];
      for (const period of [1, 2]) {
        const row = await order({ period, batch: solo, kind: 'trial' });
        ids.push(row.id);
        await ensureSoloCoursePeriod(db, row, 1);
      }
      assert.deepEqual(await daysOf('admin_enrollment_id = ANY($1::text[])', [ids]), [[1, 30], [2, 30]]);
      const shared = randomUUID();
      const rows = [];
      for (const period of [1, 2]) for (const student of ['虛構丙', '虛構丁']) rows.push(await order({ period, batch: shared, student, type: 2, kind: 'trial' }));
      for (const row of rows) await ensureSoloCoursePeriod(db, row, 1);
      assert.deepEqual(await daysOf('enrollment_batch_id = $1', [shared]), [[1, 30], [2, 30]]);
    });

    await check('沒拆單的舊訂單（一筆 3 期）：維持 1095 天', async () => {
      const row = await order({ period: 1, count: 3, batch: randomUUID() });
      await ensureSoloCoursePeriod(db, row, 18);
      assert.deepEqual(await daysOf('admin_enrollment_id = $1', [row.id]), [[1, 1095]]);
    });
  } finally {
    await db.query('ROLLBACK').catch(() => {});
    db.release();
    await pool.end();
  }
  if (failures) { console.error(`multi_period_expiry_db_test: ${failures} 項失敗`); process.exitCode = 1; return; }
  console.log('multi_period_expiry_db_test: 全部通過');
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
