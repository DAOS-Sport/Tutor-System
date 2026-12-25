const shown = new Set();
const requests = new Map();

export const tourKey = (role, id) => ['parent', 'coach'].includes(role) && id ? `${role}:${id}` : null;
export const tourSeen = key => !key || shown.has(key);
export const markTourShown = key => { if (key) shown.add(key); };

export function claimAutoTour(key, request) {
  if (!key) return Promise.resolve(false);
  if (!requests.has(key)) requests.set(key, Promise.resolve().then(request).then(r => r?.show === true).catch(() => false));
  return requests.get(key);
}

export function tourSteps(role) {
  const nav = (route, title, text) => ({ route, target: `[data-tour-nav="${route}"]`, title, text });
  const steps = role === 'coach' ? [
    nav('/coach', '首頁：掌握今天的課程', '查看今日課程，從課程卡片進入授課入口。'),
    nav('/coach/orders', '報名記錄：查看學員報名', '查詢學員的報名、付款狀態與課程堂數；付款對帳由櫃台處理。'),
    nav('/coach/history', '授課記錄：留下上課內容', '查詢已上課與簽到紀錄，填寫課程內容及學員表現。'),
    nav('/coach/profile', '個人：維護教練介紹', '查看個人資料與授權場館，編輯家長會看到的教練介紹。'),
  ] : [
    { route: '/', target: '[data-guide-courses] > *', title: '要報名，點這裡', text: '選好課程後按「立即報名」，再照畫面選場館、教練和孩子。想和別的家庭一起上，也是從這裡進去。' },
    { route: '/', target: '[data-guide-courses] > *', title: '有折價券，報名時填', text: '選好孩子後，往下找「折價券代碼」，輸入代碼再按「套用」。沒有就留空。' },
    nav('/my-courses', '繳費在「我的課程」', '匯款後，找到還沒繳費的課程，按「上傳付款資料」，填轉帳末 5 碼、上傳轉帳截圖。'),
    { route: '/', target: '[data-tour-checkin]', title: '上課當天，點這裡簽到', text: '簽到後，把畫面給櫃檯看。' },
    nav('/profile', '改資料、加家人點這裡', '可以改您和孩子的資料，也能邀請家人一起幫孩子簽到。'),
  ];
  if (role === 'coach') return steps;
  // topic：最後一步的主要按鈕會接著播這個主題，讓家長在真的報名、繳費畫面上看一次。
  return [...steps, {
    route: '/', target: '[data-guide-entry]', topic: 'parent-enroll',
    title: '接著看怎麼報名和繳費',
    text: '按下面的按鈕，一格一格帶您看要填什麼。之後忘記了，點「教學指南」就能再看。',
  }];
}
