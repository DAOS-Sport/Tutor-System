'use strict';
// 註冊頁「舊學員編號」：走正式路由 POST /api/auth/legacy-student-code，對真的 PostgreSQL（拋棄式測試庫）。
// 資料全部虛構，結束時刪掉本測試建立的列。
const assert = require('node:assert/strict');
const path = require('node:path');

const url = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const target = new URL(url);
assert.ok(['localhost', '127.0.0.1'].includes(target.hostname) && /test|audit/.test(target.pathname),
  'disposable loopback test DB required');
process.env.DATABASE_URL = url;
process.env.LINE_LOGIN_CHANNEL_ID = 'legacy-code-test';

const SERVER = path.join(__dirname, '..', 'server');
const express = require(path.join(SERVER, 'node_modules/express'));
const axios = require(path.join(SERVER, 'node_modules/axios'));
const { pool } = require(path.join(SERVER, 'models/db'));

let failures = 0;
async function check(label, fn) {
  try { await fn(); console.log('  ok   ' + label); }
  catch (e) { failures += 1; console.error('  FAIL ' + label + '\n       ' + e.message); }
}

// [seq, 編號, 場館, 手機, 學員, 剩餘堂數]
const PKGS = [
  ['990301', 'ZT001', 'E', '0900123678', ['甲生', '乙生'], 4],
  ['990302', 'ZT001', 'E', '0900123678', ['乙生', ' 丙生 '], 2],
  ['990303', 'ZT001', 'E', '0900123678', ['丁生'], 0],
  ['990304', 'ZT002', 'A', '0900123002', ['戊生'], 5],
  ['990305', 'ZT003', 'E', '0900123003', ['己生'], 5],
  ['990306', 'ZT004', 'E', '0900123004', ['庚生'], 5],
  ['990307', 'ZT004', 'E', '0900123005', ['庚生'], 5],
  ['990308', 'ZT005', 'E', '09001', ['辛生'], 5],
];
const seqs = PKGS.map((p) => p[0]);
const ORDER = `LSC${Date.now().toString(36)}`.toUpperCase();
const UID = `U${'0'.repeat(20)}${Date.now().toString(16).padStart(12, '0')}`;
const UIDS = [UID, UID.replace(/^U0/, 'U1')];
let currentUid = UID;

async function cleanup() {
  await pool.query('DELETE FROM yz_legacy_links WHERE seq = ANY($1)', [seqs]);
  await pool.query('DELETE FROM admin_enrollments WHERE id = $1', [ORDER]);
  await pool.query('DELETE FROM yz_legacy_package_meta WHERE seq = ANY($1)', [seqs]);
  await pool.query('DELETE FROM yz_legacy_packages WHERE seq = ANY($1)', [seqs]);
}

(async () => {
  const originalPost = axios.post;
  let server;
  try {
    await cleanup();
    for (const [seq, code, venue, phone, names, remaining] of PKGS) {
      await pool.query(
        `INSERT INTO yz_legacy_packages (seq, invoice, coach, student_names, member_code, course_name, course_type,
           total_sessions, remaining_sessions, used_sessions, uses, purchase_date, snapshot_at)
         VALUES ($1, NULL, '測試教練', $2::text[], $3, '家教1VS1', 1, 6, $4::int, 6 - $4::int, '[]'::jsonb, '2025-08-21', NOW())`,
        [seq, names, code, remaining]);
      await pool.query(
        `INSERT INTO yz_legacy_package_meta (seq, phone, venue_id, light, expired_sessions) VALUES ($1, $2, $3, '綠', 0)`,
        [seq, phone, venue]);
    }
    await pool.query(
      `INSERT INTO admin_enrollments (id, parent_name, parent_phone, students, coach, venue_id, course_type,
         original_price, final_price, status, submitted_at, total_sessions, used_sessions, period_count, period_number,
         payment_method, order_kind)
       VALUES ($1, '測試家長', '0900123003', ARRAY['己生'], '測試教練', 'E', 1, 0, 0, 'confirmed', NOW(), 5, 0, 1, 1, '舊系統轉移', 'standard')`,
      [ORDER]);
    await pool.query(`INSERT INTO yz_legacy_links (seq, enrollment_id, linked_by) VALUES ('990305', $1, '測試櫃台')`, [ORDER]);

    axios.post = async (_url, body) => {
      if (String(body).includes('bad-token')) {
        throw Object.assign(new Error('invalid'), { response: { status: 400, data: { error: 'invalid_request' } } });
      }
      return { status: 200, data: { sub: currentUid, aud: 'legacy-code-test' } };
    };
    const app = express();
    app.use(express.json());
    app.use('/api/auth', require(path.join(SERVER, 'routes/auth')));
    server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const post = async (body) => {
      const r = await fetch(`http://127.0.0.1:${server.address().port}/api/auth/legacy-student-code`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      return { status: r.status, body: await r.json() };
    };
    const ask = (code, venue = 'E') => post({ id_token: 'test-token', venue_id: venue, code });

    await check('查得到：多包合併、姓名不重複、沒剩餘的不算、不回手機資訊', async () => {
      assert.deepEqual(await ask(' ｚｔ００１ '),
        { status: 200, body: { student_names: ['甲生', '乙生', '丙生'] } });
    });
    await check('查無、別館、已轉入：一律同一個 404', async () => {
      for (const [code, venue] of [['ZT999'], ['ZT002'], ['ZT002', 'A'], ['ZT003'], ['']]) {
        const r = await ask(code, venue);
        assert.deepEqual([r.status, r.body.code], [404, 'LEGACY_CODE_NOT_FOUND'], `${code}/${venue}`);
      }
    });
    await check('不比對手機：填別支電話、一個編號登記兩支手機、登記的手機格式不對，都查得到姓名', async () => {
      [, currentUid] = UIDS;
      assert.deepEqual((await post({ id_token: 'test-token', venue_id: 'E', code: 'ZT001', phone: '0900999999' })).body.student_names, ['甲生', '乙生', '丙生']);
      assert.deepEqual((await ask('ZT004')).body, { student_names: ['庚生'] });
      assert.deepEqual((await ask('ZT005')).body, { student_names: ['辛生'] });
      [currentUid] = UIDS;
    });
    await check('沒有 LINE 驗證、驗證失敗都查不到', async () => {
      assert.equal((await post({ venue_id: 'E', code: 'ZT001' })).status, 400);
      const bad = await post({ id_token: 'bad-token', venue_id: 'E', code: 'ZT001' });
      assert.equal(bad.status, 401);
      assert.equal(bad.body.student_names, undefined);
    });
    await check('同一個 LINE 帳號最多查 10 次，別人不受影響', async () => {
      const seen = [];
      for (let i = 0; i < 6; i += 1) seen.push((await ask('ZT001')).status); // 前面已經用掉 6 次
      assert.deepEqual(seen, [200, 200, 200, 200, 429, 429]);
      [, currentUid] = UIDS;
      assert.equal((await ask('ZT001')).status, 200);
    });
  } finally {
    axios.post = originalPost;
    if (server) await new Promise((r) => server.close(r));
    await cleanup();
    await pool.query('DELETE FROM parent_line_profiles WHERE line_uid = ANY($1)', [UIDS]);
    await pool.end();
  }
  if (failures) process.exitCode = 1;
  else console.log('PASS legacy_student_code_db_test');
})().catch((e) => { console.error(e); process.exit(1); });
