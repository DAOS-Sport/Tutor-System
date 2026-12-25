import { venuesForParent } from './venueZone.mjs';

// 步驟文字以預設示範館撰寫，顯示時用 tourText 換成實際示範的場館。
const DEFAULT_VENUE_NAME = '新北高中';

/** 示範場館：館別可選就用自己的；否則用同一個可選清單裡的預設館；都沒有回 null。 */
export function parentTourVenue(venues, homeVenueId) {
  const selectable = venuesForParent(venues, homeVenueId);
  return selectable.find((v) => v.id === homeVenueId)
    || selectable.find((v) => v.name === DEFAULT_VENUE_NAME)
    || null;
}

export const tourText = (text, venueName) => text.replaceAll(DEFAULT_VENUE_NAME, venueName || DEFAULT_VENUE_NAME);

const step = (title, text, target = 'main h1, main h3', extra = {}) => ({ title, text, target, ...extra });
const live = (title, text, target, page, view = '', targetText = '') =>
  step(title, text, target, { page, view, targetText });

const venueAndCoach = [
  live('點選上課場館', '點「新北高中」這張卡片，就會進到選教練的畫面。', '[data-guide-venue]', 'venue'),
  live('點選教練', '點您想要的教練。還沒決定就點「待分配」，之後再由櫃檯安排。', '[data-guide-placeholder]', 'coaches'),
];

const enrollment = (unit) => [
  live(`選要買幾${unit}`, `點這一格，選要買幾${unit}。`, '[data-guide-period]', 'enroll'),
  live('勾選上課的孩子', '點孩子的名字，打勾就是選好了。1 對 2 要選 2 位，1 對 3 要選 3 位。', '[data-guide-students]', 'enroll'),
  live('看要繳多少錢', '看最下面的「應繳金額」，這就是這次要繳的錢。', '[data-guide-price]', 'enroll'),
];

const coupon = live('有折價券，填在這裡', '輸入折價券代碼，再按旁邊的「套用」，上面的應繳金額就會更新。沒有折價券就留空。', '[data-guide-coupon]', 'enroll');
const policy = (button) => live('勾選同意', `看完課程期限和退費說明後打勾，才能按最下面的「${button}」。`, '[data-guide-policy]', 'enroll');

const payment = [
  live('繳費看這裡：匯款帳號', '把「應繳總金額」匯到這個帳號，按「一鍵複製」就能複製。現在是示範帳號，請不要匯款。', '[data-guide-bank]', 'checkout'),
  live('填轉帳末 5 碼', '匯款後，填您轉出帳號的最後 5 個數字，櫃檯才找得到這筆錢。', '#checkout-last5', 'checkout'),
  live('上傳轉帳截圖', '點這裡，選轉帳成功的截圖，或直接拍下收據。', '[data-guide-proof]', 'checkout'),
  live('要載具或統編，填在這裡', '有手機載具就填「載具」，公司要報帳就填「統一編號」，填一個就好。都不需要就留空。', '[data-guide-invoice]', 'checkout'),
  live('有話要跟櫃檯說', '例如分兩次匯款，可以寫在這裡。沒有就留空。', '#checkout-note', 'checkout'),
  live('最後按這裡送出', '填好後按「確認無誤，送出付款資料」，再等櫃檯確認收款。現在是示範，不會真的送出。', '[data-guide-payment-submit]', 'checkout'),
];

