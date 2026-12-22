'use strict';
/**
 * 舊課程包匯入 API（/api/integrations/legacy-packages）對真的 PostgreSQL（拋棄式測試庫）、真的 HTTP。
 * 資料全部虛構（公開 repo），結束時刪掉本測試建立的列。
 */
const assert = require('node:assert/strict');
const path = require('node:path');

const url = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const target = new URL(url);
assert.ok(['localhost', '127.0.0.1'].includes(target.hostname) && /test|audit/.test(target.pathname),
  'disposable loopback test DB required');
process.env.DATABASE_URL = url;

const KEY = { write: 'w'.repeat(40), read: 'r'.repeat(40), other: 'o'.repeat(40), all: 'a'.repeat(40), mcp: 'm'.repeat(40) };
process.env.INTEGRATION_KEYS = JSON.stringify({
  [KEY.write]: { label: '測試寫入', venue_ids: ['E'], legacy_import: true },
  // 流量上限以標籤計，MCP 另用一個標籤才不會被前面的檢查用完。
  [KEY.mcp]: { label: '測試 MCP', venue_ids: ['E'], legacy_import: true },
  [KEY.read]: { label: '測試唯讀', venue_ids: ['E'] },
  [KEY.other]: { label: '測試別館', venue_ids: ['L'], legacy_import: true },
  [KEY.all]: { label: '測試不限館', legacy_import: true },
});
delete process.env.YZ_AUTO_TRANSFER;

const SERVER = path.join(__dirname, '..', 'server');
const express = require(path.join(SERVER, 'node_modules/express'));
const { pool } = require(path.join(SERVER, 'models/db'));
const SDK = path.join(SERVER, 'node_modules/@modelcontextprotocol/sdk/dist/cjs/client');
const { Client } = require(path.join(SDK, 'index.js'));
const { StreamableHTTPClientTransport } = require(path.join(SDK, 'streamableHttp.js'));

let failures = 0;
async function check(label, fn) {
  try { await fn(); console.log('  ok   ' + label); }
  catch (e) { failures += 1; console.error('  FAIL ' + label + '\n       ' + e.message); }
}

const T = `lpk${Date.now().toString(36)}`;
const COACH = `測試匯入教練${T}`;
const PHONE = { bound: '0900124001', unbound: '0900124002', other: '0900124003' };
const NO = { ok: 77001, wait: 77002, extra: 77003, sibling: 77004, mcp: 77005 };
const seqOf = (no) => `8${String(no).padStart(9, '0')}`;
const OTHER_SEQ = '9903001';
const parentIds = [];
let coachId;
const createdVenues = [];
let base;

