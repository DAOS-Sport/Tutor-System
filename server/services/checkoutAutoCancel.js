'use strict';

const cron = require('node-cron');
const { pool } = require('../models/db');
const { runWithLock } = require('../cron/lock');
const { cancelLockedCheckout } = require('./checkouts');
const line = require('./line');
const pushGate = require('./pushGate');

const EVENT = 'checkout_auto_cancel';
const REASON = '訂單成立滿 72 小時，未收到付款資料';
const AUDIT_ACTION = 'checkout_auto_cancelled';
// Epoch milliseconds. Orders created before it are never auto-cancelled.
const FROM_KEY = 'checkout_auto_cancel_from_ms';
const NOTICE_MARKER = JSON.stringify([{ action: AUDIT_ACTION }]);
const BATCH_SIZE = 50;

const eligibleEnrollment = `
  ae.status = 'pending_payment'
  AND ae.payment_method = 'bank_transfer'
  AND ae.order_kind = 'standard'
  AND ae.group_order_id IS NULL AND ae.is_group_shared = FALSE
  AND ae.returned_at IS NULL AND ae.invoice_issued_at IS NULL
  AND NULLIF(BTRIM(ae.transfer_last_5), '') IS NULL
  AND NULLIF(BTRIM(ae.payment_proof_url), '') IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM course_periods cp WHERE cp.admin_enrollment_id = ae.id
  )
  AND NOT EXISTS (
    SELECT 1 FROM payment_proof_uploads pu WHERE pu.target_type = 'enrollment' AND pu.target_id = ae.id
  )`;

// The checkout alone cannot distinguish LIFF purchases from counter or group orders.
const eligibleCheckout = `
  cs.payment_status = 'pending_payment' AND cs.current_route_state = 'pending_payment'
  AND cs.payment_method = 'bank_transfer' AND cs.order_kind = 'standard' AND cs.total_amount > 0
  AND cs.created_at >= $1::timestamptz AND cs.created_at <= $2::timestamptz - INTERVAL '72 hours'
  AND NULLIF(BTRIM(cs.transfer_last_5), '') IS NULL
  AND NULLIF(BTRIM(cs.payment_proof_url), '') IS NULL
  AND NULLIF(BTRIM(cs.parent_note), '') IS NULL
  AND NOT cs.audit_log @> '[{"action":"payment_submitted"}]'::jsonb
  AND NOT cs.audit_log @> '[{"action":"payment_proof_cleared"}]'::jsonb
  AND EXISTS (
    SELECT 1 FROM request_idempotency_ledger r
     WHERE r.actor_type = 'parent' AND r.actor_id = cs.parent_id::text
       AND r.operation = 'create_enrollment_checkout' AND r.status = 'completed'
       AND r.normalized_request_id = cs.request_id AND r.result_entity_id = cs.checkout_id::text
  )
  AND NOT EXISTS (
    SELECT 1 FROM payment_proof_uploads pu WHERE pu.target_type = 'checkout' AND pu.target_id = cs.checkout_id::text
  )`;

async function cancelIfEligible(checkoutId, from, now) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Lock the same mother row that proof submission and batch reconciliation lock.
    const checkout = (await client.query(
      `SELECT cs.* FROM checkout_sessions cs
        WHERE ${eligibleCheckout} AND cs.checkout_id = $3 FOR UPDATE OF cs SKIP LOCKED`,
      [from, now, checkoutId],
    )).rows[0];
    if (!checkout) {
      await client.query('ROLLBACK');
      return false;
    }
    // Some single-enrollment admin operations take the child lock first. Defer to them.
    const { rows: children } = await client.query(
      `SELECT ae.*, (${eligibleEnrollment}) AS eligible
         FROM admin_enrollments ae WHERE ae.checkout_id = $1 FOR UPDATE OF ae NOWAIT`,
      [checkoutId],
    );
    if (!children.length || children.some((row) => !row.eligible)) {
      await client.query('ROLLBACK');
      return false;
    }
    await cancelLockedCheckout(client, {
      checkout, children, by: 'system', byUserId: null, reason: REASON, action: AUDIT_ACTION,
    });
    // Keep the binding stable through commit and make an unbound cancellation terminal.
    await client.query(
      `WITH parent_binding AS (
         SELECT line_uid, primary_venue_id FROM parents WHERE id = $1 FOR SHARE NOWAIT
       )
       INSERT INTO line_push_log (event, ref_id, venue_id, recipient_kind, status, reason)
       SELECT $2, $3, primary_venue_id, 'parent', 'skipped', 'NO_LINE'
         FROM parent_binding WHERE NULLIF(BTRIM(line_uid), '') IS NULL`,
      [checkout.parent_id, EVENT, checkoutId],
    );
    await client.query('COMMIT');
    return true;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    if (error.code === '55P03') return false;
    throw error;
  } finally {
    client.release();
  }
}

