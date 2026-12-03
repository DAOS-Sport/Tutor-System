'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { useTestDatabase } = require('./e2e/_testDb');

useTestDatabase();
const { pool } = require('../server/models/db');
const { createCheckoutSession } = require('../server/services/checkouts');
const { recordUsage } = require('../server/services/promotions');
const line = require('../server/services/line');
const { signToken: signAdminToken } = require('../server/middlewares/adminAuth');
const { signParentToken } = require('../server/middlewares/parentAuth');

const { REFUND_POLICY_VERSION } = require('../server/services/policyHandshake');
const {
  FROM_KEY, startCheckoutAutoCancel, readEffectiveFrom, runScheduledSweep,
} = require('../server/services/checkoutAutoCancel');

const HOUR = 60 * 60 * 1000;
// Derived from the effective time the first start pins, so "before rollout" means before that write.
let from;
let due;
let now;
const suffix = randomUUID().slice(0, 8);
const phone = 'AUTO-' + suffix;
const uid = 'synthetic-parent-' + suffix;
const checkouts = [];
const children = [];
const settingKeys = ['push_enabled', 'push_dry_run', 'push_max_per_hour', 'push_event_checkout_auto_cancel', FROM_KEY];
let parentId;
let studentId;
let promotionId;
let previousSettings;

async function fixture(label, options = {}) {
  const requestId = randomUUID();
  const order = await createCheckoutSession(pool, {
    parentId, requestId, totalAmount: options.amount ?? 200,
    paymentMethod: options.method, orderKind: options.orderKind,
  });
  const { checkoutId } = order;
  checkouts.push(checkoutId);
  await pool.query(
    `UPDATE checkout_sessions SET created_at=$2, payment_status=$3,
       current_route_state=$3, parent_note=$4, transfer_last_5=$5 WHERE checkout_id=$1`,
    [checkoutId, options.created || due, options.status || 'pending_payment',
      options.note || null, options.last5 || null],
  );
  if (options.origin !== 'manual') {
    await pool.query(
      `INSERT INTO request_idempotency_ledger
        (normalized_request_id, actor_type, actor_id, operation, payload_fingerprint, result_entity_id, status)
        VALUES ($1,'parent',$2,'create_enrollment_checkout',$3,$4,'completed')`,
      [requestId, parentId, '0'.repeat(64), checkoutId],
    );
  }
  const ids = [];
  for (let i = 0; i < (options.count || 1); i++) {
    const id = ['ac', suffix, label, i].join('-');
    ids.push(id);
    children.push(id);
    await pool.query(
      `INSERT INTO admin_enrollments
         (id,parent_name,parent_phone,students,coach,venue_id,course_type,original_price,final_price,
          status,checkout_id,submitted_at,period_number,total_sessions,used_sessions,payment_method,
          order_kind,payment_proof_url,returned_at,is_group_shared)
       VALUES ($1,'合成家長',$2,ARRAY['合成學員'],'合成教練','B',1,250,$3,$4,$5,$6,$7,6,0,$8,$9,$10,$11,$12)`,
      [id, phone, options.amount ?? 200, options.childStatus || 'pending_payment', checkoutId,
        options.created || due, i + 1, options.method || 'bank_transfer', options.orderKind || 'standard',
        options.childProof || null, options.returned || null, options.group || false],
    );
  }
  return { checkoutId, ids };
}

async function status({ checkoutId }) {
  return (await pool.query('SELECT payment_status FROM checkout_sessions WHERE checkout_id=$1', [checkoutId])).rows[0].payment_status;
}

async function set(key, value) {
  await pool.query(
    `INSERT INTO admin_settings(key,value) VALUES ($1,$2)
     ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`, [key, value],
  );
}



async function adminAuthorization() {
  const { rows: [admin] } = await pool.query(
    "SELECT id, username FROM admin_users WHERE role='admin' AND is_active ORDER BY id LIMIT 1",
  );
  return 'Bearer ' + signAdminToken({ sub: admin.id, role: 'admin', username: admin.username });
}

async function enableCancellationNotice() {
  if (!process.env.BASE_URL) return set('push_event_checkout_auto_cancel', 1);
  const response = await fetch(process.env.BASE_URL + '/api/admin/settings', {
    method: 'PATCH',
    headers: {
      Authorization: await adminAuthorization(),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ push_event_checkout_auto_cancel: 1 }),
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.push_event_checkout_auto_cancel, 1);
  assert.equal(body[FROM_KEY], +from);
  console.log('Event switch stored and pinned effective time visible via the authenticated admin settings API');
}

async function noticeLogs({ checkoutId }) {
  const { rows } = await pool.query(
    "SELECT status, reason FROM line_push_log WHERE event='checkout_auto_cancel' AND ref_id=$1",
    [checkoutId],
  );
  return rows;
}

