'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { test } = require('node:test');

test('證號正規化及國民身分證檢查碼', () => {
  const { normalizeStudentIdNumber, isValidStudentIdNumber } = require('../client/shared/studentIdNumber.cjs');
  // 合成序號以零填充，尾碼依台灣檢查碼規則組成。
  const validTaiwanId = ['A', '1', '0000000', '1'].join('');
  const invalidTaiwanId = validTaiwanId.slice(0, -1) + '2';
  const cases = [
    [validTaiwanId, true],
    [invalidTaiwanId, false],
    ['ZZ00000009', true],
    ['Z800000009', true],
    ['Z900000009', true],
    ['TEST001', true],
    ['TEST-001', true],
    ['X0000', true],
    ['TEST-PASSPORT-000001', true],
    ['X001', false],
    ['TEST-PASSPORT-0000001', false],
    ['TEST-ONLY', false],
    ['TEST.01', false],
    ['TEßT001', false],
    ['', false],
    ['　ｔｅｓｔ　－ ００１  ', true],
  ];
  for (const [input, expected] of cases) {
    assert.equal(isValidStudentIdNumber(normalizeStudentIdNumber(input)), expected, input);
  }
  assert.equal(normalizeStudentIdNumber('　ｔｅｓｔ　－ ００１  '), 'TEST-001');
});

test('團報可沿用同家庭舊證號，新證號仍須通過驗證', async () => {
  const { normalizeStudentIdNumber } = require('../client/shared/studentIdNumber.cjs');
  const { resolveBoundStudents } = require('../server/routes/groupOrders').__test__;
  const submitted = { name: '合成學員', birth_date: '2020-02-03', id_number: 'LEGACY' };
  const family = ['test-parent', 'test-family'];
  const student = { id: 'test-student', name: submitted.name, birth_date: submitted.birth_date, id_number: 'ＬＥ ＧＡＣＹ' };
  const client = {
    async query(sql, params) {
      assert.match(sql, /translate\(id_number,.*\) = \$2/);
      assert.deepEqual(params, [family, submitted.id_number]);
      return { rows: normalizeStudentIdNumber(student.id_number) === params[1] ? [student] : [] };
    },
  };
  const result = await resolveBoundStudents(client, family[0], [], [submitted], family);
  assert.deepEqual(result.ids, [student.id]);
  assert.deepEqual(result.createdForRagic, []);
  await assert.rejects(resolveBoundStudents(client, family[0], [], [{ ...submitted, birth_date: '' }], family),
    { code: 'STUDENT_IDENTITY_AMBIGUOUS' });
  await assert.rejects(
    resolveBoundStudents({ query: async () => ({ rows: [] }) }, family[0], [], [submitted], family),
    { code: 'STUDENT_ID_NUMBER_INVALID' },
  );
});

