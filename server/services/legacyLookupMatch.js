'use strict';
function normalizeInvoice(value) {
  const original = String(value ?? '').normalize('NFKC').trim().toUpperCase();
  const canonical = original.replace(/[^A-Z0-9]/g, '');
  return /^[A-Z]{2}[0-9]{8}$/.test(canonical) ? canonical : original || null;
}
function phoneLast4(value) {
  const digits = String(value ?? '').normalize('NFKC').replace(/\D/g, '');
  return digits.length >= 4 ? digits.slice(-4) : null;
}
const VOID_STATUS = new Set(['cancelled', 'refunded']);
function matchPackages(packages, orders) {
  const live = orders.filter((o) => !VOID_STATUS.has(String(o.status || '')));
  // 1. 舊單號直接對應：legacy_seqs（匯入工具＋手動建檔對帳時記下的），舊版只送 legacy_seq 也收。
  const seqsOf = (o) => [...new Set([...(o.legacy_seqs || []), o.legacy_seq].filter(Boolean).map(String))];
  const bySeq = new Map(); // seq → [order]
  for (const o of live) for (const seq of seqsOf(o)) bySeq.set(seq, [...(bySeq.get(seq) || []), o]);
  const manualOrders = live.filter((o) => !seqsOf(o).length);
  const key = (inv, last4) => `${normalizeInvoice(inv)}|${last4}`;

  // 單一發票的包依「發票＋末 4 碼」分組；訂單也照同一把鍵分組。
  const groups = new Map(); // key → [seq]
  const candidateGroups = new Map(); // key → 可能使用同一張候選發票的課程包
  for (const p of packages) {
    if (bySeq.has(String(p.seq)) || !p.phone_last4) continue;
    if ((p.invoices || []).length === 1) {
      const k = key(p.invoices[0], p.phone_last4);
      groups.set(k, [...(groups.get(k) || []), String(p.seq)]);
    } else if ((p.invoices || []).length > 1) {
      for (const invoice of p.invoices) {
        const k = key(invoice, p.phone_last4);
        if (!candidateGroups.has(k)) candidateGroups.set(k, new Set());
        candidateGroups.get(k).add(String(p.seq));
      }
    }
  }
  const ordersByKey = new Map();
  for (const o of manualOrders) {
    if (!normalizeInvoice(o.invoice_number) || !o.parent_phone_last4) continue;
    const k = key(o.invoice_number, o.parent_phone_last4);
    ordersByKey.set(k, [...(ordersByKey.get(k) || []), o]);
  }
  const ids = (os) => os.map((o) => o.enrollment_id).sort();

  return packages.map((p) => {
    const seq = String(p.seq);
    const linked = bySeq.get(seq);
    if (linked) {
      const ids = linked.map((o) => o.enrollment_id).sort();
      const method = linked.some((o) => String(o.external_order_no || '').startsWith('ABLEPOS:')) || (linked.every((o) => !o.legacy_seqs) && linked[0].legacy_seq)
        ? '匯入工具' : '手動建檔・雅正轉';
      return { seq, result: 'MATCHED', method, enrollment_id: ids[0], candidates: ids.length > 1 ? ids : [] };
    }
    const miss = { seq, result: p.checked ? 'CHECKED_MISSING' : 'NONE', method: null, enrollment_id: null, candidates: [] };
    if (!p.phone_last4 || !(p.invoices || []).length) return miss;
    const ok = (extra) => ({ seq, result: p.checked ? 'MATCHED' : 'UNCHECKED_FOUND', ...extra });

    if (p.invoices.length === 1) {
      const k = key(p.invoices[0], p.phone_last4);
      const n = groups.get(k).length;
      const found = ordersByKey.get(k) || [];
      if (!found.length) return miss;
      if (found.length > n) return { seq, result: 'AMBIGUOUS', method: null, enrollment_id: null, candidates: ids(found) };
      if (found.length < n) return { seq, result: 'PARTIAL', method: null, enrollment_id: null, candidates: ids(found) };
      return n === 1
        ? ok({ method: '人工建檔（夜間對照）', enrollment_id: found[0].enrollment_id, candidates: [] })
        : ok({ method: `人工建檔（夜間對照，同發票 ${n} 包整組對上）`, enrollment_id: null, candidates: ids(found) });
    }

    // 待確認候選：任一候選發票＋末 4 碼對到的訂單。
    const found = p.invoices.flatMap((inv) => ordersByKey.get(key(inv, p.phone_last4)) || []);
    if (!found.length) return miss;
    const claimed = found.some((o) => {
      const k = key(o.invoice_number, o.parent_phone_last4);
      return groups.has(k) || (candidateGroups.get(k)?.size || 0) > 1;
    });
    if (found.length > 1 || claimed) return { seq, result: 'AMBIGUOUS', method: null, enrollment_id: null, candidates: ids(found) };
    return ok({ method: '人工建檔（夜間對照）', enrollment_id: found[0].enrollment_id, candidates: [] });
  });
}


function packageFromSheetRow(row) {
  const invoiceHint = String(row['發票對應'] ?? '');
  const invoice = normalizeInvoice(row['發票號碼']);
  const invoices = invoice ? [invoice] : invoiceHint.startsWith('待確認') ? [...new Set(invoiceHint.match(/[A-Z]{2}\d{8}/g) || [])] : [];
  const digits = String(row['電話'] ?? '').normalize('NFKC').replace(/\D/g, '');
  const isTestPhone = digits === '0912345678' || String(row['新系統有此電話家長'] ?? '') === '測試帳號';
  return { seq: String(row['舊系統單據序號']), phone_last4: isTestPhone ? null : phoneLast4(row['電話']), invoices, checked: false };
}
// 訂單快照依 (changed_at, id) 分頁；讀取途中被更新的訂單會在後面的頁再出現一次。
// 同一張訂單只留最後讀到（最新）的那一版，避免重複計數或採用已撤銷前的舊版。
function latestOrdersById(orders) {
  const byId = new Map();
  for (const order of orders) {
    byId.delete(order.enrollment_id);
    byId.set(order.enrollment_id, order);
  }
  return [...byId.values()];
}

module.exports = { matchPackages, normalizeInvoice, phoneLast4, packageFromSheetRow, latestOrdersById };