async function deliverNotices(from) {
  const { rows } = await pool.query(
    `SELECT cs.checkout_id, p.line_uid, p.primary_venue_id
       FROM checkout_sessions cs JOIN parents p ON p.id = cs.parent_id
      WHERE cs.created_at >= $1 AND cs.payment_status = 'cancelled' AND cs.audit_log @> $2::jsonb
        AND p.is_active = TRUE AND NULLIF(BTRIM(p.line_uid), '') IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM line_push_log l WHERE l.event = $3 AND l.ref_id = cs.checkout_id::text
        )
      ORDER BY cs.created_at, cs.checkout_id LIMIT $4`,
    [from, NOTICE_MARKER, EVENT, BATCH_SIZE],
  );

  let sent = 0;
  let dryRun = 0;
  for (const row of rows) {
    // Leave the audit record pending while the event is disabled or the hourly quota is exhausted.
    const gate = await pushGate.decide({ event: EVENT, uid: row.line_uid });
    if (!gate.allow) break;
    const bill = 'EM-' + row.checkout_id.slice(0, 8).toUpperCase();
    const text = `您的家教訂單（帳單號 ${bill}）成立滿 72 小時仍未收到付款資料，訂單已取消。若仍需報名，請重新下單。原名額和優惠不保留。`;
    try {
      const result = await line.pushMessage(row.line_uid, [{ type: 'text', text }], row.primary_venue_id, {
        event: EVENT, refId: row.checkout_id, recipientKind: 'parent',
      });
      if (result.sent) sent++;
      if (result.reason === 'DRY_RUN') dryRun++;
    } catch (error) {
      console.warn('[checkout auto cancel] notice failed', { code: error.code || error.httpStatus || 'UNEXPECTED' });
    }
  }
  return { sent, dryRun };
}

async function sweepExpiredCheckouts({ from, now = new Date() }) {
  const { rows } = await pool.query(
    `SELECT cs.checkout_id
       FROM checkout_sessions cs
      WHERE ${eligibleCheckout}
        AND EXISTS (SELECT 1 FROM admin_enrollments ae WHERE ae.checkout_id = cs.checkout_id)
        AND NOT EXISTS (
          SELECT 1 FROM admin_enrollments ae WHERE ae.checkout_id = cs.checkout_id
            AND (${eligibleEnrollment}) IS NOT TRUE
        )
      ORDER BY cs.created_at, cs.checkout_id LIMIT $3`,
    [from, now, BATCH_SIZE],
  );
  let cancelled = 0;
  for (const { checkout_id: checkoutId } of rows) {
    if (await cancelIfEligible(checkoutId, from, now)) cancelled++;
  }
  return { cancelled, ...await deliverNotices(from) };
}

// The first start of this version pins the rollout time; later starts and other instances keep it.
async function pinEffectiveFrom() {
  await pool.query(
    `INSERT INTO admin_settings (key, value, updated_at)
     VALUES ($1, FLOOR(EXTRACT(EPOCH FROM NOW()) * 1000), NOW())
     ON CONFLICT (key) DO NOTHING`,
    [FROM_KEY],
  );
}

async function readEffectiveFrom() {
  const { rows } = await pool.query('SELECT value FROM admin_settings WHERE key = $1', [FROM_KEY]);
  return rows.length ? new Date(Number(rows[0].value)) : null;
}

// Read the setting on every run so an edit in the admin settings page applies without a restart.
async function runScheduledSweep({ now = new Date() } = {}) {
  const from = await readEffectiveFrom();
  return from ? sweepExpiredCheckouts({ from, now }) : null;
}

async function startCheckoutAutoCancel(env = process.env) {
  if (env.PREVIEW_SAFE_MODE === '1') return null;
  await pinEffectiveFrom();
  return cron.schedule('*/5 * * * *', () => {
    return runWithLock(EVENT, () => runScheduledSweep())
      .catch((error) => console.warn('[checkout auto cancel] sweep failed', error.code || error.message));
  }, { timezone: 'Asia/Taipei' });
}

module.exports = { FROM_KEY, startCheckoutAutoCancel, readEffectiveFrom, runScheduledSweep, sweepExpiredCheckouts };
