'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { filterCoaches, getTeachingItemOptions } = require('../client/liff/src/utils/coachFilters.mjs');

const coaches = [
  { id: 'senior-swim', name: '合成 Alex', multiplier: '1.3', teaching_items: ['游泳', '籃球'] },
  { id: 'senior-tennis', name: '合成 Sky', pricing_multiplier: 1.2, teaching_items: ['網球'] },
  { id: 'regular-swim', name: '合成 Alex', multiplier: 1, teaching_items: ['游泳'] },
  { id: 'regular-empty', name: '合成 River', teaching_items: [] },
  { id: 'regular-missing', name: '合成 Lake' },
  { id: 'regular-null', name: '合成 Bay', teaching_items: null },
  { id: 'placeholder', name: '待分配', is_placeholder: true, teaching_items: ['桌球'] },
];

const ids = (filters) => filterCoaches(coaches, filters).map((coach) => coach.id);

test('分類、項目、姓名同時符合才保留，姓名比對忽略空白與大小寫', () => {
  assert.deepEqual(ids({ level: 'senior', item: '游泳', name: ' 合 成 a L e X ' }), ['senior-swim']);
  assert.deepEqual(ids({ level: 'regular', item: '游泳', name: 'alex' }), ['regular-swim']);
  assert.deepEqual(ids({ level: 'senior', item: '游泳', name: 'sky' }), []);
});

test('各條件可獨立使用，教學項目採完整名稱比對', () => {
  assert.deepEqual(ids({ level: 'senior' }), ['senior-swim', 'senior-tennis']);
  assert.deepEqual(ids({ item: '游泳' }), ['senior-swim', 'regular-swim']);
  assert.deepEqual(ids({ name: 'alex' }), ['senior-swim', 'regular-swim']);
  assert.deepEqual(ids({ item: '泳' }), []);
});

test('未選項目時保留缺少項目、空陣列及待分配，指定項目時排除', () => {
  assert.deepEqual(ids({ item: '' }), coaches.map((coach) => coach.id));
  assert.deepEqual(ids({ item: '桌球' }), []);
});

test('選項取自教練實際項目、去重並維持順序，空資料產生空清單', () => {
  assert.deepEqual(getTeachingItemOptions(coaches), ['游泳', '籃球', '網球']);
  assert.deepEqual(getTeachingItemOptions(coaches.slice(3, 6)), []);
  assert.deepEqual(getTeachingItemOptions([]), []);
  assert.deepEqual(filterCoaches([]), []);
});

test('同項目的大小寫變體共用第一種寫法，選它能找到兩位教練', () => {
  const supCoaches = [
    { id: 'synthetic-a', name: '合成甲教練', teaching_items: ['SUP'] },
    { id: 'synthetic-b', name: '合成乙教練', teaching_items: ['sup', ' sup '] },
  ];
  const options = getTeachingItemOptions(supCoaches);
  assert.deepEqual(
    { options, coaches: filterCoaches(supCoaches, { item: options[0] }) },
    { options: ['SUP'], coaches: supCoaches },
  );
  assert.deepEqual(filterCoaches(supCoaches, { item: ' SuP ' }), supCoaches);
});
