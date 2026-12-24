/** 註冊頁「舊學員編號」：開放的場館要和 server/services/legacyStudentCode.js 一致（測試會比對）。 */
export const LEGACY_CODE_VENUES = ['E'];

export const normalizeLegacyCode = (value) => String(value ?? '').normalize('NFKC').replace(/\s+/g, '').toUpperCase();

/** 編號打完整（一個英文字母＋四碼數字）就自動查，不用再按按鈕。 */
export const isCompleteLegacyCode = (code) => /^[A-Z]\d{4}$/.test(code);

/**
 * 已填的學員保留，只補上還沒有的姓名；空白的學員卡直接拿來用。
 * 上一個編號帶入、還沒填其他資料的學員要拿掉（打錯編號再改時，不能留下別人的孩子）。
 */
export function mergeLegacyStudents(students, names, blank, previousNames = []) {
  const norm = (v) => String(v || '').normalize('NFKC').replace(/\s+/g, '');
  const kept = (students || []).filter((s) => {
    const filled = Object.keys(s).filter((k) => String(s[k] || '').trim());
    return filled.length > 1 || (filled.length === 1 && !(filled[0] === 'name' && previousNames.includes(s.name)));
  });
  const have = new Set(kept.map((s) => norm(s.name)));
  return [...kept, ...names.filter((n) => !have.has(norm(n))).map((name) => ({ ...blank, name }))];
}

/** 家長填的手機和舊系統登記的末三碼不同時要提醒：手機不同，舊課程不會自動轉入。 */
export const phoneDiffersFromHint = (phone, hint) => {
  const digits = String(phone || '').replace(/\D/g, '');
  return Boolean(hint) && digits.length === 10 && digits.slice(-3) !== hint.slice(-3);
};
