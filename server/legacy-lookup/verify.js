'use strict';
// 不使用匯入程式的解析、計數或比對程式；直接重讀來源並與資料庫逐筆核對。
const fs = require('fs');
const { isDeepStrictEqual } = require('util');
function invoiceEstimate(rows) {
  const groups = new Map(); let unformatted = 0;
  for (const row of rows) {
    const invoice = String(row.raw?.['發票號碼'] || '').normalize('NFKC').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (!/^[A-Z]{2}[0-9]{8}$/.test(invoice)) { unformatted++; continue; }
    groups.set(invoice, (groups.get(invoice) || 0) + 1);
  }
  return { groups: groups.size + unformatted, formatted: groups.size, shared: [...groups.values()].filter((n) => n > 1).length };
}
async function main() {
  const file = process.argv[2];
  if (!file || !process.env.LEGACY_LOOKUP_DATABASE_URL) throw new Error('用法：設定 LEGACY_LOOKUP_DATABASE_URL 後執行 verify.js <完整匯出 JSON 路徑>');
  let root;
  try { root = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch { throw new Error('無法讀取有效的匯出 JSON'); }
  const source = Array.isArray(root) ? root : root.courses;
  if (!Array.isArray(source)) throw new Error('匯出缺少 courses');
  const { Client } = require('pg');
  const { verifiedConnectionString } = require('../models/db');
  const db = new Client({ connectionString: verifiedConnectionString(process.env.LEGACY_LOOKUP_DATABASE_URL) });
  await db.connect();
  try {
    const packages = (await db.query('SELECT id, data, scope_branch FROM lookup_packages WHERE active')).rows;
    const records = (await db.query(`SELECT r.package_id, r.position, r.data FROM lookup_records r
      JOIN lookup_packages p ON p.id = r.package_id WHERE p.active ORDER BY r.package_id, r.position`)).rows;
    const checks = (await db.query(`SELECT c.* FROM lookup_checks c JOIN lookup_packages p ON p.id=c.package_id WHERE p.active`)).rows;
    const byId = new Map(packages.map((row) => [row.id, row]));
    const byCheck = new Map(checks.map((row) => [row.package_id, row]));
    const byRecords = new Map();
    for (const row of records) { if (!byRecords.has(row.package_id)) byRecords.set(row.package_id, []); byRecords.get(row.package_id).push(row.data); }
    const sums = { packages: 0, records: 0, total: 0, used: 0, remaining: 0, lights: {}, statuses: {}, venueCounts: {} };
    const actualVenues = {};
    const failures = { packages: 0, records: 0, checks: 0, venues: 0, extra: 0 };
    let newerChecks = 0;
    const seen = new Set();
    for (const row of source) {
      if (!row || !row.id || seen.has(row.id) || !Array.isArray(row.records) || !row.sync) throw new Error('匯出資料不完整或重複');
      seen.add(row.id);
      sums.packages++; sums.records += row.records.length;
      for (const key of ['total','used','remaining']) sums[key] += Number(row[key]) || 0;
      for (const [field, target] of [['light','lights'],['status','statuses']]) { const k=String(row[field] || '未標示'); sums[target][k]=(sums[target][k] || 0)+1; }
      const aliases = { '三重館': '三重商工', '商工課程': '三重商工', '新北館': '新北高中', '新北課程': '新北高中', '三民館': '三民高中', '三民課程': '三民高中' };
      const venue = String(row.branch || '').trim() || aliases[String(row.oldBranch || '').trim()] || null;
      const venueLabel = venue || '僅管理員'; sums.venueCounts[venueLabel] = (sums.venueCounts[venueLabel] || 0) + 1;
      const stored = byId.get(row.id); const storedLabel = stored?.scope_branch || '僅管理員'; actualVenues[storedLabel] = (actualVenues[storedLabel] || 0) + 1;
      if (!stored || stored.scope_branch !== venue) failures.venues++;
      const { records: oldRecords, sync, ...data } = row;
      if (!isDeepStrictEqual(stored?.data, data)) failures.packages++;
      if (!isDeepStrictEqual(byRecords.get(row.id) || [], oldRecords)) failures.records++;
      const got = byCheck.get(row.id);
      const at = sync.checked_at ? Date.parse(sync.checked_at) : 0;
      if (!got) failures.checks++;
      else if (got.updated_at && got.updated_at.getTime() > at) newerChecks++;
      else if (got.checked !== sync.checked || (got.checked_at ? got.checked_at.toISOString() : null) !== (sync.checked_at ? new Date(sync.checked_at).toISOString() : null) || (got.checked_by || null) !== (sync.checked_by || null) || (got.checked_by_label || null) !== (sync.checked_by_label || null)) failures.checks++;
    }
    failures.extra = packages.filter((p) => !seen.has(p.id)).length;
    const ok = Object.values(failures).every((n) => n === 0);
    const invoiceGroups = { method: '發票正規化後相同者一組，格式不符者逐包一組；舊站分組算法尚未確認', sourceEstimate: invoiceEstimate(source), storedEstimate: invoiceEstimate(packages.map((p) => p.data)), websiteSummary: root.summary?.invoices || null };
    console.log(JSON.stringify({ result: ok ? 'PASS' : 'FAIL', source: sums, actual: { packages: packages.length, records: records.length, checks: checks.length, venueCounts: actualVenues }, invoiceGroups, newerChecks, failures }, null, 2));
    if (!ok) process.exitCode = 1;
  } finally { await db.end(); }
}
main().catch((e) => { console.error(`核對失敗（${e.code || 'INPUT_OR_DATABASE_ERROR'}），請檢查檔案與獨立資料庫設定`); process.exitCode = 1; });
