'use strict';
// 後台場館範圍：教練考核、教練介紹送審、推薦統計只看得到、改得到自己場館的資料；admin 不受限。
// 只在拋棄式資料庫上跑：連線必須是本機、庫名 daos_test／daos_audit 開頭，跑完整個 DROP。全部是虛構資料。
// 沒有 VENUE_COACH_DB_CHILD 時是外層（建庫、spawn 自己、DROP），有時是內層（真正的檢查）。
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
  const evals = require('../server/services/evaluations');

  await pool.query(`INSERT INTO venues (id, name, is_active) VALUES
    ('ZV1', '虛構東館', TRUE), ('ZV2', '虛構西館', TRUE)`);

  // 介紹審核人欄位參照 admin_users，sub 要用實際存在的帳號。
  const reviewerId = (await pool.query('SELECT id FROM admin_users LIMIT 1')).rows[0].id;
  const token = (role, venues) => signToken({ sub: reviewerId, username: `scope-${role}`, name: '虛構人員', role, venue_ids: venues });
  const east = token('manager', ['ZV1']);
  const west = token('manager', ['ZV2']);
  const none = token('manager', []);
  const admin = token('admin', []);

  const app = express();
  app.use(express.json());
  app.use('/learn', require('../server/routes/admin/learn'));
  app.use('/mgm', require('../server/routes/admin/mgmStats'));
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
  const get = async (tk, url) => {
    const r = await call(tk, 'GET', url);
    assert.equal(r.status, 200, `${url} ${JSON.stringify(r.data)}`);
    return r.data;
  };
  const one = async (sql, args) => (await pool.query(sql, args)).rows[0];

  // ── 虛構資料 ──
  const coach = {};
  let n = 0;
  for (const [key, name, venues] of [['east', '虛構東教練', ['ZV1']], ['west', '虛構西教練', ['ZV2']], ['cross', '虛構跨館教練', ['ZV1', 'ZV2']]]) {
    n += 1;
    coach[key] = (await one(
      `INSERT INTO coaches (ragic_employee_id, name, phone, is_active, pricing_multiplier, intro_review_status, bio_rich_text)
       VALUES ($1, $2, $3, TRUE, 1, 'pending_review', '虛構介紹') RETURNING id`,
      [`VS-C${n}`, name, `090000070${n}`])).id;
    for (const v of venues) await pool.query('INSERT INTO coach_venues (coach_id, venue_id) VALUES ($1, $2)', [coach[key], v]);
  }

  let p = 0;
  const parent = async (venue) => {
    p += 1;
    return (await one(
      `INSERT INTO parents (name, phone, primary_venue_id, is_active) VALUES ($1, $2, $3, TRUE) RETURNING id`,
      [`虛構家長${p}`, `0900000${String(500 + p)}`, venue])).id;
  };

  const evaluation = async (coachKey, venue, score, renew, comment) => {
    const period = (await one(
      `INSERT INTO course_periods (coach_id, venue_id, course_type, expires_at, original_price, final_price)
       VALUES ($1, $2, 1, CURRENT_DATE + 90, 100, 100) RETURNING id`, [coach[coachKey], venue])).id;
    await pool.query(
      `INSERT INTO course_evaluations (course_period_id, parent_id, coach_id, submitted_at,
          score_teaching, score_attitude, score_progress, score_overall, renew_intent, comment)
       VALUES ($1, $2, $3, NOW(), $4, $4, $4, $4, $5, $6)`,
      [period, await parent(venue), coach[coachKey], score, renew, comment]);
  };
  await evaluation('east', 'ZV1', 4, 'yes', '虛構東教練評語');
  await evaluation('west', 'ZV2', 2, 'no', '虛構西教練評語');
  await evaluation('cross', 'ZV1', 5, 'yes', '虛構跨館東評語');
  await evaluation('cross', 'ZV2', 1, 'no', '虛構跨館西評語');

  await pool.query('DELETE FROM eval_threshold_alerts');
  await pool.query('DELETE FROM eval_thresholds');
  await pool.query(`INSERT INTO eval_thresholds (metric, min_value, window_months, is_active)
    VALUES ('avg_overall', 4, 3, TRUE), ('renew_rate', 0.8, 3, TRUE)`);

  const enrollment = async (id, venue, coachKey) => {
    await pool.query(
      `INSERT INTO admin_enrollments (id, parent_name, parent_phone, students, coach, coach_id, venue_id,
          course_type, original_price, final_price, status, submitted_at)
       VALUES ($1, '虛構家長', '0900000599', ARRAY['虛構學員'], '虛構教練', $2, $3, 1, 100, 100, 'pending_payment', NOW())`,
      [id, coach[coachKey], venue]);
    return id;
  };
  let t = 0;
  const referral = async (coachKey, { referrer, referee, enrollmentVenue, status = 'pending' }) => {
    t += 1;
    const enrollmentId = enrollmentVenue ? await enrollment(`VS-E${t}`, enrollmentVenue, coachKey) : null;
    await pool.query(
      `INSERT INTO referral_records (token, referrer_parent_id, referee_parent_id, coach_id, experience_enrollment_id, status)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [`vs-token-${t}`, await parent(referrer), referee === undefined ? null : await parent(referee),
        coach[coachKey], enrollmentId, status]);
  };
  // 歸屬：體驗課報名館別 → 被推薦家長主館 → 推薦家長主館 → 教練任教館。
  await referral('west', { referrer: 'ZV2', referee: 'ZV2', enrollmentVenue: 'ZV1', status: 'reward_issued' }); // 東
  await referral('cross', { referrer: 'ZV1', referee: 'ZV1', enrollmentVenue: 'ZV2', status: 'trial_paid' });  // 西
  await referral('cross', { referrer: 'ZV1', referee: 'ZV2', status: 'registered' });                          // 西
  await referral('cross', { referrer: 'ZV1' });                                                                // 東
  await referral('cross', { referrer: null, status: 'checked_in' });                                           // 兩館（跨館教練）
  await referral('east', { referrer: null });                                                                  // 東

  let passed = 0;
  let failed = 0;
  const step = async (label, fn) => {
    try { await fn(); passed += 1; console.log('  ok   ' + label); }
    catch (err) { failed += 1; console.log('  FAIL ' + label + ' :: ' + String(err.message).split('\n').slice(0, 6).join(' | ')); }
  };

  const mine = (rows) => rows.filter((r) => r.name.startsWith('虛構')).map((r) => r.name).sort();
  const names = (...list) => list.sort();

  try {
    await step('考核列表：只列自己場館任教的教練，跨館教練只算自己場館的課期', async () => {
      const e = await get(east, '/learn/coach-eval');
      const w = await get(west, '/learn/coach-eval');
      assert.deepEqual(mine(e), names('虛構東教練', '虛構跨館教練'));
      assert.deepEqual(mine(w), names('虛構西教練', '虛構跨館教練'));
      assert.deepEqual(await get(none, '/learn/coach-eval'), []);
      const ec = e.find((r) => r.id === coach.cross);
      assert.equal(ec.n, 1);
      assert.equal(Number(ec.avg_overall), 5);
      assert.equal(ec.renew_rate, 1);
      assert.equal(ec.metrics.avg_overall.value, 5);
      assert.equal(ec.metrics.renew_rate.value, 1);
      assert.deepEqual(ec.failed_metrics, []);
      const wc = w.find((r) => r.id === coach.cross);
      assert.equal(Number(wc.avg_overall), 1);
      assert.equal(wc.metrics.avg_overall.sample, 1);
      assert.deepEqual(wc.failed_metrics.sort(), ['avg_overall', 'renew_rate']);
      const ac = (await get(admin, '/learn/coach-eval')).find((r) => r.id === coach.cross);
      assert.equal(ac.n, 2);
      assert.equal(Number(ac.avg_overall), 3);
      assert.equal(ac.metrics.renew_rate.value, 0.5);
    });

    await step('考核單筆：範圍外 404；跨館教練的分數、月統計、評語只含自己場館', async () => {
      assert.equal((await call(east, 'GET', `/learn/coach-eval/${coach.west}`)).status, 404);
      assert.equal((await call(west, 'GET', `/learn/coach-eval/${coach.east}`)).status, 404);
      assert.equal((await call(east, 'GET', '/learn/coach-eval/not-a-uuid')).status, 404);
      for (const key of ['east', 'west', 'cross']) {
        assert.equal((await call(none, 'GET', `/learn/coach-eval/${coach[key]}`)).status, 404, key);
      }
      for (const [tk, comment, score] of [[east, '虛構跨館東評語', 5], [west, '虛構跨館西評語', 1]]) {
        const r = await get(tk, `/learn/coach-eval/${coach.cross}`);
        assert.equal(r.summary.n, 1);
        assert.equal(Number(r.summary.avg_overall), score);
        assert.deepEqual(r.monthly.map((m) => m.n), [1]);
        assert.deepEqual(r.comments.map((c) => c.comment), [comment]);
      }
      const all = await get(admin, `/learn/coach-eval/${coach.cross}`);
      assert.equal(all.summary.n, 2);
      assert.equal(all.comments.length, 2);
    });

    await step('排程用的不帶範圍呼叫仍算全部場館', async () => {
      const list = await evals.listAllCoachReports();
      assert.deepEqual(JSON.parse(JSON.stringify(list)), await get(admin, '/learn/coach-eval'));
      const alerts = (await evals.detectBelowThreshold()).filter((a) => a.coach_id === coach.cross);
      assert.deepEqual(alerts.map((a) => [a.metric, Number(a.observed_value)]).sort(), [['avg_overall', 3], ['renew_rate', 0.5]]);
    });

    await step('介紹送審清單只列自己場館的教練', async () => {
      for (const q of ['', '?status=all']) {
        assert.deepEqual(mine(await get(east, '/learn/intros' + q)), names('虛構東教練', '虛構跨館教練'), q);
        assert.deepEqual(mine(await get(west, '/learn/intros' + q)), names('虛構西教練', '虛構跨館教練'), q);
        assert.deepEqual(await get(none, '/learn/intros' + q), [], q);
        assert.deepEqual(mine(await get(admin, '/learn/intros' + q)), names('虛構東教練', '虛構西教練', '虛構跨館教練'), q);
      }
    });

    await step('介紹核准／退回：範圍外回 404 且不寫入；範圍內與 admin 照常', async () => {
      const row = (id) => one('SELECT * FROM coaches WHERE id = $1', [id]);
      const before = await row(coach.west);
      for (const tk of [east, none]) {
        assert.equal((await call(tk, 'POST', `/learn/intros/${coach.west}/approve`)).status, 404);
        assert.equal((await call(tk, 'POST', `/learn/intros/${coach.west}/reject`, { note: '虛構原因' })).status, 404);
      }
      assert.equal((await call(west, 'POST', `/learn/intros/${coach.east}/approve`)).status, 404);
      assert.deepEqual(await row(coach.west), before);
      assert.equal((await row(coach.east)).intro_review_status, 'pending_review');
      assert.equal((await call(east, 'POST', `/learn/intros/${coach.east}/approve`)).status, 200);
      assert.equal((await row(coach.east)).intro_review_status, 'published');
      assert.equal((await call(west, 'POST', `/learn/intros/${coach.cross}/reject`, { note: '虛構原因' })).status, 200);
      assert.equal((await row(coach.cross)).intro_review_status, 'rejected');
      assert.equal((await call(admin, 'POST', `/learn/intros/${coach.west}/approve`)).status, 200);
      assert.equal((await row(coach.west)).intro_review_status, 'published');
    });

    const summary = (d) => ({
      total: d.total,
      status: Object.fromEntries(Object.entries(d.byStatus).filter(([, v]) => v)),
      ranking: Object.fromEntries(d.coachRanking.map((c) => [c.coach_name, c.total])),
    });
    const eastView = {
      total: 4,
      status: { reward_issued: 1, pending: 2, checked_in: 1 },
      ranking: { 虛構西教練: 1, 虛構跨館教練: 2, 虛構東教練: 1 },
    };
    const westView = {
      total: 3,
      status: { trial_paid: 1, registered: 1, checked_in: 1 },
      ranking: { 虛構跨館教練: 3 },
    };
    const emptyView = { total: 0, status: {}, ranking: {} };

    await step('推薦統計依推薦紀錄的歸屬場館計算，跨館教練不重複計', async () => {
      assert.deepEqual(summary(await get(east, '/mgm')), eastView);
      assert.deepEqual(summary(await get(west, '/mgm')), westView);
      assert.deepEqual(summary(await get(none, '/mgm')), emptyView);
      assert.deepEqual(summary(await get(east, '/mgm?venueId=ZV1')), eastView);
      assert.deepEqual(summary(await get(east, `/mgm?coachId=${coach.cross}`)).total, 2);
      const both = token('manager', ['ZV1', 'ZV2']);
      assert.equal((await get(both, '/mgm')).total, 6);
    });

    await step('推薦統計指定範圍外場館回空結果', async () => {
      assert.deepEqual(summary(await get(east, '/mgm?venueId=ZV2')), emptyView);
      assert.deepEqual(summary(await get(west, '/mgm?venueId=ZV1')), emptyView);
      assert.deepEqual(summary(await get(none, '/mgm?venueId=ZV1')), emptyView);
    });

    await step('推薦統計 admin 行為不變（?venueId= 仍照教練任教館）', async () => {
      assert.equal((await get(admin, '/mgm')).total, 6);
      assert.equal((await get(admin, '/mgm?venueId=ZV1')).total, 5);
      assert.equal((await get(admin, '/mgm?venueId=ZV2')).total, 5);
    });
  } finally {
    server.close();
    server.closeAllConnections?.();
    await pool.end();
  }
  console.log(`venue_scope_coach_pages_db_test: ${passed} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
}

async function outer() {
  const { Client } = require('../server/node_modules/pg');
  const url = new URL(process.env.TEST_DATABASE_URL || '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'TEST_DATABASE_URL 必須是本機');
  assert.match(url.pathname, /^\/daos_(audit|test)/);
  const name = 'daos_test_venue_coach_' + process.pid;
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
        JWT_SECRET: 'venue-coach-db-test-secret', VENUE_COACH_DB_CHILD: '1',
      },
    });
    process.stdout.write(run.stdout || '');
    assert.equal(run.status, 0, (run.stdout || '') + (run.stderr || ''));
  } finally {
    if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    await admin.end();
  }
}

(process.env.VENUE_COACH_DB_CHILD ? inner() : outer()).catch((err) => { console.error(err); process.exitCode = 1; });
