'use strict';
const fs = require('fs');
const crypto = require('crypto');
const { scopeBranch } = require('./scope');

const CLOSED_BY_COACH_STATUS = '不轉（教練回報結案）';

function isClosedByCoach(course) {
  return Boolean(course?.closedByCoach) || String(course?.status || '').trim() === CLOSED_BY_COACH_STATUS;
}

// 教練回報結案的包剩餘固定為 0，櫃台覆寫值也不生效。
function effectiveRemaining(data, overrides = {}) {
  if (isClosedByCoach(data) || isClosedByCoach(overrides)) return 0;
  return Object.hasOwn(overrides, 'remaining') ? overrides.remaining : data.remaining;
}

function closedRemainingEditError(item, changes) {
  if (!isClosedByCoach(item) || !Object.hasOwn(changes, 'remaining') || Number(changes.remaining) === 0) return null;
  return '教練回報結案的課程包剩餘固定為 0';
}

function normalizeCourse(course) {
  if (!isClosedByCoach(course)) return course;
  if (
    course.closedByCoach === true &&
    course.status === CLOSED_BY_COACH_STATUS &&
    course.light === '紅' &&
    course.remaining === 0
  ) {
    return course;
  }
  return {
    ...course,
    closedByCoach: true,
    status: CLOSED_BY_COACH_STATUS,
    light: '紅',
    remaining: 0,
  };
}

function validateCourse(course) {
  if (
    !course ||
    typeof course.id !== 'string' ||
    !course.id ||
    !course.raw ||
    typeof course.raw !== 'object' ||
    Array.isArray(course.raw) ||
    !Array.isArray(course.records) ||
    !course.sync ||
    typeof course.sync.checked !== 'boolean'
  ) {
    throw new Error('每筆課程需有 id、raw、records 與 sync.checked；請確認是完整匯出');
  }
}

function extractMetadata(parsed) {
  const s = parsed && !Array.isArray(parsed) && parsed.summary && typeof parsed.summary === 'object' ? parsed.summary : null;
  if (!s) return null;
  const inner = s.summary && typeof s.summary === 'object' ? s.summary : {};
  const guide = Array.isArray(s.guide)
    ? s.guide
        .filter((row) => Array.isArray(row) && row.length >= 2)
        .map(([k, v]) => [String(k ?? ''), String(v ?? '')])
    : [];
  return {
    sourceName: typeof s.name === 'string' ? s.name : null,
    sourceImportedAt: typeof s.importedAt === 'string' ? s.importedAt : null,
    usageRows: Number.isFinite(Number(inner.usageRows)) ? Number(inner.usageRows) : null,
    usedRecords: Number.isFinite(Number(inner.usedRecords)) ? Number(inner.usedRecords) : null,
    remainingRecords: Number.isFinite(Number(inner.remainingRecords)) ? Number(inner.remainingRecords) : null,
    expiredRecords: Number.isFinite(Number(inner.expiredRecords)) ? Number(inner.expiredRecords) : null,
    issuePackages: Number.isFinite(Number(inner.issuePackages)) ? Number(inner.issuePackages) : null,
    orphanRowsCount: Array.isArray(inner.orphanRows) ? inner.orphanRows.length : 0,
    ambiguousRowsCount: Array.isArray(inner.ambiguousRows) ? inner.ambiguousRows.length : 0,
    legacyPackages: Number.isFinite(Number(inner.legacyPackages)) ? Number(inner.legacyPackages) : 0,
    guide,
  };
}

function parseSettlementJson(parsed) {
  const packages = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.packages)
      ? parsed.packages
      : Array.isArray(parsed?.courses)
        ? parsed.courses
        : null;
  if (!Array.isArray(packages)) throw new Error('結案匯出格式需包含 packages 或 courses 陣列');
  const lessons = Array.isArray(parsed?.lessons) ? parsed.lessons : [];
  const lessonsByPkg = new Map();
  for (const lesson of lessons) {
    const key = String(lesson.packageId || lesson.courseId || '');
    if (!key) continue;
    if (!lessonsByPkg.has(key)) lessonsByPkg.set(key, []);
    const { packageId, oldId, ...rest } = lesson;
    lessonsByPkg.get(key).push(rest);
  }
  const ids = new Set();
  const normalized = packages.map((pkg) => {
    const records = Array.isArray(pkg.records) && pkg.records.length > 0
      ? pkg.records
      : (lessonsByPkg.get(String(pkg.id)) || []);
    const merged = normalizeCourse({
      ...pkg,
      closedByCoach: true,
      records,
      sync: pkg.sync && typeof pkg.sync.checked === 'boolean'
        ? pkg.sync
        : { checked: false, checked_at: null, checked_by: null, checked_by_label: null },
    });
    validateCourse(merged);
    if (ids.has(merged.id)) throw new Error('結案匯出有重複課程 ID');
    ids.add(merged.id);
    return merged;
  });
  return normalized;
}

