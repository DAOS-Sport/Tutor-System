// 註冊頁「舊學員編號」：填編號帶入學員姓名（竹科）。前端帶入規則＋前後端場館清單一致。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const ROOT = path.join(__dirname, '..');

(async () => {
  const L = await import(pathToFileURL(path.join(ROOT, 'client/liff/src/utils/legacyCode.mjs')).href);
  const blank = { name: '', id_number: '', birth_date: '', gender: '', blood_type: '' };
  const names = (list) => list.map((s) => s.name);

  assert.equal(L.normalizeLegacyCode(' ｓ０００１ '), 'S0001', '全形、小寫、前後空白都收');
  for (const [code, ok] of [['S0001', true], ['A123456789', true], ['S001', false], ['S00012', false], ['0001', false], ['ABCDEFGH', false], ['', false]]) {
    assert.equal(L.isCompleteLegacyCode(code), ok, code);
  }

  // 點選查到的姓名：同一個編號可能對到好幾位，兩個孩子也可能各有一個編號
  const pick = (students, name, idNumber) => L.toggleLegacyStudent(students, { name, idNumber }, blank);
  const typed = (over) => ({ ...blank, ...over });
  assert.deepEqual(names(pick([blank], '甲生')), ['甲生'], '空白欄位直接填入');
  assert.deepEqual(names(pick([typed({ name: '甲', birth_date: '2018-01-02' })], '甲生')), ['甲生'], '自己打的小名或錯字改成點選的姓名');
  const first = pick([blank], '甲生');
  assert.deepEqual(names(pick(first, '乙生')), ['甲生', '乙生'], '用另一個編號點第二個孩子，不能換掉第一個');
  assert.deepEqual(names(pick([typed({ name: '甲 生' }), typed({ name: '乙生' })], '甲生')), ['乙生'], '再點一次取消');
  assert.deepEqual(names(pick([typed({ name: '甲生' })], '甲生')), [''], '取消最後一位要留空白欄位');
  assert.equal(pick([typed({ name: '甲生', birth_date: '2018-01-02' })], '甲生')[0].birth_date, '2018-01-02', '取消不清掉已填的其他欄位');
  assert.deepEqual(names(pick([typed({ name: '丙生' }), typed({ name: '丁生' })], '甲生')), ['丙生', '丁生', '甲生'], '自己填了好幾位時不改別人');
  assert.equal(pick([blank], '甲生', 'A123456789')[0].id_number, 'A123456789', '學員編號就是證號，一起帶入');
  assert.deepEqual(names(pick([typed({ name: '丙生', id_number: 'B123456780' })], '甲生', 'A123456789')), ['丙生', '甲生'], '證號不同是另一個孩子');

  assert.equal(L.isBlankStudent(blank), true);
  assert.equal(L.isBlankStudent(typed({ gender: '生理女' })), false);

  const hint = '09**-***-678';
  assert.equal(L.phoneDiffersFromHint('0900-345-678', hint), false);
  assert.equal(L.phoneDiffersFromHint('0900345679', hint), true);
  assert.equal(L.phoneDiffersFromHint('0900345', hint), false, '還沒打完不提醒');
  assert.equal(L.phoneDiffersFromHint('0900345679', ''), false, '沒查到編號不提醒');

  const service = fs.readFileSync(path.join(ROOT, 'server/services/legacyStudentCode.js'), 'utf8');
  const serverVenues = JSON.parse(service.match(/LEGACY_CODE_VENUES = (\[[^\]]*\])/)[1].replace(/'/g, '"'));
  assert.deepEqual(L.LEGACY_CODE_VENUES, serverVenues, '前後端開放的場館要一致');

  assert.equal(L.isQuickVenue('E'), true);
  assert.equal(L.isQuickVenue('B'), false);
  assert.equal(L.isQuickVenue(null), false);

  console.log('PASS legacy_student_code_test');
})().catch((e) => { console.error(e); process.exitCode = 1; });