async function noLineAtCancellation() {
  const order = await fixture('unbind-before-cancel');
  if (process.env.BASE_URL) {
    const response = await fetch(process.env.BASE_URL + '/api/admin/customer-parents/' + parentId + '/unbind-line', {
      method: 'POST',
      headers: { Authorization: await adminAuthorization(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: '合成測試解除綁定' }),
    });
    const body = await response.json();
    assert.equal(response.status, 200, body.code);
    console.log('Admin unbind HTTP status:', response.status);
  } else {
    await pool.query('UPDATE parents SET line_uid=NULL WHERE id=$1', [parentId]);
  }
  const { rows: [parent] } = await pool.query('SELECT line_uid FROM parents WHERE id=$1', [parentId]);
  assert.equal(parent.line_uid, null);

  const atCancel = await runScheduledSweep({ now });
  const atCancelLogs = await noticeLogs(order);
  assert.deepEqual(atCancel, { cancelled: 1, sent: 0, dryRun: 0 });
  assert.equal(await status(order), 'cancelled');
  // Reproduce the persisted binding state without a LINE login.
  await pool.query('UPDATE parents SET line_uid=$2 WHERE id=$1', [parentId, uid]);
  const afterRebind = await runScheduledSweep({ now });
  const logs = await noticeLogs(order);
  console.log('No LINE at cancellation:', JSON.stringify({ atCancel, atCancelLogs, afterRebind, logs }));
  assert.deepEqual(afterRebind, { cancelled: 0, sent: 0, dryRun: 0 });
  assert.deepEqual(atCancelLogs, [{ status: 'skipped', reason: 'NO_LINE' }]);
  assert.deepEqual(logs, [{ status: 'skipped', reason: 'NO_LINE' }]);
}

async function noTokenAtDelivery() {
  const order = await fixture('no-token');
  const token = process.env.LINE_MESSAGING_TOKENS;
  delete process.env.LINE_MESSAGING_TOKENS;
  try {
    assert.deepEqual(await runScheduledSweep({ now }), { cancelled: 1, sent: 0, dryRun: 0 });
  } finally {
    process.env.LINE_MESSAGING_TOKENS = token;
  }
  const afterTokenRestored = await runScheduledSweep({ now });
  const logs = await noticeLogs(order);
  assert.deepEqual(afterTokenRestored, { cancelled: 0, sent: 0, dryRun: 0 });
  assert.equal(logs.length, 1);
  assert.equal(logs[0].status, 'skipped');
  assert.match(logs[0].reason, /^NO_TOKEN:/);
  console.log('Missing token skips once; restoring the token adds no notice');
}

async function realPurchase() {
  ({ rows: [{ id: studentId }] } = await pool.query(
    'INSERT INTO students (parent_id,name) VALUES ($1,$2) RETURNING id', [parentId, '合成學員'],
  ));
  const { rows: [coach] } = await pool.query(
    'SELECT id FROM coaches WHERE is_active AND pricing_multiplier > 0 ORDER BY id LIMIT 1',
  );
  const token = signParentToken({ parentId, phone, lineUid: uid });
  const response = await fetch(process.env.BASE_URL + '/api/enrollments', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      coach, venue: { id: 'B' }, course_type: 1, students: [{ id: studentId }], period_count: 1,
      request_id: randomUUID(), policy_ack: REFUND_POLICY_VERSION,
    }),
  });
  const body = await response.json();
  assert.equal(response.status, 201, body.code || body.error);
  const checkoutId = body.checkout_id;
  checkouts.push(checkoutId);
  children.push(body.first_id);
  await pool.query('UPDATE checkout_sessions SET created_at=$2 WHERE checkout_id=$1', [checkoutId, due]);
  return { checkoutId, ids: [body.first_id] };
}


async function pinsEffectiveTimeOnce() {
  await pool.query('DELETE FROM admin_settings WHERE key=$1', [FROM_KEY]);
  assert.equal(await startCheckoutAutoCancel({ PREVIEW_SAFE_MODE: '1' }), null);
  assert.equal(await readEffectiveFrom(), null);

  const { rows: [{ before }] } = await pool.query('SELECT NOW() AS before');
  (await startCheckoutAutoCancel({})).stop();
  const pinned = await readEffectiveFrom();
  const { rows: [{ after }] } = await pool.query('SELECT NOW() AS after');
  assert.ok(+pinned >= +before - 1 && +pinned <= +after, 'first start writes the current time');

  (await startCheckoutAutoCancel({})).stop();
  assert.equal(+(await readEffectiveFrom()), +pinned, 'a restart keeps the pinned time');
  console.log('Preview mode writes nothing; first start pins the effective time; restart keeps it');
  return pinned;
}

