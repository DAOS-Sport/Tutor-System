'use strict';
// 家長清單「家庭」欄：由別館管理的家庭只顯示一行說明。
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

(async () => {
  const { familyCell } = await import(pathToFileURL(
    path.join(__dirname, '../client/admin/src/utils/familyCell.mjs')).href);

  assert.equal(familyCell(null), null, '沒有家庭');
  assert.deepEqual(familyCell({ managed_elsewhere: true }), { title: '由其他場館管理', owner: false, rebind: false },
    '不能顯示「—的家庭」或 LINE 需重新綁定');
  assert.deepEqual(familyCell({ owner_name: '虛構戶長', size: 2, role: 'owner', line_bound: true }),
    { title: '虛構戶長的家庭・2 人', owner: true, rebind: false });
  assert.deepEqual(familyCell({ owner_name: null, size: 3, role: 'member', line_bound: false }),
    { title: '—的家庭・3 人', owner: false, rebind: true });
  console.log('venue_scope_family_cell_test: ok');
})().catch((err) => { console.error(err); process.exitCode = 1; });
