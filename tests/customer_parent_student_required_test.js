'use strict';
// 後台客戶頁（PATCH /api/admin/customer-parents/:id）新增學員：生日、性別、身分證字號必填，
// 身分證格式與 Ragic 寫入檢查一致；編輯時不得把已填的值清空或改成格式錯的值。
// 既有缺欄的舊學員照原樣存檔，不被擋（避免家長整筆存不了）。
// 起因：2026-11-17 櫃台只填姓名就新增學員，Ragic 備份拒收（RAGIC_VALIDATION_ERROR）。
const assert = require('node:assert/strict');
const { once } = require('node:events');
const path = require('node:path');
const http = require('node:http');
const express = require(require.resolve('express', { paths: [path.join(__dirname, '../server')] }));

process.env.JWT_SECRET = process.env.JWT_SECRET || 'customer-parent-required-test-secret';

function stub(rel, exports) {
  const p = require.resolve(rel);
  require.cache[p] = { id: p, filename: p, loaded: true, exports };
}
stub('../server/services/rolePermissions', { canUserAccess: async () => true });
stub('../server/services/adminSession', { checkToken: async () => null, invalidate: () => {}, snapshot: async () => null });
const scheduled = [];
stub('../server/services/ragicWriteback', { scheduleWriteback: (x) => scheduled.push(x) });
stub('../server/services/ragicWriter', {});
stub('../server/services/ragic', {});

// 合成資料：s1 欄位齊全；s2 是舊的缺欄學員。
let students;
let log;
function resetDb() {
  log = [];
  students = {
    s1: { id: 's1', parent_id: 'p1', name: '合成甲', gender: '生理男', birth_date: '2019-04-04', id_number: 'A123456780', blood_type: 'O', student_code: null, is_active: true },
    s2: { id: 's2', parent_id: 'p1', name: '合成乙', gender: null, birth_date: null, id_number: null, blood_type: null, student_code: null, is_active: true },
  };
}

const client = {
  async query(sql, params = []) {
    log.push({ sql, params });
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql.trim())) return {};
    if (sql.includes('SELECT primary_venue_id FROM parents')) return { rowCount: 1, rows: [{ primary_venue_id: 'v1' }] };
    if (sql.includes('SELECT line_uid FROM parents')) return { rowCount: 1, rows: [{ line_uid: 'Usyntheticparent' }] };
    if (sql.includes('FOR UPDATE')) {
      const r = students[params[0]];
      return r ? { rowCount: 1, rows: [{ ...r }] } : { rowCount: 0, rows: [] };
    }
    if (sql.includes('UPDATE students SET')) {
      const [id, name, gender, bd, touchId, idNum, touchBlood, blood, code, active] = params;
      const r = students[id];
      Object.assign(r, {
        name, gender: gender || null, birth_date: bd, student_code: code || null, is_active: active,
        id_number: touchId ? (idNum || null) : r.id_number,
        blood_type: touchBlood ? (blood || null) : r.blood_type,
      });
      return { rowCount: 1, rows: [{ ...r }] };
    }
    if (sql.includes('INSERT INTO students')) {
      const [parentId, name, gender, bd, idNum] = params;
      students.n1 = { id: 'n1', parent_id: parentId, name, gender: gender || null, birth_date: bd, id_number: idNum || null, is_active: true };
      return { rowCount: 1, rows: [{ id: 'n1' }] };
    }
    if (sql.includes('SELECT * FROM students WHERE id')) return { rowCount: 1, rows: [{ ...students[params[0]] }] };
    if (sql.includes('FROM parents p WHERE p.id')) return { rowCount: 1, rows: [{ id: 'p1', name: '合成家長', phone: '0900000000', primary_venue_id: 'v1' }] };
    if (sql.includes('FROM students WHERE parent_id')) return { rowCount: 0, rows: [] };
    return { rowCount: 1, rows: [] }; // 稽核寫入等
  },
  release() {},
};
const { pool } = require('../server/models/db');
pool.connect = async () => client;