async function main() {
  previousSettings = (await pool.query(
    'SELECT key, value FROM admin_settings WHERE key=ANY($1::text[])', [settingKeys],
  )).rows;
  from = await pinsEffectiveTimeOnce();
  due = new Date(+from + HOUR);
  now = new Date(+due + 72 * HOUR);

  ({ rows: [{ id: parentId }] } = await pool.query(
    'INSERT INTO parents (phone,name,line_uid) VALUES ($1,$2,$3) RETURNING id',
    [phone, '合成家長', uid],
  ));
  const exact = await fixture('exact', { count: 2 });
  const old = await fixture('old', { created: new Date(+from - 1) });
  assert.equal(await status(exact), 'pending_payment');
  console.log('Fixture ready: two pending children, order age exactly 72 hours at sweep clock');

  const eligible = [
    exact,
    await fixture('at-cutoff', { created: from }),
    await fixture('over72', { created: new Date(+due - 1) }),
  ];
  if (process.env.BASE_URL) eligible.push(await realPurchase());
  const paid = await fixture('paid', { status: 'paid', childStatus: 'confirmed' });
  const reported = await fixture('reported');
  if (process.env.BASE_URL) {
    const token = signParentToken({ parentId, phone, lineUid: uid });
    const response = await fetch(process.env.BASE_URL + '/api/checkout/' + reported.checkoutId + '/payment-proof', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ transfer_last_5: '01234', parent_note: '合成分次匯款' }),
    });
    assert.equal(response.status, 200);
  } else {
    await pool.query(
      "UPDATE checkout_sessions SET payment_status='pending_reconcile' WHERE checkout_id=$1", [reported.checkoutId],
    );
  }
  const protectedOrders = [
    [old, 'pending_payment'],
    [await fixture('before72', { created: new Date(+due + 1) }), 'pending_payment'],
    [paid, 'paid'],
    [reported, 'pending_reconcile'],
    [await fixture('childProof', { childProof: '/uploads/synthetic.png' }), 'pending_payment'],
    [await fixture('parentLast5', { last5: '01234' }), 'pending_payment'],
    [await fixture('on-site', { method: 'on_site', orderKind: 'trial' }), 'pending_payment'],
    [await fixture('manual', { origin: 'manual' }), 'pending_payment'],
    [await fixture('free', { amount: 0 }), 'pending_payment'],
    [await fixture('installments', { note: '合成分次匯款' }), 'pending_payment'],
    [await fixture('returned', { returned: now }), 'pending_payment'],
    [await fixture('group', { group: true }), 'pending_payment'],
    [await fixture('mixed', { childStatus: 'confirmed' }), 'pending_payment'],
  ];
  const uploaded = await fixture('uploaded');
  await pool.query(
    `INSERT INTO payment_proof_uploads (parent_id,target_type,target_id,original_url,preview_url,checksum)
       VALUES ($1,'checkout',$2,$3,$3,REPEAT('0', 64))`, [parentId, uploaded.checkoutId, '/uploads/' + suffix + '.png'],
  );
  protectedOrders.push([uploaded, 'pending_payment']);

  ({ rows: [{ id: promotionId }] } = await pool.query(
    `INSERT INTO promotions(name,type,discount_value,start_date,end_date,status)
     VALUES ('合成優惠','FIXED_AMOUNT',50,NOW()-INTERVAL '1 day',NOW()+INTERVAL '1 day','active') RETURNING id`,
  ));
  await recordUsage({
    promotionId, parentId, adminEnrollmentId: exact.ids[0], requestPeriods: 2,
    originalPrice: 500, finalPrice: 400, discountAmount: 100,
  });
  const initialCounts = await pool.query(
    'SELECT current_uses, current_period_uses FROM promotions WHERE id=$1', [promotionId],
  );
  assert.deepEqual(initialCounts.rows[0], { current_uses: 1, current_period_uses: 2 });

  await set('push_enabled', 0);
  await set('push_dry_run', 1);
  await set('push_max_per_hour', 50);
  await enableCancellationNotice();
  delete process.env.PREVIEW_SAFE_MODE;
  delete process.env.LINE_PUSH_TEST_UID;
  process.env.LINE_MESSAGING_TOKENS = JSON.stringify({ dreams400: 'synthetic-dry-run-token' });

  const race = await fixture('concurrent');
  const payment = await pool.connect();
  try {
    await payment.query('BEGIN');
    await payment.query("UPDATE checkout_sessions SET payment_status='pending_reconcile' WHERE checkout_id=$1", [race.checkoutId]);
    const sweep = await runScheduledSweep({ now });
    assert.equal(sweep.cancelled, eligible.length);
    assert.equal(sweep.sent + sweep.dryRun, 0);
    await payment.query('COMMIT');
  } finally {
    await payment.query('ROLLBACK');
    payment.release();
  }
  protectedOrders.push([race, 'pending_reconcile']);

  for (const order of eligible) assert.equal(await status(order), 'cancelled');
  for (const [order, expected] of protectedOrders) assert.equal(await status(order), expected);
  console.log('At and after 72 hours cancel; 1 ms early and 1 ms before the pinned effective time stay open; all ' + protectedOrders.length + ' protected cases stay open');
  const result = (await pool.query(
    `SELECT
       (SELECT COUNT(*)::int FROM admin_enrollments WHERE id=ANY($1::text[]) AND status='cancelled'
          AND total_sessions=6 AND used_sessions=0) AS children,
       (SELECT COUNT(*)::int FROM admin_enrollment_audit_logs WHERE enrollment_id=ANY($1::text[])) AS audits,
       (SELECT COUNT(*)::int FROM course_periods WHERE admin_enrollment_id=ANY($1::text[])) AS periods,
       (SELECT COUNT(*)::int FROM promotion_usages WHERE promotion_id=$2) AS usages,
       (SELECT current_uses FROM promotions WHERE id=$2) AS uses,
       (SELECT current_period_uses FROM promotions WHERE id=$2) AS period_uses`,
    [exact.ids, promotionId],
  )).rows[0];
  assert.deepEqual(result, { children: 2, audits: 2, periods: 0, usages: 0, uses: 0, period_uses: 0 });

  const notices = [];
  const push = line.pushMessage;
  line.pushMessage = async (recipient, messages, venue, opts) => {
    notices.push({ recipient, messages, opts });
    return push(recipient, messages, venue, opts);
  };
  try {
    await set('push_enabled', 1);
    await set('push_max_per_hour', 0);
    assert.deepEqual(await runScheduledSweep({ now }), { cancelled: 0, sent: 0, dryRun: 0 });
    await set('push_max_per_hour', 50);
    assert.deepEqual(await runScheduledSweep({ now }), { cancelled: 0, sent: 0, dryRun: eligible.length });
    assert.deepEqual(await runScheduledSweep({ now }), { cancelled: 0, sent: 0, dryRun: 0 });
  } finally {
    line.pushMessage = push;
  }
  assert.deepEqual(new Set(notices.map((value) => value.opts.refId)), new Set(eligible.map((value) => value.checkoutId)));
  assert.equal(notices.length, eligible.length);
  for (const { recipient, messages } of notices) {
    assert.equal(recipient, uid);
    assert.equal(messages.length, 1);
    assert.match(messages[0].text, /取消.*重新下單.*名額和優惠不保留/);
  }
  const logs = await pool.query(
    "SELECT ref_id, status FROM line_push_log WHERE event='checkout_auto_cancel' AND ref_id=ANY($1::text[])", [checkouts],
  );
  assert.equal(logs.rowCount, eligible.length);
  assert.ok(logs.rows.every((row) => row.status === 'dry_run'));
  console.log(eligible.length + ' orders close once; two children and both promotion counters verified; one gated dry-run notice per order');
  await noTokenAtDelivery();
  await noLineAtCancellation();
}

