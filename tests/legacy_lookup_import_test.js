const { spawnSync } = require('node:child_process');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const root = path.join(__dirname, '..');

test('plan 顯示目標主機與庫名，但不洩漏帳號密碼', () => {
  const result = spawnSync(process.execPath, ['server/legacy-lookup/import.js', 'plan', 'tests/legacy_lookup_synthetic.json'], {
    cwd: root,
    env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, LEGACY_LOOKUP_DATABASE_URL: 'postgresql://sample-user:sample-secret@db.example.test:5432/legacy_lookup?sslmode=require' },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0);
  const plan = JSON.parse(result.stdout);
  assert.equal(plan.target.host, 'db.example.test:5432');
  assert.equal(plan.target.database, 'legacy_lookup');
  assert.doesNotMatch(result.stdout + result.stderr, /sample-user|sample-secret/);
});

test('目標庫存在主系統核心表時，apply 在寫入前拒絕', async () => {
  const { apply } = require('../server/legacy-lookup/import');
  const queries = [];
  const db = { query: async (sql) => { queries.push(sql); return { rows: [{ is_main: true }] }; } };
  await assert.rejects(apply(db, { courses: [] }), /目標看起來是主庫/);
  assert.equal(queries.length, 1);
  assert.match(queries[0], /^SELECT\b/i);
});

test('獨立庫連線採用主庫相同的 SSL 驗證設定', async () => {
  process.env.LEGACY_LOOKUP_DATABASE_URL = 'postgresql://fake:fake@db.example.test/legacy_lookup?sslmode=require';
  const pool = require('../server/legacy-lookup/db').legacyPool();
  assert.equal(new URL(pool.options.connectionString).searchParams.get('sslmode'), 'verify-full');
  await pool.end();
  delete process.env.LEGACY_LOOKUP_DATABASE_URL;
});
