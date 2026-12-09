// 家長端首頁、個人頁的小圖示版面（2026-12）：
// 1. 首頁四個圖示、試上課程橫幅、家庭邀請提醒（只給「只有一位家長」的人、稍後／× 永久收起、版本化 key）
// 2. 「我的家庭」底部面板：原本折疊區的功能一項都不能少，長邀請網址不直接秀出來
// 3. 新元件的按鈕都要有 44px 觸控目標
// 不連資料庫、不開瀏覽器；畫面實測另見交件截圖。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ROOT = path.resolve(__dirname, '..'); // runner 的 cwd 是 server/，不能吃相對路徑
const req = require('node:module').createRequire(path.join(ROOT, 'client/liff/package.json'));
const React = req('react');
const { renderToStaticMarkup } = req('react-dom/server');
const { transformSync } = req('esbuild');

const read = (rel) => fs.readFileSync(path.join(ROOT, 'client/liff/src', rel), 'utf8');
function load(rel, requireFn) {
  const code = transformSync(read(rel), {loader:'jsx', format:'cjs'}).code;
  const module = {exports:{}};
  vm.runInNewContext(code, {module, exports:module.exports, require: requireFn});
  return module.exports;
}
const h = React.createElement;

// ── 首頁 ──────────────────────────────────────────────────────────────
const home = read('pages/HomePage.jsx');
const at = (s) => { const i = home.indexOf(s); assert.ok(i >= 0, 'Missing in HomePage: ' + s); return i; };
const icons = ['label="上課簽到"', 'label="教學指南"', 'label="期限退費"', '<FamilyEntry'].map(at);
assert.deepEqual(icons, [...icons].sort((a, b) => a - b), 'Icon order: 上課簽到, 教學指南, 期限退費, 我的家庭');
assert.match(home, /data-tour-checkin\s+icon="checkin"[^>]*sub="出席・筆記"[\s\S]*?onClick=\{\(\) => navigate\('\/my-courses'\)\}/, '上課簽到 keeps the tour hook and the my-courses destination');
assert.match(home, /primary\s+data-tour-checkin/, '上課簽到 is the orange emphasis entry');
assert.match(home, /<IconEntry data-guide-entry to="\/guide" icon="guide" label="教學指南" sub="報名・簽到" \/>/);
assert.match(home, /label="期限退費" sub="一年內有效"/);
assert.doesNotMatch(home, /<GuideEntry|📋 上課記錄\/簽到/, 'The old banners are replaced by the icons');
assert.match(home, /onClick=\{\(\) => navigate\('\/trial'\)\}[\s\S]*?⚡ 試上課程[\s\S]*?單堂體驗・現場付費，滿意再續報/, 'Trial stays a single banner with its copy and destination');
assert.ok(at('label="期限退費"') < at('試上課程') && at('試上課程') < at('課程組別'));
assert.match(home, /讓家人也能幫孩子簽到/);
assert.match(home, /邀請家人加入家庭，誰帶孩子來上課，都能用自己的手機簽到。/);
assert.match(home, /familyState\.solo && familyState\.canInvite/, 'Prompt only for a solo parent who can invite');
assert.match(home, /const FAMILY_PROMPT_KEY = 'daos\.liff\.familyInvitePrompt\.dismissed\.v1'/, 'Dismiss key carries a version');
assert.match(home, /onLater=\{dismissInvitePrompt\}\s+onClose=\{dismissInvitePrompt\}/, '稍後 and × both dismiss for good');
assert.match(home, /onAction=\{\(\) => setFamilyOpen\(true\)\}/, '邀請家人 opens the family sheet');
// 讀不到人數（null／讀取中）就不顯示：familySummary(null) 必須是 null
const sheetSrc = (stubs = {}) => (name) => {
  if (name === 'react') return React;
  if (name.includes('guideDemo')) return {useGuideDemo:()=>null};
  if (name.includes('ConfirmModal')) return ()=>null;
  if (name.includes('BottomSheet')) return ({open, children}) => (open ? h('div', {'data-sheet':true}, children) : null);
  if (name.includes('IconEntry')) return {IconEntry:(p)=>h('div',{'data-icon':p.icon},`${p.label}|${p.sub||''}|${p.dot?'dot':'nodot'}|${p.warn?'warn':'ok'}`)};
  if (name.includes('ToastContext')) return {useToast:()=>({})};
  if (name.includes('api/family')) return {familyApi:{}, RELATIONSHIP_OPTIONS:[{value:'father',label:'爸爸'}]};
  if (name.includes('utils/format')) return {formatPlainDate:(v)=>v||'', formatTWDateTime:(v)=>`<${v}>`};
  throw new Error(name);
};
const sheet = load('components/FamilySheet.jsx', sheetSrc());
const solo = {family:null, join_request:null, duplicates:[], rebind_required:false, can_invite:true, invites:[], incoming_requests:[]};
const members = [
  {parent_id:'p1', name:'測試甲', role:'owner', relationship_label:'媽媽', is_self:true},
  {parent_id:'p2', name:'測試乙', role:'member', relationship_label:'爸爸', is_self:false},
];
const withFamily = (role, extra = {}) => ({...solo, can_invite:role === 'owner', family:{id:'f1', role, members, students:[{id:'k1', name:'測試孩子', birth_date:'2016-01-01', owner_parent_id:'p2', owner_name:'測試乙', owner_relationship_label:'爸爸'}]}, ...extra});
assert.equal(sheet.familySummary(null), null);
assert.equal(sheet.familySummary(undefined), null);
assert.deepEqual(JSON.parse(JSON.stringify(sheet.familySummary(solo))), {parentCount:1, solo:true, canInvite:true, incoming:0}); // vm 內建立的物件跨 realm，先轉成一般物件
assert.equal(sheet.familySummary(withFamily('owner')).solo, false);
assert.equal(sheet.familySummary(withFamily('owner')).parentCount, 2);

