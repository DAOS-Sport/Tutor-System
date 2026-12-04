'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { matchPackages, phoneLast4 } = require('../server/services/legacyLookupMatch');

test('舊單號優先、撤銷不計，發票與電話以整組判斷', () => {
  const packages = [
    { seq: '1', invoices: ['ZZ00000001'], phone_last4: '0001', checked: false },
    { seq: '2', invoices: ['ZZ00000002'], phone_last4: '0002', checked: true },
    { seq: '3', invoices: ['ZZ00000002'], phone_last4: '0002', checked: false },
    { seq: '4', invoices: ['ZZ00000003'], phone_last4: '0003', checked: true },
    { seq: '5', invoices: ['ZZ00000004'], phone_last4: '0004', checked: false },
  ];
  const orders = [
    { enrollment_id: 'A', legacy_seqs: ['1'], status: 'active', invoice_number: 'ZZ00000002', parent_phone_last4: '0002' },
    { enrollment_id: 'B', status: 'active', invoice_number: 'ZZ00000002', parent_phone_last4: '0002' },
    { enrollment_id: 'C', status: 'active', invoice_number: 'ZZ00000002', parent_phone_last4: '0002' },
    { enrollment_id: 'D', status: 'cancelled', invoice_number: 'ZZ00000003', parent_phone_last4: '0003' },
    { enrollment_id: 'E', status: 'refunded', legacy_seqs: ['5'] },
  ];
  const found = matchPackages(packages, orders);
  assert.deepEqual(found.map((r) => r.result), ['MATCHED', 'MATCHED', 'UNCHECKED_FOUND', 'CHECKED_MISSING', 'NONE']);
  assert.deepEqual(found[1].candidates, ['B', 'C']);
  assert.equal(phoneLast4('０９００－０００－００１'), '0001');
});

test('發票同組部分匹配和超額需人工處理', () => {
  const packages = ['1', '2'].map((seq) => ({ seq, invoices: ['ZZ00000001'], phone_last4: '0001', checked: false }));
  const one = [{ enrollment_id: 'A', status: 'active', invoice_number: 'ZZ00000001', parent_phone_last4: '0001' }];
  assert.deepEqual(matchPackages(packages, one).map((x) => x.result), ['PARTIAL', 'PARTIAL']);
  assert.deepEqual(matchPackages(packages, [...one, { ...one[0], enrollment_id: 'B' }, { ...one[0], enrollment_id: 'C' }]).map((x) => x.result), ['AMBIGUOUS', 'AMBIGUOUS']);
});

test('測試帳號電話不參加比對，保留待確認發票候選', () => {
  const { packageFromSheetRow } = require('../server/services/legacyLookupMatch');
  const row = { '舊系統單據序號': '9', '電話': '0900000001', '新系統有此電話家長': '測試帳號', '發票對應': '待確認：ZZ00000001、ZZ00000002' };
  assert.deepEqual(packageFromSheetRow(row), { seq: '9', phone_last4: null, invoices: ['ZZ00000001', 'ZZ00000002'], checked: false });
});

test('搜尋舊單號時展開同學員編號的全部課程，完全符合排最前', () => {
  const { searchPackages } = require('../server/legacy-lookup/search');
  const packages = [
    { oldId: 'A', studentId: 'test-student', student: '測試甲', raw: {}, remaining: 2 },
    { oldId: 'B', studentId: 'test-student', student: '測試甲', raw: {}, remaining: 1 },
    { oldId: 'C', studentId: 'other-student', student: '測試乙', raw: {}, remaining: 0 },
  ];
  assert.deepEqual(searchPackages(packages, { q: 'B' }).map((p) => p.oldId), ['B', 'A']);
});

test('搜尋支援學員編號、交易與發票的正規化，完全符合優先', () => {
  const { searchPackages } = require('../server/legacy-lookup/search');
  const rows = [
    { oldId: '2', studentId: ' TEST 01 ', raw: { '交易編號': 'T-123', '發票號碼': 'ZZ00000002' }, date: '2026-01-02' },
    { oldId: '1', studentId: 'TEST01', raw: { '交易編號': 'T-456', '發票號碼': 'ZZ00000001' }, date: '2026-01-01' },
  ];
  assert.deepEqual(searchPackages(rows, { q: 'ｔｅｓｔ０１' }).map((p) => p.oldId), ['2', '1']);
  assert.deepEqual(searchPackages(rows, { q: 'zz 00000001' }).map((p) => p.oldId), ['1', '2']);
  assert.equal(searchPackages(rows, { q: 'T-456' })[0].exactMatch, false);
});

