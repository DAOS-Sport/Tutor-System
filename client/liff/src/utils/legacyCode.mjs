/**
 * 竹科兩步註冊（Owner 2026-12-24）：註冊人 → 學生；用學員編號找回之前的資料是輔助，沒填或查不到都能註冊。
 * 開放的場館要和 server/services/legacyStudentCode.js 一致（測試會比對）。
 */
export const QUICK_VENUE_NAMES = { E: '新竹科學園區' };
export const LEGACY_CODE_VENUES = Object.keys(QUICK_VENUE_NAMES);
export const isQuickVenue = (venueId) => LEGACY_CODE_VENUES.includes(venueId);

export const normalizeLegacyCode = (value) => String(value ?? '').normalize('NFKC').replace(/\s+/g, '').toUpperCase();

/** 編號打完整就自動查：舊系統編號是一個英文字母＋四碼數字，學員編號就是證號（8 碼以上）。 */
export const isCompleteLegacyCode = (code) => /^[A-Z]\d{4}$/.test(code) || /^(?=.*\d)[A-Z0-9-]{8,20}$/.test(code);

const normName = (v) => String(v || '').normalize('NFKC').replace(/\s+/g, '');
export const hasStudentName = (students, name) => (students || []).some((s) => normName(s.name) === normName(name));

const FIELDS = ['name', 'id_number', 'birth_date', 'gender'];
/** 整張都沒填的學員卡。多加的空白卡不擋送出。 */
export const isBlankStudent = (s) => FIELDS.every((key) => !String(s?.[key] || '').trim());

/**
 * 點選編號查到的學員：已在名單就取消，不在就填進去；學員編號是證號時連證號一起帶入。
 * 家長自己填的那一張（picked 以外）視為同一個孩子的小名或錯字，直接改姓名；證號不同才是另一位，另加一張。
 */
export function toggleLegacyStudent(students, { name, idNumber = '' }, blank) {
  const list = students?.length ? students : [blank];
  if (hasStudentName(list, name)) {
    const rest = list
      .map((s) => (normName(s.name) !== normName(name) ? s
        : { ...s, name: '', id_number: idNumber && s.id_number === idNumber ? '' : s.id_number, picked: false }))
      .filter((s) => !isBlankStudent(s));
    return rest.length ? rest : [blank];
  }
  const sameId = (s) => !idNumber || !s.id_number || normalizeLegacyCode(s.id_number) === idNumber;
  let at = list.findIndex((s) => !normName(s.name) && sameId(s));
  if (at < 0 && list.length === 1 && !list[0].picked && sameId(list[0])) at = 0;
  const fill = (s) => ({ ...s, name, id_number: idNumber || s.id_number, picked: true });
  return at < 0 ? [...list, fill(blank)] : list.map((s, i) => (i === at ? fill(s) : s));
}

/** 家長填的手機和舊系統登記的末三碼不同時要提醒：手機不同，舊課程不會自動轉入。 */
export const phoneDiffersFromHint = (phone, hint) => {
  const digits = String(phone || '').replace(/\D/g, '');
  return Boolean(hint) && digits.length === 10 && digits.slice(-3) !== hint.slice(-3);
};
