'use strict';
const norm = (value) => String(value ?? '').normalize('NFKC').replace(/\s/g, '').toLowerCase();
const digits = (value) => String(value ?? '').normalize('NFKC').replace(/\D/g, '');
function searchPackages(rows, filters = {}) {
  const q = norm(filters.q);
  const numberQuery = q && /^[\d()+.\-]+$/.test(q) ? digits(q) : '';
  const fields = (p) => [p.student, p.parent, p.phone, p.studentId, p.oldId, p.raw?.['交易編號'], p.raw?.['發票號碼'], p.raw?.['發票對應'], p.newOrderId, p.match?.enrollment_id, ...(p.match?.candidates || [])];
  const direct = (p) => !q || fields(p).some((value) => norm(value).includes(q)) || (numberQuery && digits(p.phone).includes(numberQuery));
  const exact = (p) => !!q && [p.oldId, p.newOrderId, p.raw?.['發票號碼'], p.match?.enrollment_id, ...(p.match?.candidates || [])].some((value) => norm(value) === q);
  const cards = new Set(q ? rows.filter(direct).map((p) => norm(p.studentId)).filter(Boolean) : []);
  const found = rows.filter((p) => {
    const search = direct(p) || (norm(p.studentId) && cards.has(norm(p.studentId)));
    return search && (!filters.coach || p.coach === filters.coach) && (!filters.branch || (filters.branch === '__empty__' ? !p.branch : p.branch === filters.branch)) && (!filters.light || p.light === filters.light) && (!filters.remaining || Number(p.remaining) > 0) && (!filters.transfer || p.match?.result === filters.transfer);
  });
  return found.map((p) => ({ ...p, exactMatch: exact(p), searchMatch: !!q && direct(p) })).sort((a,b) => Number(b.exactMatch) - Number(a.exactMatch) || (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0));
}
function invoiceKey(row) {
  const value = String(row.raw?.['發票號碼'] || '').normalize('NFKC').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return /^[A-Z]{2}[0-9]{8}$/.test(value) ? value : null;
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
module.exports = { searchPackages, invoiceKey, groupInvoices };