test('只在館別空白時依舊館別歸屬，原館別優先且未知不猜', () => {
  const { scopeBranch } = require('../server/legacy-lookup/scope');
  for (const name of ['三重館', '商工課程']) assert.equal(scopeBranch({ branch: '', oldBranch: name }), '三重商工');
  for (const name of ['新北館', '新北課程']) assert.equal(scopeBranch({ branch: '', oldBranch: name }), '新北高中');
  for (const name of ['三民館', '三民課程']) assert.equal(scopeBranch({ branch: '', oldBranch: name }), '三民高中');
  assert.equal(scopeBranch({ branch: '三民高中', oldBranch: '三重館' }), '三民高中');
  assert.equal(scopeBranch({ branch: '', oldBranch: '' }), null);
});

test('發票正規化後分組，缺少有效發票的課程包各自成組', () => {
  const { groupInvoices } = require('../server/legacy-lookup/search');
  const rows = [
    { id: '1', raw: { '發票號碼': 'ZZ 00000001' } },
    { id: '2', raw: { '發票號碼': 'zz-00000001' } },
    { id: '3', raw: { '發票號碼': '' } },
    { id: '4', raw: { '發票號碼': '' } },
  ];
  assert.deepEqual(groupInvoices(rows).map((g) => g.items.map((r) => r.id)), [['1','2'],['3'],['4']]);
});

test('跨館訂單只保留比對結果，不向櫃台洩漏無權訂單編號', () => {
  const { filterOrderVisibility } = require('../server/legacy-lookup/scope');
  const row = { newOrderId: 'other', raw: { '新系統訂單編號': 'other', '學員姓名': '測試學員' }, match: { result: 'MATCHED', enrollment_id: 'other', candidates: ['mine', 'other'] } };
  const filtered = filterOrderVisibility(row, new Set(['mine']), new Set(['mine']));
  assert.equal(filtered.match.result, 'MATCHED');
  assert.equal(filtered.match.enrollment_id, null);
  assert.deepEqual(filtered.match.candidates, ['mine']);
  assert.equal(filtered.match.hiddenOrderCount, 1);
  assert.equal(filtered.newOrderId, null);
  assert.equal(filtered.raw['新系統訂單編號'], null);
  assert.equal(row.raw['新系統訂單編號'], 'other');
});

test('同一筆訂單被多個候選發票課程包競爭時必須人工確認', () => {
  const packages = [
    { seq: '1', invoices: ['ZZ00000001', 'ZZ00000002'], phone_last4: '0001', checked: true },
    { seq: '2', invoices: ['ZZ00000001', 'ZZ00000003'], phone_last4: '0001', checked: false },
  ];
  const orders = [{ enrollment_id: 'test-order', status: 'active', invoice_number: 'ZZ00000001', parent_phone_last4: '0001' }];
  assert.deepEqual(matchPackages(packages, orders).map((r) => r.result), ['AMBIGUOUS', 'AMBIGUOUS']);
});

test('發票全形、空白與分隔符正規化後才能與新系統訂單比對', () => {
  const packages = [{ seq: '1', invoices: ['ＺＺ ００００－０００１'], phone_last4: '0001', checked: false }];
  const orders = [{ enrollment_id: 'test-order', status: 'active', invoice_number: 'ZZ00000001', parent_phone_last4: '0001' }];
  assert.equal(matchPackages(packages, orders)[0].result, 'UNCHECKED_FOUND');
});