export const parentTopicPlans = {
  'parent-login': {
    start: '/profile',
    steps: [
      step('先看是不是您的帳號', '這裡會顯示您的名字和手機。如果不是您本人，請找櫃檯，不要重新註冊。', 'main', { targetText: '家長帳號' }),
      step('改資料點這裡', '要新增孩子、改聯絡方式，都從「編輯資料」進去。', 'button', { targetText: '編輯資料' }),
    ],
  },

  'parent-enroll': {
    start: '/venue?courseType=1',
    steps: [
      ...venueAndCoach,
      ...enrollment('期'),
      coupon,
      policy('下一步：填寫轉帳資料'),
      live('按這裡去繳費', '都選好了，按「下一步：填寫轉帳資料」，就會到繳費畫面。', 'button', 'enroll', '', '下一步：填寫轉帳資料'),
      ...payment,
    ],
  },

  'parent-trial': {
    start: '/trial',
    steps: [
      live('點選試上課程', '點您想試上的課程。試上是到現場付費，不用先匯款。', '[data-guide-trial-item]', 'trial'),
      ...venueAndCoach,
      ...enrollment('堂'),
      policy('確認試上現場付費'),
      live('報名後到這裡看', '試上課程會出現在「我的課程」。', '[data-guide-course-card]', 'courses', 'all'),
      live('想繼續上，按這裡', '試上後想正式報名，按「續報一般課程」，再照畫面選期數和繳費。', 'button', 'courses', 'all', '續報一般課程'),
    ],
  },

  'parent-group': {
    start: '/venue?courseType=2',
    steps: [
      ...venueAndCoach,
      live('點「發起團購」', '想和別的家庭一起上課，按這裡。1 對 2 以上才有這個按鈕。', 'button', 'enroll', '', '發起團購'),
      live('先選自己的孩子', '只選您自己的孩子，別人的孩子由對方家長自己選。', '[data-guide-group-fields]', 'groupNew'),
      live('選要買幾期', '點您要買的期數。', '[data-guide-group-options]', 'groupNew'),
      live('有折價券，填在這裡', '輸入折價券代碼。沒有就留空。', '[data-guide-group-coupon]', 'groupNew'),
      live('按「建立團購」', '建立好之後，就可以邀請其他家長。', '[data-guide-group-create]', 'groupNew'),
      live('按「分享邀請」', '把邀請傳給其他家長，對方用 LINE 打開就能加入。', '[data-guide-group-share]', 'groupStatus'),
      live('對方在這裡選孩子', '其他家長打開邀請後，在這裡選自己的孩子加入。', '[data-guide-group-join]', 'groupJoin'),
      live('繳費看這裡：每家各填各的', '每個家庭各自匯款，再填轉帳末 5 碼、上傳轉帳截圖。', '[data-guide-group-proof]', 'groupStatus'),
      live('要載具或統編，點這裡', '點「載具」或「統一編號」再填，選一個就好。都不需要就點「不填」。', '[data-guide-group-invoice]', 'groupStatus'),
      live('看還差什麼', '這裡會寫還差幾個人、誰還沒繳費。都齊了就能送給櫃檯確認。', '[data-guide-group-submit]', 'groupStatus', 'review'),
    ],
  },

  'parent-profile': {
    start: '/profile',
    steps: [
      live('先點「編輯資料」', '點開後會看到「家長資料」和「學員資料」。', 'button', 'profile', 'overview', '編輯資料'),
      live('填家長資料', '有「＊」的欄位一定要填。手機要更改，請找櫃檯。', '[data-guide-parent-form]', 'profile', 'parent'),
      live('這些可以不填', '寫「選填」的欄位，例如住家地址，可以留空。', 'label', 'profile', 'parent', '住家地址'),
      live('按這裡存檔', '改好後按「儲存家長資料」，才會真的存起來。', 'button', 'profile', 'parent', '儲存家長資料'),
      live('看孩子的資料', '這裡列出您的孩子。要改資料，點孩子旁邊的按鈕，不用重新新增。', '[data-guide-student-list]', 'profile', 'student'),
      live('填孩子的資料', '姓名、證件號碼、出生年月日一定要填。', '[data-guide-student-form]', 'profile', 'student'),
      live('孩子的資料也要存檔', '填好後按這裡存檔。孩子不上課了要移除，請找櫃檯。', '[data-guide-student-actions]', 'profile', 'student'),
    ],
  },

  'parent-family': {
    start: '/profile',
    steps: [
      live('我的家庭', '把家人加進來，大家都能看到孩子的課程，也能幫忙簽到。', '#family-card', 'profile', 'family'),
      live('邀請家人', '按「用 LINE 傳送邀請」，傳給家人，對方打開就能加入。', 'button', 'profile', 'family', '用 LINE 傳送邀請'),
      live('或是加入家人的家庭', '孩子的資料在另一位家人那裡時，填這張表申請加入。', '[data-guide-family-apply]', 'profile', 'apply'),
      live('填孩子的名字', '填一位孩子的名字，要和家人登記的一樣。', '[data-guide-family-child]', 'profile', 'apply'),
      live('填家人的手機', '填那位家人在這裡登記的手機號碼。', '[data-guide-family-phone]', 'profile', 'apply'),
      live('選您是孩子的誰', '例如媽媽、爸爸、爺爺、奶奶。', '[data-guide-family-relation]', 'profile', 'apply'),
      live('按「送出申請」', '家人按同意後，您就加入了。', '[data-guide-family-submit]', 'profile', 'apply'),
    ],
  },

  'parent-payment': { start: '/checkout/DEMO-CHECKOUT', steps: payment },

  'parent-courses': {
    start: '/my-courses',
    steps: [
      live('先選要看哪一種', '「進行中」是正在上的課，「待審核」是還沒繳費或等櫃檯確認的。', '[data-guide-course-tabs]', 'courses', 'all'),
      live('看課程內容', '每張卡片是一筆課程，會寫孩子、場館和教練。', '[data-guide-course-card]', 'courses', 'all'),
      live('看還剩幾堂', '卡片上會寫總共幾堂、還剩幾堂。', '[data-guide-course-card]', 'courses', 'active'),
      live('要做什麼，按這裡', '還沒繳費會出現「上傳付款資料」。要上課時，從這裡按簽到。', '[data-guide-course-card] button', 'courses', 'active', '簽到'),
    ],
  },

  'parent-booking': {
    start: '/book-slot/DEMO-PERIOD',
    steps: [
      live('看還能約幾堂', '這裡寫課程、教練、場館和還能預約幾堂。', '[data-guide-booking-info]', 'booking'),
      live('選日期', '點您要上課的日期。', '[data-guide-booking-dates]', 'booking'),
      live('看有哪些時間', '分成早上、下午和晚上。', '[data-guide-booking-slots]', 'booking'),
      live('點一個時間', '一次選一個。要換就直接點另一個。', '[data-guide-booking-slots] button', 'booking', 'selected'),
      live('按這裡預約', '看清楚日期和時間再按。', '[data-guide-booking-submit]', 'booking', 'submit'),
    ],
  },
};

// 最後一步框住教學指南裡「正在看的這個主題」，不是清單的第一個。
for (const [id, plan] of Object.entries(parentTopicPlans)) {
  plan.steps.push(step(
    '忘記了，隨時回來看',
    '想再看一次，點這一格的「開始引導」。按「完成」就結束。',
    `[data-guide-entry="${id}"]`,
    { route: '/guide' },
  ));
}

export function parentTopicPlan(id) {
  return Object.hasOwn(parentTopicPlans, id) ? parentTopicPlans[id] : null;
}