test('團報的同號學員以姓名及生日確認，等同副本固定沿用一筆', async () => {
  const { resolveBoundStudents } = require('../server/routes/groupOrders').__test__;
  const candidate = { id: 'selected', parent_id: 'parent', name: '合成相符', birth_date: '2020-02-03' };
  const copy = { ...candidate, id: 'earlier-copy', parent_id: 'other-parent' };
  const otherName = { ...copy, name: '合成另一位' };
  const otherBirthDate = { ...copy, birth_date: '2020-02-05' };
  const submitted = { ...candidate, id_number: 'FIX-1081' };
  const resolve = (rows, input = submitted, parentId = 'parent') => {
    const client = { query: async (sql, [scope]) => {
      assert.match(sql, /translate\(id_number,/);
      assert.doesNotMatch(sql, /LIMIT 1/);
      assert.ok(scope.includes('parent') && scope.includes('other-parent'));
      return { rows };
    } };
    return resolveBoundStudents(client, parentId, [], [input], ['parent', 'other-parent']);
  };
  for (const rows of [[candidate, copy], [copy, candidate]]) {
    const own = await resolve(rows);
    assert.deepEqual(own.ids, [candidate.id]);
    assert.deepEqual(own.createdForRagic, []);
    assert.deepEqual((await resolve(rows, submitted, 'fixture-carer')).ids, [copy.id]);
    await assert.rejects(resolve(rows, { ...submitted, id_number: 'LEGACY' }), { code: 'STUDENT_IDENTITY_AMBIGUOUS' });
  }
  for (const other of [otherName, otherBirthDate]) {
    for (const rows of [[candidate, other], [other, candidate]]) {
      assert.deepEqual((await resolve(rows)).ids, [candidate.id]);
      await assert.rejects(resolve(rows, { ...submitted, birth_date: '2020-02-04' }),
        { code: 'STUDENT_IDENTITY_AMBIGUOUS' });
    }
  }
  await assert.rejects(resolve([candidate, { ...copy, name: '合成相符 ' }]), { code: 'STUDENT_IDENTITY_AMBIGUOUS' });
});

test('LIFF 個人頁用姓名及證號確定唯一家庭，跨家庭歧義保留申請入口', async (t) => {
  const { pool } = require('../server/models/db');
  const profile = require('../server/services/familyProfile');
  const scope = require('../server/services/familyScope');
  const notify = require('../server/services/familyNotify');
  const router = require('../server/routes/parents');
  const handler = router.stack.find(({ route }) => route?.path === '/me/students' && route.methods.post).route.stack.at(-1).handle;
  const carer = { id: 'fixture-carer', name: '合成照顧者', line_uid: 'U' + 'a'.repeat(32), is_active: true };
  const body = { name: '合成學員甲', id_number: 'FIX-3081', birth_date: '2020-02-03' };
  const first = { ...body, id: 'fixture-student-a', parent_id: 'fixture-parent-a', family_id: 'fixture-family-a', is_active: true };
  const second = { ...first, id: 'fixture-student-b', parent_id: 'fixture-parent-b' };
  const selected = (rows = []) => ({ rows, rowCount: rows.length });
  const members = [];
  let candidates;
  const query = async (sql, args = []) => {
    if (sql.includes('ORDER BY (parent_id::text = $2)')
      || (sql.includes('FOR UPDATE OF s') && sql.includes('translate(s.id_number,'))) {
      return selected(candidates);
    }
    if (sql.includes('FROM students s WHERE s.id')) return selected(candidates.filter((row) => row.id === args[0]));
    if (sql.includes('FROM family_members fm JOIN families')) {
      return selected(candidates.filter((row) => row.parent_id === args[0]));
    }
    if (sql.includes('SELECT * FROM families')) return selected([{ id: args[0], status: 'active' }]);
    if (sql.includes('INSERT INTO family_members')) { members.push(args.slice(0, 2)); return selected(); }
    if (sql.includes('INSERT INTO family_audit_logs')) return selected([{ id: 'fixture-audit' }]);
    if (sql.includes('FROM parents WHERE id')) return selected([args[0] === carer.id ? carer : { name: '合成家長' }]);
    if (/^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|RELEASE SAVEPOINT)\b/.test(sql)
      || sql.includes('SELECT mine.id AS mine_id') || sql.includes('WHERE parent_id = $1')) return selected();
    throw new Error('unexpected SQL in family link test');
  };
  t.mock.method(pool, 'query', query);
  t.mock.method(pool, 'connect', async () => ({ query, release() {} }));
  t.mock.method(scope, 'forRequest', async () => ({ enabled: true, parentIds: [carer.id] }));
  t.mock.method(profile, 'familyBlock', async () => null);
  t.mock.method(notify, 'sendNotices', async () => {});

  const addStudent = async (rows) => {
    candidates = rows;
    members.length = 0;
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; } };
    await handler({ body, parent: { id: carer.id, lineUid: carer.line_uid } }, res);
    return res;
  };
  for (const rows of [[first, second], [first, { ...second, name: '合成學員乙', family_id: 'fixture-family-b' }]]) {
    const res = await addStudent(rows);
    assert.equal(res.statusCode, 200, JSON.stringify(res.body));
    assert.equal(res.body.family_linked.student_name, body.name);
    assert.deepEqual(members, [[first.family_id, carer.id]]);
  }
  const res = await addStudent([first, { ...second, family_id: 'fixture-family-b' }]);
  assert.equal(res.statusCode, 409);
  assert.equal(res.body.code, 'STUDENT_ID_DUPLICATED');
  assert.equal(res.body.can_apply_family, true);
  assert.deepEqual(members, []);
});

