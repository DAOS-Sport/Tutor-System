'use strict';
// 後台「地區」切換：哪些頁面跟著切換、哪些請求帶上所選地區、選項怎麼顯示。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

(async () => {
  const Z = await import(pathToFileURL(path.join(__dirname, '../client/admin/src/utils/zoneScope.mjs')).href);

  // 只有管理職能切換
  assert.deepEqual(['admin', 'manager', 'staff', 'lifeguard', null].map(Z.canSwitchZone), [true, true, false, false, false]);

  // 側欄這三組的每一頁都要跟著切換；以後在這三組加頁面而沒登記，這裡會紅。
  const sidebar = fs.readFileSync(path.join(__dirname, '../client/admin/src/components/Sidebar.jsx'), 'utf8').replace(/\r/g, '');
  for (const title of ['客戶資料管理', '報名與對帳', '場館營運']) {
    const start = sidebar.indexOf(`title: '${title}'`);
    assert.ok(start > 0, title);
    const block = sidebar.slice(start, sidebar.indexOf('],\n  },', start));
    const paths = [...block.matchAll(/\bto: '([^']+)'/g)].map((m) => m[1]);
    assert.ok(paths.length >= 3, title);
    for (const p of paths) assert.equal(Z.isZonePage(p), true, `${title} ${p}`);
  }
  // 設定類頁面要看得到全部場館，不能被切換影響（員工頁少載入場館，存檔會漏掉）。
  for (const p of ['/staff', '/venues', '/course-types', '/promotions', '/settings', '/course-intros', '/ragic-status', '/']) {
    assert.equal(Z.isZonePage(p), false, p);
  }
  assert.equal(Z.isZonePage('/admin/reconcile/legacy-lookup'), true);
  assert.equal(Z.isZonePage('/admin/checkin-modes-other'), false, '只比對完整路徑段');

  // 選擇跟著「帳號＋瀏覽器分頁」走
  const mem = new Map();
  const store = { getItem: (k) => (mem.has(k) ? mem.get(k) : null), setItem: (k, v) => mem.set(k, v), removeItem: (k) => mem.delete(k) };
  Z.saveZone(store, 'u1', 2);
  assert.equal(Z.readZone(store, 'u1'), '2');
  assert.equal(Z.readZone(store, 'u2'), '', '換帳號登入不沿用上一個人的選擇');
  Z.saveZone(store, 'u1', '');
  assert.equal(Z.readZone(store, 'u1'), '');
  assert.equal(Z.readZone({ getItem() { throw new Error('blocked'); } }, 'u1'), '', '瀏覽器擋儲存時不壞頁');

  // 只有讀取、而且在會切換的頁面才帶
  const h = (o) => Z.zoneHeaderFor({ user: { id: 'u1', role: 'manager' }, zone: '2', method: 'get', pathname: '/admin/enrollments', ...o });
  assert.equal(h({}), '2');
  assert.equal(h({ method: undefined }), '2');
  assert.equal(h({ method: 'post' }), '');
  assert.equal(h({ pathname: '/admin/staff' }), '');
  assert.equal(h({ zone: '' }), '');
  assert.equal(h({ user: { id: 'u1', role: 'staff' } }), '');
  assert.equal(h({ user: null }), '');

  // 選項：兩區以上才能切；只有一區顯示名稱；所選的區已不存在就回到全部
  const zones = [{ id: 1, name: '三蘆' }, { id: 2, name: '竹科' }];
  assert.deepEqual(Z.zoneView(zones, '2'), { mode: 'switch', zone: '2', name: '竹科' });
  assert.deepEqual(Z.zoneView(zones, '9'), { mode: 'switch', zone: '', name: '全部地區' });
  assert.deepEqual(Z.zoneView([zones[1]], ''), { mode: 'label', zone: '', name: '竹科' });
  assert.deepEqual(Z.zoneView([], ''), { mode: 'none', zone: '', name: '' });

  // 內容區的重掛鍵：跟著「實際帶出去的地區」走，不等選項載入；不分地區的頁面不重掛，填到一半的表單才不會消失。
  assert.equal(Z.contentKey('/enrollments', '2'), '2');
  assert.equal(Z.contentKey('/enrollments', ''), '');
  assert.equal(Z.contentKey('/settings', '2'), '');
  console.log('admin_zone_switch_ui_test PASS');
})().catch((e) => { console.error(e); process.exit(1); });
