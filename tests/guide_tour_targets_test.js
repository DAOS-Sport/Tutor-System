'use strict';
// 教學每一步要框的位置，都必須真的存在於畫面原始碼。
// 付款頁改版時拿掉了發票選擇，教學還指著舊位置，家長就卡在第 10 步按不了「下一步」。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const SRC = path.join(__dirname, '../client/liff/src');
const load = (file) => import(pathToFileURL(path.join(SRC, 'utils', file)).href);

function screens(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) return screens(file);
    return file.endsWith('.jsx') ? [fs.readFileSync(file, 'utf8')] : [];
  });
}

(async () => {
  const { parentTopicPlans } = await load('parentTopicTours.mjs');
  const { tourSteps } = await load('guideTour.mjs');
  const source = screens(SRC).join('\n');

  const steps = Object.entries(parentTopicPlans).flatMap(([id, plan]) => plan.steps.map((step) => ({ id, ...step })));
  for (const step of [...steps, ...tourSteps('parent').map((s) => ({ id: '首頁引導', ...s }))]) {
    const where = `${step.id}「${step.title}」`;
    for (const [, attribute] of step.target.matchAll(/\[([\w-]+)/g)) {
      assert.match(source, new RegExp(`[\\s]${attribute}[\\s=>]`), `${where}找不到 ${attribute}`);
    }
    for (const [, id] of step.target.matchAll(/#([\w-]+)/g)) {
      assert.ok(source.includes(`id="${id}"`), `${where}找不到 #${id}`);
    }
    if (step.targetText) assert.ok(source.includes(step.targetText), `${where}找不到文字 ${step.targetText}`);
    assert.doesNotMatch(step.title + step.text, /DEMO|API|POST|token|mount|記憶體|係數/, `${where}要用家長看得懂的話`);
  }

  // 每個主題的最後一步要框住自己那一格；只寫 [data-guide-entry] 會永遠框到清單第一個「登入和改資料」。
  assert.ok(source.includes('data-guide-entry={lesson.id}'), '教學指南每一格要標出是哪個主題');
  for (const [id, plan] of Object.entries(parentTopicPlans)) {
    assert.equal(plan.steps.at(-1).target, `[data-guide-entry="${id}"]`, `${id} 最後一步框錯主題`);
  }

  const enroll = parentTopicPlans['parent-enroll'].steps.map((s) => s.target);
  assert.ok(enroll.indexOf('[data-guide-coupon]') < enroll.indexOf('[data-guide-bank]'), '先教折價券，再教繳費');
  assert.ok(enroll.includes('[data-guide-coupon]'));
  assert.ok(!parentTopicPlans['parent-trial'].steps.some((s) => s.target === '[data-guide-coupon]'), '試上沒有折價券欄位');
  console.log(`guide_tour_targets_test: ok（${steps.length} 步）`);
})().catch((err) => { console.error(err); process.exitCode = 1; });