const entry = (block, variant) => renderToStaticMarkup(h(sheet.FamilyEntry, {block, variant}));
assert.equal(entry(null, 'home'), '', 'No block → no entry');
assert.equal(entry(undefined, 'home'), '', 'Still loading → no entry');
assert.match(entry(solo, 'home'), /我的家庭\|邀請家人\|dot\|warn/, 'Home, solo: 邀請家人 with red dot');
assert.match(entry(solo, 'profile'), /我的家庭\|1 位家長\|dot\|ok/, 'Profile, solo: 1 位家長 with red dot');
assert.match(entry(withFamily('owner'), 'home'), /我的家庭\|2 位家長\|nodot\|ok/, 'Has family: N 位家長, no dot');
assert.match(entry(withFamily('member'), 'profile'), /我的家庭\|2 位家長\|nodot\|ok/);
assert.match(entry({...solo, join_request:{status:'pending'}, can_invite:false}, 'home'), /1 位家長\|nodot/, 'Cannot invite → no nagging dot');
assert.match(entry({...solo, incoming_requests:[{id:'r1'}]}, 'home'), /1 筆待同意\|dot\|warn/, 'Requests waiting for approval stay visible');

// ── 底部面板：原本折疊區的功能都在 ─────────────────────────────────────
const body = (block, props = {}) => renderToStaticMarkup(h(sheet.default, {open:true, onClose(){}, block, selfName:'測試家長', applyDraft:null, setApplyDraft(){}, onChanged(){}, ...props}));
assert.equal(body(null), '');
assert.equal(renderToStaticMarkup(h(sheet.default, {open:false, block:solo})), '', 'Closed sheet renders nothing');
const soloHtml = body({...solo, invites:[{id:'i1', url:'/liff/family/join/SECRET-TOKEN', expires_at:'2026-12-16'}]});
assert.match(soloHtml, /家人加入後，誰帶孩子來上課都能自己簽到，課程堂數共用，不會重複扣。/);
assert.match(soloHtml, /測試家長/);
assert.match(soloHtml, /家長（你）/);
assert.match(soloHtml, /用 LINE 傳送邀請/);
assert.match(soloHtml, /複製邀請連結/);
assert.match(soloHtml, /申請加入家庭/);
assert.match(soloHtml, />作廢</);
assert.match(soloHtml, /再產生一條新連結/);
assert.doesNotMatch(soloHtml, /SECRET-TOKEN|family\/join/, 'The long invite URL is never shown');
assert.match(body(solo, {applyDraft:{student_name:'', parent_phone:''}}), /data-guide-family-apply[\s\S]*送出申請/, 'Apply form opens inside the sheet');
const ownerHtml = body(withFamily('owner', {invites:[]}));
for (const text of ['測試甲', '測試乙', '擁有者', '（你）', '解綁', '家人名下的孩子', '測試孩子', '用 LINE 傳送邀請', '您是擁有者']) assert.ok(ownerHtml.includes(text), 'Owner view missing: ' + text);
const memberHtml = body(withFamily('member'));
assert.match(memberHtml, />退出家庭</);
assert.doesNotMatch(memberHtml, /解綁|用 LINE 傳送邀請/);
const incomingHtml = body({...solo, incoming_requests:[{id:'r1', applicant_name:'測試丙', relationship_label:'奶奶', student_name:'測試孩子', created_at:'2026-12-01'}]});
for (const text of ['等您同意的申請', '測試丙', '>同意<', '>拒絕<']) assert.ok(incomingHtml.includes(text), 'Incoming view missing: ' + text);
const pendingHtml = body({...solo, can_invite:false, join_request:{status:'pending', relationship_label:'爸爸', target_student_name:'測試孩子', created_at:'2026-12-01'}});
assert.match(pendingHtml, /等對方同意/);
assert.match(pendingHtml, />取消申請</);
assert.match(body({...solo, can_invite:false, rebind_required:true}), /LINE 帳號換過了，請洽櫃台重新綁定家庭。/);
assert.match(body({...solo, join_request:{status:'rejected', reject_reason:'資料不符'}}), /上次申請未通過：資料不符/);
assert.match(soloHtml, /id="family-card"/, 'Guide tour anchor kept');

