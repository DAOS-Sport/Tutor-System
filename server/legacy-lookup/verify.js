'use strict';
// 不使用匯入程式的解析、計數或比對程式；直接重讀來源並與資料庫逐筆核對。
const fs = require('fs');
const { isDeepStrictEqual } = require('util');
const { OWN_IMPORT_SQL } = require('./scope');

function invoiceEstimate(rows) {
  const groups = new Map();
  let unformatted = 0;
  for (const row of rows) {
    const invoice = String(row.raw?.['發票號碼'] || '').normalize('NFKC').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!/^[A-Z]{2}[0-9]{8}$/.test(invoice)) { unformatted++; continue; }
    groups.set(invoice, (groups.get(invoice) || 0) + 1);
  }
  return { groups: groups.size + unformatted, formatted: groups.size, shared: [...groups.values()].filter((n) => n > 1).length };
}

function parseArgs(argv) {
  const positional = [];
  let settlementPath = null;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--settlement') {
      settlementPath = argv[i + 1] || null;
      i++;
    } else {
      positional.push(argv[i]);
    }
  }
  return { file: positional[0], settlementPath };
}

function loadExpected(bytes, settlementBytes) {
  let root;
  try { root = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); }
  catch { throw new Error('無法讀取有效的匯出 JSON'); }
  const source = Array.isArray(root) ? root : root?.courses;
  if (!Array.isArray(source)) throw new Error('匯出缺少 courses');
  const merged = [...source];
  if (settlementBytes) {
    let settleRoot;
    try { settleRoot = JSON.parse(settlementBytes.toString('utf8').replace(/^\uFEFF/, '')); }
    catch { throw new Error('無法讀取有效的結案匯出 JSON'); }
    const sPkgs = Array.isArray(settleRoot) ? settleRoot : (Array.isArray(settleRoot?.packages) ? settleRoot.packages : settleRoot?.courses);
    if (!Array.isArray(sPkgs)) throw new Error('結案匯出缺少 packages');
    const lessonsByPkg = new Map();
    for (const l of (Array.isArray(settleRoot.lessons) ? settleRoot.lessons : [])) {
      const k = String(l.packageId || l.courseId || '');
      if (!k) continue;
      if (!lessonsByPkg.has(k)) lessonsByPkg.set(k, []);
      const { packageId, oldId, ...rest } = l;
      lessonsByPkg.get(k).push(rest);
    }
    const byId = new Map(merged.map((r, i) => [r.id, i]));
    for (const sp of sPkgs) {
      const recs = Array.isArray(sp.records) && sp.records.length ? sp.records : (lessonsByPkg.get(String(sp.id)) || []);
      const sync = sp.sync && typeof sp.sync.checked === 'boolean'
        ? sp.sync
        : { checked: false, checked_at: null, checked_by: null, checked_by_label: null };
      const normalized = { ...sp, closedByCoach: true, status: '不轉（教練回報結案）', light: '紅', remaining: 0, records: recs, sync };
      const idx = byId.get(sp.id);
      if (idx === undefined) {
        merged.push(normalized);
        byId.set(sp.id, merged.length - 1);
      } else {
        const prev = merged[idx];
        const prevAt = prev.sync?.checked_at ? Date.parse(prev.sync.checked_at) : 0;
        const nextAt = normalized.sync?.checked_at ? Date.parse(normalized.sync.checked_at) : 0;
        merged[idx] = { ...prev, ...normalized, records: recs.length ? recs : prev.records, sync: nextAt > prevAt ? normalized.sync : prev.sync };
      }
    }
  }
  return merged;
}

