'use strict';
const express = require('express');
const fs = require('fs');
const path = require('path');
const { requireAdminAuth, requireAdminRole, getScopedVenueIds } = require('../../middlewares/adminAuth');
const { requireResource } = require('../../middlewares/requireResource');
const { pool: mainPool } = require('../../models/db');
const { listOrders, decodeCursor } = require('../../services/yazhengSync');
const { packageFromSheetRow, matchPackages, latestOrdersById } = require('../../services/legacyLookupMatch');
const { legacyPool } = require('../../legacy-lookup/db');
const {
  CLOSED_BY_COACH_STATUS,
  isClosedByCoach,
  effectiveRemaining,
  closedRemainingEditError,
} = require('../../legacy-lookup/export');
const {
  invoiceKey,
  invoiceDisplayMeta,
  evaluateInvoiceGroup,
  countHiddenInvoiceMembers,
  scopedGroupStatus,
  effectivePhone,
  summarizeInvoices,
} = require('../../legacy-lookup/invoiceReview');
const { queryPackages } = require('../../legacy-lookup/search');
const { filterOrderVisibility } = require('../../legacy-lookup/scope');

const router = express.Router();
router.use(requireAdminAuth, requireAdminRole('admin', 'manager', 'staff'), requireResource('reconcile'));
router.use((req, res, next) => {
  req.legacyDb = legacyPool();
  return req.legacyDb ? next() : res.status(503).json({ error: '舊系統資料庫尚未設定' });
});

const STATUS_OPTIONS = [
  '可匯入',
  '待處理（非在職教練）',
  '不轉（會員資料已刪）',
  '待確認（交接表）',
  '不轉（教練回報結案）',
  '跳過',
];

function manualPdfPath() {
  const configured = String(process.env.LEGACY_LOOKUP_MANUAL_PDF_PATH || '').trim();
  if (!configured) return null;
  const resolved = path.resolve(configured);
  if (path.extname(resolved).toLowerCase() !== '.pdf') return null;
  try {
    return fs.statSync(resolved).isFile() ? resolved : null;
  } catch {
    return null;
  }
}

async function allOrders() {
  let after = null;
  const orders = [];
  do {
    const page = await listOrders({ after, limit: 1000 });
    orders.push(...page.orders);
    after = page.next ? decodeCursor(page.next) : null;
  } while (after);
  return latestOrdersById(orders);
}

async function loadPackagesWithMeta(req) {
  const r = await req.legacyDb.query(
    `SELECT p.id, p.data, p.overrides, p.scope_branch, c.checked, c.checked_at, c.checked_by, c.checked_by_label, c.updated_at
      FROM lookup_packages p LEFT JOIN lookup_checks c ON c.package_id=p.id WHERE p.active`
  );
  const all = r.rows.map((p) => {
    const overrides = p.overrides || {};
    const closed = isClosedByCoach(p.data) || isClosedByCoach(overrides);
    const merged = {
      ...p.data,
      ...overrides,
      id: p.id,
      overrides,
      branch: p.scope_branch || '',
      originalBranch: p.data.branch || '',
      branchFromOld: !String(p.data.branch || '').trim() && Boolean(p.scope_branch),
      sync: {
        checked: Boolean(p.checked),
        checked_at: p.checked_at,
        checked_by: p.checked_by,
        checked_by_label: p.checked_by_label,
        updated_at: p.updated_at,
      },
    };
    if (closed) {
      merged.closedByCoach = true;
      merged.status = CLOSED_BY_COACH_STATUS;
      merged.light = '紅';
    }
    merged.remaining = effectiveRemaining(p.data, overrides);
    return merged;
  });

  const matchInput = all.map((p) => {
    const base = packageFromSheetRow({
      ...p.raw,
      '電話': p.phone ?? p.raw?.['電話'],
      '新系統有此電話家長': Object.hasOwn(p.overrides, 'phone') ? '' : p.raw?.['新系統有此電話家長'],
    });
    return { ...base, checked: p.sync.checked };
  });
  const orders = await allOrders();
  const matches = matchPackages(matchInput, orders);
  for (let i = 0; i < all.length; i++) all[i].match = matches[i];

  const syncInfo = {
    receivedOrders: orders.length,
    checkedAt: new Date().toISOString(),
    fullSnapshotComplete: true,
    manualPdfAvailable: Boolean(manualPdfPath()),
  };

  const scope = getScopedVenueIds(req);
  if (scope === null) return { rows: all, syncInfo, hiddenInvoiceCounts: new Map() };

  const [venues, allowed] = await Promise.all([
    mainPool.query('SELECT id::text AS id, name FROM admin_venues WHERE id::text = ANY($1::text[])', [scope]),
    mainPool.query('SELECT id::text AS id FROM admin_enrollments WHERE venue_id = ANY($1::text[])', [scope]),
  ]);
  const names = new Set(venues.rows.map((v) => String(v.name)));
  const allowedIds = new Set(allowed.rows.map((row) => String(row.id)));
  const allowedRefs = new Set(
    orders
      .filter((o) => allowedIds.has(String(o.enrollment_id)))
      .flatMap((o) => [o.enrollment_id, o.external_order_no])
      .filter(Boolean)
      .map(String)
  );
  const visible = all
    .filter((p) => names.has(String(p.branch || '')))
    .map((p) => filterOrderVisibility(p, allowedIds, allowedRefs));
  // 館外同發票只回包數，讓核對視窗提示要整組核對，館外資料不外流
  return { rows: visible, syncInfo, hiddenInvoiceCounts: countHiddenInvoiceMembers(all, visible) };
}

