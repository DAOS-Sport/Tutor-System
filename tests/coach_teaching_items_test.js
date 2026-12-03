'use strict';
// 家長端「選擇教練」小卡名字下面的教學項目：Ragic H01 1006384（多選）。
// 鎖三件事：Ragic 值在邊界一次轉成 string[]、公開教練 API 帶出這個欄位、卡片畫出來的樣子。
// 同步寫入與 API 實際查詢在 coach_teaching_items_db_test.js（要真的 Postgres）。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { parseTeachingItems, extractH01TeachingItems } = require('../server/services/teachingItems');

const root = path.resolve(__dirname, '..');
let failures = 0;
function check(name, fn) {
  try { fn(); console.log('  ok   ' + name); } catch (e) { failures++; console.error('  FAIL ' + name + '\n       ' + e.message); }
}

check('解析：Ragic API 回的陣列照順序保留', () => {
  assert.deepEqual(parseTeachingItems(['游泳']), ['游泳']);
  assert.deepEqual(parseTeachingItems(['游泳', '籃球']), ['游泳', '籃球']);
});

check('解析：舊路徑的 | 字串、逗號字串（半形、全形、頓號）', () => {
  assert.deepEqual(parseTeachingItems('游泳|籃球'), ['游泳', '籃球']);
  assert.deepEqual(parseTeachingItems('游泳,籃球'), ['游泳', '籃球']);
  assert.deepEqual(parseTeachingItems('羽球，網球、伸展瑜伽'), ['羽球', '網球', '伸展瑜伽']);
  assert.deepEqual(parseTeachingItems(['游泳|籃球', '網球']), ['游泳', '籃球', '網球']);
});

check('解析：空值一律是空陣列', () => {
  for (const raw of ['', '   ', null, undefined, [], [''], [null, ' ']]) {
    assert.deepEqual(parseTeachingItems(raw), [], JSON.stringify(raw));
  }
});

check('解析：去空白、去重複，保留第一次出現的順序', () => {
  assert.deepEqual(parseTeachingItems([' 游泳 ', '籃球', '游泳']), ['游泳', '籃球']);
  assert.deepEqual(parseTeachingItems('網球| 網球 |羽球'), ['網球', '羽球']);
});

check('取值：中文欄名與 Field ID 兩種鍵都讀', () => {
  assert.deepEqual(extractH01TeachingItems({ 教學項目: ['游泳', '籃球'] }), ['游泳', '籃球']);
  assert.deepEqual(extractH01TeachingItems({ 1006384: '羽球|網球' }), ['羽球', '網球']);
});

check('取值：欄位清空回空陣列，欄位不在資料裡回 null（不知道≠沒有）', () => {
  assert.deepEqual(extractH01TeachingItems({ 教學項目: '' }), []);
  assert.equal(extractH01TeachingItems({ 姓名: '假教練' }), null);
  assert.equal(extractH01TeachingItems(null), null);
});

check('公開教練 API 白名單帶出 teaching_items', () => {
  const src = fs.readFileSync(path.join(root, 'server/routes/coaches.js'), 'utf8');
  const list = src.match(/const PUBLIC_COACH_FIELDS = \[([\s\S]*?)\];/);
  assert.ok(list, '掃描失效：取不到 PUBLIC_COACH_FIELDS');
  assert.ok(/'teaching_items'/.test(list[1]), '白名單沒有 teaching_items，家長端拿不到');
  const select = require('../server/services/coachVenueScope').COACH_STAFF_PROFILE_SELECT;
  assert.match(select, /\bc\.teaching_items\b/, 'COACH_STAFF_PROFILE_SELECT 沒選 teaching_items，白名單會無聲跳過');
});

// 實際渲染 CoachCard，看家長看得到的標籤（同 coach_card_group_total_test 的作法）。
const appRequire = createRequire(path.join(root, 'client/admin/package.json'));
const React = appRequire('react');
const { renderToStaticMarkup } = appRequire('react-dom/server');
const { buildSync } = appRequire('esbuild');
const bundled = buildSync({
  entryPoints: [path.join(root, 'client/liff/src/components/CoachCard.jsx')],
  bundle: true, write: false, format: 'cjs', platform: 'node', loader: { '.js': 'jsx' }, external: ['react'],
}).outputFiles[0].text;
const mod = { exports: {} };
new Function('module', 'exports', 'require', bundled)(mod, mod.exports, (n) => (n === 'react' ? React : require(n)));
const CoachCard = mod.exports.default;

const html = (coach) => renderToStaticMarkup(React.createElement(CoachCard, {
  coach: { id: 'c1', name: '合成教練', multiplier: 1, pricing_multiplier: 1, ...coach },
  basePrice: 3750, sessionsPerPeriod: 6, onSelect() {},
}));
// 教學項目列使用 mt-1，個人標籤列使用 mt-1.5；每個項目取文字與圖示。
const itemRow = (markup) => [...markup.matchAll(/<div class="([^"]*)">((?:(?!<div).)*?)<\/div>/g)]
  .find((m) => m[1].split(' ').includes('mt-1'));
const chips = (markup) => {
  const row = itemRow(markup);
  return row ? row[2].split(/<span class="rounded-md [^"]*">/).slice(1).map((s) => s.replace(/<[^>]+>/g, '')) : [];
};

check('卡片：多值保留順序，已知項目帶圖示', () => {
  const markup = html({ teaching_items: ['游泳', '籃球', '羽球', '網球', '伸展瑜伽'] });
  assert.deepEqual(chips(markup), ['游泳🏊', '籃球🏀', '羽球🏸', '網球🎾', '伸展瑜伽🧘']);
});

check('卡片：不認得的項目只顯示文字', () => {
  assert.deepEqual(chips(html({ teaching_items: ['桌球', '游泳'] })), ['桌球', '游泳🏊']);
});

check('卡片：窄螢幕的項目列與超長項目可換行', () => {
  const row = itemRow(html({ teaching_items: ['游泳', '籃球'] }));
  assert.ok(row, '找不到教學項目列');
  assert.match(row[1], /\bflex-wrap\b/);
  assert.doesNotMatch(row[1], /\boverflow-hidden\b/);
  assert.match(row[2], /\bmax-w-full\b/);
  assert.match(row[2], /\bbreak-words\b/);
  assert.doesNotMatch(row[2], /\bwhitespace-nowrap\b/);
});

check('卡片：沒有值就不畫這一列', () => {
  for (const coach of [{ teaching_items: [] }, { teaching_items: null }, {}]) {
    assert.deepEqual(chips(html(coach)), [], JSON.stringify(coach));
  }
});

check('卡片：「待分配」占位教練不顯示教學項目', () => {
  assert.deepEqual(chips(html({ is_placeholder: true, name: '待分配', teaching_items: ['游泳'] })), []);
});

if (failures) { console.error(`coach_teaching_items_test: ${failures} FAIL`); process.exit(1); }
console.log('PASS 教學項目：Ragic 多選值解析成陣列、公開 API 帶出、選擇教練小卡畫成標籤');