test('結構化 5 欄位查詢、排序、動態燈號／同步筆數與不拆同發票群組', () => {
  const { queryPackages } = require('../server/legacy-lookup/search');
  const rows = [
    {
      id: 'p1', oldId: '1001', student: '測試學員甲', parent: '測試家長甲', phone: '0900-000-001',
      studentId: 'TS0001', coach: '教練甲', branch: '三民高中', course: '家教1VS1', date: '2026-05-01',
      total: 6, used: 2, remaining: 4, light: '綠', status: '可匯入', reason: '', issues: [],
      raw: { '交易編號': 'TX-001', '發票號碼': 'ZZ00000001', '發票號碼檢核': '有效', '發票對應': '確定（當天只有一筆結帳）', '雅正帳號': 'TS0001' },
      match: { result: 'NONE', enrollment_id: null, candidates: [] },
    },
    {
      id: 'p2', oldId: '1002', student: '測試學員乙', parent: '測試家長乙', phone: '0900000002',
      studentId: 'TS0002', coach: '教練乙', branch: '新北高中', course: '家教1VS2', date: '2026-06-01',
      total: 6, used: 4, remaining: 2, light: '黃', status: '待處理（非在職教練）', reason: '教練非在職', issues: ['教練非在職'],
      raw: { '交易編號': 'TX-002', '發票號碼': 'ZZ00000002', '發票號碼檢核': '有效', '發票對應': '確定（當天只有一筆結帳）', '雅正帳號': 'TS0002' },
      match: { result: 'UNCHECKED_FOUND', enrollment_id: 'ORD-2', candidates: [] },
    },
    {
      id: 'p3', oldId: '1003', student: '測試學員丙', parent: '測試家長丙', phone: '0900000003',
      studentId: 'TS0003', coach: '教練甲', branch: '三民高中', course: '家教1VS1', date: '2026-04-01',
      total: 6, used: 3, remaining: 3, light: '綠', status: '可匯入', reason: '', issues: [],
      raw: { '交易編號': 'TX-003', '發票號碼': 'ZZ00000003', '發票號碼檢核': '有效', '發票對應': '確定（當天只有一筆結帳）', '雅正帳號': 'TS0003' },
      match: { result: 'MATCHED', enrollment_id: 'ORD-3', candidates: [] },
    },
    {
      id: 'p4', oldId: '1004', student: '測試學員丁', parent: '測試家長丁', phone: '0900000004',
      studentId: 'TS0004', coach: '教練丙', branch: '三重商工', course: '家教1VS1', date: '2026-07-01',
      total: 6, used: 5, remaining: 0, light: '紅', status: '不轉（教練回報結案）', closedByCoach: true,
      reason: '已上完・教練丙 10/28 回報', issues: [],
      raw: { '交易編號': 'TX-004', '發票號碼': 'ZZ00000004', '發票號碼檢核': '有效', '發票對應': '確定（當天只有一筆結帳）', '雅正帳號': 'TS0004' },
      match: { result: 'MATCHED', enrollment_id: 'ORD-4', candidates: [] },
    },
  ];

  // 全量：分區依序為 有問題訂單（p4 + p2）→ 資料無待核對提示（p1）→ 已轉入（p3）；教練結案即使 MATCHED 也不進已轉入區
  const all = queryPackages(rows, {});
  assert.deepEqual(all.lightCounts, { all: 4, '綠': 2, '黃': 1, '紅': 1 });
  assert.deepEqual(all.sections.map((s) => s.key), ['issues', 'other', 'transferred']);
  assert.deepEqual(all.sections[0].groups.flatMap((g) => g.items.map((i) => i.id)), ['p4', 'p2']);
  assert.deepEqual(all.sections[2].groups.flatMap((g) => g.items.map((i) => i.id)), ['p3']);

  // 只看還有剩餘：排除教練回報結案（remaining = 0）
  const rem = queryPackages(rows, { remaining: '1' });
  assert.equal(rem.matchedTotal, 3);
  assert.equal(rem.lightCounts['紅'], 0);

  // NFKC + 去連字號與括號正規化查詢電話與姓名
  const byPhone = queryPackages(rows, { phone: '（０９００）０００－００１' });
  assert.deepEqual(byPhone.items.map((i) => i.id), ['p1']);
  assert.equal(byPhone.sections[0].key, 'search_hit');

  // 姓名命中標記 nameHit
  const byName = queryPackages(rows, { name: '學員甲' });
  assert.equal(byName.items[0].nameHit, true);

  // 最早購買排序
  const oldest = queryPackages(rows, { sort: 'oldest' });
  assert.deepEqual(oldest.sections[0].groups.flatMap((g) => g.items.map((i) => i.id)), ['p2', 'p4']);
});