async function cleanup() {
  for (const row of previousSettings || []) await set(row.key, row.value);
  if (previousSettings) {
    const addedKeys = settingKeys.filter((key) => !previousSettings.some((row) => row.key === key));
    await pool.query('DELETE FROM admin_settings WHERE key=ANY($1::text[])', [addedKeys]);
  }
  await pool.query('DELETE FROM line_push_log WHERE ref_id=ANY($1::text[])', [checkouts]);
  await pool.query('DELETE FROM request_idempotency_ledger WHERE result_entity_id=ANY($1::text[])', [checkouts]);
  await pool.query('DELETE FROM payment_proof_uploads WHERE target_id=ANY($1::text[])', [checkouts]);
  if (promotionId) {
    await pool.query('DELETE FROM promotion_usages WHERE promotion_id=$1', [promotionId]);
    await pool.query('DELETE FROM promotions WHERE id=$1', [promotionId]);
  }
  await pool.query('DELETE FROM admin_enrollment_audit_logs WHERE enrollment_id=ANY($1::text[])', [children]);
  await pool.query('DELETE FROM admin_enrollments WHERE id=ANY($1::text[])', [children]);
  await pool.query('DELETE FROM checkout_sessions WHERE checkout_id=ANY($1::uuid[])', [checkouts]);
  if (studentId) await pool.query('DELETE FROM students WHERE id=$1', [studentId]);
  if (parentId) {
    await pool.query('DELETE FROM parent_line_uid_rebind_audit WHERE canonical_parent_id=$1', [parentId]);
    await pool.query('DELETE FROM parents WHERE id=$1', [parentId]);
  }
}

main().finally(async () => {
  try { await cleanup(); } finally { await pool.end(); }
}).catch((error) => {
  console.error(error);
  process.exitCode = 1;
});