function wrap(fn) {
  return (req, res) => Promise.resolve(fn(req, res)).catch((err) => {
    console.error('[legacy-lookup] 請求失敗', err.code || 'UNKNOWN');
    res.status(500).json({ error: '舊系統資料讀取失敗，請稍後再試' });
  });
}

router.get('/manual-pdf', wrap(async (req, res) => {
  const filePath = manualPdfPath();
  if (!filePath) return res.status(404).json({ error: '尚未設定私密手冊 PDF' });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', 'inline; filename="legacy-transfer-manual.pdf"');
  res.setHeader('Cache-Control', 'private, no-store');
  return res.sendFile(filePath);
}));

router.get('/summary', wrap(async (req, res) => {
  const [{ rows, syncInfo, hiddenInvoiceCounts }, importRows, recordCountRows] = await Promise.all([
    loadPackagesWithMeta(req),
    req.legacyDb.query(
      'SELECT digest, imported_at, package_count, record_count, metadata FROM lookup_imports ORDER BY imported_at DESC LIMIT 1'
    ).catch(() => ({ rows: [] })),
    req.legacyDb.query(
      'SELECT package_id, COUNT(*)::int AS cnt FROM lookup_records GROUP BY package_id'
    ).catch(() => ({ rows: [] })),
  ]);

  const visibleIds = new Set(rows.map((p) => p.id));
  let visibleRecords = 0;
  for (const rc of recordCountRows.rows) {
    if (visibleIds.has(rc.package_id)) visibleRecords += Number(rc.cnt) || 0;
  }

  const summary = {
    packages: rows.length,
    records: visibleRecords,
    total: 0,
    used: 0,
    expired: 0,
    remaining: 0,
    lights: { 綠: 0, 黃: 0, 紅: 0 },
    unmarkedLights: 0,
    statuses: {},
    issuePackages: 0,
    closedByCoachCount: 0,
  };
  const coachMap = new Map();
  const branches = new Set();

  for (const p of rows) {
    for (const k of ['total', 'used', 'expired', 'remaining']) summary[k] += Number(p[k]) || 0;
    const l = isClosedByCoach(p) ? '紅' : p.light;
    if (l === '綠' || l === '黃' || l === '紅') summary.lights[l]++;
    else summary.unmarkedLights++;
    const st = String(p.status || '未標示');
    summary.statuses[st] = (summary.statuses[st] || 0) + 1;
    if (Array.isArray(p.issues) && p.issues.length > 0) summary.issuePackages++;
    if (isClosedByCoach(p)) summary.closedByCoachCount++;
    if (p.coach) {
      const entry = coachMap.get(p.coach) || { name: p.coach, remainingCount: 0, totalCount: 0 };
      entry.totalCount++;
      if (Number(p.remaining) > 0) entry.remainingCount++;
      coachMap.set(p.coach, entry);
    }
    if (p.branch) branches.add(p.branch);
  }

  const invoices = summarizeInvoices(rows, hiddenInvoiceCounts);
  summary.invoiceGroups = invoices.groups;
  summary.invoices = invoices;

  const latestImport = importRows.rows[0] || null;
  const meta = latestImport?.metadata && typeof latestImport.metadata === 'object' ? latestImport.metadata : null;
  const isFullScope = getScopedVenueIds(req) === null;
  const importMeta = latestImport ? {
    importedAt: latestImport.imported_at,
    packageCount: latestImport.package_count,
    recordCount: latestImport.record_count,
    sourceName: meta?.sourceName || null,
    sourceImportedAt: meta?.sourceImportedAt || null,
    usageRows: isFullScope && meta?.usageRows != null ? meta.usageRows : visibleRecords,
    orphanRowsCount: meta?.orphanRowsCount ?? 0,
    ambiguousRowsCount: meta?.ambiguousRowsCount ?? 0,
    legacyPackages: meta?.legacyPackages ?? 0,
    guide: Array.isArray(meta?.guide) ? meta.guide : [],
  } : {
    importedAt: null,
    packageCount: rows.length,
    recordCount: visibleRecords,
    sourceName: null,
    sourceImportedAt: null,
    usageRows: visibleRecords,
    orphanRowsCount: 0,
    ambiguousRowsCount: 0,
    legacyPackages: 0,
    guide: [],
  };

  const coachOptions = [...coachMap.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant'));
  const extraStatuses = Object.keys(summary.statuses).filter((s) => !STATUS_OPTIONS.includes(s));

  res.json({
    summary,
    coaches: coachOptions.map((c) => c.name),
    coachOptions,
    branches: [...branches].sort((a, b) => a.localeCompare(b, 'zh-Hant')),
    hasUnassignedBranch: rows.some((p) => !p.branch),
    statuses: [...STATUS_OPTIONS, ...extraStatuses],
    importMeta,
    syncInfo,
  });
}));

router.get('/search', wrap(async (req, res) => {
  const { rows, syncInfo, hiddenInvoiceCounts } = await loadPackagesWithMeta(req);
  const result = queryPackages(rows, req.query, { hiddenInvoiceCounts });
  res.json({ ...result, syncInfo });
}));

router.get('/:id/invoice-review', wrap(async (req, res) => {
  const { rows, hiddenInvoiceCounts } = await loadPackagesWithMeta(req);
  const target = rows.find((p) => p.id === req.params.id);
  if (!target) return res.status(404).json({ error: '找不到課程包' });
  const invKey = invoiceKey(target);
  const members = invKey ? rows.filter((p) => invoiceKey(p) === invKey) : [target];
  const evaluation = evaluateInvoiceGroup(members);
  const hiddenMemberCount = invKey ? hiddenInvoiceCounts.get(invKey) || 0 : 0;
  const rawInv = String(target.raw?.['發票號碼'] || '').trim();

  res.json({
    invoiceKey: invKey,
    invoiceLabel: invKey || rawInv || '無有效發票',
    memberCount: members.length,
    hiddenMemberCount,
    groupStatus: scopedGroupStatus(evaluation, members.length, hiddenMemberCount),
    checks: evaluation.checks,
    members: members.map((m) => ({
      id: m.id,
      oldId: m.oldId,
      student: m.student,
      studentId: m.studentId,
      sourceRow: m.sourceRow ?? null,
      light: isClosedByCoach(m) ? '紅' : m.light,
      status: m.status,
      reason: m.reason || '',
      closedByCoach: isClosedByCoach(m),
      match: m.match,
      course: m.course,
      coach: m.coach,
      branch: m.branch,
      total: m.total,
      used: m.used,
      remaining: m.remaining,
      date: m.date,
      phone: effectivePhone(m),
      account: m.raw?.['雅正帳號'] || m.studentId || '',
      parent: m.parent || m.raw?.['新系統家長姓名'] || '',
      rawInvoice: m.raw?.['發票號碼'] || '',
      invoiceCheck: m.raw?.['發票號碼檢核'] || '',
      invoiceMapping: m.raw?.['發票對應'] || '',
      transactionNo: m.raw?.['交易編號'] || '',
      hiddenOrderCount: m.match?.hiddenOrderCount || 0,
      legacyOrderHidden: Boolean(m.legacyOrderHidden),
    })),
  });
}));

router.get('/:id', wrap(async (req, res) => {
  const { rows, hiddenInvoiceCounts } = await loadPackagesWithMeta(req);
  const item = rows.find((p) => p.id === req.params.id);
  if (!item) return res.status(404).json({ error: '找不到課程包' });
  const [records, audit] = await Promise.all([
    req.legacyDb.query('SELECT data FROM lookup_records WHERE package_id=$1 ORDER BY position', [item.id]),
    req.legacyDb.query('SELECT actor_id, actor_label, changed_at, before_data, after_data FROM lookup_edits WHERE package_id=$1 ORDER BY id DESC', [item.id]),
  ]);
  const invoice = invoiceKey(item);
  const groupMembers = invoice ? rows.filter((p) => invoiceKey(p) === invoice) : [item];
  const groupEval = evaluateInvoiceGroup(groupMembers);
  const hiddenMemberCount = invoice ? hiddenInvoiceCounts.get(invoice) || 0 : 0;
  const groupStatus = scopedGroupStatus(groupEval, groupMembers.length, hiddenMemberCount);
  const invoicePeers = invoice
    ? groupMembers.map((p) => ({
        id: p.id, oldId: p.oldId, student: p.student, phone: p.phone, course: p.course,
        total: p.total, used: p.used, remaining: p.remaining,
      }))
    : [];
  return res.json({
    ...item,
    closedByCoach: isClosedByCoach(item),
    invoiceMeta: invoiceDisplayMeta(item),
    invoiceGroup: {
      invoiceKey: invoice,
      memberCount: groupMembers.length,
      hiddenMemberCount,
      statusCode: groupStatus.code,
      statusLabel: groupStatus.label,
    },
    records: records.rows.map((r) => r.data),
    edits: audit.rows,
    invoicePeers,
  });
}));

const EDITABLE = new Set(['transferStatus', 'remaining', 'phone', 'account', 'coach', 'notes']);
router.patch('/:id', wrap(async (req, res) => {
  const { rows } = await loadPackagesWithMeta(req);
  const item = rows.find((p) => p.id === req.params.id);
  if (!item) return res.status(404).json({ error: '找不到課程包' });
  const changes = req.body && typeof req.body === 'object' ? req.body : {};
  if (!Object.keys(changes).length || Object.keys(changes).some((k) => !EDITABLE.has(k))) {
    return res.status(400).json({ error: '請提供可修改的欄位' });
  }
  for (const [k, v] of Object.entries(changes)) {
    if (k === 'remaining' ? (typeof v !== 'number' || !Number.isInteger(v) || v < 0) : (typeof v !== 'string' || v.length > 1000)) {
      return res.status(400).json({ error: '欄位格式錯誤' });
    }
  }
  const closedError = closedRemainingEditError(item, changes);
  if (closedError) return res.status(400).json({ error: closedError });
  const db = await req.legacyDb.connect();
  try {
    await db.query('BEGIN');
    const locked = await db.query('SELECT data, overrides FROM lookup_packages WHERE id=$1 AND active FOR UPDATE', [item.id]);
    if (!locked.rowCount) { await db.query('ROLLBACK'); return res.status(404).json({ error: '找不到課程包' }); }
    const current = { ...locked.rows[0].data, ...locked.rows[0].overrides };
    const before = Object.fromEntries(Object.keys(changes).map((k) => [k, current[k] ?? null]));
    const overrides = { ...locked.rows[0].overrides, ...changes };
    await db.query('UPDATE lookup_packages SET overrides=$2::jsonb WHERE id=$1', [item.id, JSON.stringify(overrides)]);
    await db.query(
      'INSERT INTO lookup_edits(package_id,actor_id,actor_label,before_data,after_data) VALUES($1,$2,$3,$4::jsonb,$5::jsonb)',
      [item.id, String(req.adminUser.sub), req.adminUser.name || req.adminUser.username || null, JSON.stringify(before), JSON.stringify(changes)]
    );
    await db.query('COMMIT');
    return res.json({ ok: true });
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}));

router.put('/:id/check', wrap(async (req, res) => {
  if (typeof req.body?.checked !== 'boolean') return res.status(400).json({ error: '請指定核對狀態' });
  const { rows } = await loadPackagesWithMeta(req);
  const item = rows.find((p) => p.id === req.params.id);
  if (!item) return res.status(404).json({ error: '找不到課程包' });
  await req.legacyDb.query(
    `INSERT INTO lookup_checks(package_id, checked, checked_at, checked_by, checked_by_label, updated_at)
      VALUES ($1,$2,NOW(),$3,$4,NOW()) ON CONFLICT(package_id) DO UPDATE SET checked=EXCLUDED.checked,
      checked_at=EXCLUDED.checked_at,checked_by=EXCLUDED.checked_by,checked_by_label=EXCLUDED.checked_by_label,updated_at=EXCLUDED.updated_at`,
    [item.id, req.body.checked, String(req.adminUser.sub), req.adminUser.name || req.adminUser.username || null]
  );
  return res.json({ ok: true });
}));

module.exports = router;