test('同發票 10 項一致性檢查涵蓋一致、衝突、資料不足與單筆狀態', () => {
  const { evaluateInvoiceGroup } = require('../server/legacy-lookup/invoiceReview');
  const base = (id, overrides = {}) => ({
    id, oldId: id, student: '測試學員', studentId: 'TS0001', parent: '', phone: '0900000001',
    date: '2026-05-01', light: '綠', status: '可匯入', issues: [],
    raw: {
      '發票號碼': 'ZZ00000001', '交易編號': 'TX-1', '購買日': '2026-05-01', '電話': '0900000001',
      '雅正帳號': 'TS0001', '新系統家長姓名': '', '發票號碼檢核': '有效', '發票對應': '確定（當天只有一筆結帳）',
    },
    match: { result: 'NONE' },
    ...overrides,
  });

  const single = evaluateInvoiceGroup([base('1')]);
  assert.equal(single.statusCode, 'SINGLE');
  assert.equal(single.checks.length, 10);

  const ready = evaluateInvoiceGroup([base('1'), base('2')]);
  assert.equal(ready.statusCode, 'CONSISTENT_READY');
  assert.equal(ready.statusLabel, '資料一致・須整組一次建檔');

  const pending = evaluateInvoiceGroup([base('1', { light: '黃' }), base('2')]);
  assert.equal(pending.statusCode, 'CONSISTENT_PENDING');
  assert.equal(pending.statusLabel, '資料一致・建檔狀態待處理');

  const conflict = evaluateInvoiceGroup([
    base('1'),
    base('2', { raw: { ...base('2').raw, '交易編號': 'TX-OTHER' } }),
  ]);
  assert.equal(conflict.statusCode, 'CONFLICT');
  assert.equal(conflict.statusLabel, '資料衝突・停止合併');

  const incomplete = evaluateInvoiceGroup([
    base('1'),
    base('2', { raw: { ...base('2').raw, '發票號碼檢核': '格式不對（舊系統原值）' } }),
  ]);
  assert.equal(incomplete.statusCode, 'INCOMPLETE');
  assert.equal(incomplete.statusLabel, '資料不足・合併待確認');
});

test('同發票成員分屬不同分區時，整組仍排在同一頁', () => {
  const { queryPackages } = require('../server/legacy-lookup/search');
  const pkg = (id, date, invoice, matchResult) => ({
    id, oldId: id.replace(/\D/g, ''), student: `測試學員${id}`, parent: '', phone: '0900000009',
    studentId: `TS${id}`, coach: '教練甲', branch: '三民高中', course: '家教1VS1', date,
    total: 6, used: 1, remaining: 5, light: '綠', status: '可匯入', reason: '', issues: [],
    raw: {
      '交易編號': invoice ? 'TX-SHARED' : `TX-${id}`, '購買日': date, '電話': '0900000009',
      '發票號碼': invoice || `ZZ1000000${id.replace(/\D/g, '')}`, '發票號碼檢核': '有效',
      '發票對應': '確定（當天只有一筆結帳）', '雅正帳號': invoice ? 'TS-SHARED' : `TS${id}`,
    },
    match: { result: matchResult, enrollment_id: matchResult === 'MATCHED' ? `ORD-${id}` : null, candidates: [] },
  });
  const rows = [
    pkg('u1', '2026-09-04', null, 'NONE'),
    pkg('u2', '2026-09-03', null, 'NONE'),
    pkg('u3', '2026-09-02', null, 'NONE'),
    pkg('u4', '2026-09-01', null, 'NONE'),
    pkg('g1', '2026-08-01', 'ZZ00000099', 'NONE'),
    pkg('g2', '2026-08-01', 'ZZ00000099', 'MATCHED'),
  ];
  const pageOf = (id) => {
    for (let page = 1; page <= 3; page++) {
      const r = queryPackages(rows, { page });
      if (r.items.some((i) => i.id === id)) return { page, r };
    }
    return null;
  };
  const a = pageOf('g1');
  const b = pageOf('g2');
  assert.ok(a && b, '兩個成員都要出現');
  assert.equal(a.page, b.page, '同發票成員不得拆到不同頁');
  assert.deepEqual(a.r.sections.map((s) => s.key), ['other', 'transferred']);
  const first = queryPackages(rows, { page: 1 });
  assert.equal(first.pageStart, 1);
  assert.equal(first.pageEnd, first.items.length);
  assert.equal(a.r.pageStart, a.page === 1 ? 1 : first.items.length + 1);
});

