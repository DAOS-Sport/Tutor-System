'use strict';
const fs = require('fs');
const crypto = require('crypto');
const { scopeBranch } = require('./scope');

function readExport(path) {
  const bytes = fs.readFileSync(path);
  let parsed;
  try { parsed = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); }
  catch { throw new Error('匯出檔不是有效的 JSON'); }
  const courses = Array.isArray(parsed) ? parsed : parsed.courses;
  if (!Array.isArray(courses)) throw new Error('匯出格式需包含完整 courses 陣列');
  const ids = new Set();
  for (const course of courses) {
    if (!course || typeof course.id !== 'string' || !course.id || !course.raw || typeof course.raw !== 'object' || Array.isArray(course.raw) || !Array.isArray(course.records) || !course.sync || typeof course.sync.checked !== 'boolean') {
      throw new Error('每筆課程需有 id、raw、records 與 sync.checked；請確認是完整匯出');
    }
    if (ids.has(course.id)) throw new Error('匯出有重複課程 ID');
    ids.add(course.id);
  }
  return { digest: crypto.createHash('sha256').update(bytes).digest('hex'), courses };
}
function summarize(courses) {
  const out = { packages: courses.length, records: 0, total: 0, used: 0, remaining: 0, lights: {}, statuses: {}, venueCounts: {} };
  for (const c of courses) {
    out.records += c.records.length;
    for (const key of ['total', 'used', 'remaining']) out[key] += Number(c[key]) || 0;
    const venue = scopeBranch(c) || '僅管理員';
    out.venueCounts[venue] = (out.venueCounts[venue] || 0) + 1;
    for (const [field, target] of [['light', 'lights'], ['status', 'statuses']]) {
      const value = String(c[field] || '未標示');
      out[target][value] = (out[target][value] || 0) + 1;
    }
  }
  return out;
}
function packageData(course) {
  const { records, sync, ...data } = course;
  return data;
}
module.exports = { readExport, summarize, packageData };
