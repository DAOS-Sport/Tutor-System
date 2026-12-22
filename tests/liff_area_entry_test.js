// 地區專用網址（?area=場館代號）：從竹科網址進來的家長，選館與品項只剩竹科。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const SRC = path.join(__dirname, '../client/liff/src');
const read = (p) => fs.readFileSync(path.join(SRC, p), 'utf8');
const memory = () => {
  const m = new Map();
  return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, v), removeItem: (k) => m.delete(k) };
};

(async () => {
  const A = await import(pathToFileURL(path.join(SRC, 'utils/areaEntry.mjs')).href);
  const venues = [
    { id: 'S1', name: '三區一館', pricing_zone_id: 1 }, { id: 'S2', name: '三區二館', pricing_zone_id: 1 },
    { id: 'H1', name: '竹區一館', pricing_zone_id: 2 }, { id: 'N1', name: '未設定館', pricing_zone_id: null },
  ];
  const ids = (l) => l.map((v) => v.id);

  const s = memory();
  A.captureArea('?area=H1&x=1', s);
  assert.equal(A.readArea(s), 'H1');
  A.captureArea('?phone=1', s);
  assert.equal(A.readArea(s), 'H1', '換頁、LINE 驗證轉回來後網址沒有參數，仍要記得');
  A.captureArea('?area=<script>', s);
  assert.equal(A.readArea(s), 'H1', '不像場館代號的值不收');
  A.clearArea(s);
  assert.equal(A.readArea(s), '');
  assert.equal(A.readArea({ getItem() { throw new Error('禁用儲存'); } }), '', '瀏覽器不給存時當作一般網址');

  assert.deepEqual(ids(A.areaVenues(venues, 'H1')), ['H1'], '只留同一區');
  assert.deepEqual(ids(A.areaVenues(venues, 'S1')), ['S1', 'S2']);
  assert.deepEqual(ids(A.areaVenues(venues, 'H1', 'S1')), ['S1', 'H1'], '自己目前的館別要留著，不然表單會變空白');
  for (const none of ['', 'ZZ', 'N1']) assert.equal(A.areaVenues(venues, none).length, 4, '沒帶、打錯、沒設定地區：照原本全列');

  assert.equal(A.homeOrArea('S1', 'H1'), 'S1', '帳號已有館別時以帳號為準（後端下單也看這個）');
  assert.equal(A.homeOrArea(null, 'H1'), 'H1', '還沒填館別就用網址的地區');
  assert.deepEqual(A.areaMismatch(venues, 'S1', 'H1'), { area: '竹區一館', home: '三區一館' });
  for (const [home, area] of [['H1', 'H1'], [null, 'H1'], ['S1', ''], ['S1', 'S2'], ['S1', 'ZZ']]) {
    assert.equal(A.areaMismatch(venues, home, area), null, `${home}/${area}`);
  }

  assert.match(read('main.jsx'), /function mount\(\) \{\s*captureArea\(window\.location\.search\)/, 'LIFF 初始化後才有真正的網址參數');
  for (const p of ['pages/HomePage.jsx', 'pages/TrialSelectPage.jsx', 'pages/VenueSelectPage.jsx', 'pages/CoachListPage.jsx',
    'pages/EnrollmentPage.jsx', 'components/TopicFeatureTour.jsx']) {
    assert.match(read(p), /homeOrArea\((parent|user\?\.data)\?\.primary_venue_id\)/, `${p} 要吃到網址的地區`);
  }
  for (const p of ['pages/RegisterPage.jsx', 'pages/ProfilePage.jsx']) assert.match(read(p), /areaVenues\(venues/, p);
  console.log('liff_area_entry_test: PASS');
})().catch((e) => { console.error(e); process.exit(1); });
