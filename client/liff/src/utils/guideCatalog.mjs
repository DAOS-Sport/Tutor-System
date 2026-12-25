const lesson = (id, title, entry, steps, tips, sources) => ({ id, title, entry, steps, tips, sources });
export const guideCatalog = {
  parent: [
    lesson('parent-login', '登入和改資料', '個人', ['先看畫面上是不是您的名字和手機。', '要改資料，點「編輯資料」。'], ['帳號不對請找櫃檯，不要重新註冊。'], ['LoginPage', 'LineBindPage', 'RegisterPage', '../components/BottomNav']),
    lesson('parent-enroll', '怎麼報名和繳費', '首頁 → 點課程', ['選場館、教練、期數和孩子。', '有折價券就填代碼，再按「套用」。', '匯款後填轉帳末 5 碼、上傳轉帳截圖，再送出。'], ['1 對 2 要選 2 位孩子，1 對 3 要選 3 位。', '沒有折價券、載具、統編都可以留空。'], ['HomePage', 'VenueSelectPage', 'CoachListPage', 'EnrollmentPage', 'EnrollmentSuccessPage', 'EnrollStatusPage']),
    lesson('parent-trial', '試上課程', '首頁 → 試上課程', ['選試上課程、場館、教練和孩子。', '試上是到現場付費。', '想繼續上，到「我的課程」按「續報一般課程」。'], ['續報是新的報名，要另外繳費。'], ['TrialSelectPage', 'MyCoursesPage']),
    lesson('parent-group', '和別的家庭一起報名（團購）', '首頁 → 點課程 → 發起團購', ['選好自己的孩子，建立團購。', '把邀請傳給其他家長。', '每個家庭各自繳費，都齊了再送給櫃檯確認。'], ['有折價券，在建立團購時填。', '送出後就不能再加人。'], ['GroupCreatePage', 'GroupJoinPage', 'GroupStatusPage']),
    lesson('parent-profile', '改家長和孩子的資料', '個人 → 編輯資料', ['點「家長資料」或「學員資料」。', '有「＊」的一定要填。', '改好要按儲存。'], ['改手機、移除孩子，請找櫃檯。'], ['ProfilePage']),
    lesson('parent-family', '加入家人，一起幫孩子簽到', '個人 → 我的家庭', ['按「用 LINE 傳送邀請」傳給家人。', '也可以填表申請加入家人的家庭。'], ['家人用自己的 LINE 打開就能加入。'], ['ProfilePage', 'FamilyJoinPage', '../components/FamilySheet']),
    lesson('parent-payment', '怎麼繳費（匯款、截圖、載具統編）', '我的課程 → 上傳付款資料', ['照畫面上的帳號匯款。', '填轉帳末 5 碼，上傳轉帳截圖。', '需要載具或統編就填，最後按送出。'], ['載具和統編填一個就好，不需要就留空。', '送出後要改，請找櫃檯。'], ['CheckoutPage', 'GroupStatusPage', 'EnrollStatusPage']),
    lesson('parent-courses', '看課程和剩下幾堂', '我的課程', ['看正在上的課和還沒繳費的課。', '看還剩幾堂。', '繳費、簽到都從課程卡片上的按鈕進去。'], ['繳費後要等櫃檯確認，課程才會開始。'], ['MyCoursesPage', 'CourseDetailPage']),
    lesson('parent-booking', '選擇可用時段', '課程詳情 → 選可用時段', ['從已開通課程進入「選可用時段」。', '選頁面提供的日期、時段並確認預約。', '回上課記錄核對；取消需求依該筆預約提供的操作處理。'], ['自助簽到制不必先預約；沒有槽位不等於不能上課。', '聯絡功能不可用時請洽櫃檯。'], ['SlotBookingPage', 'CourseDetailPage']),
    lesson('parent-checkin', '上課記錄與家長簽到', '首頁 → 上課簽到', ['找到正確學員及課程，查看已簽／未簽。', '依課程模式開啟簽到，核對提示後確認。', '檢查簽到狀態及剩餘堂數；夥伴已代簽時不要重複操作。'], ['簽到會使用堂數，錯誤請洽櫃檯更正。', '自助簽到整組一起簽，同一課程每日限一次；教練不代簽。'], ['MyLessonsPage', '../components/SelfCheckinModal']),
    lesson('parent-history', '學習歷程與期末評鑑', '課程詳情 → 學習歷程／期末評鑑', ['開啟學習歷程，查看已發佈授課內容。', '已完成課程若顯示評鑑，填寫評分與意見。', '確認後送出，查看頁面回應。'], ['教練草稿不等於家長可見記錄。'], ['LearningHistoryPage', 'EvaluationFormPage']),
    lesson('parent-transfer', '申請課程轉讓', '課程詳情 → 課程轉讓', ['選要轉出的課程及學員。', '填轉入方手機、學員姓名及原因，核對後送出。', '在「我的申請記錄」查看結果。'], ['需主管審核，送出不代表已完成轉讓。'], ['TransferRequestPage']),
    lesson('parent-referral', '推薦好友與查詢推薦記錄', '邀請好友', ['選推薦教練，產生連結。', '核對後複製或使用 LINE 分享。', '在「我的推薦記錄」查看進度。'], ['優惠以當時活動與核定結果為準；分享不等於獎勵已發放。'], ['ReferralPage']),
  ],
  coach: [
    lesson('coach-login', '教練登入與功能入口', '教練專屬登入 → 今日', ['由教練入口使用 LINE 登入。', '確認身分，再使用今日、報名、排課、授課記錄與個人頁。', '要切家長身分時使用家長登入入口。'], ['教練聊天室目前停用，舊網址返回今日。', '不能登入請洽櫃檯核對綁定，不要借用帳號。'], ['CoachPortalLoginPage', '../App']),
    lesson('coach-today', '今日課程、優惠與到期提醒', '今日', ['查看今日課程及簽到，點課程卡開啟授課入口。', '展開即將到期通知，查看對應報名。', '查看進行中的優惠；訂單問題請聯絡櫃檯。'], ['到期提醒依台北日期往後 3 個曆月，月底取當月最後一天。', '載入失敗不代表沒有到期課程。'], ['CoachTodayPage']),
    lesson('coach-orders', '查詢報名記錄', '報名記錄', ['依全部或狀態標籤篩選。', '查看學員、期別、狀態及付款資訊。', '由到期提醒進入時，找到標示的報名。'], ['同一期同班的兄弟姊妹算一筆，下一期是另一筆。', '待對帳由櫃檯處理，不代表家長未匯款。'], ['CoachOrdersPage']),
    lesson('coach-schedule', '週／月排課與新增槽位', '排課總表', ['切換週／月視圖，按場館查看時段。', '點「新增槽位」，填日期、時間及開放場館並確認。', '多筆用「批量新增」，檢查成功與失敗結果。'], ['沒有開放場館時不能新增。', '自助簽到課程不必先排槽位；新增時段才提供預約。'], ['CoachScheduleWeekPage', '../components/coach/AddSlotModal', '../components/coach/BatchAddSlotModal', '../components/coach/BatchResultModal']),
    lesson('coach-slot', '封鎖、解封與檢視時段', '排課總表 → 槽位', ['點可用槽位，依需要封鎖或刪除。', '點已封鎖槽位可解除封鎖。', '已預約槽位查看學員及時間，依提示處理取消需求。'], ['已預約時段不能當空槽刪除，需家長取消後釋回。'], ['../components/coach/SlotActionSheet']),
    lesson('coach-session', '授課入口與簽到狀態', '今日／授課記錄 → 課程', ['開啟課程，核對時間及學員。', '查看家長簽到與課程狀態。', '依可用入口進入授課記錄。'], ['教練不代簽；「教練代簽（舊制）」只是歷史來源。'], ['CoachSessionPage']),
    lesson('coach-plan', '填寫課前規劃', '課程 → 課前規劃', ['開啟指定課期的規劃。', '填寫內容，未完成先保存草稿。', '核對後依頁面操作送出。'], ['草稿與正式送出不同，離開前確認保存結果。'], ['LessonPlanFormPage']),
    lesson('coach-record', '授課記錄、附件與修訂', '授課入口 → 填授課記錄', ['開啟指定堂次，逐項填寫或套用前一堂後修改。', '需要時加入媒體附件，未完成先存草稿。', '核對後送出；已送出記錄再次保存會建立新版本。'], ['家長看到最新已送出內容；附件勿夾帶其他學員資料。'], ['SessionRecordFormPage']),
    lesson('coach-history', '授課記錄篩選與查閱', '授課記錄', ['使用日期與狀態篩選。', '查看已預約未簽到、已簽到等記錄。', '開啟課程詳情或授課內容。'], ['簽到標籤僅顯示狀態，不能在此代簽；時間以台北顯示。'], ['CoachHistoryPage']),
    lesson('coach-profile', '個人介紹、照片與送審', '個人', ['展開個人或詳細介紹，編輯後保存送審。', '依照片區的上傳、刪除及排序調整照片。', '查看審核狀態，確認核定內容。'], ['文字要按保存才送審；照片保存時機不同，操作前先看提示。', '送審不代表立即發佈。'], ['CoachProfilePage']),
  ],
};

// Only add recordings after exact media and playback have been reviewed.
export const guideRecordings = {};
export function reviewedRecording(recording) {
  return recording?.reviewed === true
    && /^\/brand\/guides\/videos\/[a-z0-9][a-z0-9_-]*\.(mp4|webm)$/.test(recording.src || '')
    ? recording : null;
}
