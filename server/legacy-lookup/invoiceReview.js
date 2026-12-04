'use strict';
const { isClosedByCoach } = require('./export');

const SYNC_WARNING_OR_ERROR = new Set(['UNCHECKED_FOUND', 'PARTIAL', 'CHECKED_MISSING', 'AMBIGUOUS']);

function normalizeText(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\-()（）]/g, '');
}

function invoiceKey(row) {
  const value = String(row?.raw?.['發票號碼'] ?? '')
    .normalize('NFKC')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
  return /^[A-Z]{2}[0-9]{8}$/.test(value) ? value : null;
}

function extractCandidateInvoices(row) {
  const mapping = String(row?.raw?.['發票對應'] ?? '').trim();
  if (!mapping.startsWith('待確認')) return { candidates: [], count: 0 };
  const matches = mapping.match(/(?:[A-Z]{2}\d{8}|XC-\d+)/g) || [];
  const candidates = [...new Set(matches)];
  const dayCountMatch = mapping.match(/當天\s*(\d+)\s*筆結帳/);
  const count = candidates.length || (dayCountMatch ? Number(dayCountMatch[1]) : 0);
  return { candidates, count };
}

function invoiceDisplayMeta(row) {
  const key = invoiceKey(row);
  const rawInvoice = String(row?.raw?.['發票號碼'] ?? '').trim();
  const checkVal = String(row?.raw?.['發票號碼檢核'] ?? '').trim();
  const mapping = String(row?.raw?.['發票對應'] ?? '').trim();
  const reason = String(row?.reason ?? '');
  const isWrong = checkVal.includes('格式不對') || reason.includes('發票號碼舊系統打錯');
  const isInferred = mapping.includes('推算');
  const { candidates, count: candidateCount } = extractCandidateInvoices(row);
  const isPending = !key && mapping.startsWith('待確認');
  return {
    key,
    rawInvoice,
    isWrong,
    isInferred,
    isPending,
    candidates,
    candidateCount,
  };
}

function formatDateSlash(value) {
  const s = String(value ?? '').trim();
  if (!s) return '';
  return s.replace(/^(\d{4})-(\d{2})-(\d{2})/, '$1/$2/$3');
}