test('LIFF 家長新增與編輯孩子使用共用證號格式', async () => {
  const { normalizeStudentIdNumber } = require('../client/shared/studentIdNumber.cjs');
  const express = require(require.resolve('express', { paths: [path.join(__dirname, '../server')] }));
  process.env.JWT_SECRET = 'synthetic-student-format-test-secret';
  process.env.ALLOW_DEMO_LOGIN = '1';
  const { pool } = require('../server/models/db');
  const parent = { id: 'test-parent', line_uid: 'demo:student-format', name: '合成家長' };
  const students = [];
  async function query(sql, params = []) {
    if (sql.includes('SELECT 1 FROM parents')) return { rowCount: 1 };
    if (sql.includes('FROM parents WHERE id')) return { rowCount: 1, rows: [parent] };
    if (sql.includes('SELECT id, parent_id FROM students') || sql.includes('id <> $2')) {
      assert.match(sql, /translate\(id_number,.*\) = \$1/);
      const rows = students.filter((student) => student.id !== params[1] && normalizeStudentIdNumber(student.id_number) === params[0]);
      return { rowCount: rows.length, rows };
    }
    if (sql.includes('WHERE parent_id = $1 AND translate(id_number,')) return { rowCount: 0, rows: [] };
    if (sql.includes('FROM students') && sql.includes('WHERE id = $1')) {
      const rows = students.filter((student) => student.id === params[0]);
      return { rowCount: rows.length, rows };
    }
    if (sql.includes('FROM students') && sql.includes('ORDER BY created_at')) {
      return { rowCount: students.length, rows: students };
    }
    if (sql.includes('INSERT INTO students')) {
      const [, name, id_number, birth_date, gender] = params;
      const row = { id: 'student-test', parent_id: parent.id, name, id_number, birth_date, gender };
      students.push(row);
      return { rowCount: 1, rows: [row] };
    }
    if (sql.includes('UPDATE students SET')) {
      const [, , name, id_number, birth_date, gender] = params;
      Object.assign(students[0], { name, id_number, birth_date, gender });
      return { rowCount: 1, rows: [students[0]] };
    }
    if (/^(BEGIN|COMMIT|ROLLBACK)$/.test(sql.trim()) || sql.includes('INSERT INTO student_audit')) {
      return { rowCount: 1, rows: [] };
    }
    throw new Error('unexpected SQL in student-format HTTP test');
  }
  pool.query = query;
  pool.connect = async () => ({ query, release() {} });
  const familyProfile = require('../server/services/familyProfile');
  familyProfile.familyBlock = async () => null;
  const { signParentToken } = require('../server/middlewares/parentAuth');
  const app = express();
  app.use(express.json());
  app.use('/api/parents', require('../server/routes/parents'));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => server.once('listening', resolve).once('error', reject));
  try {
    const headers = {
      authorization: 'Bearer ' + signParentToken({ parentId: parent.id, lineUid: parent.line_uid }),
      'content-type': 'application/json',
    };
    const root = 'http://127.0.0.1:' + server.address().port + '/api/parents/me/students';
    const send = (method, suffix, id_number) => fetch(root + suffix, {
      method, headers,
      body: JSON.stringify({ name: '合成學員', birth_date: '2020-01-01', gender: '生理男', id_number }),
    });
    const created = await send('POST', '', '　ｔｅｓｔ － ００１　');
    assert.equal(created.status, 201, await created.text());
    assert.equal(students[0].id_number, 'TEST-001');
    students[0].id_number = 'ＴＥＳＴ－００ １';
    assert.equal((await send('POST', '', 'test-001')).status, 201);
    assert.equal(students.length, 1);
    assert.equal(students[0].id_number, 'ＴＥＳＴ－００ １');
    students.push({ id: 'other-student', parent_id: 'other-parent', id_number: 'Ｚ９００ ０００００９' });
    assert.equal((await send('PATCH', '/student-test', 'z900000009')).status, 409);
    assert.equal(students[0].id_number, 'ＴＥＳＴ－００ １');
    students.pop();
    assert.equal((await send('PATCH', '/student-test', 'z900000009')).status, 200);
    assert.equal(students[0].id_number, 'Z900000009');
    assert.equal((await send('PATCH', '/student-test', 'TEST-PASSPORT-0000001')).status, 400);
    assert.equal(students[0].id_number, 'Z900000009');
    assert.equal((await send('PATCH', '/student-test', '')).status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await pool.end();
  }
});
