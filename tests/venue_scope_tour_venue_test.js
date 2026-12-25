'use strict';
// 家長功能引導的示範場館：有館別且可用時用自己的館別，否則沿用預設館，但不跨定價區。
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

(async () => {
  const { parentTourVenue, tourText, parentTopicPlan } = await import(pathToFileURL(
    path.join(__dirname, '../client/liff/src/utils/parentTopicTours.mjs')).href);
  const list = [
    { id: 'X1', name: '新北高中', pricing_zone_id: 1, purchasable: true },
    { id: 'X2', name: '虛構一館', pricing_zone_id: 1, purchasable: true },
    { id: 'X3', name: '虛構二館', pricing_zone_id: 1, purchasable: false },
    { id: 'Y1', name: '虛構三館', pricing_zone_id: 2, purchasable: true },
    { id: 'Z1', name: '虛構四館', pricing_zone_id: 3, purchasable: false },
    { id: 'N1', name: '虛構五館', pricing_zone_id: null, purchasable: false },
  ];
  const pick = (home, venues = list) => parentTourVenue(venues, home)?.id ?? null;

  assert.equal(pick('X2'), 'X2', '館別可用：用自己的館別');
  assert.equal(pick('Y1'), 'Y1', '另一區的家長用自己的館別');
  assert.equal(pick(null), 'X1', '沒填館別：維持新北高中');
  assert.equal(pick('CLOSED'), 'X1', '查不到館別：維持新北高中');
  assert.equal(pick('X3'), 'X1', '館別未開放但同區：仍用新北高中');
  assert.equal(pick('Z1'), null, '館別未開放且不同區：不改用新北高中');
  assert.equal(pick('N1'), null, '館別沒有定價區：不改用新北高中');
  assert.equal(pick(null, list.slice(1)), null, '沒填館別且沒有新北高中：無法開始');
  assert.equal(pick(null, null), null);

  const titles = (name) => parentTopicPlan('parent-enroll').steps.map((s) => tourText(s.title + s.text, name)).join('');
  assert.ok(titles('虛構三館').includes('點「虛構三館」'));
  assert.ok(!titles('虛構三館').includes('新北高中'), '步驟文字跟著示範場館');
  assert.ok(titles(undefined).includes('點「新北高中」'), '沒有場館名稱時維持原文字');
  console.log('venue_scope_tour_venue_test: ok');
})().catch((err) => { console.error(err); process.exitCode = 1; });