async function verify(db, source) {
  const packages = (await db.query(`SELECT id, data, scope_branch FROM legacy_lookup.lookup_packages WHERE active AND ${OWN_IMPORT_SQL}`)).rows;
  const records = (await db.query(`SELECT r.package_id, r.position, r.data FROM legacy_lookup.lookup_records r
    JOIN legacy_lookup.lookup_packages p ON p.id = r.package_id WHERE p.active AND p.${OWN_IMPORT_SQL} ORDER BY r.package_id, r.position`)).rows;
  const checks = (await db.query(`SELECT c.* FROM legacy_lookup.lookup_checks c JOIN legacy_lookup.lookup_packages p ON p.id=c.package_id WHERE p.active AND p.${OWN_IMPORT_SQL}`)).rows;
  const byId = new Map(packages.map((row) => [row.id, row]));
  const byCheck = new Map(checks.map((row) => [row.package_id, row]));
  const byRecords = new Map();
  for (const row of records) {
    if (!byRecords.has(row.package_id)) byRecords.set(row.package_id, []);
    byRecords.get(row.package_id).push({ position: row.position, data: row.data });
  }
  const sums = {
    packages: 0, records: 0, total: 0, used: 0, remaining: 0,
    lights: {}, statuses: {}, venueCounts: {},
    closedByCoach: { packages: 0, records: 0, total: 0, used: 0, remaining: 0 },
  };
  const actualVenues = {};
  const failures = { packages: 0, records: 0, checks: 0, venues: 0, extra: 0 };
  let newerChecks = 0;
  const seen = new Set();
  const aliases = {
    '三重館': '三重商工', '商工課程': '三重商工',
    '新北館': '新北高中', '新北課程': '新北高中',
    '三民館': '三民高中', '三民課程': '三民高中',
  };
  for (const row of source) {
    if (!row || !row.id || seen.has(row.id) || !Array.isArray(row.records) || !row.sync) {
      throw new Error('匯出資料不完整或重複');
    }
    seen.add(row.id);
    const isClosed = Boolean(row.closedByCoach) || String(row.status || '').trim() === '不轉（教練回報結案）';
    const expectedRow = isClosed
      ? { ...row, closedByCoach: true, status: '不轉（教練回報結案）', light: '紅', remaining: 0 }
      : row;
    sums.packages++;
    sums.records += expectedRow.records.length;
    for (const key of ['total', 'used', 'remaining']) sums[key] += Number(expectedRow[key]) || 0;
    for (const [field, target] of [['light', 'lights'], ['status', 'statuses']]) {
      const k = String(expectedRow[field] || '未標示');
      sums[target][k] = (sums[target][k] || 0) + 1;
    }
    if (isClosed) {
      sums.closedByCoach.packages++;
      sums.closedByCoach.records += expectedRow.records.length;
      sums.closedByCoach.total += Number(expectedRow.total) || 0;
      sums.closedByCoach.used += Number(expectedRow.used) || 0;
      sums.closedByCoach.remaining += Number(expectedRow.remaining) || 0;
    }
    const venue = String(expectedRow.branch || '').trim() || aliases[String(expectedRow.oldBranch || '').trim()] || null;
    const venueLabel = venue || '僅管理員';
    sums.venueCounts[venueLabel] = (sums.venueCounts[venueLabel] || 0) + 1;
    const stored = byId.get(expectedRow.id);
    const storedLabel = stored?.scope_branch || '僅管理員';
    actualVenues[storedLabel] = (actualVenues[storedLabel] || 0) + 1;
    if (!stored || stored.scope_branch !== venue) failures.venues++;
    const { records: oldRecords, sync, ...data } = expectedRow;
    if (!isDeepStrictEqual(stored?.data, data)) failures.packages++;
    if (!isDeepStrictEqual(byRecords.get(expectedRow.id) || [], oldRecords.map((data, position) => ({ position, data })))) failures.records++;
    const got = byCheck.get(expectedRow.id);
    const at = sync.checked_at ? Date.parse(sync.checked_at) : 0;
    if (!got) failures.checks++;
    else if (got.updated_at && got.updated_at.getTime() > at) newerChecks++;
    else if (
      got.checked !== sync.checked ||
      (got.checked_at ? got.checked_at.toISOString() : null) !== (sync.checked_at ? new Date(sync.checked_at).toISOString() : null) ||
      (got.checked_by || null) !== (sync.checked_by || null) ||
      (got.checked_by_label || null) !== (sync.checked_by_label || null)
    ) {
      failures.checks++;
    }
  }
  failures.extra = packages.filter((p) => !seen.has(p.id)).length;
  const ok = Object.values(failures).every((n) => n === 0);
  const invoiceGroups = {
    method: '發票正規化後相同者一組，格式不符者逐包一組',
    sourceEstimate: invoiceEstimate(source),
    storedEstimate: invoiceEstimate(packages.map((p) => p.data)),
  };
  return {
    result: ok ? 'PASS' : 'FAIL',
    source: sums,
    actual: { packages: packages.length, records: records.length, checks: checks.length, venueCounts: actualVenues },
    invoiceGroups,
    newerChecks,
    failures,
  };
}

async function main() {
  const { file, settlementPath } = parseArgs(process.argv.slice(2));
  if (!file || !process.env.DATABASE_URL) {
    throw new Error('用法：設定 DATABASE_URL 後執行 verify.js <完整匯出 JSON 路徑> [--settlement <結案匯出 JSON>]');
  }
  const source = loadExpected(fs.readFileSync(file), settlementPath ? fs.readFileSync(settlementPath) : null);
  const { pool } = require('../models/db');
  try {
    const db = await pool.connect();
    try {
      await db.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const result = await verify(db, source);
      console.log(JSON.stringify(result, null, 2));
      if (result.result === 'FAIL') process.exitCode = 1;
    } finally {
      await db.query('ROLLBACK').finally(() => db.release());
    }
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`核對失敗（${e.code || 'INPUT_OR_DATABASE_ERROR'}），請檢查匯出檔與主資料庫設定`);
    process.exitCode = 1;
  });
}

module.exports = { loadExpected, verify };
