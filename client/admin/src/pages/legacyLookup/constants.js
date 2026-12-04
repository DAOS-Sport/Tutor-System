export const SYNC_LABELS = {
  MATCHED: '已轉移・已核對',
  UNCHECKED_FOUND: '新系統有、櫃台沒勾',
  PARTIAL: '同發票多包，新系統只找到部分',
  CHECKED_MISSING: '勾了但新系統找不到',
  AMBIGUOUS: '對到的比包數多，要人工看',
  NONE: '未轉移',
};

export const TRANSFER_OPTION_KEYS = [
  'MATCHED',
  'UNCHECKED_FOUND',
  'PARTIAL',
  'CHECKED_MISSING',
  'AMBIGUOUS',
  'NONE',
];

export const DEFAULT_STATUS_OPTIONS = [
  '可匯入',
  '待處理（非在職教練）',
  '不轉（會員資料已刪）',
  '待確認（交接表）',
  '不轉（教練回報結案）',
  '跳過',
];

export const COUNTER_EDIT_FIELDS = {
  transferStatus: '櫃台轉入狀態',
  remaining: '剩餘堂數',
  phone: '家長電話',
  account: '家長帳號',
  coach: '教練',
  notes: '備註',
};

export const RAW_FIELD_ORDER = [
  '匯入狀態', '狀態燈', '狀態', '舊系統單據序號', '學員編號', '學員姓名', '電話', '館別(舊)', '建議館別', '品相',
  '原課程名稱', '教練', '舊系統教練欄', '教練在職', '新系統教練係數', '購買日', '總堂數', '已用', '過期', '剩餘堂數',
  '最後使用', '使用日期', '交易編號', '發票號碼', '發票號碼檢核', '發票對應', '雅正帳號', '新系統有此電話家長', '新系統該電話既有訂單數', '分流',
  '分流細項', '卡關原因', '電話類別', '新系統家長姓名', '家長已綁LINE', '舊系統現況', '匯入結果', '保留原因', '新系統訂單編號', '家長帳號',
  '新系統到期日',
];

export const CLOSED_BY_COACH_STATUS = '不轉（教練回報結案）';

export const MANUAL_STORAGE_KEY = 'legacyManual:v20261027';

export function isClosedByCoach(pkg) {
  return Boolean(pkg?.closedByCoach) || String(pkg?.status || '').trim() === CLOSED_BY_COACH_STATUS;
}

export function isTransferred(pkg) {
  return pkg?.match?.result === 'MATCHED' && !isClosedByCoach(pkg);
}

export function formatSlashDate(value) {
  const s = String(value ?? '').trim();
  if (!s) return '—';
  return s.replace(/^(\d{4})-(\d{2})-(\d{2})/, '$1/$2/$3');
}