async function call(method, route, key, body) {
  const r = await fetch(`${base}/api/integrations/legacy-packages${route}`, {
    method,
    headers: { ...(key ? { authorization: `Bearer ${key}` } : {}), 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, body: await r.json() };
}
const pkg = (over = {}) => ({
  no: NO.ok, phone: PHONE.bound, student_names: ['甲測'], coach: COACH, course_name: '家教1VS1', course_type: 1,
  total_sessions: 6, remaining_sessions: 4, purchase_date: '2026-08-01',
  uses: [{ at: '2026-08-05T19:00:00+08:00', coach: COACH }, { at: '2026-08-12T19:00:00+08:00' }],
  ...over,
});
const stored = async (no) => (await pool.query(
  `SELECT p.*, m.venue_id, m.phone FROM yz_legacy_packages p JOIN yz_legacy_package_meta m ON m.seq = p.seq WHERE p.seq = $1`,
  [seqOf(no)])).rows[0];

async function addParent(phone, bound, kid) {
  const id = (await pool.query(
    `INSERT INTO parents (phone, name, line_uid, is_active) VALUES ($1, '測試家長', $2, TRUE) RETURNING id`,
    [phone, bound ? `TEST_${T}_${phone}` : null])).rows[0].id;
  parentIds.push(id);
  await pool.query(`INSERT INTO students (parent_id, name, is_active) VALUES ($1, $2, TRUE)`, [id, kid]);
}

console.log('legacy_packages_api_db_test');

(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/integrations', require(path.join(SERVER, 'routes/integrations')));
  const server = await new Promise((ok) => { const s = app.listen(0, '127.0.0.1', () => ok(s)); });
  base = `http://127.0.0.1:${server.address().port}`;
  try {
    for (const id of ['E', 'L']) {
      const made = await pool.query(
        `INSERT INTO venues (id, name, is_active) VALUES ($1, $2, TRUE) ON CONFLICT (id) DO NOTHING RETURNING id`, [id, `測試場館${id}`]);
      if (made.rowCount) createdVenues.push(id);
    }
    coachId = (await pool.query(
      `INSERT INTO coaches (ragic_employee_id, name, phone, is_active) VALUES ($1, $2, '0900124009', TRUE) RETURNING id::text`,
      [T, COACH])).rows[0].id;
    await addParent(PHONE.bound, true, '甲測');
    await addParent(PHONE.unbound, false, '乙測');
    await addParent(PHONE.other, true, '丙測');
    // 別館一包，條件全符合：這支 API 的任何動作都不可以碰到它。
    await pool.query(
      `INSERT INTO yz_legacy_packages (seq, coach, student_names, course_name, course_type, total_sessions,
         remaining_sessions, used_sessions, purchase_date, snapshot_at)
       VALUES ($1, $2, ARRAY['丙測'], '家教1VS1', 1, 6, 6, 0, '2026-08-01', NOW())`, [OTHER_SEQ, COACH]);
    await pool.query(`INSERT INTO yz_legacy_package_meta (seq, phone, venue_id) VALUES ($1, $2, 'L')`, [OTHER_SEQ, PHONE.other]);

    await check('沒金鑰 401；沒有寫入旗標、別館、不限館的金鑰都 403', async () => {
      assert.equal((await call('GET', '', null)).status, 401);
      for (const k of [KEY.read, KEY.other, KEY.all]) {
        assert.equal((await call('GET', '', k)).status, 403);
        assert.equal((await call('POST', '', k, { dry_run: false, packages: [pkg()] })).status, 403);
        assert.equal((await call('POST', '/transfer', k, { dry_run: false })).status, 403);
        assert.equal((await call('DELETE', `/${NO.ok}`, k)).status, 403);
      }
    });

    await check('上傳預設是試跑：回報會新增幾筆，但不留資料', async () => {
      const r = await call('POST', '', KEY.write, { packages: [pkg()] });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.equal(r.body.dry_run, true);
      assert.equal(r.body.inserted, 1);
      assert.equal(await stored(NO.ok), undefined);
    });

    await check('任何一筆有錯就整批不寫，並指出是哪一筆', async () => {
      const bad = [
        [{ total_sessions: 9 }, 'COUNT_MISMATCH'], [{ phone: '02-12345678' }, 'PHONE_INVALID'],
        [{ student_names: ['甲測', '乙測'] }, 'STUDENT_COUNT_MISMATCH'], [{ no: 'A-1' }, 'NO_INVALID'],
        [{ no: 1234567890 }, 'NO_INVALID'], [{ uses: [{ at: '2026-08-05 19:00' }, { at: '2026-08-06 19:00' }] }, 'USES_INVALID'],
        [{ purchase_date: '2026-02-31' }, 'PURCHASE_DATE_INVALID'], [{ remaining_sessions: 0, total_sessions: 2 }, 'NO_REMAINING'],
        [{ no: NO.ok }, 'NO_DUPLICATED'], [{ uses: [{ at: '2026-02-31T19:00:00+08:00' }, { at: '2026-08-06T19:00:00+08:00' }] }, 'USES_INVALID'],
        [{ purchase_date: '0000-01-01' }, 'PURCHASE_DATE_INVALID'], [{ total_sessions: 3e9, remaining_sessions: 3e9 - 2 }, 'COUNT_MISMATCH'],
        // 教練對不到只是提醒，但不能因此放過其他錯誤。
        [{ coach: '查無此人', remaining_sessions: 100 }, 'COUNT_MISMATCH'], [{ coach: '查無此人', remaining_sessions: 0, total_sessions: 2 }, 'NO_REMAINING'], [{ course_type: 99, student_names: ['甲測'] }, 'COURSE_TYPE_INVALID'],
      ];
      for (const [over, code] of bad) {
        const r = await call('POST', '', KEY.write, { dry_run: false, packages: [pkg(), pkg({ no: NO.wait, ...over })] });
        assert.equal(r.status, 400, code);
        assert.deepEqual(r.body.problems.map((p) => [p.index, p.code]), [[1, code]]);
      }
      assert.equal(await stored(NO.ok), undefined);
      assert.equal((await call('POST', '', KEY.write, { dry_run: false, packages: [] })).status, 400);
      assert.equal((await call('POST', '', KEY.write, { dry_run: false, packages: [null] })).status, 400);
    });

    await check('正式寫入：場館由金鑰決定，忽略請求裡的場館；重送不重複', async () => {
      const packages = [pkg({ venue_id: 'L' }), pkg({ no: NO.wait, phone: PHONE.unbound, student_names: ['乙測'] })];
      const r = await call('POST', '', KEY.write, { dry_run: false, venue_id: 'L', packages });
      assert.equal(r.status, 200, JSON.stringify(r.body));
      assert.deepEqual([r.body.inserted, r.body.updated, r.body.unchanged], [2, 0, 0]);
      const row = await stored(NO.ok);
      assert.deepEqual([row.venue_id, row.phone, row.used_sessions, row.remaining_sessions], ['E', PHONE.bound, 2, 4]);
      const again = await call('POST', '', KEY.write, { dry_run: false, packages });
      assert.deepEqual([again.body.inserted, again.body.updated, again.body.unchanged], [0, 0, 2]);
      const phoneOnly = await call('POST', '', KEY.write, { dry_run: false, packages: [pkg({ phone: '0900-124-001', course_name: '家教1VS1 (20%)' })] });
      assert.equal(phoneOnly.body.updated, 1);
    });

    await check('教練對不到只提醒，不擋寫入', async () => {
      const r = await call('POST', '', KEY.write, { packages: [pkg({ no: NO.extra, coach: `查無此人${T}` })] });
      assert.equal(r.status, 200);
      assert.deepEqual(r.body.warnings.map((w) => [w.no, w.counter_no, w.code]), [[NO.extra, seqOf(NO.extra), 'COACH_NOT_UNIQUE']]);
    });

    await check('清單只有自己場館，不回傳手機與學員姓名', async () => {
      const r = await call('GET', '', KEY.write);
      const mine = r.body.packages.filter((p) => [NO.ok, NO.wait].includes(p.no));
      assert.equal(mine.length, 2);
      assert.ok(mine.every((p) => p.state === 'waiting' && p.counter_no === seqOf(p.no)));
      const text = JSON.stringify(r.body);
      for (const s of [OTHER_SEQ, PHONE.bound, PHONE.unbound, '甲測', '丙測']) assert.ok(!text.includes(s), s);
    });

    await check('試轉：列出會轉的與等待原因，不留訂單、不碰別館', async () => {
      const r = await call('POST', '/transfer', KEY.write, {});
      assert.equal(r.body.dry_run, true);
      assert.ok(r.body.transferred.includes(NO.ok));
      assert.equal(r.body.waiting.find((w) => w.no === NO.wait).code, 'FAMILY_NOT_MATCHED');
      assert.equal((await pool.query(`SELECT 1 FROM admin_enrollments WHERE external_order_no = ANY($1)`,
        [[`ABLEPOS:${seqOf(NO.ok)}`, `ABLEPOS:${OTHER_SEQ}`]])).rowCount, 0);
    });

    await check('等待原因不透露家長是否已註冊、名下有誰', async () => {
      await call('POST', '', KEY.write, { dry_run: false, packages: [pkg({ no: NO.extra, phone: PHONE.other, student_names: ['猜的名字'] })] });
      const { waiting } = (await call('POST', '/transfer', KEY.write, {})).body;
      const [joined, notJoined] = [NO.extra, NO.wait].map((no) => waiting.find((w) => w.no === no));
      assert.deepEqual([joined.code, joined.message], [notJoined.code, notJoined.message]);
      // 教練對不到時，原因也不能因為家長有沒有註冊而不同。
      for (const phone of [PHONE.other, PHONE.unbound]) {
        await call('POST', '', KEY.write, { dry_run: false, packages: [pkg({ no: NO.extra, phone, coach: '查無此人' })] });
        const r = (await call('POST', '/transfer', KEY.write, {})).body;
        assert.equal(r.waiting.find((w) => w.no === NO.extra).code, 'COACH_NOT_UNIQUE');
      }
      assert.equal((await call('DELETE', `/${NO.extra}`, KEY.write)).status, 200);
    });

    await check('正式轉入：只轉自己場館；別館那包原封不動', async () => {
      const r = await call('POST', '/transfer', KEY.write, { dry_run: false });
      assert.deepEqual(r.body.transferred, [NO.ok]);
      const ae = (await pool.query(`SELECT * FROM admin_enrollments WHERE external_order_no = $1`, [`ABLEPOS:${seqOf(NO.ok)}`])).rows[0];
      assert.deepEqual([ae.venue_id, ae.status, ae.total_sessions, ae.used_sessions], ['E', 'confirmed', 6, 2]);
      assert.equal((await pool.query(`SELECT 1 FROM admin_enrollments WHERE external_order_no = $1`, [`ABLEPOS:${OTHER_SEQ}`])).rowCount, 0);
      const list = await call('GET', '', KEY.write);
      assert.equal(list.body.packages.find((p) => p.no === NO.ok).state, 'transferred');
    });

    await check('已轉入的包不能再改、不能刪；還沒轉的可以刪', async () => {
      const r = await call('POST', '', KEY.write, { dry_run: false, packages: [pkg({ total_sessions: 8, remaining_sessions: 6 })] });
      assert.equal(r.status, 200);
      assert.deepEqual(r.body.already_transferred, [NO.ok]);
      assert.equal((await stored(NO.ok)).total_sessions, 6);
      assert.equal((await call('DELETE', `/${NO.ok}`, KEY.write)).status, 409);
      assert.equal((await call('DELETE', `/${NO.wait}`, KEY.write)).status, 200);
      assert.equal(await stored(NO.wait), undefined);
      assert.equal((await call('DELETE', `/${NO.wait}`, KEY.write)).status, 404);
      assert.equal((await call('DELETE', `/${OTHER_SEQ}`, KEY.write)).status, 404);
      assert.equal((await pool.query(`SELECT 1 FROM yz_legacy_packages WHERE seq = $1`, [OTHER_SEQ])).rowCount, 1);
    });

    await check('訂單取消後：原包不再更動也不能刪，且不擋同一家長的其他包', async () => {
      const ext = `ABLEPOS:${seqOf(NO.ok)}`;
      await pool.query(`UPDATE admin_enrollments SET status = 'cancelled' WHERE external_order_no = $1`, [ext]);
      const packages = [pkg({ total_sessions: 8, remaining_sessions: 6 }), pkg({ no: NO.sibling })];
      const r = await call('POST', '', KEY.write, { dry_run: false, packages });
      assert.deepEqual([r.body.inserted, r.body.already_transferred], [1, [NO.ok]]);
      assert.equal((await stored(NO.ok)).total_sessions, 6);
      assert.equal((await call('DELETE', `/${NO.ok}`, KEY.write)).status, 409);
      const t = await call('POST', '/transfer', KEY.write, { dry_run: false });
      assert.deepEqual(t.body.transferred, [NO.sibling]);
      assert.equal(t.body.waiting.find((w) => w.no === NO.ok).code, 'ORDER_EXISTS');
      const states = async () => Object.fromEntries((await call('GET', '', KEY.write)).body.packages.map((p) => [p.no, p.state]));
      const cancelled = await states();
      assert.deepEqual([cancelled[NO.ok], cancelled[NO.sibling]], ['cancelled', 'transferred']);
      await pool.query(`UPDATE admin_enrollments SET status = 'refunded' WHERE external_order_no = $1`, [ext]);
      assert.equal((await states())[NO.ok], 'cancelled');
      // 教練離職也要先回「訂單已取消」：補教練並不會讓這包再轉。
      await pool.query(`UPDATE coaches SET is_active = FALSE WHERE id::text = $1`, [coachId]);
      try {
        const again = (await call('POST', '/transfer', KEY.write, {})).body.waiting;
        assert.equal(again.find((w) => w.no === NO.ok).code, 'ORDER_EXISTS');
      } finally { await pool.query(`UPDATE coaches SET is_active = TRUE WHERE id::text = $1`, [coachId]); }
    });

    await check('櫃台連結的訂單退費後，這包會再轉，所以要能更正；但留著紀錄不能刪', async () => {
      await call('POST', '', KEY.write, { dry_run: false, packages: [pkg({ no: NO.extra, phone: PHONE.unbound })] });
      const order = `T${T}`.toUpperCase();
      await pool.query(
        `INSERT INTO admin_enrollments (id, parent_name, parent_phone, students, coach, venue_id, course_type, original_price,
           final_price, status, submitted_at, total_sessions, used_sessions, period_count, period_number, order_kind)
         VALUES ($1, '測試家長', $2, ARRAY['乙測'], $3, 'E', 1, 0, 0, 'confirmed', NOW(), 6, 0, 1, 1, 'standard')`, [order, PHONE.unbound, COACH]);
      try {
        await pool.query(`INSERT INTO yz_legacy_links (seq, enrollment_id) VALUES ($1, $2)`, [seqOf(NO.extra), order]);
        const fixed = [pkg({ no: NO.extra, phone: PHONE.unbound, total_sessions: 5, remaining_sessions: 3 })];
        assert.deepEqual((await call('POST', '', KEY.write, { dry_run: false, packages: fixed })).body.already_transferred, [NO.extra]);
        await pool.query(`UPDATE admin_enrollments SET status = 'refunded' WHERE id = $1`, [order]);
        assert.equal((await call('POST', '', KEY.write, { dry_run: false, packages: fixed })).body.updated, 1);
        const list = (await call('GET', '', KEY.write)).body.packages;
        assert.equal(list.find((p) => p.no === NO.extra).state, 'waiting');
        assert.equal((await call('DELETE', `/${NO.extra}`, KEY.write)).status, 409);
      } finally {
        await pool.query(`DELETE FROM yz_legacy_links WHERE enrollment_id = $1`, [order]);
        await pool.query(`DELETE FROM admin_enrollments WHERE id = $1`, [order]);
      }
    });

    await check('MCP：任何 agent 用同一把金鑰就能操作，權限與 API 相同', async () => {
      const connect = async (key) => {
        const client = new Client({ name: 'test-agent', version: '1.0.0' });
        await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/api/integrations/legacy-packages/mcp`),
          { requestInit: { headers: { authorization: `Bearer ${key}` } } }));
        return client;
      };
      for (const key of [KEY.read, KEY.other, KEY.all, 'x'.repeat(40)]) await assert.rejects(connect(key));
      const client = await connect(KEY.mcp);
      const use = async (name, args = {}) => {
        const r = await client.callTool({ name, arguments: args });
        return { isError: !!r.isError, text: r.content[0].text, get body() { return JSON.parse(r.content[0].text); } };
      };
      try {
        assert.match(client.getInstructions(), /過期/);
        assert.deepEqual((await client.listTools()).tools.map((t) => t.name).sort(),
          ['delete_legacy_package', 'import_legacy_packages', 'list_legacy_packages', 'transfer_legacy_packages']);
        const one = pkg({ no: NO.mcp, phone: PHONE.unbound, venue_id: 'L' });
        assert.equal((await use('import_legacy_packages', { packages: [one] })).body.dry_run, true);
        assert.equal(await stored(NO.mcp), undefined);
        const bad = await use('import_legacy_packages', { dry_run: false, packages: [{ ...one, total_sessions: 9 }] });
        assert.deepEqual([bad.isError, bad.body.problems[0].code], [true, 'COUNT_MISMATCH']);
        // 型別不對要擋下，不能把 "false" 當成正式寫入。
        assert.equal((await use('import_legacy_packages', { dry_run: 'false', packages: [one] })).isError, true);
        assert.equal(await stored(NO.mcp), undefined);
        assert.equal((await use('import_legacy_packages', { dry_run: false, packages: [one] })).body.inserted, 1);
        assert.equal((await stored(NO.mcp)).venue_id, 'E');
        const list = (await use('list_legacy_packages')).body.packages;
        assert.ok(list.some((p) => p.no === NO.mcp) && !list.some((p) => p.counter_no === OTHER_SEQ));
        const t = (await use('transfer_legacy_packages')).body;
        assert.ok(t.dry_run && t.waiting.some((w) => w.no === NO.mcp));
        process.env.YZ_AUTO_TRANSFER = 'off';
        const off = await use('transfer_legacy_packages', { dry_run: false });
        delete process.env.YZ_AUTO_TRANSFER;
        assert.deepEqual([off.isError, off.body.code], [true, 'TRANSFER_DISABLED']);
        assert.equal((await use('delete_legacy_package', { no: NO.mcp })).body.deleted, NO.mcp);
        assert.equal((await use('delete_legacy_package', { no: NO.mcp })).isError, true);
      } finally { await client.close(); }
      assert.equal((await call('GET', '/mcp', KEY.mcp)).status, 405);
      // 一個請求只能一則：陣列會繞過流量上限，匯入和轉入也會不照順序並行。
      assert.equal((await call('POST', '/mcp', KEY.mcp, [{ jsonrpc: '2.0', id: 1, method: 'tools/list' }])).body.error.code, -32600);
    });

    await check('每次正式寫入、轉入、刪除都留稽核，且不含個資', async () => {
      const { rows } = await pool.query(`SELECT action, details::text AS d FROM audit_logs WHERE admin_id = '整合:測試寫入' AND target_type = 'legacy_packages'`);
      for (const a of ['舊課程包匯入', '舊課程包轉入', '舊課程包刪除']) assert.ok(rows.some((r) => r.action === a), a);
      assert.ok(rows.every((r) => !/0900124|甲測|乙測/.test(r.d)));
    });

    await check('關掉自動轉入時，正式轉入也停；每晚的全館轉入不受場館參數影響', async () => {
      process.env.YZ_AUTO_TRANSFER = 'off';
      assert.equal((await call('POST', '/transfer', KEY.mcp, { dry_run: false })).status, 409);
      delete process.env.YZ_AUTO_TRANSFER;
      const { runAutoTransfer } = require(path.join(SERVER, 'services/yazhengAutoTransfer'));
      assert.ok((await runAutoTransfer({ dryRun: true, limit: 1000 })).transferred.includes(OTHER_SEQ));
    });
  } finally {
    server.close();
    const seqs = [...Object.values(NO).map(seqOf), OTHER_SEQ];
    const ids = (await pool.query(`SELECT id FROM admin_enrollments WHERE external_order_no = ANY($1)`, [seqs.map((s) => `ABLEPOS:${s}`)])).rows.map((r) => r.id);
    const periods = (await pool.query(`SELECT id FROM course_periods WHERE admin_enrollment_id = ANY($1)`, [ids])).rows.map((r) => r.id);
    const drop = (sql, p) => pool.query(sql, [p]).catch((e) => console.error('  清理失敗：' + e.message));
    await drop(`DELETE FROM checkin_records WHERE course_session_id IN (SELECT id FROM course_sessions WHERE course_period_id = ANY($1::uuid[]))`, periods);
    await drop(`DELETE FROM course_sessions WHERE course_period_id = ANY($1::uuid[])`, periods);
    await drop(`DELETE FROM course_period_enrollments WHERE course_period_id = ANY($1::uuid[])`, periods);
    await drop(`DELETE FROM course_periods WHERE id = ANY($1::uuid[])`, periods);
    await drop(`DELETE FROM admin_enrollment_audit_logs WHERE enrollment_id = ANY($1)`, ids);
    await drop(`DELETE FROM admin_enrollments WHERE id = ANY($1)`, ids);
    await drop(`DELETE FROM yz_legacy_package_meta WHERE seq = ANY($1)`, seqs);
    await drop(`DELETE FROM yz_legacy_packages WHERE seq = ANY($1)`, seqs);
    await drop(`DELETE FROM students WHERE parent_id = ANY($1::uuid[])`, parentIds);
    await drop(`DELETE FROM parents WHERE id = ANY($1::uuid[])`, parentIds);
    await drop(`DELETE FROM coaches WHERE id::text = $1`, coachId);
    await drop(`DELETE FROM audit_logs WHERE admin_id = ANY($1)`, ['整合:測試寫入', '整合:測試 MCP']);
    await drop(`DELETE FROM venues WHERE id = ANY($1)`, createdVenues);
    await pool.end();
  }
  if (failures) { console.error(`legacy_packages_api_db_test: ${failures} 項失敗`); process.exit(1); }
  console.log('legacy_packages_api_db_test: 全部通過');
})().catch((e) => { console.error(e); process.exit(1); });
