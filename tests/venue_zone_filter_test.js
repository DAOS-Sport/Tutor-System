'use strict';
// 家長選場館：只列與自己館別同一個定價區、而且已開放報名的場館。
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

(async () => {
  const { venuesForParent } = await import(pathToFileURL(
    path.join(__dirname, '../client/liff/src/utils/venueZone.mjs')).href);
  const list = [
    { id: 'A1', pricing_zone_id: 1, purchasable: true },
    { id: 'A2', pricing_zone_id: 1, purchasable: true },
    { id: 'A3', pricing_zone_id: 1, purchasable: false },
    { id: 'B1', pricing_zone_id: 2, purchasable: true },
    { id: 'N1', pricing_zone_id: null, purchasable: false },
  ];
  const ids = (home, venues = list) => venuesForParent(venues, home).map((v) => v.id);

  assert.deepEqual(ids('A1'), ['A1', 'A2'], '同區場館都列，未開放的不列');
  assert.deepEqual(ids('B1'), ['B1'], '另一區只看得到自己那區');
  assert.deepEqual(ids('N1'), [], '館別還沒有定價區：不能退回顯示別區');
  assert.deepEqual(ids('A3'), ['A1', 'A2'], '自己的館別未開放，同區其他館仍可選');
  assert.deepEqual(ids(null), ['A1', 'A2', 'B1'], '沒填館別：維持原本全部列出');
  assert.deepEqual(ids('CLOSED'), ['A1', 'A2', 'B1'], '館別已停用（不在清單）：維持原本全部列出');
  assert.deepEqual(ids('A1', null), []);
  assert.deepEqual(ids('X', [{ id: 'X' }, { id: 'Y' }]), ['X', 'Y'], '後端沒回定價區欄位（舊版）：不過濾');
  console.log('venue_zone_filter_test: ok');
})().catch((err) => { console.error(err); process.exitCode = 1; });