test('同發票群組有黃燈成員時，綠燈未轉入成員也歸到有問題訂單區', () => {
  const { queryPackages } = require('../server/legacy-lookup/search');
  const shared = {
    '交易編號': 'TX-SHARED', '購買日': '2026-08-01', '電話': '0900000008', '發票號碼': 'ZZ00000088',
    '發票號碼檢核': '有效', '發票對應': '確定（當天只有一筆結帳）', '雅正帳號': 'TS-SHARED',
  };
  const rows = ['y1', 'y2'].map((id, i) => ({
    id, oldId: String(2000 + i), student: `測試學員${id}`, parent: '', phone: '0900000008', studentId: `TS${id}`,
    coach: '教練甲', branch: '三民高中', course: '家教1VS1', date: '2026-08-01', total: 6, used: 1, remaining: 5,
    light: i === 0 ? '黃' : '綠', status: '可匯入', reason: i === 0 ? '教練非在職' : '', issues: [],
    raw: { ...shared }, match: { result: 'NONE', enrollment_id: null, candidates: [] },
  }));
  const r = queryPackages(rows, {});
  assert.deepEqual(r.sections.map((s) => s.key), ['issues']);
  assert.deepEqual(r.sections[0].groups[0].items.map((i) => i.id).sort(), ['y1', 'y2']);
});

test('訂單快照分頁中途被更新的訂單只保留最新一版', () => {
  const { latestOrdersById } = require('../server/services/legacyLookupMatch');
  const pages = [
    { enrollment_id: 'A', status: 'active', invoice_number: 'ZZ00000001', parent_phone_last4: '0001' },
    { enrollment_id: 'B', status: 'active', invoice_number: 'ZZ00000002', parent_phone_last4: '0002' },
    { enrollment_id: 'C', status: 'active', invoice_number: 'ZZ00000003', parent_phone_last4: '0003' },
    { enrollment_id: 'A', status: 'refunded', invoice_number: 'ZZ00000001', parent_phone_last4: '0001' },
  ];
  const orders = latestOrdersById(pages);
  assert.deepEqual(orders.map((o) => o.enrollment_id).sort(), ['A', 'B', 'C']);
  assert.equal(orders.find((o) => o.enrollment_id === 'A').status, 'refunded');
  const packages = [{ seq: '1', invoices: ['ZZ00000001'], phone_last4: '0001', checked: true }];
  assert.equal(matchPackages(packages, orders)[0].result, 'CHECKED_MISSING');
});

test('背景刷新換到別包時要重設表單，同一包才保留未存編輯', async () => {
  const { shouldResetForm } = await import('../client/admin/src/pages/legacyLookup/constants.js');
  assert.equal(shouldResetForm({ preserveForm: false, formOwnerId: 'A', responseId: 'A' }), true);
  assert.equal(shouldResetForm({ preserveForm: true, formOwnerId: 'A', responseId: 'A' }), false);
  assert.equal(shouldResetForm({ preserveForm: true, formOwnerId: 'A', responseId: 'B' }), true);
  assert.equal(shouldResetForm({ preserveForm: true, formOwnerId: null, responseId: 'B' }), true);
});

test('同發票群組已有新系統訂單（未核對、部分、歧義）時不得提示整組建檔', () => {
  const { evaluateInvoiceGroup } = require('../server/legacy-lookup/invoiceReview');
  const member = (id, result) => ({
    id, oldId: id, student: '測試學員', studentId: 'TS0001', parent: '', phone: '0900000001',
    date: '2026-05-01', light: '綠', status: '可匯入', issues: [],
    raw: {
      '發票號碼': 'ZZ00000001', '交易編號': 'TX-1', '購買日': '2026-05-01', '電話': '0900000001',
      '雅正帳號': 'TS0001', '新系統家長姓名': '', '發票號碼檢核': '有效', '發票對應': '確定（當天只有一筆結帳）',
    },
    match: { result },
  });
  assert.equal(evaluateInvoiceGroup([member('1', 'NONE'), member('2', 'NONE')]).statusCode, 'CONSISTENT_READY');
  for (const result of ['UNCHECKED_FOUND', 'PARTIAL', 'AMBIGUOUS', 'CHECKED_MISSING']) {
    const ev = evaluateInvoiceGroup([member('1', result), member('2', result)]);
    assert.equal(ev.statusCode, 'CONSISTENT_PENDING', result);
  }
});

