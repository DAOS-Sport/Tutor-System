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

test('教練回報結案課程正規化：標紅、剩餘強制 0、保留原始逐堂紀錄並支援結案檔合併', () => {
  const { normalizeCourse, mergeSettlementCourses, summarize } = require('../server/legacy-lookup/export');
  const rawClosed = {
    id: 'course-closed-1',
    oldId: '9001',
    student: '測試學員戊',
    phone: '0900000009',
    coach: '測試教練',
    branch: '三民高中',
    total: 6,
    used: 4,
    remaining: 2,
    light: '黃',
    status: '不轉（教練回報結案）',
    reason: '已上完・測試教練 10/28 回報',
    raw: { '舊系統單據序號': '9001', '剩餘堂數': '2' },
    records: [
      { lesson: 1, status: '已用', coach: '測試教練', substitute: false },
      { lesson: 2, status: '已用', coach: '代課教練', substitute: true },
      { lesson: 3, status: '剩餘', coach: '測試教練', substitute: false },
    ],
    sync: { checked: false, checked_at: null, checked_by: null, checked_by_label: null },
  };
  const normalized = normalizeCourse(rawClosed);
  assert.equal(normalized.closedByCoach, true);
  assert.equal(normalized.light, '紅');
  assert.equal(normalized.remaining, 0);
  assert.equal(normalized.used, 4);
  assert.equal(normalized.records.length, 3);

  const merged = mergeSettlementCourses([normalized], [{ ...normalized, reason: '已退費・測試教練 10/28 回報' }]);
  assert.equal(merged.courses.length, 1);
  assert.equal(merged.updated, 1);
  assert.equal(merged.added, 0);

  const stats = summarize(merged.courses);
  assert.equal(stats.closedByCoach.packages, 1);
  assert.equal(stats.closedByCoach.remaining, 0);
  assert.equal(stats.closedByCoach.recordUsed, 2);
  assert.equal(stats.closedByCoach.recordRemaining, 1);
  assert.equal(stats.closedByCoach.recordSubstitute, 1);
});
