'use strict';
// 家長端首頁、體驗課、教練清單的場館判斷。
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

(async () => {
  const { homeVenueScope, loadHomeVenueScope, listTypesForHome, coachListErrorMessage } = await import(pathToFileURL(
    path.join(__dirname, '../client/liff/src/utils/homeVenue.mjs')).href);
  const venues = [
    { id: 'A1', pricing_zone_id: 1 },
    { id: 'N1', pricing_zone_id: null },
  ];
  const none = { venueId: null, closed: false };

  assert.deepEqual(homeVenueScope(venues, 'A1'), { venueId: 'A1', closed: false });
  assert.deepEqual(homeVenueScope(venues, 'N1'), { venueId: 'N1', closed: true }, '館別還沒有定價區：不能退回顯示別區');
  assert.deepEqual(homeVenueScope(venues, null), none, '沒填館別：維持原本行為');
  assert.deepEqual(homeVenueScope(venues, 'CLOSED'), none, '館別已停用（不在清單）：維持原本行為');
  assert.deepEqual(homeVenueScope([{ id: 'X' }], 'X'), none, '後端沒回定價區欄位（舊版）：維持原本行為');

  let calls = 0;
  const listVenues = async () => { calls += 1; return venues; };
  assert.deepEqual(await loadHomeVenueScope(listVenues, ''), none);
  assert.equal(calls, 0, '沒填館別不必查場館清單');
  assert.deepEqual(await loadHomeVenueScope(listVenues, 'A1'), { venueId: 'A1', closed: false });

  const asked = [];
  const listTypes = async (venueId) => { asked.push(venueId); return ['課別']; };
  assert.deepEqual(await listTypesForHome(none, listTypes), ['課別']);
  assert.deepEqual(await listTypesForHome({ venueId: 'A1', closed: false }, listTypes), ['課別']);
  assert.deepEqual(await listTypesForHome({ venueId: 'N1', closed: true }, listTypes), []);
  assert.deepEqual(asked, [null, 'A1']);

  assert.equal(coachListErrorMessage({ response: { data: { code: 'COURSE_TYPE_NOT_IN_ZONE' } } }), '這個場館沒有開設這個課別');
  assert.equal(coachListErrorMessage(new Error('x')), '教練清單載入失敗');
  // 網址直接帶場館（舊連結、別人轉傳）
  const { venueOutOfParentZone } = await import(pathToFileURL(
    path.join(__dirname, '../client/liff/src/utils/venueZone.mjs')).href);
  const zoned = [...venues, { id: 'A2', pricing_zone_id: 1 }, { id: 'B1', pricing_zone_id: 2 }];
  for (const [target, home, want] of [
    ['B1', 'A1', true], ['A1', 'N1', true], ['N1', 'A1', true],
    ['A2', 'A1', false], ['A1', 'A1', false], ['N1', 'N1', false],
    ['B1', null, false], ['B1', 'CLOSED', false], ['CLOSED', 'A1', false],
  ]) assert.equal(venueOutOfParentZone(zoned, target, home), want, `${home} → ${target}`);

  // 頁面有沒有真的接上（畫面本身沒有元件測試環境，只能查原始碼）
  const source = (file) => require('node:fs').readFileSync(path.join(__dirname, '../client/liff/src', file), 'utf8');
  const home = source('pages/HomePage.jsx');
  assert.match(home, /promotionsApi\.list\(scope\.venueId\)/);
  assert.match(home, /listTypesForHome\(scope, courseTypesApi\.listActive\)/);
  assert.match(source('pages/RegisterPage.jsx'), /if \(picked\.blocked\) \{\s*return \{\s*url: `\/coaches\?/);
  assert.match(source('pages/CoachListPage.jsx'), /venueOutOfParentZone\(venues, venueId, homeVenueId\)/);
  assert.match(source('hooks/useEnrollmentBoot.js'), /venueOutOfParentZone\(venues, venueId, homeVenueId\)/);
  assert.match(source('pages/EnrollmentPage.jsx'), /homeVenueId: homeOrArea\(parent\?\.primary_venue_id\)/);
  assert.match(source('components/TopicFeatureTour.jsx'), /courseTypesApi\.listActive\(listedVenue\.id\)/);
  console.log('venue_scope_parent_home_ui_test: ok');
})().catch((err) => { console.error(err); process.exitCode = 1; });
