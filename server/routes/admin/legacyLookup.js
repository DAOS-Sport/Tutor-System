'use strict';
const express = require('express');
const { requireAdminAuth, requireAdminRole, getScopedVenueIds } = require('../../middlewares/adminAuth');
const { requireResource } = require('../../middlewares/requireResource');
const { pool: mainPool } = require('../../models/db');
const { listOrders, decodeCursor } = require('../../services/yazhengSync');
const { packageFromSheetRow, matchPackages } = require('../../services/legacyLookupMatch');
const { legacyPool } = require('../../legacy-lookup/db');
const { searchPackages, invoiceKey, groupInvoices } = require('../../legacy-lookup/search');
const { filterOrderVisibility } = require('../../legacy-lookup/scope');
const router = express.Router();
router.use(requireAdminAuth, requireAdminRole('admin', 'manager', 'staff'), requireResource('reconcile'));
router.use((req, res, next) => {
  req.legacyDb = legacyPool();
  return req.legacyDb ? next() : res.status(503).json({ error: '舊系統資料庫尚未設定' });
});

async function allOrders() {
  let after = null;
  const orders = [];
  do {
    const page = await listOrders({ after, limit: 1000 });
    orders.push(...page.orders);
    after = page.next ? decodeCursor(page.next) : null;
  } while (after);
  return orders;
}
async function packagesFor(req) {
  const r = await req.legacyDb.query(`SELECT p.id, p.data, p.overrides, p.scope_branch, c.checked, c.checked_at, c.checked_by, c.checked_by_label, c.updated_at
    FROM lookup_packages p LEFT JOIN lookup_checks c ON c.package_id=p.id WHERE p.active`);
  const all = r.rows.map((p) => ({ ...p.data, ...p.overrides, id: p.id, overrides: p.overrides,
    branch: p.scope_branch || '', originalBranch: p.data.branch || '', branchFromOld: !String(p.data.branch || '').trim() && Boolean(p.scope_branch),
    sync: { checked: Boolean(p.checked), checked_at: p.checked_at, checked_by: p.checked_by, checked_by_label: p.checked_by_label, updated_at: p.updated_at } }));
  const matchInput = all.map((p) => {
    const base = packageFromSheetRow({ ...p.raw, '電話': p.phone ?? p.raw['電話'],
      '新系統有此電話家長': Object.hasOwn(p.overrides, 'phone') ? '' : p.raw['新系統有此電話家長'] });
    return { ...base, checked: p.sync.checked };
  });
  const orders = await allOrders();
  const matches = matchPackages(matchInput, orders);
  for (let i = 0; i < all.length; i++) all[i].match = matches[i];
  const scope = getScopedVenueIds(req);
  if (scope === null) return all;
  const [venues, allowed] = await Promise.all([
    mainPool.query('SELECT id::text AS id, name FROM admin_venues WHERE id::text = ANY($1::text[])', [scope]),
    mainPool.query('SELECT id::text AS id FROM admin_enrollments WHERE venue_id = ANY($1::text[])', [scope]),
  ]);
  const names = new Set(venues.rows.map((v) => String(v.name)));
  const allowedIds = new Set(allowed.rows.map((r) => String(r.id)));
  const allowedRefs = new Set(orders.filter((o) => allowedIds.has(String(o.enrollment_id))).flatMap((o) => [o.enrollment_id, o.external_order_no]).filter(Boolean).map(String));
  return all.filter((p) => names.has(String(p.branch || ''))).map((p) => filterOrderVisibility(p, allowedIds, allowedRefs));
}
function wrap(fn) {
  return (req, res) => Promise.resolve(fn(req, res)).catch((err) => {
    console.error('[legacy-lookup] 請求失敗', err.code || 'UNKNOWN');
    res.status(500).json({ error: '舊系統資料讀取失敗，請稍後再試' });
  });
}
router.get('/summary', wrap(async (req, res) => {
  const rows = await packagesFor(req);
  const summary = { packages: rows.length, total: 0, used: 0, remaining: 0, lights: {}, statuses: {} };
  const coaches = new Set(), branches = new Set();
  for (const p of rows) {
    for (const k of ['total', 'used', 'remaining']) summary[k] += Number(p[k]) || 0;
    for (const [field, dest] of [['light', 'lights'], ['status', 'statuses']]) { const k=String(p[field] || '未標示'); summary[dest][k]=(summary[dest][k] || 0)+1; }
    if (p.coach) coaches.add(p.coach);
    if (p.branch) branches.add(p.branch);
  }
  summary.invoiceGroups = groupInvoices(rows).length;
  res.json({ summary, coaches: [...coaches].sort(), branches: [...branches].sort(), hasUnassignedBranch: rows.some((p) => !p.branch) });
}));
router.get('/search', wrap(async (req, res) => {
  const all = await packagesFor(req);
  const matches = searchPackages(all, req.query);
  const groups = groupInvoices(matches);
  const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1), size = 5;
  const items = groups.slice((page-1)*size, page*size).flatMap((group) => group.items.map((p, i) => ({ ...p, invoiceGroupSize: group.items.length, invoiceGroupStart: i === 0 })));
  res.json({ total: matches.length, totalGroups: groups.length, page, pages: Math.max(1, Math.ceil(groups.length / size)), items });
}));
router.get('/:id', wrap(async (req, res) => {
  const visible = await packagesFor(req);
  const item = visible.find((p) => p.id === req.params.id);
  if (!item) return res.status(404).json({ error: '找不到課程包' });
  const [records, audit] = await Promise.all([
    req.legacyDb.query('SELECT data FROM lookup_records WHERE package_id=$1 ORDER BY position', [item.id]),
    req.legacyDb.query('SELECT actor_id, actor_label, changed_at, before_data, after_data FROM lookup_edits WHERE package_id=$1 ORDER BY id DESC', [item.id]),
  ]);
  const invoice = invoiceKey(item);
  const invoicePeers = invoice ? visible.filter((p) => invoiceKey(p) === invoice)
    .map((p) => ({ id: p.id, oldId: p.oldId, student: p.student, phone: p.phone, course: p.course, total: p.total, used: p.used, remaining: p.remaining })) : [];
  return res.json({ ...item, records: records.rows.map((r) => r.data), edits: audit.rows, invoicePeers });
}));
const EDITABLE = new Set(['transferStatus', 'remaining', 'phone', 'account', 'coach', 'notes']);
router.patch('/:id', wrap(async (req, res) => {
  const item = (await packagesFor(req)).find((p) => p.id === req.params.id);
  if (!item) return res.status(404).json({ error: '找不到課程包' });
  const changes = req.body && typeof req.body === 'object' ? req.body : {};
  if (!Object.keys(changes).length || Object.keys(changes).some((k) => !EDITABLE.has(k))) return res.status(400).json({ error: '請提供可修改的欄位' });
  for (const [k,v] of Object.entries(changes)) {
    if (k === 'remaining' ? (typeof v !== 'number' || !Number.isInteger(v) || v < 0) : (typeof v !== 'string' || v.length > 1000)) return res.status(400).json({ error: '欄位格式錯誤' });
  }
  const db = await req.legacyDb.connect();
  try {
    await db.query('BEGIN');
    const locked = await db.query('SELECT data, overrides FROM lookup_packages WHERE id=$1 AND active FOR UPDATE', [item.id]);
    if (!locked.rowCount) { await db.query('ROLLBACK'); return res.status(404).json({ error: '找不到課程包' }); }
    const current = { ...locked.rows[0].data, ...locked.rows[0].overrides };
    const before = Object.fromEntries(Object.keys(changes).map((k) => [k, current[k] ?? null]));
    const overrides = { ...locked.rows[0].overrides, ...changes };
    await db.query('UPDATE lookup_packages SET overrides=$2::jsonb WHERE id=$1', [item.id, JSON.stringify(overrides)]);
    await db.query('INSERT INTO lookup_edits(package_id,actor_id,actor_label,before_data,after_data) VALUES($1,$2,$3,$4::jsonb,$5::jsonb)', [item.id, String(req.adminUser.sub), req.adminUser.name || req.adminUser.username || null, JSON.stringify(before), JSON.stringify(changes)]);
    await db.query('COMMIT');
    return res.json({ ok: true });
  } catch (error) { await db.query('ROLLBACK'); throw error; } finally { db.release(); }
}));
router.put('/:id/check', wrap(async (req, res) => {
  if (typeof req.body?.checked !== 'boolean') return res.status(400).json({ error: '請指定核對狀態' });
  const item = (await packagesFor(req)).find((p) => p.id === req.params.id);
  if (!item) return res.status(404).json({ error: '找不到課程包' });
  await req.legacyDb.query(`INSERT INTO lookup_checks(package_id, checked, checked_at, checked_by, checked_by_label, updated_at)
    VALUES ($1,$2,NOW(),$3,$4,NOW()) ON CONFLICT(package_id) DO UPDATE SET checked=EXCLUDED.checked,
    checked_at=EXCLUDED.checked_at,checked_by=EXCLUDED.checked_by,checked_by_label=EXCLUDED.checked_by_label,updated_at=EXCLUDED.updated_at`,
  [item.id, req.body.checked, String(req.adminUser.sub), req.adminUser.name || req.adminUser.username || null]);
  return res.json({ ok: true });
}));
module.exports = router;
