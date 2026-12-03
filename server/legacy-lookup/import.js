'use strict';
const fs = require('fs');
const path = require('path');
const { readExport, readSettlementExport, summarize, packageData } = require('./export');
const { scopeBranch } = require('./scope');

async function guardNotMainDatabase(db) {
  const target = await db.query("SELECT to_regclass('public.coaches') IS NOT NULL AS is_main");
  if (target.rows[0].is_main) {
    const error = new Error('目標看起來是主庫，請使用獨立資料庫');
    error.code = 'MAIN_DATABASE_TARGET';
    throw error;
  }
}

async function upsertCourse(db, c, { mergeExistingData = false } = {}) {
  const dataExpr = mergeExistingData ? 'lookup_packages.data || EXCLUDED.data' : 'EXCLUDED.data';
  // 結案補充檔沒帶館別欄位時，資料合併會保留原館別，範圍也要跟著保留
  const scopeExpr = mergeExistingData
    ? 'COALESCE(EXCLUDED.scope_branch, lookup_packages.scope_branch)'
    : 'EXCLUDED.scope_branch';
  await db.query(
    `INSERT INTO lookup_packages(id, data, scope_branch, active) VALUES ($1, $2::jsonb, $3, true)
      ON CONFLICT(id) DO UPDATE SET data = ${dataExpr}, scope_branch = ${scopeExpr}, active = true`,
    [c.id, JSON.stringify(packageData(c)), scopeBranch(c)]
  );
  if (!mergeExistingData || c.records.length > 0) {
    await db.query('DELETE FROM lookup_records WHERE package_id = $1', [c.id]);
    for (let i = 0; i < c.records.length; i++) {
      await db.query(
        'INSERT INTO lookup_records(package_id, position, data) VALUES ($1, $2, $3::jsonb)',
        [c.id, i, JSON.stringify(c.records[i])]
      );
    }
  }
  const v = c.sync;
  await db.query(
    `INSERT INTO lookup_checks(package_id, checked, checked_at, checked_by, checked_by_label, updated_at)
      VALUES ($1, $2, $3, $4, $5, $3)
      ON CONFLICT(package_id) DO UPDATE SET checked = EXCLUDED.checked, checked_at = EXCLUDED.checked_at,
        checked_by = EXCLUDED.checked_by, checked_by_label = EXCLUDED.checked_by_label, updated_at = EXCLUDED.updated_at
      WHERE lookup_checks.updated_at IS NULL OR EXCLUDED.updated_at > lookup_checks.updated_at`,
    [c.id, v.checked, v.checked_at || null, v.checked_by || null, v.checked_by_label || null]
  );
}

async function apply(db, snapshot) {
  await guardNotMainDatabase(db);
  await db.query('BEGIN');
  try {
    await db.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
    await db.query('UPDATE lookup_packages SET active = false WHERE active');
    for (const c of snapshot.courses) {
      await upsertCourse(db, c);
    }
    const totals = summarize(snapshot.courses);
    await db.query(
      `INSERT INTO lookup_imports(digest, package_count, record_count, metadata) VALUES($1, $2, $3, $4::jsonb)
        ON CONFLICT(digest) DO UPDATE SET metadata = COALESCE(EXCLUDED.metadata, lookup_imports.metadata), imported_at = now()`,
      [snapshot.digest, totals.packages, totals.records, snapshot.metadata ? JSON.stringify(snapshot.metadata) : null]
    );
    await db.query('COMMIT');
    return totals;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

async function applySettlement(db, settlementSnapshot) {
  await guardNotMainDatabase(db);
  await db.query('BEGIN');
  try {
    await db.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
    for (const c of settlementSnapshot.courses) {
      await upsertCourse(db, c, { mergeExistingData: true });
    }
    const totals = summarize(settlementSnapshot.courses);
    await db.query('COMMIT');
    return totals;
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

function parseCliArgs(argv) {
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
  return { mode: positional[0], file: positional[1], settlementPath };
}

async function main() {
  const { mode, file, settlementPath } = parseCliArgs(process.argv.slice(2));
  if (!['plan', 'apply', 'apply-settlement'].includes(mode) || !file) {
    throw new Error('用法：node server/legacy-lookup/import.js plan|apply <完整匯出 JSON 路徑> [--settlement <結案匯出 JSON>] 或 apply-settlement <結案匯出 JSON>');
  }
  const snapshot = mode === 'apply-settlement'
    ? readSettlementExport(file)
    : readExport(file, { settlementPath });
  if (mode === 'plan') {
    const url = process.env.LEGACY_LOOKUP_DATABASE_URL ? new URL(process.env.LEGACY_LOOKUP_DATABASE_URL) : null;
    const target = url ? { host: url.host, database: decodeURIComponent(url.pathname.slice(1)) } : null;
    console.log(JSON.stringify({
      mode,
      target,
      source: summarize(snapshot.courses),
      settlementMerge: snapshot.settlementMerge,
      hasMetadata: Boolean(snapshot.metadata),
      sha256: snapshot.digest,
    }, null, 2));
    return;
  }
  if (!process.env.LEGACY_LOOKUP_DATABASE_URL) throw new Error('舊系統資料庫尚未設定');
  const { Client } = require('pg');
  const { verifiedConnectionString } = require('../models/db');
  const db = new Client({ connectionString: verifiedConnectionString(process.env.LEGACY_LOOKUP_DATABASE_URL) });
  await db.connect();
  try {
    const imported = mode === 'apply-settlement'
      ? await applySettlement(db, snapshot)
      : await apply(db, snapshot);
    console.log(JSON.stringify({ mode, imported, settlementMerge: snapshot.settlementMerge || null, sha256: snapshot.digest }, null, 2));
  } finally {
    await db.end();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(e.code === 'MAIN_DATABASE_TARGET' ? e.message : `匯入失敗（${e.code || 'INPUT_OR_DATABASE_ERROR'}），請檢查檔案與獨立資料庫設定`);
    process.exitCode = 1;
  });
}

module.exports = { apply, applySettlement };