const { signToken } = require('../server/middlewares/adminAuth');
const app = express();
app.use(express.json());
app.use('/api/admin/customer-parents', require('../server/routes/admin/customerParents'));

function patch(server, body) {
  const token = signToken({ sub: 1, role: 'admin', venue_ids: ['v1'] });
  const data = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: server.address().port, path: '/api/admin/customer-parents/p1', method: 'PATCH',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) },
    }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => resolve({ status: res.statusCode, json: buf ? JSON.parse(buf) : null }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

const s1Same = { id: 's1', name: '合成甲', gender: '生理男', birth_date: '2019-04-04', id_number: 'A123456780', blood_type: 'O', is_active: true };
const legacyId = 'ZA00000006';
const wrote = (kw) => log.some((q) => q.sql.includes(kw));

const cases = [
  ['新增只填姓名 → 400，列出缺的三欄，沒寫入', async (srv) => {
    const r = await patch(srv, { students: [{ name: '合成丙' }] });
    assert.equal(r.status, 400);
    assert.equal(r.json.code, 'STUDENT_FIELDS_REQUIRED');
    for (const w of ['生日', '性別', '護照號碼']) assert.ok(r.json.error.includes(w), r.json.error);
    assert.ok(r.json.error.includes('合成丙'));
    assert.equal(wrote('INSERT INTO students'), false);
    assert.ok(wrote('ROLLBACK'));
  }],
  ['新增缺生日 → 400，只列生日', async (srv) => {
    const r = await patch(srv, { students: [{ name: '合成丙', gender: '生理女', id_number: legacyId }] });
    assert.equal(r.status, 400);
    assert.ok(r.json.error.includes('生日'));
    assert.equal(r.json.error.includes('性別'), false);
  }],
  ['新增三欄齊全 → 200，證號正規化後寫入', async (srv) => {
    const r = await patch(srv, { students: [{ name: '合成丙', gender: '生理女', birth_date: '108/04/04', id_number: '　ｔｅｓｔ　－ ００１　' }] });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(students.n1.id_number, 'TEST-001');
    assert.equal(students.n1.birth_date, '2019-04-04');
  }],
  ['新增身分證格式錯 → 400', async (srv) => {
    const r = await patch(srv, { students: [{ name: '合成丙', gender: '生理女', birth_date: '2019-04-04', id_number: 'B234' }] });
    assert.equal(r.status, 400);
    assert.equal(r.json.code, 'STUDENT_ID_NUMBER_INVALID');
    assert.equal(wrote('INSERT INTO students'), false);
  }],
  ['新增生日不是真日期 → 400', async (srv) => {
    const r = await patch(srv, { students: [{ name: '合成丙', gender: '生理女', birth_date: '2019-02-30', id_number: legacyId }] });
    assert.equal(r.status, 400);
    assert.equal(r.json.code, 'STUDENT_BIRTH_DATE_INVALID');
  }],
  ['新增遮罩身分證不算有填 → 400', async (srv) => {
    const r = await patch(srv, { students: [{ name: '合成丙', gender: '生理女', birth_date: '2019-04-04', id_number: 'B2****789' }] });
    assert.equal(r.status, 400);
    assert.ok(r.json.error.includes('護照號碼'));
  }],
  ['編輯清空已填的生日 → 400，原值不動', async (srv) => {
    const r = await patch(srv, { students: [{ ...s1Same, birth_date: '' }] });
    assert.equal(r.status, 400);
    assert.equal(students.s1.birth_date, '2019-04-04');
    assert.equal(wrote('UPDATE students SET'), false);
  }],
  ['編輯清空已填的身分證 → 400', async (srv) => {
    const r = await patch(srv, { students: [{ ...s1Same, id_number: '' }] });
    assert.equal(r.status, 400);
    assert.equal(students.s1.id_number, 'A123456780');
  }],
  ['編輯清空已填的性別 → 400', async (srv) => {
    const r = await patch(srv, { students: [{ ...s1Same, gender: '' }] });
    assert.equal(r.status, 400);
    assert.equal(students.s1.gender, '生理男');
  }],
  ['編輯把生日改成亂打的字 → 400（原本會靜默清成空值）', async (srv) => {
    const r = await patch(srv, { students: [{ ...s1Same, birth_date: '去年' }] });
    assert.equal(r.status, 400);
    assert.equal(students.s1.birth_date, '2019-04-04');
  }],
  ['編輯身分證送遮罩值 → 200，保留原值', async (srv) => {
    const r = await patch(srv, { students: [{ ...s1Same, id_number: 'A12****80', name: '合成甲改' }] });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(students.s1.id_number, 'A123456780');
    assert.equal(students.s1.name, '合成甲改');
  }],
  ['手輸的非原遮罩證號 → 400，整筆回滾', async (srv) => {
    for (const id_number of ['A12****81', 'A12•4580']) {
      const r = await patch(srv, { students: [{ ...s1Same, id_number, name: '合成甲改' }] });
      assert.equal(r.status, 400);
      assert.equal(r.json.code, 'STUDENT_ID_NUMBER_INVALID');
      assert.equal(students.s1.id_number, 'A123456780');
      assert.equal(wrote('UPDATE students SET'), false);
    }
    assert.ok(wrote('ROLLBACK'));
  }],
  ['既有舊格式證號原樣存回 → 200，保留原值', async (srv) => {
    const oldId = ' ＺＺ－Ｘ ';
    students.s1.id_number = oldId;
    const r = await patch(srv, { students: [{ ...s1Same, id_number: oldId, name: '合成甲改' }] });
    assert.equal(r.status, 200, JSON.stringify(r.json));
    assert.equal(students.s1.id_number, oldId);
    assert.equal(students.s1.name, '合成甲改');
  }],
  ['既有舊格式證號改成另一個錯格式 → 400，保留原值', async (srv) => {
    students.s1.id_number = legacyId;
    const r = await patch(srv, { students: [{ ...s1Same, id_number: 'INVALID-ID' }] });
    assert.equal(r.status, 400);
    assert.equal(r.json.code, 'STUDENT_ID_NUMBER_INVALID');
    assert.equal(students.s1.id_number, legacyId);
    assert.equal(wrote('UPDATE students SET'), false);
    assert.ok(wrote('ROLLBACK'));
  }],
  ['舊的缺欄學員照原樣存 → 200，不擋家長存檔', async (srv) => {
    const r = await patch(srv, { students: [s1Same, { id: 's2', name: '合成乙', gender: '', birth_date: '', id_number: '', is_active: true }] });
    assert.equal(r.status, 200, JSON.stringify(r.json));
  }],
  ['舊的缺欄學員補一部分 → 200；補錯格式 → 400', async (srv) => {
    const ok = await patch(srv, { students: [{ id: 's2', name: '合成乙', gender: '生理女', birth_date: '', id_number: '', is_active: true }] });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
    assert.equal(students.s2.gender, '生理女');
    const bad = await patch(srv, { students: [{ id: 's2', name: '合成乙', gender: '生理女', birth_date: '', id_number: 'X1', is_active: true }] });
    assert.equal(bad.status, 400);
  }],
];

(async () => {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origLog = console.log;
  const origErr = console.error;
  let pass = 0;
  let fail = 0;
  try {
    for (const [name, fn] of cases) {
      resetDb();
      console.log = () => {};
      console.error = () => {};
      try {
        await fn(server);
        console.log = origLog;
        pass += 1;
        console.log(`ok - ${name}`);
      } catch (e) {
        console.log = origLog;
        fail += 1;
        console.log(`not ok - ${name}\n  ${e.message}`);
      }
    }
  } finally {
    console.log = origLog;
    console.error = origErr;
    server.close();
  }
  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