test('教練回報結案的課程包剩餘固定為 0：覆寫值不生效，櫃台改成大於 0 會被拒絕', () => {
  const { closedRemainingEditError, effectiveRemaining } = require('../server/legacy-lookup/export');
  const closed = { closedByCoach: true, status: '不轉（教練回報結案）', remaining: 0 };
  const open = { status: '可匯入', remaining: 4 };
  assert.equal(effectiveRemaining(closed, { remaining: 3 }), 0);
  assert.equal(effectiveRemaining(open, { remaining: 3 }), 3);
  assert.equal(effectiveRemaining(open, {}), 4);
  assert.match(closedRemainingEditError(closed, { remaining: 3 }), /剩餘固定為 0/);
  assert.equal(closedRemainingEditError(closed, { remaining: 0 }), null);
  assert.equal(closedRemainingEditError(closed, { notes: '測試' }), null);
  assert.equal(closedRemainingEditError(open, { remaining: 3 }), null);
});

test('一致性檢查的發票號碼用與分組相同的正規化比對，分隔符不同不算衝突', () => {
  const { evaluateInvoiceGroup } = require('../server/legacy-lookup/invoiceReview');
  const member = (id, invoice) => ({
    id, oldId: id, student: '測試學員', studentId: 'TS0001', parent: '', phone: '0900000001',
    date: '2026-05-01', light: '綠', status: '可匯入', issues: [],
    raw: {
      '發票號碼': invoice, '交易編號': 'TX-1', '購買日': '2026-05-01', '電話': '0900000001',
      '雅正帳號': 'TS0001', '新系統家長姓名': '', '發票號碼檢核': '有效', '發票對應': '確定（當天只有一筆結帳）',
    },
    match: { result: 'NONE' },
  });
  const ev = evaluateInvoiceGroup([member('1', 'ZZ/00000001'), member('2', 'ZZ00000001')]);
  assert.equal(ev.checks.find((c) => c.key === 'invoice').status, 'ok');
  assert.notEqual(ev.statusCode, 'CONFLICT');
  const diff = evaluateInvoiceGroup([member('1', 'ZZ00000001'), member('2', 'ZZ00000002')]);
  assert.equal(diff.checks.find((c) => c.key === 'invoice').status, 'conflict');
});

test('背景刷新同一包：明細換新，表單只保留櫃台改過的欄位，沒改過的跟著新值', async () => {
  const { mergeFormDraft } = await import('../client/admin/src/pages/legacyLookup/constants.js');
  const base = { transferStatus: '', remaining: 5, phone: '0900000001', account: '', coach: '教練甲', notes: '' };
  const next = { transferStatus: '', remaining: 0, phone: '0900000009', account: '', coach: '教練乙', notes: '' };
  // 櫃台改了備註與剩餘（輸入框給字串），其他欄沒動
  const dirty = mergeFormDraft({ ...base, remaining: '3', notes: '櫃台草稿' }, base, next);
  assert.deepEqual(dirty, { transferStatus: '', remaining: '3', phone: '0900000009', account: '', coach: '教練乙', notes: '櫃台草稿' });
  // 沒改過的剩餘（輸入框回填成字串 '5' 也算沒改）跟著結案後的 0
  const clean = mergeFormDraft({ ...base, remaining: '5' }, base, next);
  assert.deepEqual(clean, next);
});

test('發票欄查詢用與分組相同的正規化：標準號碼查得到含分隔符的來源，部分輸入仍可查', () => {
  const { queryPackages } = require('../server/legacy-lookup/search');
  const row = (id, invoice) => ({
    id, oldId: id, student: `測試學員${id}`, parent: '', phone: '0900000001', studentId: 'TS0001',
    coach: '教練甲', branch: '三民高中', course: '家教1VS1', date: '2026-05-01',
    total: 6, used: 1, remaining: 5, light: '綠', status: '可匯入', reason: '', issues: [],
    raw: { '交易編號': `TX-${id}`, '發票號碼': invoice, '發票號碼檢核': '有效', '發票對應': '確定（當天只有一筆結帳）' },
    match: { result: 'NONE', enrollment_id: null, candidates: [] },
  });
  const rows = [row('s1', 'ZZ/00000001'), row('s2', 'ZZ00000002')];
  const ids = (filters) => queryPackages(rows, filters).items.map((i) => i.id).sort();
  assert.deepEqual(ids({ invoice: 'ZZ00000001' }), ['s1']);
  assert.deepEqual(ids({ invoice: 'zz/00000001' }), ['s1']);
  assert.deepEqual(ids({ invoice: 'ZZ0000000' }), ['s1', 's2']);
  assert.deepEqual(ids({ invoice: '00000002' }), ['s2']);
});

