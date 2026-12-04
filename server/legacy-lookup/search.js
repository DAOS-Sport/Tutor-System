'use strict';
const { isClosedByCoach } = require('./export');
const {
  normalizeText,
  invoiceKey,
  invoiceDisplayMeta,
  evaluateInvoiceGroup,
  scopedGroupStatus,
  classifyPackageSection,
} = require('./invoiceReview');

const norm = (value) => String(value ?? '').normalize('NFKC').replace(/\s/g, '').toLowerCase();
const digits = (value) => String(value ?? '').normalize('NFKC').replace(/\D/g, '');
// 與 invoiceKey 同一套正規化（只留英數字），但不檢查格式，部分輸入也能查
const invoiceText = (value) => String(value ?? '').normalize('NFKC').toUpperCase().replace(/[^A-Z0-9]/g, '');

const TRANSFER_KEYS = ['MATCHED', 'UNCHECKED_FOUND', 'PARTIAL', 'CHECKED_MISSING', 'AMBIGUOUS', 'NONE'];

const SECTION_ORDER = ['issues', 'search_hit', 'other', 'transferred'];

function parseDateMs(value) {
  const s = String(value ?? '').trim().replace(/\//g, '-');
  const ms = Date.parse(s);
  return Number.isFinite(ms) ? ms : 0;
}

function numericOldId(p) {
  const n = Number.parseInt(String(p.oldId || '').replace(/\D/g, ''), 10);
  return Number.isFinite(n) ? n : 0;
}

// 保留原有綜合搜尋函式（向後相容既有測試）
function searchPackages(rows, filters = {}) {
  const q = norm(filters.q);
  const numberQuery = q && /^[\d()+.\-]+$/.test(q) ? digits(q) : '';
  const fields = (p) => [
    p.student, p.parent, p.phone, p.studentId, p.oldId,
    p.raw?.['交易編號'], p.raw?.['發票號碼'], p.raw?.['發票對應'],
    p.newOrderId, p.match?.enrollment_id, ...(p.match?.candidates || []),
  ];
  const direct = (p) => !q || fields(p).some((value) => norm(value).includes(q)) || (numberQuery && digits(p.phone).includes(numberQuery));
  const exact = (p) => !!q && [p.oldId, p.newOrderId, p.raw?.['發票號碼'], p.match?.enrollment_id, ...(p.match?.candidates || [])].some((value) => norm(value) === q);
  const cards = new Set(q ? rows.filter(direct).map((p) => norm(p.studentId)).filter(Boolean) : []);
  const found = rows.filter((p) => {
    const search = direct(p) || (norm(p.studentId) && cards.has(norm(p.studentId)));
    return search
      && (!filters.coach || p.coach === filters.coach)
      && (!filters.branch || (filters.branch === '__empty__' ? !p.branch : p.branch === filters.branch))
      && (!filters.light || p.light === filters.light)
      && (!filters.status || p.status === filters.status)
      && (!filters.remaining || Number(p.remaining) > 0)
      && (!filters.transfer || p.match?.result === filters.transfer);
  });
  return found
    .map((p) => ({ ...p, exactMatch: exact(p), searchMatch: !!q && direct(p) }))
    .sort((a, b) => Number(b.exactMatch) - Number(a.exactMatch) || parseDateMs(b.date) - parseDateMs(a.date));
}

function groupInvoices(rows) {
  const groups = new Map();
  for (const row of rows) {
    const invoice = invoiceKey(row);
    const key = invoice ? `invoice:${invoice}` : `package:${row.id}`;
    if (!groups.has(key)) groups.set(key, { invoice, items: [] });
    groups.get(key).items.push(row);
  }
  return [...groups.values()];
}

function matchesStructuredText(p, textFilters) {
  const { name, phone, orderNo, invoice, invoiceCanon, q } = textFilters;
  let nameHit = false;

  if (name) {
    const hit = [p.student, p.parent].some((v) => normalizeText(v).includes(name));
    if (!hit) return { matched: false, nameHit: false };
    nameHit = true;
  }

  if (phone) {
    const phoneDigits = digits(phone);
    const candidates = [p.phone, p.raw?.['電話']];
    const hit = candidates.some((v) => normalizeText(v).includes(phone) || (phoneDigits && digits(v).includes(phoneDigits)));
    if (!hit) return { matched: false, nameHit: false };
  }

  if (orderNo) {
    const candidates = [
      p.oldId, p.newOrderId, p.studentId,
      p.raw?.['雅正帳號'], p.raw?.['交易編號'],
      p.match?.enrollment_id, ...(p.match?.candidates || []),
    ];
    const hit = candidates.some((v) => normalizeText(v).includes(orderNo));
    if (!hit) return { matched: false, nameHit: false };
  }

  if (invoice) {
    const candidates = [p.raw?.['發票號碼'], p.raw?.['發票對應']];
    const hit = candidates.some(
      (v) => normalizeText(v).includes(invoice) || (invoiceCanon && invoiceText(v).includes(invoiceCanon))
    );
    if (!hit) return { matched: false, nameHit: false };
  }

  if (q) {
    const qDigits = digits(q);
    const candidates = [
      p.student, p.parent, p.phone, p.studentId, p.oldId,
      p.raw?.['雅正帳號'], p.raw?.['交易編號'], p.raw?.['發票號碼'], p.raw?.['發票對應'],
      p.newOrderId, p.match?.enrollment_id, ...(p.match?.candidates || []),
    ];
    const hit = candidates.some((v) => normalizeText(v).includes(q)) || (qDigits && digits(p.phone).includes(qDigits));
    if (!hit) return { matched: false, nameHit: false };
    if ([p.student, p.parent].some((v) => normalizeText(v).includes(q))) nameHit = true;
  }

  return { matched: true, nameHit };
}

function sectionTitle(key, hasTextSearch) {
  if (key === 'issues') return '有問題訂單（含發票與同步）';
  if (key === 'search_hit') return '搜尋命中';
  if (key === 'transferred') return '已轉入';
  return hasTextSearch ? '其他資料' : '資料無待核對提示';
}

function queryPackages(allRows, filters = {}, { hiddenInvoiceCounts = new Map() } = {}) {
  const textFilters = {
    name: normalizeText(filters.name),
    phone: normalizeText(filters.phone),
    orderNo: normalizeText(filters.orderNo),
    invoice: normalizeText(filters.invoice),
    invoiceCanon: invoiceText(filters.invoice),
    q: normalizeText(filters.q),
  };
  const hasTextSearch = Boolean(textFilters.name || textFilters.phone || textFilters.orderNo || textFilters.invoice || textFilters.q);
  const coachFilter = String(filters.coach || '').trim();
  const branchFilter = String(filters.branch || '').trim();
  const statusFilter = String(filters.status || '').trim();
  const lightFilter = String(filters.light || '').trim();
  const transferFilter = String(filters.transfer || '').trim();
  const remainingOnly = filters.remaining === '1' || filters.remaining === 'true' || filters.remaining === true;
  const sortOrder = filters.sort === 'oldest' ? 'oldest' : 'newest';
  const pageSize = 5;

  // 建立全部可見課程包的同發票群組與一致性評估
  const fullGroupByKey = new Map();
  for (const row of allRows) {
    const inv = invoiceKey(row);
    const key = inv ? `invoice:${inv}` : `package:${row.id}`;
    if (!fullGroupByKey.has(key)) fullGroupByKey.set(key, { key, invoice: inv, items: [] });
    fullGroupByKey.get(key).items.push(row);
  }
  const groupEvalByKey = new Map();
  for (const [key, g] of fullGroupByKey.entries()) {
    // 範圍受限帳號：館外同發票成員只算包數，狀態與核對視窗同一套跨館提示
    const hiddenCount = g.invoice ? hiddenInvoiceCounts.get(g.invoice) || 0 : 0;
    const status = scopedGroupStatus(evaluateInvoiceGroup(g.items), g.items.length, hiddenCount);
    groupEvalByKey.set(key, {
      statusCode: status.code,
      statusLabel: status.label,
      needsReview: status.needsReview,
      hiddenCount,
    });
  }
  const groupKeyOf = (row) => {
    const inv = invoiceKey(row);
    return inv ? `invoice:${inv}` : `package:${row.id}`;
  };

  // 非燈號／非同步核對的基底條件
  const nameHitIds = new Set();
  const baseRows = allRows.filter((p) => {
    const textRes = matchesStructuredText(p, textFilters);
    if (!textRes.matched) return false;
    if (textRes.nameHit) nameHitIds.add(p.id);
    if (coachFilter && p.coach !== coachFilter) return false;
    if (branchFilter) {
      if (branchFilter === '__empty__') {
        if (p.branch) return false;
      } else if (p.branch !== branchFilter) {
        return false;
      }
    }
    if (statusFilter && p.status !== statusFilter) return false;
    if (remainingOnly && !(Number(p.remaining) > 0)) return false;
    return true;
  });

  // 動態燈號筆數（套用除 light 外的所有條件；已轉入的包仍算在原燈號裡）
  const rowsForLights = transferFilter
    ? baseRows.filter((p) => (p.match?.result || 'NONE') === transferFilter)
    : baseRows;
  const lightCounts = { all: rowsForLights.length, 綠: 0, 黃: 0, 紅: 0 };
  for (const p of rowsForLights) {
    const l = isClosedByCoach(p) ? '紅' : p.light;
    if (l === '綠' || l === '黃' || l === '紅') lightCounts[l]++;
  }

  // 動態新系統核對筆數（套用除 transfer 外的所有條件）
  const rowsForTransfers = lightFilter
    ? baseRows.filter((p) => (isClosedByCoach(p) ? '紅' : p.light) === lightFilter)
    : baseRows;
  const transferCounts = { all: rowsForTransfers.length };
  for (const k of TRANSFER_KEYS) transferCounts[k] = 0;
  for (const p of rowsForTransfers) {
    const r = p.match?.result || 'NONE';
    if (Object.hasOwn(transferCounts, r)) transferCounts[r]++;
  }

  // 完全命中所有條件的課程包
  const matchedRows = baseRows.filter((p) => {
    const l = isClosedByCoach(p) ? '紅' : p.light;
    if (lightFilter && l !== lightFilter) return false;
    if (transferFilter && (p.match?.result || 'NONE') !== transferFilter) return false;
    return true;
  });
  const matchedIds = new Set(matchedRows.map((p) => p.id));

  // 依燈號或新系統核對篩選（無文字搜尋與單一轉入狀態限制）時，同發票成員一併顯示；
  // 只帶回同樣通過館別、教練、只看剩餘等基底條件的成員，整組資訊留在核對發票視窗
  const expandInvoicePeers = Boolean((lightFilter || transferFilter) && !hasTextSearch && !statusFilter);
  const displayIdSet = new Set(matchedIds);
  if (expandInvoicePeers) {
    const baseIds = new Set(baseRows.map((p) => p.id));
    for (const p of matchedRows) {
      const gk = groupKeyOf(p);
      const fullGroup = fullGroupByKey.get(gk);
      if (fullGroup && fullGroup.invoice && fullGroup.items.length > 1) {
        for (const peer of fullGroup.items) if (baseIds.has(peer.id)) displayIdSet.add(peer.id);
      }
    }
  }

  const displayRows = allRows
    .filter((p) => displayIdSet.has(p.id))
    .map((p) => {
      const gk = groupKeyOf(p);
      const groupEval = groupEvalByKey.get(gk);
      const searchMatch = hasTextSearch && matchedIds.has(p.id);
      const exactQuery = textFilters.q || textFilters.orderNo || textFilters.invoice;
      const exactMatch = Boolean(exactQuery) && [
        p.oldId, p.newOrderId, p.raw?.['發票號碼'], p.match?.enrollment_id, ...(p.match?.candidates || []),
      ].some((value) => normalizeText(value) === exactQuery);
      const section = classifyPackageSection({ ...p, searchMatch }, groupEval, hasTextSearch);
      return {
        ...p,
        exactMatch,
        searchMatch,
        nameHit: nameHitIds.has(p.id),
        filterMatched: matchedIds.has(p.id),
        invoiceMeta: invoiceDisplayMeta(p),
        _section: section,
        _groupKey: gk,
      };
    });

  // 依分區 → 同發票群組整理並排序
  const orderedUnits = [];
  for (const secKey of SECTION_ORDER) {
    const secRows = displayRows.filter((r) => r._section === secKey);
    if (!secRows.length) continue;
    const secGroups = new Map();
    for (const r of secRows) {
      if (!secGroups.has(r._groupKey)) secGroups.set(r._groupKey, []);
      secGroups.get(r._groupKey).push(r);
    }
    const groupObjects = [...secGroups.entries()].map(([gk, items]) => {
      items.sort((a, b) => {
        const d = sortOrder === 'oldest'
          ? parseDateMs(a.date) - parseDateMs(b.date)
          : parseDateMs(b.date) - parseDateMs(a.date);
        return d || numericOldId(b) - numericOldId(a);
      });
      const fullGroup = fullGroupByKey.get(gk);
      const groupEval = groupEvalByKey.get(gk);
      const fullMembers = fullGroup ? fullGroup.items : items;
      const matchedInInvoice = fullMembers.filter((m) => matchedIds.has(m.id)).length;
      const dates = items.map((i) => parseDateMs(i.date));
      const repDate = sortOrder === 'oldest' ? Math.min(...dates) : Math.max(...dates);
      const repOldId = Math.max(...items.map(numericOldId));
      return {
        sectionKey: secKey,
        groupKey: gk,
        invoiceKey: fullGroup?.invoice || null,
        totalInInvoice: fullMembers.length,
        hiddenInInvoice: groupEval.hiddenCount,
        sectionCount: items.length,
        matchedCount: matchedInInvoice,
        statusCode: groupEval.statusCode,
        statusLabel: groupEval.statusLabel,
        needsReview: groupEval.needsReview,
        repDate,
        repOldId,
        items,
      };
    });
    groupObjects.sort((a, b) => {
      const d = sortOrder === 'oldest' ? a.repDate - b.repDate : b.repDate - a.repDate;
      return d || b.repOldId - a.repOldId;
    });
    orderedUnits.push(...groupObjects);
  }

  // 分頁：每頁目標 5 筆，以完整同發票群組為單位（成員可分屬不同分區），一組絕不拆跨兩頁。
  // 群組排在它最前面那個分區的位置；頁內再依分區順序排回。
  const invoiceUnits = new Map();
  orderedUnits.forEach((unit, order) => {
    if (!invoiceUnits.has(unit.groupKey)) invoiceUnits.set(unit.groupKey, { units: [], size: 0 });
    const group = invoiceUnits.get(unit.groupKey);
    group.units.push({ unit, order });
    group.size += unit.items.length;
  });
  const pagedUnits = [];
  let currentPage = [];
  let currentCount = 0;
  for (const group of invoiceUnits.values()) {
    if (currentPage.length > 0 && currentCount + group.size > pageSize) {
      pagedUnits.push(currentPage);
      currentPage = [];
      currentCount = 0;
    }
    currentPage.push(...group.units);
    currentCount += group.size;
  }
  if (currentPage.length > 0) pagedUnits.push(currentPage);

  const totalPages = Math.max(1, pagedUnits.length);
  const requestedPage = Math.max(1, Number.parseInt(filters.page, 10) || 1);
  const page = Math.min(requestedPage, totalPages);
  const unitsOnPage = (pagedUnits[page - 1] || [])
    .sort((a, b) => a.order - b.order)
    .map((entry) => entry.unit);

  let offset = 0;
  for (let i = 0; i < page - 1; i++) {
    for (const entry of pagedUnits[i]) offset += entry.unit.items.length;
  }

  // 依本頁出現的分區重組 sections 陣列
  const sections = [];
  for (const unit of unitsOnPage) {
    let sec = sections[sections.length - 1];
    if (!sec || sec.key !== unit.sectionKey) {
      sec = {
        key: unit.sectionKey,
        title: sectionTitle(unit.sectionKey, hasTextSearch),
        count: 0,
        groups: [],
      };
      sections.push(sec);
    }
    const cleanItems = unit.items.map((item, idx) => {
      const { _section, _groupKey, ...rest } = item;
      return {
        ...rest,
        sectionKey: unit.sectionKey,
        invoiceGroupSize: unit.totalInInvoice,
        invoiceGroupStart: idx === 0,
        invoiceGroupStatus: unit.statusLabel,
      };
    });
    sec.count += cleanItems.length;
    sec.groups.push({
      groupKey: unit.groupKey,
      invoiceKey: unit.invoiceKey,
      totalInInvoice: unit.totalInInvoice,
      hiddenInInvoice: unit.hiddenInInvoice,
      sectionCount: unit.sectionCount,
      matchedCount: unit.matchedCount,
      statusCode: unit.statusCode,
      statusLabel: unit.statusLabel,
      needsReview: unit.needsReview,
      items: cleanItems,
    });
  }

  const items = sections.flatMap((s) => s.groups.flatMap((g) => g.items));
  const pageSummary = { count: items.length, green: 0, yellow: 0, red: 0, transferred: 0 };
  for (const item of items) {
    if (item.match?.result === 'MATCHED' && !isClosedByCoach(item)) {
      pageSummary.transferred++;
    } else if (isClosedByCoach(item) || item.light === '紅') {
      pageSummary.red++;
    } else if (item.light === '黃') {
      pageSummary.yellow++;
    } else if (item.light === '綠') {
      pageSummary.green++;
    }
  }

  return {
    total: displayRows.length,
    matchedTotal: matchedRows.length,
    totalGroups: invoiceUnits.size,
    page,
    pages: totalPages,
    pageStart: items.length ? offset + 1 : 0,
    pageEnd: items.length ? offset + items.length : 0,
    lightCounts,
    transferCounts,
    pageSummary,
    sections,
    items,
  };
}

module.exports = { searchPackages, invoiceKey, groupInvoices, queryPackages };
