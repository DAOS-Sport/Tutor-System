'use strict';
const fs = require('fs');
const path = require('path');
const { readExport, readSettlementExport, summarize, packageData } = require('./export');
const { OWN_IMPORT_SQL, scopeBranch } = require('./scope');
const { verify } = require('./verify');

async function upsertCourses(db, courses, mergeExistingData) {
  const dataExpr = mergeExistingData ? 'stored.data || EXCLUDED.data' : 'EXCLUDED.data';
  // 結案補充檔沒帶館別欄位時，保留既有資料的館別及權限範圍。
  const scopeExpr = mergeExistingData
    ? 'COALESCE(EXCLUDED.scope_branch, stored.scope_branch)'
    : 'EXCLUDED.scope_branch';
  const packages = courses.map((course) => ({
    id: course.id,
    data: packageData(course),
    scope_branch: scopeBranch(course),
  }));
  await db.query(
    `INSERT INTO legacy_lookup.lookup_packages AS stored(id, data, scope_branch, active)
      SELECT id, data, scope_branch, true FROM jsonb_to_recordset($1::jsonb) AS p(id text, data jsonb, scope_branch text)
      ON CONFLICT(id) DO UPDATE SET data = ${dataExpr}, scope_branch = ${scopeExpr}, active = true`,
    [JSON.stringify(packages)]
  );

  const replaced = courses.filter((course) => !mergeExistingData || course.records.length > 0);
  const records = replaced.flatMap((course) => course.records.map((data, position) => ({
    package_id: course.id, position, data,
  })));
  await db.query('DELETE FROM legacy_lookup.lookup_records WHERE package_id = ANY($1::text[])', [replaced.map((course) => course.id)]);
  await db.query(
    `INSERT INTO legacy_lookup.lookup_records(package_id, position, data)
      SELECT package_id, position, COALESCE(data, 'null'::jsonb) FROM jsonb_to_recordset($1::jsonb) AS r(package_id text, position integer, data jsonb)`,
    [JSON.stringify(records)]
  );

  const checks = courses.map(({ id, sync }) => ({
    package_id: id,
    checked: sync.checked,
    checked_at: sync.checked_at || null,
    checked_by: sync.checked_by || null,
    checked_by_label: sync.checked_by_label || null,
  }));
  await db.query(
    `INSERT INTO legacy_lookup.lookup_checks AS stored(package_id, checked, checked_at, checked_by, checked_by_label, updated_at)
      SELECT package_id, checked, checked_at, checked_by, checked_by_label, checked_at
      FROM jsonb_to_recordset($1::jsonb) AS c(package_id text, checked boolean, checked_at timestamptz, checked_by text, checked_by_label text)
      ON CONFLICT(package_id) DO UPDATE SET checked = EXCLUDED.checked, checked_at = EXCLUDED.checked_at,
        checked_by = EXCLUDED.checked_by, checked_by_label = EXCLUDED.checked_by_label, updated_at = EXCLUDED.updated_at
      WHERE stored.updated_at IS NULL OR EXCLUDED.updated_at > stored.updated_at`,
    [JSON.stringify(checks)]
  );
}

async function runImport(db, snapshot, { settlementOnly = false, expected = null } = {}) {
  await db.query('BEGIN');
  try {
    // 首次建表及各次完整替換序列化，核對也使用同一筆交易。
    await db.query("SELECT pg_advisory_xact_lock(hashtext('legacy_lookup'), 0)");
    await db.query(fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8'));
    if (!settlementOnly) {
      await db.query(`UPDATE legacy_lookup.lookup_packages SET active = false WHERE active AND ${OWN_IMPORT_SQL}`);
    }
    await upsertCourses(db, snapshot.courses, settlementOnly);
    const totals = summarize(snapshot.courses);
    if (!settlementOnly) {
      await db.query(
        `INSERT INTO legacy_lookup.lookup_imports AS stored(digest, package_count, record_count, metadata) VALUES($1, $2, $3, $4::jsonb)
          ON CONFLICT(digest) DO UPDATE SET metadata = COALESCE(EXCLUDED.metadata, stored.metadata), imported_at = now()`,
        [snapshot.digest, totals.packages, totals.records, snapshot.metadata ? JSON.stringify(snapshot.metadata) : null]
      );
    }
    const verification = expected ? await verify(db, expected) : null;
    await db.query(verification?.result === 'FAIL' ? 'ROLLBACK' : 'COMMIT');
    return { totals, verification };
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
}

async function apply(db, snapshot) {
  return (await runImport(db, snapshot)).totals;
}

async function applySettlement(db, snapshot) {
  return (await runImport(db, snapshot, { settlementOnly: true })).totals;
}

function applyAndVerify(db, snapshot, expected) {
  return runImport(db, snapshot, { expected });
}

function describePlan(snapshot) {
  return {
    source: summarize(snapshot.courses),
    settlementMerge: snapshot.settlementMerge,
    hasMetadata: Boolean(snapshot.metadata),
    sha256: snapshot.digest,
  };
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
    console.log(JSON.stringify({ mode, ...describePlan(snapshot) }, null, 2));
    return;
  }
  if (!process.env.DATABASE_URL) throw new Error('主資料庫尚未設定');
  const { pool } = require('../models/db');
  try {
    const db = await pool.connect();
    try {
      const imported = mode === 'apply-settlement'
        ? await applySettlement(db, snapshot)
        : await apply(db, snapshot);
      console.log(JSON.stringify({ mode, imported, settlementMerge: snapshot.settlementMerge || null, sha256: snapshot.digest }, null, 2));
    } finally {
      db.release();
    }
  } finally {
    await pool.end();
  }
}

if (require.main === module) {
  main().catch((e) => {
    console.error(`匯入失敗（${e.code || 'INPUT_OR_DATABASE_ERROR'}），請檢查匯出檔與主資料庫設定`);
    process.exitCode = 1;
  });
}

module.exports = { apply, applySettlement, applyAndVerify, describePlan };
