const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const test = require('node:test');
const vm = require('node:vm');

const admin = path.resolve(__dirname, '../client/admin');
const adminRequire = createRequire(path.join(admin, 'package.json'));
const React = adminRequire('react');
const { transformSync } = adminRequire('esbuild');
const file = path.join(admin, 'src/pages/enrollments/EditEnrollmentModal.jsx');
const { code } = transformSync(fs.readFileSync(file, 'utf8'), { loader: 'jsx', format: 'cjs' });
// 項目（游泳／羽球）清單用真的前端常數檔，不另寫一份假的。
const sportsFile = path.join(admin, 'src/constants/sports.mjs');
const sportsModule = { exports: {} };
vm.runInNewContext(transformSync(fs.readFileSync(sportsFile, 'utf8'), { format: 'cjs' }).code,
  { module: sportsModule, exports: sportsModule.exports }, { filename: sportsFile });

function renderEditor(enrollment, persist = (payload) => payload) {
  const state = [];
  const updates = [];
  let cursor = 0;
  const modules = {
    react: {
      ...React,
      useEffect() {},
      useMemo: (compute) => compute(),
      useState(initial) {
        const index = cursor++;
        if (index === state.length) state.push(initial);
        return [state[index], (value) => { state[index] = value; }];
      },
    },
    '../../api/enrollments': {
      enrollmentsApi: {
        async update(_id, payload) { updates.push(payload); return persist(payload); },
      },
    },
    '../../api/venues': {},
    '../../constants/sports.mjs': sportsModule.exports,
    '../../api/staff': {},
    '../../context/ToastContext': {
      useToast: () => ({ success() {}, error() {} }),
    },
  };
  const module = { exports: {} };
  vm.runInNewContext(code, { module, require: (id) => modules[id] }, { filename: file });
  function render() {
    cursor = 0;
    return module.exports.default({
      enrollment: {
        id: 'SYNTHETIC-ORDER',
        parent_name: 'Synthetic Parent',
        parent_phone: '0900000000',
        students: ['Synthetic Student'],
        venue_id: 'synthetic-venue',
        coach_id: 'original-coach',
        ...enrollment,
      },
      onClose() {},
      onSaved() {},
    });
  }
  return { render, updates };
}

function descendants(node, matches) {
  if (!React.isValidElement(node)) return [];
  return [
    ...(matches(node) ? [node] : []),
    ...React.Children.toArray(node.props.children).flatMap((child) => descendants(child, matches)),
  ];
}

async function submitEditor({ render, updates }, editedPrices, changeCoach = true) {
  const initial = render();
  if (changeCoach) {
    const [coach] = descendants(initial, (node) => node.props.value === 'original-coach');
    coach.props.onChange('replacement-coach');
  }
  const inputs = descendants(initial, (node) => node.props.type === 'number');
  assert.equal(inputs.length, 2);
  editedPrices.forEach((value, index) => inputs[index].props.onChange(value));
  const [form] = descendants(render(), (node) => node.type === 'form');
  await form.props.onSubmit({ preventDefault() {} });
  return updates;
}

async function submit(originalPrice, finalPrice, editedPrices = []) {
  const snapshot = { original_price: originalPrice, final_price: finalPrice };
  const updates = await submitEditor(renderEditor(snapshot), editedPrices);
  return updates.map((patch) => {
    const saved = { ...snapshot, ...patch };
    return [Number(saved.original_price), Number(saved.final_price), saved.coach_id];
  });
}

test('原本零元的單保持零元並儲存新教練', async () => {
  assert.deepEqual(await submit(0, 0), [[0, 0, 'replacement-coach']]);
});

test('零元的判定逐欄使用原始金額，並接受數字字串', async () => {
  assert.deepEqual(await submit(1200, '0.00'), [[1200, 0, 'replacement-coach']]);
  assert.deepEqual(await submit(1200, '0.00', ['0', '0']), []);
  assert.deepEqual(await submit('0.00', 1200, ['0', '0']), []);
});

test('正數單可維持正數，任一欄歸零都擋下', async () => {
  assert.deepEqual(await submit(1200, 1000), [[1200, 1000, 'replacement-coach']]);
  assert.deepEqual(await submit(1200, 1000, ['0', '1000']), []);
  assert.deepEqual(await submit(1200, 1000, ['1200', '0']), []);
});

test('原本零元的各欄留空或填負數都擋下', async () => {
  for (const invalid of ['', '-1']) {
    assert.deepEqual(await submit(0, 0, [invalid, '0']), []);
    assert.deepEqual(await submit(0, 0, ['0', invalid]), []);
  }
});

test('原始金額空白時不視為零元', async () => {
  assert.deepEqual(await submit(null, 0, ['0', '0']), []);
  assert.deepEqual(await submit(0, '', ['0', '0']), []);
});

test('兩個分頁編輯同單時，改教練保留另一分頁已儲存的價格', async () => {
  const scenarios = [
    { initial: [0, 1000], edit: ['500'], expected: [500, 1000], field: 'original_price' },
    { initial: [1200, 0], edit: [, '1000'], expected: [1200, 1000], field: 'final_price' },
  ];
  const actual = [];
  const expected = [];
  for (const { initial, edit, expected: amounts, field } of scenarios) {
    const order = { original_price: initial[0], final_price: initial[1] };
    const persist = (patch) => Object.assign(order, patch);
    const tabA = renderEditor({ ...order }, persist);
    const tabB = renderEditor({ ...order }, persist);
    tabA.render();

    const [patchB] = await submitEditor(tabB, edit, false);
    const afterB = [order.original_price, order.final_price];
    const [patchA] = await submitEditor(tabA, []);
    const afterA = [order.original_price, order.final_price];
    const priceKeys = (patch) => Object.keys(patch).filter((key) => key === 'original_price' || key === 'final_price');
    actual.push({ afterB, afterA, tabB: priceKeys(patchB), tabA: priceKeys(patchA), coach: order.coach_id });
    expected.push({ afterB: amounts, afterA: amounts, tabB: [field], tabA: [], coach: 'replacement-coach' });
  }
  assert.deepEqual(actual, expected);
});

test('項目：沒改就不送 sport（不多寫稽核），改了才送新值', async () => {
  const snapshot = { original_price: 6000, final_price: 6000, sport: '游泳' };
  const [untouched] = await submitEditor(renderEditor(snapshot), [], false);
  assert.equal('sport' in untouched, false);

  const editor = renderEditor(snapshot);
  const [select] = descendants(editor.render(), (node) => node.props.value === '游泳');
  select.props.onChange('羽球');
  const [form] = descendants(editor.render(), (node) => node.type === 'form');
  await form.props.onSubmit({ preventDefault() {} });
  assert.equal(editor.updates.length, 1);
  assert.equal(editor.updates[0].sport, '羽球');
});
