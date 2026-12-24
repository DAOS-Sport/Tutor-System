'use strict';
// 後台「匯入舊資料」整份取代時，竹科另外匯入的包要照常留著（拋棄式測試庫，資料虛構，最後整個還原）。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const url = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const target = new URL(url);
assert.ok(['localhost', '127.0.0.1'].includes(target.hostname) && /test|audit/.test(target.pathname),
  'disposable loopback test DB required');
process.env.DATABASE_URL = url;

const SERVER = path.join(__dirname, '..', 'server');
const { pool } = require(path.join(SERVER, 'models/db'));
const { readExport } = require(path.join(SERVER, 'legacy-lookup/export'));
const { applyAndVerify } = require(path.join(SERVER, 'legacy-lookup/import'));
const { loadExpected } = require(path.join(SERVER, 'legacy-lookup/verify'));

const FILE = path.join(__dirname, 'legacy_lookup_synthetic.json');
const OLD = ['hsinchu-990201', 'course-gone-990202'];

(async () => {
  const db = await pool.connect();
  const ids = JSON.parse(fs.readFileSync(FILE, 'utf8')).courses.map((c) => c.id);
  const cleanup = async () => {
    for (const table of ['lookup_records', 'lookup_checks']) await db.query(`DELETE FROM legacy_lookup.${table} WHERE package_id = ANY($1)`, [[...ids, ...OLD]]);
    await db.query('DELETE FROM legacy_lookup.lookup_packages WHERE id = ANY($1)', [[...ids, ...OLD]]);
  };
  try {
    await db.query(fs.readFileSync(path.join(SERVER, 'legacy-lookup/schema.sql'), 'utf8'));
    await cleanup();
    for (const id of OLD) {
      await db.query('INSERT INTO legacy_lookup.lookup_packages (id, data) VALUES ($1, $2::jsonb)', [id, JSON.stringify({ id })]);
      await db.query('INSERT INTO legacy_lookup.lookup_checks (package_id) VALUES ($1)', [id]);
      await db.query(`INSERT INTO legacy_lookup.lookup_records (package_id, position, data) VALUES ($1, 0, '{}'::jsonb)`, [id]);
    }
    const { verification } = await applyAndVerify(db, readExport(FILE), loadExpected(fs.readFileSync(FILE)));
    assert.equal(verification.result, 'PASS', JSON.stringify(verification));
    const { rows } = await db.query('SELECT id, active FROM legacy_lookup.lookup_packages WHERE id = ANY($1)', [OLD]);
    assert.deepEqual(Object.fromEntries(rows.map((r) => [r.id, r.active])), { [OLD[0]]: true, [OLD[1]]: false },
      '竹科的包留著；不在新檔案裡的三蘆舊包照舊停用');
    console.log('PASS legacy_lookup_own_import_db_test');
  } finally {
    await cleanup();
    db.release();
    await pool.end();
  }
})().catch((e) => { console.error(e); process.exit(1); });