test('燈號篩選擴張同發票成員時，只帶回同樣符合館別、教練、只看剩餘的成員', () => {
  const { queryPackages } = require('../server/legacy-lookup/search');
  const row = (id, extra) => ({
    id, oldId: id, student: `測試學員${id}`, parent: '', phone: '0900000001', studentId: 'TS0001',
    coach: '教練甲', branch: '三重商工', course: '家教1VS1', date: '2026-05-01',
    total: 6, used: 1, remaining: 5, light: '綠', status: '可匯入', reason: '', issues: [],
    raw: { '交易編號': 'TX-SHARED', '發票號碼': 'ZZ00000101', '發票號碼檢核': '有效', '發票對應': '確定（當天只有一筆結帳）' },
    match: { result: 'NONE', enrollment_id: null, candidates: [] },
    ...extra,
  });
  // g1 與 g2 同發票：g2 在另一館、另一位教練、教練回報結案剩 0
  const rows = [
    row('g1'),
    row('g2', { branch: '新北高中', coach: '教練乙', light: '紅', status: '不轉（教練回報結案）', closedByCoach: true, remaining: 0 }),
    row('g3', { raw: { '交易編號': 'TX-3', '發票號碼': 'ZZ00000103', '發票號碼檢核': '有效', '發票對應': '確定（當天只有一筆結帳）' } }),
  ];
  const ids = (filters) => queryPackages(rows, filters).items.map((i) => i.id).sort();
  // 只篩燈號：同發票成員照舊一起顯示
  assert.deepEqual(ids({ light: '綠' }), ['g1', 'g2', 'g3']);
  // 加上館別／教練／只看剩餘：條件外的同發票成員不得被帶回
  assert.deepEqual(ids({ light: '綠', branch: '三重商工' }), ['g1', 'g3']);
  assert.deepEqual(ids({ light: '綠', coach: '教練甲' }), ['g1', 'g3']);
  const rem = queryPackages(rows, { light: '綠', remaining: '1' });
  assert.deepEqual(rem.items.map((i) => i.id).sort(), ['g1', 'g3']);
  assert.equal(rem.items.length, rem.matchedTotal);
});

test('單館帳號開跨館發票：只計館外同發票包數，狀態不得是單筆，並提示需授權帳號整組核對', () => {
  const { countHiddenInvoiceMembers, scopedGroupStatus, evaluateInvoiceGroup } = require('../server/legacy-lookup/invoiceReview');
  const row = (id, branch, invoice) => ({
    id, oldId: id, student: `測試學員${id}`, branch, light: '綠', status: '可匯入', issues: [],
    raw: { '發票號碼': invoice, '交易編號': 'TX-1' }, match: { result: 'NONE' },
  });
  const all = [row('a', '三重商工', 'ZZ/00000101'), row('b', '新北高中', 'ZZ00000101'), row('c', '新北高中', 'ZZ00000102'), row('d', '三重商工', '')];
  const visible = all.filter((p) => p.branch === '三重商工');
  const hidden = countHiddenInvoiceMembers(all, visible);
  assert.deepEqual([...hidden.entries()], [['ZZ00000101', 1], ['ZZ00000102', 1]]);
  // 館內只剩 1 包：一般評估是 SINGLE，但有館外成員時要改成跨館狀態
  const ev = evaluateInvoiceGroup([visible[0]]);
  assert.equal(ev.statusCode, 'SINGLE');
  const partial = scopedGroupStatus(ev, 1, hidden.get('ZZ00000101'));
  assert.equal(partial.code, 'PARTIAL_SCOPE');
  assert.equal(partial.needsReview, true);
  assert.match(partial.label, /跨館/);
  assert.match(partial.description, /另有 1 包/);
  assert.doesNotMatch(partial.label + partial.description, /單筆/);
  // 沒有館外成員時維持原評估
  assert.equal(scopedGroupStatus(ev, 1, 0).code, 'SINGLE');
});