// ── 觸控目標：新元件的每顆按鈕都要有 44px ───────────────────────────────
function buttons(src) {
  const clean = src.replace(/\/\*[\s\S]*?\*\//g, '');
  const out = [];
  const re = /<button(?=[\s/>])/g;
  let m;
  while ((m = re.exec(clean))) {
    let i = m.index + m[0].length, depth = 0, q = null;
    for (; i < clean.length; i++) {
      const ch = clean[i];
      if (q) { if (ch === q && clean[i - 1] !== '\\') q = null; }
      else if (ch === '"' || ch === "'" || ch === '`') q = ch;
      else if (ch === '{') depth++;
      else if (ch === '}') depth--;
      else if (ch === '>' && depth === 0) break;
    }
    out.push(clean.slice(m.index, i));
  }
  return out;
}
const BIG = /min-h-\[44px\]|\bh-11\b|btnPrimary|btnGhost|className=\{cls\}/;
for (const file of ['components/IconEntry.jsx', 'components/ReminderCard.jsx', 'components/BottomSheet.jsx', 'components/FamilySheet.jsx']) {
  const found = buttons(read(file));
  assert.ok(found.length >= 1, file + ': button scan found nothing');
  const small = found.filter((b) => !BIG.test(b));
  assert.deepEqual(small, [], file + ' has buttons without a 44px touch target');
}
assert.match(read('components/IconEntry.jsx'), /const cls = '[^']*min-h-\[44px\]/);
assert.match(read('components/FamilySheet.jsx'), /const btnPrimary = '[^']*min-h-\[44px\]/);
assert.match(read('components/FamilySheet.jsx'), /const btnGhost = '[^']*min-h-\[44px\]/);
assert.match(home, /<IconEntry/, 'Home uses the shared entry');
console.log('PASS liff icon entries: home icons/prompt, family sheet keeps every function, 44px targets');
