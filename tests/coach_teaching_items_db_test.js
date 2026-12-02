'use strict';
// Ragic H01 教學項目 → coaches.teaching_items → GET /api/coaches，在真的 Postgres 上走一遍。
// 只在拋棄式資料庫上跑：連線必須是本機、庫名 daos_test／daos_audit 開頭，跑完整個 DROP。
// 員工資料全是假的；不連 Ragic，H01 原始資料直接寫進 ragic_h01_shadow。
const assert = require('assert');
const { spawnSync } = require('child_process');
const path = require('path');
const { Client } = require('../server/node_modules/pg');

const child = `(async () => {
  const assert = require('assert');
  const { once } = require('events');
  await require('./server/bootstrap/admin').bootstrap();
  await require('./server/bootstrap/coreSchema').bootstrap();
  const { pool } = require('./server/models/db');
  await pool.query(require('./server/services/teachingItems').SCHEMA_SQL);
  const { reconcileH01FromShadowImpl } = require('./server/services/ragicAdmin').__test__;

  const staff = (id, name, extra = {}) => ({
    員工編號: id, 姓名: name, 手機: '0900000' + id.slice(1), 應徵職務: ['教練'], 在職狀態: '在職',
    _ragicId: id.slice(1), ...extra,
  });
  const setShadow = async (rows) => {
    await pool.query('DELETE FROM ragic_h01_shadow');
    for (const row of rows) {
      await pool.query('INSERT INTO ragic_h01_shadow (ragic_record_id, ragic_data_no, raw_data) VALUES ($1, $2, $3)',
        ['node:' + row._ragicId, row._ragicId, row]);
    }
  };
  const items = async () => Object.fromEntries((await pool.query(
    "SELECT ragic_employee_id, teaching_items FROM coaches WHERE ragic_employee_id LIKE 'T9%'"
  )).rows.map((r) => [r.ragic_employee_id, r.teaching_items]));

  const first = [
    staff('T901', '假教練甲', { 教學項目: ['游泳', '籃球'] }),
    staff('T902', '假教練乙', { 教學項目: '羽球|網球' }),
    staff('T903', '假教練丙', { 1006384: ['伸展瑜伽'] }),
    staff('T904', '假教練丁'),
    staff('T905', '假教練戊', { 在職狀態: '離職', 教學項目: ['游泳'] }),
  ];
  await setShadow(first);
  let r = await reconcileH01FromShadowImpl();
  assert.ifError(r.error);
  assert.equal(r.teaching_items_updated, 3, JSON.stringify(r));
  let now = await items();
  assert.deepEqual(now.T901, ['游泳', '籃球'], '陣列照順序寫入，而且是這輪才新建的教練');
  assert.deepEqual(now.T902, ['羽球', '網球'], '舊路徑的 | 字串');
  assert.deepEqual(now.T903, ['伸展瑜伽'], 'Field ID 鍵');
  assert.deepEqual(now.T904, [], 'Ragic 沒給這個欄位：維持預設空陣列');
  assert.ok(!now.T905 || now.T905.length === 0, '離職的不寫');

  r = await reconcileH01FromShadowImpl();
  assert.equal(r.teaching_items_updated, 0, '資料沒變，第二輪不改寫任何一列');

  await setShadow([
    staff('T901', '假教練甲', { 教學項目: '' }),
    staff('T902', '假教練乙'),
    staff('T903', '假教練丙', { 1006384: ['伸展瑜伽'] }),
    staff('T904', '假教練丁', { 教學項目: ['網球'] }),
    first[4],
  ]);
  r = await reconcileH01FromShadowImpl();
  assert.equal(r.teaching_items_updated, 2, JSON.stringify(r));
  now = await items();
  assert.deepEqual(now.T901, [], 'Ragic 清空就清空');
  assert.deepEqual(now.T902, ['羽球', '網球'], '欄位不在資料裡＝不知道，不清掉既有值');
  assert.deepEqual(now.T904, ['網球']);

  const app = require('express')();
  app.use('/api/coaches', require('./server/routes/coaches'));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const token = require('jsonwebtoken').sign(
      { type: 'parent', parentId: '00000000-0000-4000-8000-000000000001', lineUid: 'Utest-parent' },
      process.env.JWT_SECRET, { expiresIn: '5m' });
    const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/coaches',
      { headers: { authorization: 'Bearer ' + token } });
    assert.equal(res.status, 200);
    const byName = Object.fromEntries((await res.json()).map((c) => [c.name, c]));
    assert.deepEqual(byName['假教練乙'].teaching_items, ['羽球', '網球']);
    assert.deepEqual(byName['假教練丁'].teaching_items, ['網球']);
    assert.deepEqual(byName['假教練甲'].teaching_items, []);
    assert.ok(!('ragic_employee_id' in byName['假教練乙']), '白名單外的欄位仍不外露');
  } finally {
    server.close();
  }
  await pool.end();
})().catch((e) => { console.error(e); process.exit(1); });`;

(async () => {
  const url = new URL(process.env.TEST_DATABASE_URL || '');
  assert.ok(['localhost', '127.0.0.1', '[::1]'].includes(url.hostname), 'TEST_DATABASE_URL 必須是本機');
  assert.match(url.pathname, /^\/daos_(audit|test)/);
  const name = 'daos_test_teaching_items_' + process.pid;
  const admin = new Client({ connectionString: url.toString() });
  await admin.connect();
  let created = false;
  try {
    await admin.query(`CREATE DATABASE "${name}"`);
    created = true;
    url.pathname = '/' + name;
    const run = spawnSync(process.execPath, ['-e', child], {
      cwd: path.join(__dirname, '..'), encoding: 'utf8', timeout: 120000,
      env: { PATH: process.env.PATH, NODE_PATH: path.join(__dirname, '../server/node_modules'),
        NODE_ENV: 'test', DATABASE_URL: url.toString(), JWT_SECRET: 'coach-teaching-items-test-secret',
        HOME: process.env.HOME },
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    console.log('coach_teaching_items_db_test: PASS（同步寫入、冪等、清空與缺欄位、離職略過、GET /api/coaches 回傳）');
  } finally {
    if (created) await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    await admin.end();
  }
})().catch((e) => { console.error(e); process.exitCode = 1; });