export function formatTaiwanDateTime(isoString) {
  if (!isoString) return '—';
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return String(isoString);
  const parts = new Intl.DateTimeFormat('zh-TW', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return `${map.year}/${map.month}/${map.day} ${map.hour}:${map.minute}`;
}

export function formatTaiwanLocaleFull(isoString) {
  if (!isoString) return '—';
  const d = new Date(isoString);
  if (Number.isNaN(d.getTime())) return String(isoString);
  return d.toLocaleString('zh-TW', { timeZone: 'Asia/Taipei' });
}

export function splitReasons(pkg) {
  const raw = String(pkg?.reason || '').trim();
  if (!raw) return [];
  return raw.split(/[、]/).map((s) => s.trim()).filter(Boolean);
}

export function suggestedActionForReason(reason) {
  const text = String(reason || '');
  if (text.includes('教練非在職')) return '先決定由哪位教練接手';
  if (text.includes('沒有電話') || text.includes('電話不是手機') || text.includes('電話')) return '先查到家長手機再建檔';
  if (text.includes('交接表退費') || text.includes('交接表轉移') || text.includes('會員資料已刪')) return '不建檔';
  if (text.includes('交接表')) return '對照 6/22 交接表';
  if (text.includes('會員等級非家教')) return '確認是不是家教課';
  if (text.includes('同電話多張卡')) return '確認是哪一位家長、哪一個孩子';
  if (text.includes('學員') || text.includes('一對')) return '確認學員名單';
  if (text.includes('發票')) return '對照紙本發票';
  if (text.includes('館別')) return '確認要對到哪一個館';
  return '請依來源資料人工核對';
}

export function getLightBadge(pkg) {
  if (isTransferred(pkg)) {
    return { text: '✓ 已轉入', bg: '#2563a6', color: '#ffffff' };
  }
  if (isClosedByCoach(pkg) || pkg?.light === '紅') {
    return { text: '✕ 不建檔', bg: '#dc2626', color: '#ffffff' };
  }
  if (pkg?.light === '黃') {
    return { text: '！有問題訂單', bg: '#9a6000', color: '#ffffff' };
  }
  if (pkg?.light === '綠') {
    return { text: '✓ 可直接建檔', bg: '#16a34a', color: '#ffffff' };
  }
  return { text: '狀態未提供', bg: '#667788', color: '#ffffff' };
}

export function getRowVisual(pkg) {
  if (isTransferred(pkg)) {
    return { borderLeft: '#2563a6', bg: '#edf4ff' };
  }
  if (isClosedByCoach(pkg) || pkg?.light === '紅') {
    return { borderLeft: '#dc2626', bg: '#fdecec' };
  }
  if (pkg?.light === '黃') {
    return { borderLeft: '#f59e0b', bg: '#fff8e6' };
  }
  return { borderLeft: '#16a34a', bg: '#ffffff' };
}

export function getTransferCellDisplay(pkg) {
  const result = pkg?.match?.result;
  if (!result) return { text: '尚未取得核對結果', color: '#738094' };
  if (result === 'MATCHED') {
    return isClosedByCoach(pkg)
      ? { text: '已轉入（結案紅燈）', color: '#c52222' }
      : { text: '已轉入', color: '#2563a6' };
  }
  if (result === 'UNCHECKED_FOUND') return { text: '新系統已有，待櫃台確認', color: '#9a6000' };
  if (result === 'PARTIAL') return { text: '同發票只轉了部分', color: '#9a6000' };
  if (result === 'CHECKED_MISSING' || result === 'AMBIGUOUS') return { text: '需人工核對', color: '#c52222' };
  return { text: '未轉入', color: '#64748b' };
}

export function getSyncBadgeColors(result) {
  if (result === 'MATCHED') return { dot: '#16a34a', text: '#166534', bg: '#f0fdf4' };
  if (result === 'UNCHECKED_FOUND' || result === 'PARTIAL') return { dot: '#d97706', text: '#9a6000', bg: '#fffbeb' };
  if (result === 'CHECKED_MISSING' || result === 'AMBIGUOUS') return { dot: '#dc2626', text: '#c52222', bg: '#fef2f2' };
  return { dot: '#64748b', text: '#475569', bg: '#f8fafc' };
}

export function getSourceImportStatusHint(status) {
  if (status === '可匯入') return '來源標記可匯入；實際匯入結果尚未回填。可直接建檔與否，請另看狀態燈及原因。';
  if (status === '待處理（非在職教練）') return '原教練目前非在職，建檔前須先確認接手教練。';
  if (status === '不轉（會員資料已刪）') return '舊系統會員資料已刪除，原則不建檔。';
  if (status === '待確認（交接表）') return '需對照交接表確認狀態後再決定是否建檔。';
  if (status === '不轉（教練回報結案）') return '教練已回報結案（已上完或已退費），標紅且剩餘強制為 0，不建檔也不歸入已轉入區。';
  if (status === '跳過') return '來源標記跳過，請依保留原因核對。';
  return '請依來源資料與狀態燈核對。';
}

function isSubsequence(needle, haystack) {
  let i = 0;
  for (let j = 0; j < haystack.length && i < needle.length; j++) {
    if (haystack[j] === needle[i]) i++;
  }
  return i === needle.length;
}

export function filterAndSortCoaches(coachOptions, query) {
  const list = Array.isArray(coachOptions) ? coachOptions : [];
  const q = String(query || '').normalize('NFKC').trim().toLowerCase();
  if (!q) return list;
  const ranked = [];
  for (const opt of list) {
    const name = String(opt.name || '').normalize('NFKC').toLowerCase();
    let rank = 99;
    if (name === q) rank = 0;
    else if (name.startsWith(q)) rank = 1;
    else if (name.includes(q)) rank = 2;
    else if (isSubsequence(q, name)) rank = 3;
    if (rank < 99) ranked.push({ opt, rank });
  }
  ranked.sort((a, b) => a.rank - b.rank || a.opt.name.localeCompare(b.opt.name, 'zh-Hant'));
  return ranked.map((r) => r.opt);
}

const RECORD_STATUS_ORDER = { '已用': 0, '過期': 1, '剩餘': 2 };

export function sortLessonRecords(records) {
  return [...(Array.isArray(records) ? records : [])].sort((a, b) => {
    const sa = Object.hasOwn(RECORD_STATUS_ORDER, a?.status) ? RECORD_STATUS_ORDER[a.status] : (a?.date || a?.rawDate ? 0 : 2);
    const sb = Object.hasOwn(RECORD_STATUS_ORDER, b?.status) ? RECORD_STATUS_ORDER[b.status] : (b?.date || b?.rawDate ? 0 : 2);
    if (sa !== sb) return sa - sb;
    const da = Date.parse(String(a?.date || a?.rawDate || '').replace(/\//g, '-')) || 0;
    const db = Date.parse(String(b?.date || b?.rawDate || '').replace(/\//g, '-')) || 0;
    if (db !== da) return db - da;
    return (Number(b?.lesson) || 0) - (Number(a?.lesson) || 0);
  });
}

// 明細回應抵達時：只有回應的包正是表單所屬的包，才保留櫃台未存的編輯；否則用回應重設表單。
export function shouldResetForm({ preserveForm, formOwnerId, responseId }) {
  return !preserveForm || formOwnerId !== responseId;
}

// 同一包背景刷新：櫃台改過的欄位（與上次回填值不同）保留草稿，沒改過的換成新回應的值，
// 儲存時才不會把別人剛改的欄位用舊值蓋回去。
export function mergeFormDraft(form, base, next) {
  return Object.fromEntries(
    Object.keys(next).map((key) => {
      const touched = String(form?.[key] ?? '') !== String(base?.[key] ?? '');
      return [key, touched ? form[key] : next[key]];
    })
  );
}

export function buildPageNumbers(page, totalPages) {
  if (totalPages <= 1) return [1];
  const set = new Set([1, totalPages, page - 1, page, page + 1].filter((p) => p >= 1 && p <= totalPages));
  const sorted = [...set].sort((a, b) => a - b);
  const out = [];
  for (let i = 0; i < sorted.length; i++) {
    if (i > 0 && sorted[i] - sorted[i - 1] > 1) out.push('…');
    out.push(sorted[i]);
  }
  return out;
}

export const LOOKUP_GUIDE_SECTIONS = [
  {
    title: '怎麼查詢？',
    items: [
      '以授權的後台帳號登入後，即可查詢已匯入雲端資料庫的 Excel 快照；重新整理或換裝置不用再次選檔。',
      '可用電話、學員／家長姓名、學員編號、舊單據、新訂單、交易、發票或雅正帳號搜尋；再用教練、館別與匯入狀態縮小範圍。',
      '選取左側課程包，在右側核對逐堂紀錄、課程明細與匯入資訊；交易與使用紀錄每頁各顯示 5 筆；有問題的交易排在最前面，已轉入的排在最後。相同發票可在核對視窗查看完整資料。',
    ],
  },
  {
    title: '「可匯入」和「已匯入」怎麼分？',
    items: [
      '「來源匯入狀態」保留 Excel 的可匯入、待處理、待確認、不轉與跳過分類。',
      '實際匯入結果、新訂單、家長帳號與到期日，以後續回填的 Excel 欄位為準。空白顯示「—」，不推定已匯入或匯入失敗。',
      '「家長已綁 LINE」不等於訂單已認領；帳號狀態依家長帳號欄原值顯示。',
    ],
  },
  {
    title: '同一張發票要怎麼建檔？',
    items: [
      '同發票號碼先列成完整核對組，每頁 5 組；整組不會拆到不同頁。同號資料仍須通過一致性檢查。',
      '搜尋時清單只顯示符合條件的課程；按「核對發票」可查看同號整組，包含不符合搜尋條件的關聯課程。',
      '按「核對整組」，比對交易編號、購買日期、家長／登記電話、雅正帳號與家長姓名。欄位衝突即顯示「停止合併」；必要欄位缺漏、發票推算或候選則待人工確認。',
      '交易與家長資料一致，且來源均可建檔、沒有已匯入結果時，才提示須整組一次建檔。學員、教練、堂數與使用紀錄逐筆保留，來源黃紅燈仍須先處理。',
      '空白與格式不完整的發票各自保留。發票比較只統一英文字母大小寫、全半形、空白及連字號；不改來源原值。',
      '本反查頁不執行合併或正式建檔；正式系統應在核對後按完整發票範圍一次建檔。',
    ],
  },
  {
    title: '來源燈號與同步核對怎麼分？',
    items: [
      '來源燈號保留 Excel 原值，供建檔前核對；同步核對依 Replit 訂單判斷是否已轉入。',
      '轉入狀態依後台同步的訂單核對結果顯示。',
      '同發票多包採整組數量核對；整組對上的訂單編號完整列出，逐筆歸屬不確定時保留整組結果。',
      '尚未收到同步時，以提示為準；最近同步時間與快照完整度可在資料來源查看。',
    ],
  },
  {
    title: '家長說剩餘堂數不對',
    items: [
      '對照來源總堂數、已用、過期、剩餘，以及每一堂的狀態、日期與教練。',
      '「9999 結清」是舊系統處理標記，資料包仍列為「剩餘」的課，顯示「尚未上課」，不當成使用日期或已用堂數。',
      '本資料包是舊系統快照，不含快照之後的新系統簽到；不能代表即時剩餘堂數。',
      '有堂數不符、缺電話、發票格式等情況時，保留原值並提示核對，不自動改資料。',
    ],
  },
  {
    title: '家長說 LINE 看不到課，怎麼查？',
    items: [
      '先用家長手機，查不到再用學員姓名；核對同音字、空白與舊電話。',
      '看「匯入資訊」的卡關原因、分流、實際匯入結果與新單號。結果尚未回填時，先回正式系統確認。',
      '需要修改電話、合併帳號或認領訂單時，由正式家教系統處理；本頁只供反查。',
    ],
  },
];

export const MANUAL_SLIDES = [
  {
    page: 1,
    eyebrow: '步驟 1 / 8',
    title: '舊系統課程轉移操作手冊（總覽）',
    lead: '櫃台處理舊系統（雅正 IC 卡）轉入新家教系統的標準核對流程。',
    bullets: [
      '第一步先在本頁輸入家長手機、學員姓名、舊單號或發票號碼查出課程包。',
      '優先看左側狀態燈號與原因提示：綠燈可直接建檔、黃燈先釐清問題、紅燈不建檔。',
      '本頁與新系統即時比對，每 10 秒自動更新核對結果，也可隨時按「更新核對」。',
    ],
    tip: '電話查不到時，可改用學員姓名或舊系統單號查詢，並確認是否為舊號碼。',
  },
  {
    page: 2,
    eyebrow: '步驟 2 / 8',
    title: '看懂四個分區與燈號篩選',
    lead: '清單自動將待處理案件排在最前面，已轉入課程集中在最下方。',
    bullets: [
      '「有問題訂單（含發票與同步）」：黃燈、紅燈、資料待核對或同步有異常（需人工核對／待確認）會集中在此區。',
      '「搜尋命中／資料無待核對提示」：綠燈且無衝突的待轉課程包。',
      '「已轉入」：新系統已對到且櫃台已核對（不含教練回報結案之紅燈課程）。',
    ],
    tip: '上方四顆燈號按鈕顯示即時筆數，點選會立即篩選。',
  },
  {
    page: 3,
    eyebrow: '步驟 3 / 8',
    title: '核對同發票整組課程',
    lead: '同一張發票可能對應多筆課程包，建檔前務必開啟「核對發票」視窗。',
    bullets: [
      '同發票多包會在表格中自動群組顯示，並標示「同發票 N 包・本區 k 包」與整組一致性狀態。',
      '按「核對發票」逐項檢查 10 項一致性條件（發票、交易編號、購買日、電話、雅正帳號等）。',
      '若出現「資料衝突・停止合併」紅字，請先對照紙本發票，勿強行合併。',
    ],
    tip: '搜尋單一學員時，仍可按「核對發票」查看同張發票底下所有關聯課程包。',
  },
  {
    page: 4,
    eyebrow: '步驟 4 / 8',
    title: '在右側核對逐堂使用紀錄',
    lead: '點選左側任一課程列，右側「堂數使用紀錄」面板會立即顯示完整明細。',
    bullets: [
      '對照「購買／已用／剩餘」三格數字與逐堂日期、時間、授課教練及「代課」標記。',
      '常用欄位（舊單號、電話、學員編號、發票號碼、交易編號）皆附「複製」按鈕。',
      '展開「更多資料」可檢視來源匯入狀態、舊系統現況、匯入後回填與全部 41 個原始欄位。',
    ],
    tip: '「9999 結清」僅為舊系統處理標記，尚未上的課仍列在剩餘堂數，不視為已用。',
  },
  {
    page: 5,
    eyebrow: '步驟 5 / 8',
    title: '到新家教系統完成手動建檔',
    lead: '核對資料正確且確認可建檔後，點頁首「家教系統」開啟新系統後台。',
    bullets: [
      '於新系統「手動建檔」填入舊系統轉移資訊、發票號碼與對應舊單號。',
      '同發票資料一致且均為綠燈時，應依完整發票範圍一次建檔。',
      '若家長手機變更或需合併家庭帳號，請於新系統客戶資料管理統一處理。',
    ],
    tip: '本反查頁的編輯表單僅記錄櫃台核對備註與覆寫值，不會直接寫入新系統正式訂單。',
  },
  {
    page: 6,
    eyebrow: '步驟 6 / 8',
    title: '確認完成與同步「已轉入」',
    lead: '新系統建檔完成後，確認上課紀錄查詢與本頁同步核對結果。',
    bullets: [
      '在後台「(F-R01) 上課紀錄查詢」選取舊系統上課日期區間與場館，舊系統已上課堂會顯示「已簽到」與備註「舊系統轉移」（不計教練薪資）。',
      '家長端 LINE 課程卡會顯示「舊系統轉移」標章，剩餘堂數等於舊系統剩餘堂數。',
      '回到本頁按「更新核對」並勾選「櫃台已核對」，該包同步狀態將轉為「已轉移・已核對（已轉入）」。',
    ],
    tip: '若新系統已有訂單但尚未勾選「櫃台已核對」，狀態會顯示黃色「新系統有、櫃台沒勾」。',
  },
  {
    page: 7,
    eyebrow: '步驟 7 / 8',
    title: '處理「不轉（教練回報結案）」與紅／黃燈',
    lead: '依右側原因與建議動作逐一處置異常案件。',
    bullets: [
      '「不轉（教練回報結案）」固定標紅、剩餘堂數強制為 0，不會出現在「只看還有剩餘」也不歸入「已轉入」區。',
      '點選結案課程包仍可在右側查閱完整逐堂使用紀錄（含已用、剩餘與代課紀錄）。',
      '非在職教練、缺手機、學員人數與品項不符等黃燈項目，需先與家長／館方確認後再決定是否建檔。',
    ],
    tip: '上方「轉入狀態」下拉選單可直接篩選「不轉（教練回報結案）」等 6 種來源狀態。',
  },
  {
    page: 8,
    eyebrow: '步驟 8 / 8',
    title: '使用櫃台核對勾選與編輯表單',
    lead: '櫃台可直接於右側面板下方勾選核對與留存補充紀錄。',
    bullets: [
      '勾選「櫃台已核對」會記錄操作者與核對時間，且不會清掉尚未儲存的編輯欄位。',
      '「櫃台編輯表單」支援補充櫃台轉入狀態、剩餘堂數、家長電話、家長帳號、教練與備註。',
      '所有編輯皆獨立儲存並保留完整前後值「修改紀錄」，絕不覆寫原始匯入快照。',
    ],
    tip: '如需閱覽含截圖之完整私密 PDF 版本，可由管理者於私密伺服器設定手冊路徑後點右上角下載。',
  },
];
