const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const req = require('node:module').createRequire(path.resolve('client/liff/package.json'));
const React = req('react');
const { renderToStaticMarkup } = req('react-dom/server');
const { transformSync } = req('esbuild');

function compile(file) {
  return transformSync(fs.readFileSync(file, 'utf8'), {loader:'jsx', format:'cjs'}).code;
}
function run(code, requireFn) {
  const module = {exports:{}};
  vm.runInNewContext(code, {module, exports:module.exports, require: requireFn});
  return module.exports;
}

// 提醒卡用真的元件（要驗文字、順序與「還有 N 則提醒」）；只把圖示換成空元件。
const reminderCard = run(compile('client/liff/src/components/ReminderCard.jsx'), (name) => {
  if (name === 'react') return React;
  if (name.includes('IconEntry')) return {Glyph:()=>null};
  throw new Error(name);
});
const code = compile('client/liff/src/pages/ProfilePage.jsx');
const complete = {id:'fixture', name:'測試學員', id_number:'A123456789', birth_date:'2015-01-15', gender:'生理男'};
const mergeBlock = (extra = {}) => ({family:null, join_request:null, duplicates:[{student_id:'fixture', name:'測試學員'}], can_invite:true, invites:[], incoming_requests:[], ...extra});

function render(student, {family, email} = {}) {
  const parent = {name:'測試家長', email, family, students:[student]};
  const exports = run(code, (name) => {
    if (name === 'react') return React;
    if (name.includes('AuthContext')) return {useAuth:()=>({parent})};
    if (name.includes('ToastContext')) return {useToast:()=>({})};
    if (name.includes('utils/format')) return {formatPlainDate:v=>v||'', normalizeGender:v=>v||''};
    if (name === '@student-id-number') return require('../client/shared/studentIdNumber.cjs');
    if (name.includes('Collapsible')) return ({children})=>React.createElement('div',null,children);
    if (name.includes('ReminderCard')) return reminderCard;
    // 圖示入口與家庭面板各有自己的資料來源，這支只驗提醒卡與入口小字：入口換成「名稱|小字|紅色數字」
    if (name.includes('IconEntry')) return {IconEntry:(p)=>React.createElement('div',{'data-icon':p.icon},`${p.label}|${p.sub||''}|${p.badge||0}`)};
    if (name.includes('FamilySheet')) return {__esModule:true, default:()=>null, FamilyEntry:()=>null};
    if (name.includes('ConfirmModal') || name.includes('DateTimePicker')) return ()=>null;
    if (name.includes('utils/guideDemo')) return {useGuideDemo:()=>null, demoStudent:{}};
    if (name.includes('api/')) return {};
    if (name.includes('utils/areaEntry')) return {areaVenues:v=>v, readArea:()=>''};
    throw new Error(name);
  });
  return renderToStaticMarkup(React.createElement(exports.default));
}

for (const patch of [{name:''},{name:'   '},{id_number:''},{id_number:'invalid'},{birth_date:''},{gender:''}]) {
  const html=render({...complete,...patch});
  assert.match(html,/不影響您既有的課程與權益/,'Incomplete student needs a nonblocking reminder');
  assert.match(html,/補填學員資料/);
  assert.match(html,/學員資料\|待補資料\|1/,'Student icon shows the red count and 待補資料');
}
assert.match(render({...complete,name:''}),/待補姓名/);
assert.doesNotMatch(render(complete),/不影響您既有的課程與權益/);
assert.doesNotMatch(render({...complete,id_number:'　ｔｅｓｔ　－ ００１　'}),/不影響您既有的課程與權益/);
assert.doesNotMatch(render({...complete,name:'',is_active:false}),/不影響您既有的課程與權益/);
assert.match(render(complete),/學員資料\|共 1 位\|0/,'Student icon has no red count when nothing is missing');
console.log('PASS incomplete/blank student reminder, complete and inactive students excluded');

// 提醒卡一次只顯示一張：合併家庭 > 補填學員資料 > 更新信箱；有下一則時右下角寫「還有 N 則提醒」。
const incomplete = {...complete, id_number:''};
const both = render(incomplete, {family:mergeBlock()});
assert.match(both,/孩子也在另一個家長帳號裡/);
assert.match(both,/如果你們是一家人，合併成同一個家庭後，兩位家長都能幫孩子簽到，堂數共用。/);
assert.match(both,/申請合併/);
assert.match(both,/還有 1 則提醒/);
assert.doesNotMatch(both,/學員資料待補/,'Second reminder waits behind the first');
assert.doesNotMatch(both,/>補填學員資料</);
const mergeOnly = render(complete, {family:mergeBlock()});
assert.match(mergeOnly,/孩子也在另一個家長帳號裡/);
assert.doesNotMatch(mergeOnly,/還有 \d 則提醒/);
const studentOnly = render(incomplete, {family:null});
assert.match(studentOnly,/學員資料待補/);
assert.match(studentOnly,/>補填學員資料</);
assert.doesNotMatch(studentOnly,/還有 \d 則提醒/);
// 申請審核中、已在家庭裡、重複清單是空的：不提示合併（條件沿用原邏輯）
for (const block of [mergeBlock({join_request:{status:'pending'}}), mergeBlock({family:{members:[{}]}}), mergeBlock({duplicates:[]})]) {
  assert.doesNotMatch(render(complete, {family:block}),/孩子也在另一個家長帳號裡/);
}
const tempEmail = render(complete, {email:'user41f6f1e4@example.com'});
assert.match(tempEmail,/目前信箱為暫用資料，無法接收通知。請更新為您自己的 Email。/);
assert.match(tempEmail,/>更新信箱</);
assert.match(render(incomplete, {family:mergeBlock(), email:'user41f6f1e4@example.com'}),/還有 2 則提醒/);
const none = render(complete, {family:null});
assert.doesNotMatch(none,/孩子也在另一個家長帳號裡|學員資料待補|信箱需要更新|還有 \d 則提醒/);
console.log('PASS one reminder at a time in priority order, with 還有 N 則提醒 and the original conditions');