test('查詢說明照實際行為：需登入後台、有問題的交易排最前面，六段結構不變', async () => {
  const { LOOKUP_GUIDE_SECTIONS } = await import('../client/admin/src/pages/legacyLookup/constants.js');
  assert.equal(LOOKUP_GUIDE_SECTIONS.length, 6);
  const first = LOOKUP_GUIDE_SECTIONS[0].items.join('\n');
  assert.doesNotMatch(first, /不需登入/);
  assert.doesNotMatch(first, /有問題的交易排在最後/);
  assert.match(first, /登入/);
  assert.match(first, /有問題的交易排在最前面/);
});

function sharedInvoiceRow(id, extra) {
  return {
    id, oldId: id, student: `測試學員${id}`, parent: '', phone: '0900000001', studentId: 'TS0001',
    coach: '教練甲', branch: '三重商工', course: '家教1VS1', date: '2026-05-01',
    total: 6, used: 1, remaining: 5, light: '綠', status: '可匯入', reason: '', issues: [],
    raw: { '交易編號': 'TX-SHARED', '發票號碼': 'ZZ00000101', '發票號碼檢核': '有效', '發票對應': '確定（當天只有一筆結帳）', '電話': '0900000001' },
    match: { result: 'NONE', enrollment_id: null, candidates: [] },
    ...extra,
  };
}

test('單館帳號的查詢列表：同發票有館外成員時，群組改標跨館並歸到有問題，不得標成可整組建檔', () => {
  const { queryPackages } = require('../server/legacy-lookup/search');
  const rows = [sharedInvoiceRow('v1'), sharedInvoiceRow('v2')];
  const groupOf = (result) => {
    for (const sec of result.sections) {
      const g = sec.groups.find((x) => x.invoiceKey === 'ZZ00000101');
      if (g) return { sec: sec.key, ...g };
    }
    return null;
  };
  // 館內 2 包一致：沒有館外成員時照舊可整組建檔
  assert.equal(groupOf(queryPackages(rows, {})).statusCode, 'CONSISTENT_READY');
  // 館外另有 1 包：列表與核對視窗同一套跨館狀態
  const g = groupOf(queryPackages(rows, {}, { hiddenInvoiceCounts: new Map([['ZZ00000101', 1]]) }));
  assert.equal(g.statusCode, 'PARTIAL_SCOPE');
  assert.match(g.statusLabel, /跨館/);
  assert.equal(g.needsReview, true);
  assert.equal(g.hiddenInInvoice, 1);
  assert.equal(g.totalInInvoice, 2);
  assert.equal(g.sec, 'issues');
  // 資料核對視窗的同發票統計也不能把館內子集算成「一致」
  const { summarizeInvoices } = require('../server/legacy-lookup/invoiceReview');
  const whole = summarizeInvoices(rows);
  assert.deepEqual([whole.shared, whole.consistent, whole.partialScope], [1, 1, 0]);
  const scoped = summarizeInvoices([sharedInvoiceRow('v1')], new Map([['ZZ00000101', 1]]));
  assert.deepEqual([scoped.shared, scoped.consistent, scoped.partialScope], [1, 0, 1]);
});

test('櫃台清空電話後，發票核對與成員卡用清空後的值，不退回原始匯出的電話', () => {
  const { evaluateInvoiceGroup, effectivePhone } = require('../server/legacy-lookup/invoiceReview');
  const cleared = sharedInvoiceRow('v2', { phone: '', overrides: { phone: '' } });
  const ev = evaluateInvoiceGroup([sharedInvoiceRow('v1'), cleared]);
  assert.equal(ev.checks.find((c) => c.key === 'phone').status, 'incomplete');
  assert.notEqual(ev.statusCode, 'CONSISTENT_READY');
  assert.equal(effectivePhone(cleared), '');
  // 沒改過電話時，匯出欄位空白仍可退回原始電話
  assert.equal(effectivePhone({ phone: '', raw: { '電話': '0900000002' } }), '0900000002');
  assert.equal(effectivePhone({ phone: '0900000003', overrides: { phone: '0900000003' }, raw: { '電話': '0900000002' } }), '0900000003');
});