function splitReasons(row) {
  const rawReason = String(row?.reason ?? '').trim();
  if (!rawReason) return [];
  return rawReason
    .split(/[、]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

// 櫃台改過電話（含清空）就用改後的值；沒改過才退回原始匯出欄位
function effectivePhone(p) {
  if (p?.overrides && Object.hasOwn(p.overrides, 'phone')) return String(p.overrides.phone ?? '');
  return p?.phone || p?.raw?.['電話'] || '';
}

function compareFieldAcrossMembers(members, getter, required) {
  const vals = members.map((m) => normalizeText(getter(m)));
  const nonEmpty = [...new Set(vals.filter(Boolean))];
  if (nonEmpty.length > 1) {
    return { status: 'conflict', message: '來源值不同，停止合併' };
  }
  if (nonEmpty.length === 0) {
    return required
      ? { status: 'incomplete', message: '有資料未填，待人工確認' }
      : { status: 'empty', message: '來源皆未提供' };
  }
  if (vals.some((v) => !v)) {
    return { status: 'incomplete', message: '有資料未填，待人工確認' };
  }
  return { status: 'ok', message: '各筆一致' };
}

function evaluateInvoiceGroup(members) {
  const list = Array.isArray(members) ? members : [];
  const lightCounts = { 綠: 0, 黃: 0, 紅: 0 };
  for (const m of list) {
    if (isClosedByCoach(m) || m.light === '紅') lightCounts['紅']++;
    else if (m.light === '黃') lightCounts['黃']++;
    else if (m.light === '綠') lightCounts['綠']++;
  }

  const checks = [
    {
      key: 'invoice',
      label: '發票號碼',
      // 與分組同一套正規化；格式不合時退回原值比對，畫面仍顯示原值
      ...compareFieldAcrossMembers(list, (m) => invoiceKey(m) || m.raw?.['發票號碼'], true),
    },
    {
      key: 'transaction',
      label: '交易編號',
      ...compareFieldAcrossMembers(list, (m) => m.raw?.['交易編號'], true),
    },
    {
      key: 'date',
      label: '購買日期',
      ...compareFieldAcrossMembers(list, (m) => m.date || m.raw?.['購買日'], true),
    },
    {
      key: 'phone',
      label: '家長／登記電話',
      ...compareFieldAcrossMembers(list, effectivePhone, true),
    },
    {
      key: 'account',
      label: '雅正帳號',
      ...compareFieldAcrossMembers(list, (m) => m.raw?.['雅正帳號'] || m.studentId, true),
    },
    {
      key: 'parent',
      label: '家長姓名',
      ...compareFieldAcrossMembers(list, (m) => m.parent || m.raw?.['新系統家長姓名'], false),
    },
    (() => {
      const vals = list.map((m) => String(m.raw?.['發票號碼檢核'] ?? '').trim());
      if (vals.every((v) => v === '有效')) {
        return { key: 'invoiceCheck', label: '來源發票檢核', status: 'ok', message: '各筆均標記有效' };
      }
      if (vals.every((v) => !v)) {
        return { key: 'invoiceCheck', label: '來源發票檢核', status: 'incomplete', message: '有資料未填，待人工確認' };
      }
      if (vals.some((v) => v.includes('格式不對'))) {
        return { key: 'invoiceCheck', label: '來源發票檢核', status: 'incomplete', message: '含格式不對，待人工確認' };
      }
      return { key: 'invoiceCheck', label: '來源發票檢核', status: 'incomplete', message: '有資料未填，待人工確認' };
    })(),
    (() => {
      const vals = list.map((m) => String(m.raw?.['發票對應'] ?? '').trim());
      if (vals.every((v) => v.startsWith('確定'))) {
        return { key: 'invoiceMapping', label: '來源發票對應', status: 'ok', message: '各筆均有確定對應' };
      }
      if (vals.every((v) => !v)) {
        return { key: 'invoiceMapping', label: '來源發票對應', status: 'incomplete', message: '有資料未填，待人工確認' };
      }
      return { key: 'invoiceMapping', label: '來源發票對應', status: 'incomplete', message: '含推算或候選，待人工確認' };
    })(),
    (() => {
      const ids = list.map((m) => String(m.oldId || m.id));
      const unique = new Set(ids).size === ids.length;
      return {
        key: 'uniqueness',
        label: '課程包唯一性',
        status: unique ? 'ok' : 'conflict',
        message: unique ? '各課程包識別不重複' : '課程包識別重複，停止合併',
      };
    })(),
    (() => {
      const withIssues = list.filter((m) => Array.isArray(m.issues) && m.issues.length > 0).length;
      if (withIssues === 0) {
        return { key: 'issues', label: '來源堂數與欄位核對', status: 'ok', message: '未發現既有資料核對提示' };
      }
      return {
        key: 'issues',
        label: '來源堂數與欄位核對',
        status: 'incomplete',
        message: `${withIssues} 包有資料待核對提示，待人工確認`,
      };
    })(),
  ];

  // Note: item 10 (issues) is informational for field review; the old GPT site's 56/8/9 group classification
  // checks items 1..9 (data consistency + invoice check/mapping + package uniqueness).
  const coreChecks = checks.slice(0, 9);
  const hasConflict = coreChecks.some((c) => c.status === 'conflict');
  const hasIncomplete = coreChecks.some((c) => c.status === 'incomplete');

  let statusCode;
  let statusLabel;
  let description;
  if (list.length <= 1) {
    statusCode = 'SINGLE';
    statusLabel = '單筆課程包';
    description = '此課程包未與其他有效發票共用群組，請依單筆來源欄位與同步狀態核對。';
  } else if (hasConflict) {
    statusCode = 'CONFLICT';
    statusLabel = '資料衝突・停止合併';
    description = '同發票課程包在交易、購買日或家長身分欄位不一致，請停止合併並改對紙本發票。';
  } else if (hasIncomplete) {
    statusCode = 'INCOMPLETE';
    statusLabel = '資料不足・合併待確認';
    description = '同發票課程包有欄位缺漏、發票格式異常或推算候選，請人工確認後再處理。';
  } else {
    const allReady = list.every(
      (m) =>
        m.light === '綠' &&
        !isClosedByCoach(m) &&
        !String(m.importResult || m.raw?.['匯入結果'] || '').trim() &&
        // 新系統已找到（或疑似找到）訂單時不提示整組建檔，避免重複建單
        (m.match?.result || 'NONE') === 'NONE'
    );
    if (allReady) {
      statusCode = 'CONSISTENT_READY';
      statusLabel = '資料一致・須整組一次建檔';
      description = '交易與發票歸屬欄位已通過一致性檢查，且來源皆可建檔；正式系統應按完整發票範圍一次建檔。';
    } else {
      statusCode = 'CONSISTENT_PENDING';
      statusLabel = '資料一致・建檔狀態待處理';
      description = '交易與發票歸屬欄位已通過一致性檢查；各課程的學員、教練、堂數與使用紀錄仍逐筆保留。';
    }
  }

  const needsReview =
    statusCode === 'CONFLICT' ||
    statusCode === 'INCOMPLETE' ||
    list.some(
      (m) =>
        m.light === '黃' ||
        m.light === '紅' ||
        isClosedByCoach(m) ||
        (Array.isArray(m.issues) && m.issues.length > 0) ||
        SYNC_WARNING_OR_ERROR.has(m.match?.result)
    );

  return {
    memberCount: list.length,
    statusCode,
    statusLabel,
    description,
    lightCounts,
    checks,
    hasConflict,
    hasIncomplete,
    needsReview,
  };
}

// 範圍受限帳號：只數館外同發票的包數，不帶出任何館外課程包資料
function countHiddenInvoiceMembers(allRows, visibleRows) {
  const visibleIds = new Set(visibleRows.map((p) => p.id));
  const counts = new Map();
  for (const p of allRows) {
    if (visibleIds.has(p.id)) continue;
    const key = invoiceKey(p);
    if (key) counts.set(key, (counts.get(key) || 0) + 1);
  }
  return counts;
}

// 同發票另有館外成員時，館內子集的評估（可能是 SINGLE 或一致）不能代表整張發票
function scopedGroupStatus(evaluation, visibleCount, hiddenCount) {
  const base = {
    code: evaluation.statusCode,
    label: evaluation.statusLabel,
    description: evaluation.description,
    lightCounts: evaluation.lightCounts,
    needsReview: evaluation.needsReview,
  };
  if (!(hiddenCount > 0)) return base;
  return {
    ...base,
    code: 'PARTIAL_SCOPE',
    label: '跨館發票・需授權帳號整組核對',
    description: `這張發票另有 ${hiddenCount} 包屬於你無權查看的館別，這裡只列出你可查看的 ${visibleCount} 包，不能當作整張發票的核對結果；請由可查看全部館別的帳號整組核對後再建檔。`,
    needsReview: true,
  };
}

function summarizeInvoices(rows, hiddenInvoiceCounts = new Map()) {
  const groups = new Map();
  let formatted = 0;
  for (const row of rows) {
    const inv = invoiceKey(row);
    const key = inv ? `invoice:${inv}` : `package:${row.id}`;
    if (!groups.has(key)) {
      groups.set(key, { inv, items: [] });
      if (inv) formatted++;
    }
    groups.get(key).items.push(row);
  }
  let shared = 0;
  let consistent = 0;
  let conflict = 0;
  let incomplete = 0;
  let partialScope = 0;
  for (const g of groups.values()) {
    const hidden = g.inv ? hiddenInvoiceCounts.get(g.inv) || 0 : 0;
    if (!g.inv || g.items.length + hidden < 2) continue;
    shared++;
    // 館外另有同發票成員：館內子集的比對不能代表整張發票
    if (hidden > 0) {
      partialScope++;
      continue;
    }
    const ev = evaluateInvoiceGroup(g.items);
    if (ev.hasConflict) conflict++;
    else if (ev.hasIncomplete) incomplete++;
    else consistent++;
  }
  return {
    groups: groups.size,
    formatted,
    shared,
    consistent,
    conflict,
    incomplete,
    partialScope,
  };
}

function classifyPackageSection(pkg, groupEval, hasTextSearch) {
  if (pkg.match?.result === 'MATCHED' && !isClosedByCoach(pkg)) {
    return 'transferred';
  }
  const hasIssue =
    pkg.light === '黃' ||
    pkg.light === '紅' ||
    isClosedByCoach(pkg) ||
    (Array.isArray(pkg.issues) && pkg.issues.length > 0) ||
    SYNC_WARNING_OR_ERROR.has(pkg.match?.result) ||
    Boolean(groupEval?.needsReview);
  if (hasIssue) return 'issues';
  if (hasTextSearch && pkg.searchMatch) return 'search_hit';
  return 'other';
}

module.exports = {
  SYNC_WARNING_OR_ERROR,
  normalizeText,
  invoiceKey,
  extractCandidateInvoices,
  invoiceDisplayMeta,
  formatDateSlash,
  splitReasons,
  evaluateInvoiceGroup,
  effectivePhone,
  countHiddenInvoiceMembers,
  scopedGroupStatus,
  summarizeInvoices,
  classifyPackageSection,
};
