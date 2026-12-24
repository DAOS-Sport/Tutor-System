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
  for (const [code, ok] of [['S0001', true], ['S001', false], ['S00012', false], ['0001', false], ['', false]]) {
    assert.equal(L.isCompleteLegacyCode(code), ok, code);
  }

  assert.deepEqual(L.mergeLegacyStudents([blank], ['甲生', '乙生'], blank),
    [{ ...blank, name: '甲生' }, { ...blank, name: '乙生' }], '空白學員卡直接拿來用');
  const typed = { ...blank, name: '甲 生', birth_date: '2015-01-01' };
  assert.deepEqual(L.mergeLegacyStudents([typed], ['甲生', '乙生'], blank), [typed, { ...blank, name: '乙生' }],
    '已填的資料不能被蓋掉，同名不重複新增');
  assert.deepEqual(names(L.mergeLegacyStudents([{ ...blank, birth_date: '2015-01-01' }], ['甲生'], blank)), ['', '甲生'],
    '只填了生日的學員卡也算已填');

  const second = { ...blank, name: '乙生', birth_date: '2016-01-01' };
  assert.deepEqual(names(L.mergeLegacyStudents([{ ...blank, name: '甲生' }, second], ['丙生'], blank, ['甲生', '乙生'])),
    ['乙生', '丙生'], '改編號時，上次帶入、沒再填過的學員要拿掉；填過資料的留著');
  assert.deepEqual(names(L.mergeLegacyStudents([{ ...blank, name: '丁生' }], ['丙生'], blank, ['甲生'])), ['丁生', '丙生'],
    '家長自己打的姓名不動');

  const hint = '09**-***-678';
  assert.equal(L.phoneDiffersFromHint('0900-345-678', hint), false);
  assert.equal(L.phoneDiffersFromHint('0900345679', hint), true);
  assert.equal(L.phoneDiffersFromHint('0900345', hint), false, '還沒打完不提醒');
  assert.equal(L.phoneDiffersFromHint('0900345679', ''), false, '沒查到編號不提醒');

  const service = fs.readFileSync(path.join(ROOT, 'server/services/legacyStudentCode.js'), 'utf8');
  const serverVenues = JSON.parse(service.match(/LEGACY_CODE_VENUES = (\[[^\]]*\])/)[1].replace(/'/g, '"'));
  assert.deepEqual(L.LEGACY_CODE_VENUES, serverVenues, '前後端開放的場館要一致');

  console.log('PASS legacy_student_code_test');
})().catch((e) => { console.error(e); process.exitCode = 1; });
