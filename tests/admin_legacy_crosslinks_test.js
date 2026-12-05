/**
 * 「舊家教系統反查」與新系統頁面之間的跨頁連結（原始碼斷言）。
 *
 * 反查 → 新系統：DetailPanel 的新系統訂單編號連到 /enrollments?id=、電話連到 /customer-parents?phone=，
 *   兩者都要有該頁權限才連；newOrderId 只有等於「比對到的報名單號」才連。
 * 新系統 → 反查：報名明細、對帳頁、上課紀錄明細連到 /reconcile/legacy-lookup?orderNo=，
 *   反查頁本身硬擋 admin/manager/staff，所以入口也要角色＋權限都過才畫。
 * 跨頁一律用 react-router 的 <Link>（Ctrl／中鍵開新分頁、一般點擊不整頁重載）。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');
const src = (rel) => read('client/admin/src/' + rel);

// ---- 反查 → 新系統（DetailPanel）
const panel = src('pages/legacyLookup/DetailPanel.jsx');
assert.ok(/import \{ Link \} from 'react-router-dom'/.test(panel), 'DetailPanel 要用 <Link>，不可用 <a href> 整頁跳');
assert.ok(/usePermissions\(\)/.test(panel), 'DetailPanel 要看使用者權限決定要不要畫連結');
assert.ok(/can\('enrollments'\)/.test(panel) && /can\('customer-parents'\)/.test(panel),
  '訂單編號連結看 enrollments 權限、電話連結看 customer-parents 權限');
assert.ok(/to=\{`\/enrollments\?id=\$\{encodeURIComponent\(/.test(panel), '訂單編號 → /enrollments?id=');
assert.ok(/to=\{`\/customer-parents\?phone=\$\{encodeURIComponent\(phoneDigits\)\}`\}/.test(panel),
  '電話 → /customer-parents?phone=（純數字）');
assert.ok(/knownEnrollmentIds\.has\(String\(details\.newOrderId\)\)/.test(panel),
  'Excel 的 newOrderId 格式不固定，只有等於比對到的報名單號才連');
assert.ok(panel.includes('尚無法指定單筆'), '整組訂單的「尚無法指定單筆」說明要保留');
assert.ok(/<CopyButton value=\{syncOrdersText\}/.test(panel), '複製按鈕要保留');
assert.ok(!/<a\s[^>]*href=\{[^}]*enrollments/.test(panel), 'DetailPanel 不可用原生 <a> 連到報名頁');

// ---- 新系統 → 反查：?orderNo= 與單筆自動開啟
const lookup = src('pages/LegacyLookupPage.jsx');
assert.ok(/ORDER_NO_PARAM = 'orderNo'/.test(lookup), '反查頁要讀 ?orderNo=');
assert.ok(/searchRes\.data\?\.matchedTotal === 1/.test(lookup) && /hits\.length === 1/.test(lookup),
  '只有剛好一筆命中才自動展開；多筆停在列表');
assert.ok(/pinnedIdRef\.current \? '' :/.test(lookup), '?order= 優先於 ?orderNo=');

// ---- 報名明細 ?id=
const enroll = src('pages/EnrollmentsPage.jsx');
assert.ok(/searchParams\.get\('id'\)/.test(enroll), 'EnrollmentsPage 要讀 ?id=');
assert.ok(/enrollmentsApi\.detail\(id\)/.test(enroll), '用既有的單筆明細 API 開啟');
assert.ok(/function closeDetail\(\)/.test(enroll) && /next\.delete\('id'\)/.test(enroll) && /replace: true/.test(enroll),
  '關閉明細要把 id 從網址拿掉（replace）');
assert.ok(!/onClick=\{\(\) => setDetail\(null\)\}/.test(enroll), '關閉按鈕與背景點擊都要走 closeDetail，不可直接 setDetail(null)');
assert.ok(/toast\.error\(e\?\.response\?\.data\?\.error/.test(enroll), '403／404 要顯示後端訊息，不能白畫面');
assert.ok(/canEdit && can\('reconcile'\) && isLegacyOrigin\(detail\)/.test(enroll),
  '舊系統反查連結：角色（canEdit）＋ reconcile 權限＋舊系統來源 三者都要過');
assert.ok(/to=\{`\/reconcile\/legacy-lookup\?orderNo=\$\{encodeURIComponent\(detail\.id\)\}`\}/.test(enroll),
  '報名明細 → 反查頁用報名單號查');
assert.ok(/單據序號\|舊單/.test(enroll) && /isLegacyImportOrder\(e\)/.test(enroll), '舊系統來源判斷：既有徽章條件 ＋ 備注關鍵字');

// ---- Z01 帶 phone 要看全部狀態
const parents = src('pages/CustomerParentsPage.jsx');
assert.ok(/searchParams\.get\('phone'\) \? \{ status: 'all' \} : \{\}/.test(parents), '帶 phone 進 Z01 時狀態篩選＝全部');

// ---- 對帳頁
const reconcile = src('pages/ReconcilePage.jsx');
assert.ok(!/GPT/.test(reconcile), '對帳頁不再提「GPT 網站」，統一說舊家教系統反查');
assert.ok(/到舊家教系統反查確認/.test(reconcile), '對帳頁要有「到舊家教系統反查確認」');
assert.ok(/to=\{`\/reconcile\/legacy-lookup\?orderNo=\$\{encodeURIComponent\(legacyLookupSeq\)\}`\}/.test(reconcile),
  '對帳頁連結用舊單號查');
assert.ok(/target="_blank"[\s\S]{0,80}rel="noopener noreferrer"/.test(reconcile),
  '對帳彈窗內的連結要開新分頁，免得丟掉還沒送出的表單');

// ---- 上課紀錄明細（legacy_settled）
const modal = src('components/SessionDetailModal.jsx');
assert.ok(/to=\{`\/reconcile\/legacy-lookup\?orderNo=\$\{encodeURIComponent\(session\.transaction_no\)\}`\}/.test(modal),
  '上課紀錄明細 → 反查頁用 transaction_no 查');
assert.ok(/\['admin', 'manager', 'staff'\]\.includes\(role\) && can\('reconcile'\)/.test(modal), '連結只給有權限的角色');
const hooksAt = modal.indexOf('usePermissions()');
const earlyReturnAt = modal.indexOf('if (!session) return null;');
assert.ok(hooksAt > 0 && earlyReturnAt > hooksAt, 'hooks 必須在提早 return 之前');
assert.ok(modal.indexOf('session.legacy_settled &&') < modal.indexOf('orderNo='), '連結只出現在 legacy_settled 的區塊內');

console.log('PASS: admin legacy-lookup cross-page links');