function parseSettlementExport(bytes) {
  let parsed;
  try { parsed = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); }
  catch { throw new Error('結案匯出檔不是有效的 JSON'); }
  const courses = parseSettlementJson(parsed);
  return { digest: crypto.createHash('sha256').update(bytes).digest('hex'), courses };
}

function mergeSettlementCourses(baseCourses, settlementCourses) {
  const byId = new Map(baseCourses.map((c, idx) => [c.id, idx]));
  const result = [...baseCourses];
  let updated = 0;
  let added = 0;
  for (const sc of settlementCourses) {
    const idx = byId.get(sc.id);
    if (idx === undefined) {
      result.push(normalizeCourse(sc));
      byId.set(sc.id, result.length - 1);
      added++;
    } else {
      const existing = result[idx];
      const existingAt = existing.sync?.checked_at ? Date.parse(existing.sync.checked_at) : 0;
      const incomingAt = sc.sync?.checked_at ? Date.parse(sc.sync.checked_at) : 0;
      const chosenSync = incomingAt > existingAt ? sc.sync : existing.sync;
      result[idx] = normalizeCourse({
        ...existing,
        ...sc,
        records: sc.records.length > 0 ? sc.records : existing.records,
        sync: chosenSync,
      });
      updated++;
    }
  }
  return { courses: result, updated, added };
}

function readSettlementExport(filePath) {
  return parseSettlementExport(fs.readFileSync(filePath));
}

function parseExport(bytes, settlementBytes) {
  let parsed;
  try { parsed = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); }
  catch { throw new Error('匯出檔不是有效的 JSON'); }
  const rawCourses = Array.isArray(parsed) ? parsed : parsed?.courses;
  if (!Array.isArray(rawCourses)) throw new Error('匯出格式需包含完整 courses 陣列');
  const ids = new Set();
  const courses = rawCourses.map((course) => {
    validateCourse(course);
    if (ids.has(course.id)) throw new Error('匯出有重複課程 ID');
    ids.add(course.id);
    return normalizeCourse(course);
  });
  const hash = crypto.createHash('sha256').update(bytes);
  let finalCourses = courses;
  let settlementMerge = null;
  if (settlementBytes) {
    hash.update(settlementBytes);
    const settlement = parseSettlementExport(settlementBytes);
    const merged = mergeSettlementCourses(courses, settlement.courses);
    finalCourses = merged.courses;
    settlementMerge = { total: settlement.courses.length, updated: merged.updated, added: merged.added };
  }
  return {
    digest: hash.digest('hex'),
    courses: finalCourses,
    metadata: extractMetadata(parsed),
    settlementMerge,
  };
}

function readExport(filePath, { settlementPath } = {}) {
  return parseExport(fs.readFileSync(filePath), settlementPath ? fs.readFileSync(settlementPath) : null);
}

function summarize(courses) {
  const out = {
    packages: courses.length,
    records: 0,
    total: 0,
    used: 0,
    expired: 0,
    remaining: 0,
    lights: {},
    statuses: {},
    venueCounts: {},
    closedByCoach: {
      packages: 0,
      records: 0,
      total: 0,
      used: 0,
      remaining: 0,
      recordUsed: 0,
      recordRemaining: 0,
      recordSubstitute: 0,
    },
  };
  for (const c of courses) {
    const recs = Array.isArray(c.records) ? c.records : [];
    out.records += recs.length;
    for (const key of ['total', 'used', 'expired', 'remaining']) out[key] += Number(c[key]) || 0;
    const venue = scopeBranch(c) || '僅管理員';
    out.venueCounts[venue] = (out.venueCounts[venue] || 0) + 1;
    for (const [field, target] of [['light', 'lights'], ['status', 'statuses']]) {
      const value = String(c[field] || '未標示');
      out[target][value] = (out[target][value] || 0) + 1;
    }
    if (isClosedByCoach(c)) {
      out.closedByCoach.packages++;
      out.closedByCoach.records += recs.length;
      out.closedByCoach.total += Number(c.total) || 0;
      out.closedByCoach.used += Number(c.used) || 0;
      out.closedByCoach.remaining += Number(c.remaining) || 0;
      for (const r of recs) {
        if (r.status === '已用') out.closedByCoach.recordUsed++;
        else if (r.status === '剩餘') out.closedByCoach.recordRemaining++;
        if (r.substitute) out.closedByCoach.recordSubstitute++;
      }
    }
  }
  return out;
}

function packageData(course) {
  const { records, sync, ...data } = course;
  return data;
}

module.exports = {
  CLOSED_BY_COACH_STATUS,
  isClosedByCoach,
  effectiveRemaining,
  closedRemainingEditError,
  normalizeCourse,
  parseExport,
  readExport,
  readSettlementExport,
  mergeSettlementCourses,
  summarize,
  packageData,
};
