// Replit 同步會把公開版的假暫用信箱換回真值，真值的大小寫可能不同（例如含大寫字母）。
// 這支把程式裡的暫用信箱換成大小寫不同的寫法，確認「暫用信箱」提醒與寄信略過仍然生效。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const req = require('node:module').createRequire(path.resolve('client/liff/package.json'));
const React = req('react');
const { renderToStaticMarkup } = req('react-dom/server');
const { transformSync } = req('esbuild');

const FAKE = 'user41f6f1e4@example.com';
const MIXED = 'User41F6F1E4@Example.com';
const compile = (src) => transformSync(src, { loader: 'jsx', format: 'cjs' }).code;
const run = (code, requireFn) => { const module = { exports: {} }; vm.runInNewContext(code, { module, exports: module.exports, require: requireFn }); return module.exports; };

const profileSrc = fs.readFileSync('client/liff/src/pages/ProfilePage.jsx', 'utf8');
assert.ok(profileSrc.includes(FAKE), 'ProfilePage 應含暫用信箱');
const reminderCard = run(compile(fs.readFileSync('client/liff/src/components/ReminderCard.jsx', 'utf8')), (n) => {
  if (n === 'react') return React; if (n.includes('IconEntry')) return { Glyph: () => null }; throw new Error(n);
});
const page = (email) => {
  const parent = { name: '測試家長', email, family: null, students: [] };
  const exports = run(compile(profileSrc.split(FAKE).join(MIXED)), (name) => {
    if (name === 'react') return React;
    if (name.includes('AuthContext')) return { useAuth: () => ({ parent }) };
    if (name.includes('ToastContext')) return { useToast: () => ({}) };
    if (name.includes('utils/format')) return { formatPlainDate: (v) => v || '', normalizeGender: (v) => v || '' };
    if (name === '@student-id-number') return require('../client/shared/studentIdNumber.cjs');
    if (name.includes('Collapsible')) return ({ children }) => React.createElement('div', null, children);
    if (name.includes('ReminderCard')) return reminderCard;
    if (name.includes('IconEntry')) return { IconEntry: () => null };
    if (name.includes('FamilySheet')) return { __esModule: true, default: () => null, FamilyEntry: () => null };
    if (name.includes('ConfirmModal') || name.includes('DateTimePicker')) return () => null;
    if (name.includes('utils/guideDemo')) return { useGuideDemo: () => null, demoStudent: {} };
    if (name.includes('api/')) return {};
    if (name.includes('utils/areaEntry')) return { areaVenues: (v) => v, readArea: () => '' };
    throw new Error(name);
  });
  return renderToStaticMarkup(React.createElement(exports.default));
};
for (const email of [MIXED, MIXED.toLowerCase(), ` ${MIXED.toUpperCase()} `]) {
  assert.match(page(email), /目前信箱為暫用資料/, `暫用信箱（${email}）要顯示提醒`);
}
assert.doesNotMatch(page('mom@example.com'), /目前信箱為暫用資料/);

const mailerSrc = fs.readFileSync('server/services/mailer.js', 'utf8');
assert.match(mailerSrc.split(FAKE).join(MIXED), /=== 'User41F6F1E4@Example\.com'\.toLowerCase\(\)/,
  'mailer 比對暫用信箱時，程式裡的值也要轉小寫');
console.log('PASS temp email matches regardless of the restored value case');
