'use strict';
// 後台場館範圍：合併付款單的退回補件／對帳、學員購買紀錄、報表教練選單、舊系統課程包比對。admin 不受限。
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

  // 不出網路：寄信、推播、寫回 Ragic 都換成空動作。
  const stub = (rel, exports) => {
    const p = require.resolve('../server/' + rel);
    require.cache[p] = { id: p, filename: p, loaded: true, exports };
  };
  stub('services/adminSession', { checkToken: async () => null, invalidate: () => {}, snapshot: async () => null });
  stub('services/rolePermissions', { ...require('../server/services/rolePermissions'), canUserAccess: async () => true, canUserDo: async () => true });
  stub('services/reconcileNotify', {
    enqueueReconcileMailDetailed: async () => ({ outcome: 'no_email' }),
    enqueueReconcileMail: async () => null,
    deliverOutbox: async () => ({ sent: 0, dryRun: 0, failed: 0 }),
  });
  stub('services/ragicWriteback', { scheduleWriteback: () => {} });

  const { signToken } = require('../server/middlewares/adminAuth');
  const { createCheckoutSession } = require('../server/services/checkouts');

  const zone = async (name) => (await pool.query('INSERT INTO pricing_zones (name) VALUES ($1) RETURNING id', [name])).rows[0].id;
  const northZone = await zone('虛構甲區');
  const otherZone = await zone('虛構乙區');
  // ZB、ZK 同一定價區；ZE 另一區。
  for (const [id, z] of [['ZB', northZone], ['ZK', northZone], ['ZE', otherZone]]) {
    await pool.query('INSERT INTO venues (id, name, is_active, pricing_zone_id) VALUES ($1, $2, TRUE, $3)', [id, `虛構${id}館`, z]);
  }

  const token = (role, venues) => signToken({ sub: `scope-${role}`, username: `scope-${role}`, name: '虛構人員', role, venue_ids: venues });
  const north = token('staff', ['ZB']);
  const other = token('staff', ['ZE']);
  const none = token('staff', []);
  const admin = token('admin', []);

  const app = express();
  app.use(express.json());
  app.use('/enrollments', require('../server/routes/admin/enrollments'));
  app.use('/checkouts', require('../server/routes/admin/checkouts'));
  app.use('/students', require('../server/routes/admin/customerStudents'));
  app.use('/reports', require('../server/routes/admin/reports'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (tk, method, url, body) => {
    const res = await fetch(base + url, {
      method,
      headers: { Authorization: `Bearer ${tk}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json().catch(() => null) };
  };

  const coach = async (staffId, name, { coachVenues = [], staffVenues = [], homeVenue = null, staffRow = true } = {}) => {
    if (staffRow) {
      await pool.query(`INSERT INTO admin_staff (id, name, role, is_coach, active, venue_id) VALUES ($1, $2, 'coach', TRUE, TRUE, $3)`,
        [staffId, name, homeVenue]);
    }
    const id = (await pool.query(
      `INSERT INTO coaches (ragic_employee_id, name, phone, is_active, pricing_multiplier)
       VALUES ($1, $2, $3, TRUE, 1) RETURNING id`, [staffId, name, '09000001' + staffId.slice(-2)])).rows[0].id;
    for (const v of coachVenues) await pool.query('INSERT INTO coach_venues (coach_id, venue_id) VALUES ($1, $2)', [id, v]);
    for (const v of staffVenues) await pool.query('INSERT INTO admin_staff_venues (staff_id, venue_id) VALUES ($1, $2)', [staffId, v]);
    return id;
  };
  const coachNorth = await coach('S9401', '虛構甲教練', { coachVenues: ['ZB'] });
  await coach('S9402', '虛構乙教練', { coachVenues: ['ZE'] });
  await coach('S9403', '虛構支援教練', { staffVenues: ['ZB'] });
  await coach('S9404', '虛構駐館教練', { homeVenue: 'ZB' });
  await coach('S9405', '虛構無員工檔教練', { coachVenues: ['ZB'], staffRow: false });

  const PHONE = '0900000501';
  const parentId = (await pool.query(
    `INSERT INTO parents (name, phone, primary_venue_id, line_uid, is_active) VALUES ('虛構家長', $1, 'ZB', $2, TRUE) RETURNING id`,
    [PHONE, 'U' + '5'.repeat(32)])).rows[0].id;

  let seq = 0;
  async function checkout(venues, { paymentMethod = 'bank_transfer', phone = '0900000599' } = {}) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const co = await createCheckoutSession(client, { totalAmount: 0, by: 'test', paymentMethod: 'bank_transfer' });
      const ids = [];
      for (const venue of venues) {
        seq += 1;
        const id = `ZZORD${seq}`;
        ids.push(id);
        await client.query(
          `INSERT INTO admin_enrollments (id, parent_name, parent_phone, students, coach, coach_id, venue_id, course_type,
             original_price, final_price, status, submitted_at, total_sessions, used_sessions, period_count, period_number,
             checkout_id, payment_method, order_kind, transfer_last_5)
           VALUES ($1, '虛構家長', $2, ARRAY['虛構學員'], '虛構甲教練', $3, $4, 1, 0, 0, 'pending_payment', NOW(), 6, 0, 1, 1,
             $5, $6, 'standard', '00000')`,
          [id, phone, coachNorth, venue, co.checkoutId, paymentMethod]);
      }
      await client.query('COMMIT');
      return { checkoutId: co.checkoutId, ids };
    } finally { client.release(); }
  }
  const snapshot = async (co) => ({
    orders: (await pool.query('SELECT * FROM admin_enrollments WHERE checkout_id = $1 ORDER BY id', [co.checkoutId])).rows,
    session: (await pool.query('SELECT * FROM checkout_sessions WHERE checkout_id = $1', [co.checkoutId])).rows,
    invoices: (await pool.query('SELECT * FROM checkout_invoices WHERE checkout_id = $1', [co.checkoutId])).rows,
  });
  const INVOICE = { invoice_number: 'ZZ00000001', invoice_image_url: '/uploads/virtual.jpg' };

  let passed = 0;
  let failed = 0;
  const step = async (label, fn) => {
    try { await fn(); passed += 1; console.log('  ok   ' + label); }
    catch (e) { failed += 1; console.log('  FAIL ' + label + '\n       ' + e.message); }
  };

  try {
    for (const [action, body] of [['return-for-fix', { reason: '虛構原因' }], ['reconcile', INVOICE]]) {
      await step(`${action}：付款單含別館子訂單回 403 而且沒寫入；同館與 admin 照常`, async () => {
        const mixed = await checkout(['ZB', 'ZE']);
        const before = await snapshot(mixed);
        for (const [tk, id] of [[north, mixed.ids[0]], [other, mixed.ids[1]]]) {
          const r = await call(tk, 'POST', `/enrollments/${id}/${action}`, body);
          assert.equal(r.status, 403, JSON.stringify(r.data));
          assert.match(r.data.error, /此付款單含有您無權/);
        }
        assert.deepEqual(await snapshot(mixed), before);
        const byAdmin = await call(admin, 'POST', `/enrollments/${mixed.ids[0]}/${action}`, body);
        assert.equal(byAdmin.status, 200, JSON.stringify(byAdmin.data));
        const own = await checkout(['ZB', 'ZB']);
        const ok = await call(north, 'POST', `/enrollments/${own.ids[0]}/${action}`, body);
        assert.equal(ok.status, 200, JSON.stringify(ok.data));
      });
    }

    const studentId = (await pool.query(
      `INSERT INTO students (parent_id, name) VALUES ($1, '虛構學員') RETURNING id`, [parentId])).rows[0].id;
    const periodIds = {};
    for (const venue of ['ZB', 'ZK', 'ZE']) {
      periodIds[venue] = (await pool.query(
        `INSERT INTO course_periods (coach_id, venue_id, course_type, total_sessions, expires_at, original_price, final_price, status)
         VALUES ($1, $2, 1, 6, CURRENT_DATE + 30, 0, 0, 'active') RETURNING id`, [coachNorth, venue])).rows[0].id;
      await pool.query('INSERT INTO course_period_enrollments (course_period_id, student_id) VALUES ($1, $2)', [periodIds[venue], studentId]);
    }

    await step('學員購買紀錄：別區的課期不列；同區別館、admin 照常', async () => {
      const ids = async (tk) => {
        const r = await call(tk, 'GET', `/students/${studentId}`);
        assert.equal(r.status, 200, JSON.stringify(r.data));
        return r.data.purchases.map((p) => p.id).filter((id) => Object.values(periodIds).includes(id)).sort();
      };
      assert.deepEqual(await ids(north), [periodIds.ZB, periodIds.ZK].sort());
      assert.deepEqual(await ids(admin), Object.values(periodIds).sort());
    });

    await step('報表教練選單：非 admin 只列自己場館的教練', async () => {
      const names = async (tk) => {
        const r = await call(tk, 'GET', '/reports/coach-options');
        assert.equal(r.status, 200, JSON.stringify(r.data));
        return r.data.map((c) => c.name).filter((n) => n.startsWith('虛構')).sort();
      };
      const mine = ['虛構甲教練', '虛構支援教練', '虛構駐館教練', '虛構無員工檔教練'].sort();
      assert.deepEqual(await names(north), mine);
      assert.deepEqual(await names(other), ['虛構乙教練']);
      assert.deepEqual(await names(none), []);
      assert.deepEqual(await names(admin), [...mine, '虛構乙教練'].sort());
    });

    // 舊課程包：[舊單號, 課程包場館]。undefined＝沒有 meta 列。
    const PKGS = [['990301', 'ZE'], ['990302', 'ZK'], ['990303', null], ['990304', undefined]];
    for (const [no, venue] of PKGS) {
      await pool.query(
        `INSERT INTO yz_legacy_packages (seq, invoice, coach, student_names, course_type, total_sessions, remaining_sessions,
           used_sessions, snapshot_at)
         VALUES ($1, $2, '虛構甲教練', ARRAY['虛構學員'], 1, 6, 6, 0, NOW())`, [no, `ZZ00${no}`]);
      if (venue !== undefined) await pool.query('INSERT INTO yz_legacy_package_meta (seq, venue_id) VALUES ($1, $2)', [no, venue]);
    }
    const legacyOrder = await checkout(['ZB'], { paymentMethod: '舊系統轉移', phone: PHONE });
    const match = async (tk, query) => {
      const r = await call(tk, 'GET', `/checkouts/${legacyOrder.checkoutId}/legacy-match?${query}`);
      assert.equal(r.status, 200, JSON.stringify(r.data));
      return r.data;
    };

    await step('舊課程包比對：別區的視同查無；同區、未填場館、admin 照常', async () => {
      const hidden = await match(north, 'invoice=ZZ00990301');
      assert.deepEqual([hidden.status, hidden.reason, hidden.packages, hidden.other_coaches],
        ['NOT_FOUND', 'INVOICE_NOT_FOUND', [], []]);
      const bySeq = await match(north, 'seqs=990301,990302');
      assert.deepEqual([bySeq.missing, bySeq.selectable], [['990301'], ['990302']]);
      for (const no of ['990302', '990303', '990304']) {
        assert.equal((await match(north, `invoice=ZZ00${no}`)).status, 'MATCH', no);
      }
      assert.equal((await match(admin, 'invoice=ZZ00990301')).status, 'MATCH');
    });

    await step('舊系統對帳：別區的舊單號、舊發票都擋下而且沒寫入', async () => {
      const before = await snapshot(legacyOrder);
      const post = (body) => call(north, 'POST', `/checkouts/${legacyOrder.checkoutId}/reconcile`, body);
      const bySeq = await post({ legacy: { mode: 'seqs', seqs: ['990301'] } });
      assert.deepEqual([bySeq.status, bySeq.data.code], [400, 'LEGACY_SEQ_NOT_FOUND'], JSON.stringify(bySeq.data));
      const byInvoice = await post({ invoice_number: 'ZZ00990301' });
      assert.deepEqual([byInvoice.status, byInvoice.data.code], [400, 'LEGACY_INVOICE_NOT_FOUND'], JSON.stringify(byInvoice.data));
      assert.deepEqual(await snapshot(legacyOrder), before);
      assert.equal((await pool.query('SELECT 1 FROM yz_legacy_links')).rowCount, 0);
    });

    await step('舊系統對帳：同一定價區的另一館照常轉入', async () => {
      const r = await call(north, 'POST', `/checkouts/${legacyOrder.checkoutId}/reconcile`,
        { legacy: { mode: 'seqs', seqs: ['990302'] } });
      assert.equal(r.status, 200, JSON.stringify(r.data));
      assert.deepEqual(r.data.legacy.seqs, ['990302']);
    });
  } finally {
    server.close();
    server.closeAllConnections?.();
    await pool.end();
  }
  console.log(`venue_scope_orders_db_test: ${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
}

async function outer() {
  const { Client } = require('../server/node_modules/pg');
  const url = new URL(process.env.TEST_DATABASE_URL || '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'TEST_DATABASE_URL 必須是本機');
  assert.match(url.pathname, /^\/daos_(audit|test)/);
  const name = 'daos_test_venue_orders_' + process.pid;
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
