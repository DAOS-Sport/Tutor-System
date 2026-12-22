'use strict';
/**
 * 報名單「項目」（游泳／羽球）：不連資料庫的部分。
 *
 * 教練費由核算人員在系統外算；系統只負責讓 F-R01「匯出 Excel（含彙總）」能把羽球與游泳分開對照。
 * 這支鎖四件事：
 *   1. 前後端各一份的項目清單不漂移；選教練後的預選規則。
 *   2. SESSION_HEADERS 明細欄位與順序不變（核算人員的匯入格式靠它）。
 *   3. 沒有任何羽球堂時，匯出檔與加項目之前（a99ab46）逐欄一致，只多「項目」這一欄。
 *      基準檔 tests/fixtures/session_export_swim_only.golden.json 由 a99ab46 的匯出程式對
 *      tests/fixtures/session_export_sample.json 產生（虛構資料）。
 *   4. 有羽球時：樞紐分類「新北高中羽球1.00」、總堂數表游泳欄在前羽球欄在後、總計對得上、樞紐欄位索引沒錯位。
 * 資料庫面的證據（建檔寫入、PATCH 與稽核、sessions 篩選、回填腳本）在 enrollment_sport_db_test.js。
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { pathToFileURL } = require('node:url');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const XLSX = createRequire(path.join(ROOT, 'client/admin/package.json'))('xlsx');
const importUtil = (name) => import(pathToFileURL(path.join(ROOT, 'client/admin/src/utils', name)).href);

const sample = JSON.parse(read('tests/fixtures/session_export_sample.json'));
const golden = JSON.parse(read('tests/fixtures/session_export_swim_only.golden.json'));

let failures = 0;
async function check(name, fn) {
  try { await fn(); console.log('  ok   ' + name); } catch (e) { failures++; console.error('  FAIL ' + name + '\n       ' + e.message); }
}

const venueName = (id) => sample.venues.find((v) => v.id === id)?.name || id;
const detailRow = (s) => [s.transaction_no, `${s.start}－${s.end}`, s.lesson_no || '', s.date, venueName(s.venue_id), s.coach,
  `組別${s.course_type}`, s.students.join('、'), s.checkin_at ? `簽到 ${s.checkin_at}` : '', `備註 ${s.id}`];
const aoa = (workbook, name) => XLSX.utils.sheet_to_json(workbook.Sheets[name], { header: 1, raw: true, defval: null });
const withSport = (sessions, sport) => sessions.map((s) => ({ ...s, sport }));

(async () => {
  const { buildSessionXlsxReport } = await importUtil('sessionXlsxReport.mjs');
  const { SESSION_HEADERS } = await importUtil('sessionReportRows.mjs');
  const { sessionPivotCategory } = await importUtil('sessionExportSummary.mjs');
  const front = await import(pathToFileURL(path.join(ROOT, 'client/admin/src/constants/sports.mjs')).href);
  const back = require('../server/constants/sports');

  function build(sessions) {
    const report = buildSessionXlsxReport(XLSX, {
      headers: SESSION_HEADERS,
      detailRows: sessions.map(detailRow),
      sessions,
      venueName,
      venues: sample.venues,
      coefficientCategories: sample.coefficientCategories.map((multiplier) => ({ multiplier })),
    });
    const workbook = XLSX.read(report.bytes, { type: 'array' });
    return { report, workbook, detail: aoa(workbook, '上課紀錄'), summary: aoa(workbook, '總堂數表') };
  }
  // 加項目欄之後的明細，拿掉「項目」欄應該回到加項目之前的樣子。
  const SPORT_COLUMN = golden.detail[0].indexOf('修課係數') + 1;
  const withoutSport = (row) => row.filter((_, index) => index !== SPORT_COLUMN);
  // 總堂數表的教練列順序由 localeCompare 決定、各 Node 的 ICU 可能不同；比內容不比順序。
  const byCoach = (summary) => new Map(summary.slice(2, -1).map((row) => [row[0], row]));

  await check('項目清單：後端與前端各一份，內容與順序相同', () => {
    assert.deepEqual(back.SPORTS, front.SPORTS);
    assert.deepEqual(back.SPORTS, ['游泳', '羽球', '網球']);
    assert.equal(back.DEFAULT_SPORT, front.DEFAULT_SPORT);
    assert.equal(back.DEFAULT_SPORT, '游泳');
    assert.equal(back.isSport('羽球'), true);
    assert.equal(back.isSport('網球'), true);
    assert.equal(back.isSport('籃球'), false);
    assert.equal(back.isSport(undefined), false);
  });

  await check('場館的預設項目：竹科（E）→網球，其他場館與沒帶場館→游泳', () => {
    assert.equal(back.defaultSportForVenue('E'), '網球');
    for (const id of ['B', 'K', 'L', '', null, undefined]) assert.equal(back.defaultSportForVenue(id), '游泳', String(id));
  });

  await check('選教練後的預選：含游泳→游泳；否則依清單順序取第一個有教的；都沒有→游泳', () => {
    const pick = front.defaultSportForCoach;
    assert.equal(pick(['羽球']), '羽球');
    assert.equal(pick(['羽球', '籃球']), '羽球');
    assert.equal(pick(['羽球', '游泳']), '游泳');
    assert.equal(pick(['游泳']), '游泳');
    assert.equal(pick(['網球']), '網球');
    assert.equal(pick(['籃球', '網球']), '網球');
    assert.equal(pick(['游泳', '網球']), '游泳');
    assert.equal(pick(['網球', '羽球']), '羽球');
    assert.equal(pick(['籃球']), '游泳');
    assert.equal(pick([]), '游泳');
    assert.equal(pick(undefined), '游泳');
    assert.equal(pick(null), '游泳');
  });

  await check('sportOf：沒帶、空值、不認得的值都當游泳', () => {
    assert.equal(front.sportOf({ sport: '羽球' }), '羽球');
    assert.equal(front.sportOf({ sport: '游泳' }), '游泳');
    assert.equal(front.sportOf({ sport: '網球' }), '網球');
    for (const row of [{}, { sport: null }, { sport: '' }, { sport: '籃球' }, null, undefined]) {
      assert.equal(front.sportOf(row), '游泳', JSON.stringify(row));
    }
  });

  await check('SESSION_HEADERS 明細欄位與順序不變', () => {
    assert.deepEqual(SESSION_HEADERS, ['交易序號', '時間', '堂號', '日期', '場館', '教練', '組別', '學員', '簽到時間', '備註']);
  });

  await check('樞紐分類：游泳一字不變，羽球插入項目名', () => {
    const categories = sample.coefficientCategories.map((multiplier) => ({ multiplier }));
    const category = (row) => sessionPivotCategory(row, venueName, sample.venues, categories);
    const base = { venue_id: 'B', coach_pricing_multiplier: 1 };
    assert.equal(category(base), '新北高中1.00');
    assert.equal(category({ ...base, sport: '游泳' }), '新北高中1.00');
    assert.equal(category({ ...base, sport: '羽球' }), '新北高中羽球1.00');
    assert.equal(category({ venue_id: 'K', coach_pricing_multiplier: 1.2, sport: '羽球' }), '三重商工羽球1.20');
  });

  for (const [label, sessions] of [['沒帶 sport 欄位', sample.swim], ['sport 全是游泳', withSport(sample.swim, '游泳')]]) {
    await check(`沒有羽球（${label}）：明細與總堂數表跟加項目之前逐欄一致，只多「項目」欄`, () => {
      const { detail, summary, report, workbook } = build(sessions);
      assert.deepEqual(workbook.SheetNames, golden.sheetNames);
      // 明細
      assert.equal(detail.length, golden.detail.length);
      assert.equal(detail[0].length, golden.detail[0].length + 1);
      assert.deepEqual(detail[0].slice(0, SPORT_COLUMN + 1), [...SESSION_HEADERS, '修課係數', '項目']);
      assert.deepEqual(detail[0].slice(SPORT_COLUMN + 1), ['場館×係數分類', '教練彙總鍵']);
      detail.forEach((row, index) => {
        assert.deepEqual(withoutSport(row), golden.detail[index], `第 ${index + 1} 列`);
        if (index > 0) assert.equal(row[SPORT_COLUMN], '游泳');
      });
      // 總堂數表：欄名、欄順序、各教練各欄、總計
      assert.deepEqual(summary[0], golden.summary[0]);
      assert.deepEqual(summary[1], golden.summary[1]);
      assert.deepEqual(byCoach(summary), byCoach(golden.summary));
      assert.deepEqual(summary.at(-1), golden.summary.at(-1));
      assert.equal(report.summary.attendedCount, 6);
      assert.ok(report.pivotRecords.every((record) => !String(record[report.pivotHeaders.indexOf('場館×係數分類')]).includes('羽球')));
    });
  }

  await check('「項目」是可見欄，原本隱藏的兩欄仍隱藏、排在後面', () => {
    const { report } = build(sample.swim);
    const archive = XLSX.CFB.read(new Uint8Array(report.bytes), { type: 'array' });
    const sheet = new TextDecoder().decode(XLSX.CFB.find(archive, '/xl/worksheets/sheet1.xml').content);
    const cols = [...sheet.match(/<cols>(.*?)<\/cols>/s)[1].matchAll(/<col min="(\d+)"([^>]*)\/>/g)]
      .map((m) => ({ column: Number(m[1]), hidden: /hidden="(?:true|1)"/.test(m[2]) }));
    const hidden = (column) => cols.find((c) => c.column === column)?.hidden;
    // 1-based：修課係數 = SPORT_COLUMN、項目 = SPORT_COLUMN + 1、場館×係數分類與教練彙總鍵在後面
    assert.equal(hidden(SPORT_COLUMN), false, '修課係數維持可見');
    assert.equal(hidden(SPORT_COLUMN + 1), false, '項目欄不可隱藏');
    assert.equal(hidden(SPORT_COLUMN + 2), true, '場館×係數分類仍隱藏');
    assert.equal(hidden(SPORT_COLUMN + 3), true, '教練彙總鍵仍隱藏');
    assert.equal(cols.length, SPORT_COLUMN + 3);
  });

  await check('有羽球：項目欄、樞紐分類、總堂數表分欄（游泳在前羽球在後）、總計對得上', () => {
    const sessions = [...sample.swim, ...sample.badminton];
    const { detail, summary, report } = build(sessions);
    const signed = sessions.filter((s) => s.checkin_at);
    assert.equal(report.summary.attendedCount, signed.length);
    assert.equal(detail.length, signed.length + 1);
    const categoryIndex = detail[0].indexOf('場館×係數分類');
    const sportIndex = detail[0].indexOf('項目');
    assert.equal(sportIndex, detail[0].indexOf('修課係數') + 1);
    const byId = new Map(detail.slice(1).map((row) => [row[detail[0].indexOf('備註')], row]));
    assert.equal(byId.get('備註 b1')[categoryIndex], '新北高中羽球1.00');
    assert.equal(byId.get('備註 b1')[sportIndex], '羽球');
    assert.equal(byId.get('備註 b3')[categoryIndex], '三重商工羽球1.20');
    assert.equal(byId.get('備註 s1')[categoryIndex], '新北高中1.00');
    assert.equal(byId.get('備註 s1')[sportIndex], '游泳');
    assert.equal(byId.has('備註 b4'), false, '未簽到的羽球堂不進匯出');
    // 總堂數表（期望值由 fixture 手算，不是從輸出抄回來）：未簽到的 b4 不長出欄位。
    assert.deepEqual(summary[1], ['列標籤',
      '新北高中1.00', '三重商工1.00', '新北高中1.20', '三重商工1.20', '三民高中1.50',
      '新北高中羽球1.00', '三重商工羽球1.20', '總計']);
    assert.deepEqual(byCoach(summary), new Map([
      ['測試教練甲', ['測試教練甲', 1, 0, 1, 0, 1, 2, 0, 5]],
      ['測試教練乙', ['測試教練乙', 1, 1, 0, 1, 0, 0, 0, 3]],
      ['測試教練丙', ['測試教練丙', 0, 0, 0, 0, 0, 0, 1, 1]],
    ]));
    assert.deepEqual(summary.at(-1), ['總計', 2, 1, 1, 1, 1, 2, 1, 9]);
    assert.equal(summary.at(-1).at(-1), signed.length);
    // 每位教練各欄加起來等於他的總計
    for (const row of byCoach(summary).values()) {
      assert.equal(row.slice(1, -1).reduce((sum, n) => sum + n, 0), row.at(-1), row[0]);
    }
    // 欄名與樞紐分類逐字相同（樞紐才對得上欄）
    const columnNames = new Set(summary[1].slice(1, -1));
    for (const row of detail.slice(1)) assert.ok(columnNames.has(row[categoryIndex]), row[categoryIndex]);
  });

  await check('有網球：自成一欄、排在羽球後面，游泳與羽球各欄數字不變', () => {
    const base = [...sample.swim, ...sample.badminton];
    const tennis = { ...sample.badminton[0], id: 't1', sport: '網球' };
    const before = build(base).summary;
    const { detail, summary } = build([...base, tennis]);
    assert.deepEqual(summary[1], [...before[1].slice(0, -1), '新北高中網球1.00', '總計']);
    assert.deepEqual(summary.at(-1), [...before.at(-1).slice(0, -1), 1, before.at(-1).at(-1) + 1]);
    const row = detail.find((r) => r[detail[0].indexOf('備註')] === '備註 t1');
    assert.equal(row[detail[0].indexOf('項目')], '網球');
    assert.equal(row[detail[0].indexOf('場館×係數分類')], '新北高中網球1.00');
  });

  await check('樞紐表：新增欄位後列／欄／資料欄索引沒錯位，快取帶得出羽球分類', () => {
    const sessions = [...sample.swim, ...sample.badminton];
    const { report } = build(sessions);
    const archive = XLSX.CFB.read(new Uint8Array(report.bytes), { type: 'array' });
    const part = (name) => new TextDecoder().decode(XLSX.CFB.find(archive, '/' + name).content);
    const headers = report.pivotHeaders;
    assert.deepEqual(headers.slice(-4), ['修課係數', '項目', '場館×係數分類', '教練彙總鍵']);
    const pivot = part('xl/pivotTables/pivotTable1.xml');
    assert.ok(pivot.includes(`<rowFields count="1"><field x="${headers.indexOf('教練彙總鍵')}"/></rowFields>`), '列欄位索引');
    assert.ok(pivot.includes(`<colFields count="1"><field x="${headers.indexOf('場館×係數分類')}"/></colFields>`), '欄欄位索引');
    assert.ok(pivot.includes(`fld="${headers.indexOf('簽到時間')}"`), '資料欄索引');
    const cache = part('xl/pivotCache/pivotCacheDefinition1.xml');
    assert.ok(cache.includes(`<cacheFields count="${headers.length}">`));
    for (const name of ['新北高中羽球1.00', '三重商工羽球1.20', '新北高中1.00']) assert.ok(cache.includes(`<s v="${name}"/>`), name);
    assert.ok(cache.includes('<cacheField name="項目">'));
    const columns = report.summary.columns.map((c) => c.label);
    assert.deepEqual(columns.slice(-2), ['新北高中羽球1.00', '三重商工羽球1.20']);
    assert.ok(pivot.includes(`<colItems count="${columns.length + 1}">`));
  });

  await check('項目欄位不寫進 coreSchema（凍結區）；bootstrap/admin.js 以 ADD COLUMN IF NOT EXISTS 加欄與 CHECK', () => {
    assert.ok(!/\bsport\b/.test(read('server/bootstrap/coreSchema.js')), 'coreSchema.js 不該出現 sport');
    const admin = read('server/bootstrap/admin.js');
    assert.ok(/ALTER TABLE admin_enrollments ADD COLUMN IF NOT EXISTS sport TEXT NOT NULL DEFAULT/.test(admin));
    assert.ok(/admin_enrollments_sport_check/.test(admin) && /pg_constraint/.test(admin), 'CHECK 約束要先查再加（冪等）');
  });

  process.exitCode = failures ? 1 : 0;
  console.log(failures ? `enrollment_sport_test: ${failures} 項失敗` : 'enrollment_sport_test: 全部通過');
})().catch((e) => { console.error(e); process.exitCode = 1; });
