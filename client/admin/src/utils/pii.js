// 客戶資料管理：敏感 PII 去識別化（身分證、血型）。
// reveal=true（管理者按「顯示個資」）才回原值，否則遮罩。

export function maskIdNumber(id, reveal = false) {
  if (!id) return '—';
  if (reveal) return id;
  const value = String(id);
  if (value.length < 9) return '****';
  return `${value.slice(0, 3)}****${value.slice(-2)}`;
}

export function maskBloodType(bt, reveal = false) {
  if (!bt) return '—';
  return reveal ? bt : '••';
}
