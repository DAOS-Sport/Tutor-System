'use strict';
// scripts/github-sync.js 端到端：在暫存目錄建一個「GitHub」bare repo 與一個歷史分開的「Replit」repo，
// 用合成資料跑 init → push → 未知個資擋下 → fake → pull → 衝突還原。不碰網路、不碰正式資料。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const TOOL = path.join(__dirname, '..', 'scripts', 'github-sync.js');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'github-sync-test-'));
const GHB = path.join(tmp, 'gh.git'), SEED = path.join(tmp, 'seed'), RP = path.join(tmp, 'rp'), OTHER = path.join(tmp, 'other');
const REAL = '0933444555', FAKE = '0900111222', TESTVAL = '0912000000', UNKNOWN = '0955666777';
const fixture = 'fixture@example.invalid', replacement = 'replacement@example.invalid';
const localAddress = 'local@example.invalid', publicAddress = 'snapshot@example.invalid';
const placeholder = 'retained-placeholder@example.invalid';

const g = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: ['pipe', 'pipe', 'pipe'] }).toString().trim();
const write = (dir, f, s) => { fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true }); fs.writeFileSync(path.join(dir, f), s); };
const read = (dir, f) => fs.readFileSync(path.join(dir, f), 'utf8');
function repo(dir) { fs.mkdirSync(dir, { recursive: true }); g(dir, 'init', '-q', '-b', 'main'); g(dir, 'config', 'user.name', 't'); g(dir, 'config', 'user.email', 't@t'); g(dir, 'config', 'core.autocrlf', 'false'); }
function commit(dir, msg) { g(dir, 'add', '-A'); g(dir, 'commit', '-q', '-m', msg); }
function toolWithEnv(env, ...args) {
  const r = spawnSync(process.execPath, [TOOL, ...args], { cwd: RP, encoding: 'utf8', env: { ...process.env, ...env, GITHUB_SYNC_ROOT: RP, GITHUB_SYNC_REMOTE: 'gh' } });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}
const tool = (...args) => toolWithEnv({}, ...args);
const ghShow = (f) => g(GHB, 'show', `main:${f}`);
const ghTreeText = () => g(GHB, 'grep', '-I', '-h', '-e', '.', 'main', '--').toString();

let failures = 0;
function check(name, fn) {
  try { fn(); console.log('  ok   ' + name); } catch (e) { failures++; console.error('  FAIL ' + name + '\n       ' + e.message); }
}

check('排除規則：快照外的目錄、反斜線檔名的舊備份、前端打包檔', () => {
  const { EXCLUDE } = require(TOOL);
  for (const p of ['outputs/a.txt', 'outputs\\two-specs\\backup-before-FilterBar.jsx', 'artifacts/x', '.local/github-sync/pii-map.json', 'server/public/admin/assets/i.js', 'server/public/liff/index.html']) {
    assert.ok(EXCLUDE.test(p), p);
  }
  for (const p of ['server/index.js', 'outputs.md', 'server/public/brand/favicon-64.png', 'tests/outputs_test.js']) assert.ok(!EXCLUDE.test(p), p);
});

try {
  // GitHub：去個資快照
  g(tmp, 'init', '-q', '--bare', '-b', 'main', GHB);
  repo(SEED);
  write(SEED, 'a.js', `const phone = '${FAKE}';\n`);
  write(SEED, 'b.js', `// 測試值 ${TESTVAL}\n`);
  write(SEED, 'literal.js', `// old ${fixture}\n`);
  write(SEED, 'restored.js', `// old ${fixture} ${publicAddress}\n`);
  write(SEED, 'preserve-literal.js', `const placeholder = '${placeholder}';\n\n// existing feature\n\nconst version = 1;\n`);
  write(SEED, 'delete-literal.js', `// old ${fixture}\n`);
  write(SEED, 'delete-restored.js', `// old ${fixture} ${publicAddress}\n`);
  write(SEED, 'already-diverged.js', '// shared baseline\n');
  write(SEED, 'server/public/admin/bundle.js', 'github-build\n');
  commit(SEED, 'gh initial'); g(SEED, 'remote', 'add', 'origin', GHB); g(SEED, 'push', '-q', 'origin', 'main');
  // Replit：歷史分開、含真值
  repo(RP);
  write(RP, 'a.js', `const phone = '${REAL}';\n`);
  write(RP, 'b.js', `// 測試值 ${TESTVAL}\n`);
  write(RP, 'literal.js', `// old ${fixture}\n`);
  write(RP, 'restored.js', `// old ${fixture} ${localAddress}\n`);
  write(RP, 'preserve-literal.js', `const placeholder = '${placeholder}';\n\n// existing feature\n\nconst version = 1;\n`);
  write(RP, 'delete-literal.js', `// old ${fixture}\n`);
  write(RP, 'delete-restored.js', `// old ${fixture} ${localAddress}\n`);
  write(RP, 'already-diverged.js', '// older Replit-only edit\n');
  write(RP, 'server/public/admin/bundle.js', 'replit-build\n');
  write(RP, 'outputs/private.txt', `${REAL}\n`);
  write(RP, '.gitignore', '.local/github-sync/\n');
  commit(RP, 'replit initial'); g(RP, 'remote', 'add', 'gh', GHB);

  check('init：推出真值↔假值對照與允許的測試值', () => {
    const r = tool('init');
    assert.equal(r.code, 0, r.out);
    const map = JSON.parse(read(RP, '.local/github-sync/pii-map.json'));
    const allow = JSON.parse(read(RP, '.local/github-sync/allow.json'));
    assert.deepEqual(map, { [REAL]: FAKE, [localAddress]: publicAddress });
    assert.deepEqual(allow, [TESTVAL, fixture, placeholder]);
  });

  check('push：Replit 的改動去個資後推上 GitHub，打包檔與 outputs 不動', () => {
    write(RP, 'a.js', `const phone = '${REAL}';\nconst other = 2;\n`);
    commit(RP, 'replit edit');
    const r = tool('push');
    assert.equal(r.code, 0, r.out);
    assert.equal(ghShow('a.js'), `const phone = '${FAKE}';\nconst other = 2;`);
    assert.equal(ghShow('server/public/admin/bundle.js'), 'github-build');
    assert.throws(() => ghShow('outputs/private.txt'));
    assert.ok(!ghTreeText().includes(REAL), 'GitHub 出現真值');
  });

  check('push：出現沒看過的電話就不推，GitHub 不變', () => {
    const before = g(GHB, 'rev-parse', 'main');
    write(RP, 'c.js', `const x = '${UNKNOWN}';\n`);
    commit(RP, 'add unknown');
    const r = tool('push');
    assert.equal(r.code, 2, r.out);
    assert.match(r.out, /c\.js:1/);
    assert.ok(!r.out.includes(UNKNOWN), '輸出不可印出完整值');
    assert.equal(g(GHB, 'rev-parse', 'main'), before);
  });

  check('fake 之後再 push：以假值推上去，真值不外流', () => {
    assert.equal(tool('fake', 'c.js:1').code, 0);
    const r = tool('push');
    assert.equal(r.code, 0, r.out);
    const c = ghShow('c.js');
    assert.ok(!c.includes(UNKNOWN) && /0900\d{6}/.test(c), c);
    assert.ok(!ghTreeText().includes(UNKNOWN) && !ghTreeText().includes(REAL));
  });

  check('真值對照檔不會被 git 追蹤（Replit 發布時的自動 commit 也收不進去）', () => {
    assert.equal(g(RP, 'ls-files', '.local'), '');
    assert.equal(g(RP, 'check-ignore', '.local/github-sync/pii-map.json'), '.local/github-sync/pii-map.json');
  });

  check('GitHub 有新改動時 push 會要求先 pull', () => {
    g(tmp, 'clone', '-q', GHB, OTHER); g(OTHER, 'config', 'user.name', 'o'); g(OTHER, 'config', 'user.email', 'o@o');
    write(OTHER, 'a.js', `const phone = '${FAKE}';\nconst other = 3;\n`);
    commit(OTHER, 'cloud edit'); g(OTHER, 'push', '-q', 'origin', 'main');
    write(RP, 'd.js', 'const d = 1;\n'); commit(RP, 'replit d');
    const r = tool('push');
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /先跑 pull/);
  });

  check('pull：GitHub 的改動套回 Replit，假值換回真值，pull 的 commit 不會再被推回去', () => {
    const r = tool('pull', '--no-test');
    assert.equal(r.code, 0, r.out);
    assert.equal(read(RP, 'a.js'), `const phone = '${REAL}';\nconst other = 3;\n`);
    assert.match(g(RP, 'log', '-1', '--format=%B'), /GitHub-Sync-Pull:/);
    const s = tool('status');
    assert.match(s.out, /改過 1 個檔案/, s.out);
    assert.match(s.out, /d\.js/);
  });

  check('sync：推上 Replit 自己的改動（d.js），GitHub 上的 a.js 維持假值', () => {
    const r = tool('sync', '--no-test');
    assert.equal(r.code, 0, r.out);
    assert.equal(ghShow('d.js'), 'const d = 1;');
    assert.equal(ghShow('a.js'), `const phone = '${FAKE}';\nconst other = 3;`);
    assert.match(tool('status').out, /改過 0 個檔案/);
  });

  check('pull：新增對照造成 scrub 漂移，原始檔等於舊快照或其還原版時仍可同步', () => {
    const mapPath = '.local/github-sync/pii-map.json';
    const map = JSON.parse(read(RP, mapPath));
    write(RP, mapPath, JSON.stringify({ ...map, [fixture]: replacement }));
    g(OTHER, 'pull', '-q', '--rebase');
    write(OTHER, 'literal.js', '// new fixture\n');
    write(OTHER, 'restored.js', `// new fixture ${publicAddress}\n`);
    commit(OTHER, 'update synthetic fixtures');
    g(OTHER, 'push', '-q', 'origin', 'main');

    const before = g(RP, 'rev-parse', 'HEAD');
    assert.match(tool('status').out, /改過 0 個檔案/);
    const r = tool('pull', '--no-test');
    assert.equal(r.code, 0, r.out);
    assert.equal(read(RP, 'literal.js'), '// new fixture\n');
    assert.equal(read(RP, 'restored.js'), `// new fixture ${localAddress}\n`);
    assert.equal(g(RP, 'diff', '--name-only', before, 'HEAD'), 'literal.js\nrestored.js');
    assert.match(tool('status').out, /改過 0 個檔案/);
  });

  check('pull：保留未改的 Replit 佔位字面值，仍還原 GitHub 新增的假值', () => {
    const mapPath = '.local/github-sync/pii-map.json';
    const map = JSON.parse(read(RP, mapPath));
    write(RP, mapPath, JSON.stringify({ ...map, ['unrelated@example.invalid']: placeholder }));
    const prefix = `const placeholder = '${placeholder}';\n\n// existing feature\n\nconst version = 2;\n`;
    write(OTHER, 'preserve-literal.js', prefix + `const newContact = '${publicAddress}';\n`);
    commit(OTHER, 'change feature without changing its placeholder');
    g(OTHER, 'push', '-q', 'origin', 'main');
    const r = tool('pull', '--no-test');
    assert.equal(r.code, 0, r.out);
    assert.equal(read(RP, 'preserve-literal.js'), prefix + `const newContact = '${localAddress}';\n`);
    assert.equal(ghShow('preserve-literal.js'), prefix + `const newContact = '${publicAddress}';`);

    write(OTHER, 'preserve-literal.js', prefix.replace(placeholder, publicAddress));
    commit(OTHER, 'replace the placeholder itself upstream');
    g(OTHER, 'push', '-q', 'origin', 'main');
    const newer = tool('pull', '--no-test');
    assert.equal(newer.code, 0, newer.out);
    assert.equal(read(RP, 'preserve-literal.js'), prefix.replace(placeholder, localAddress));
  });

  check('pull：unit 在還原後的工作樹執行，隔離外部設定並保留必要環境', () => {
    write(OTHER, 'scripts/run-tests.js', `
      const { spawnSync } = require('node:child_process');
      const leaking = ['DATABASE_URL', 'PGHOST', 'RAGIC_API_KEY', 'LINE_MESSAGING_TOKENS',
        'NODE_OPTIONS', 'NODE_PATH'].some(name => name in process.env);
      const usable = process.env.PATH && (process.env.HOME || process.env.USERPROFILE) &&
        process.env.TZ === 'Asia/Taipei';
      const nodeTest = spawnSync(process.execPath, ['--test', 'test/sync-fixture.test.js'], {
        cwd: 'server', stdio: 'inherit',
      });
      console.log('── unit：' + (leaking || !usable ? '0/1' : '1/1') + ' PASS');
      if (leaking || !usable) console.log('   FAIL  tests/sync_env_test.js');
      if (nodeTest.status !== 0) console.log('   FAIL  server/test（node --test）');
      process.exitCode = leaking || !usable || nodeTest.status !== 0 ? 1 : 0;
    `);
    write(OTHER, 'tests/sync_env_test.js', '// synthesis runner reports this path on environment failure\n');
    write(OTHER, 'fixture.txt', publicAddress);
    write(OTHER, 'server/test/sync-fixture.test.js', `
      require('node:test')('reads restored file', () => {
        const text = require('node:fs').readFileSync('../fixture.txt', 'utf8');
        require('node:assert/strict').equal(text, '${localAddress}');
      });
    `);
    commit(OTHER, 'add synthesized unit runner');
    g(OTHER, 'push', '-q', 'origin', 'main');
    const r = toolWithEnv({
      DATABASE_URL: 'invalid-synthetic-url', PGHOST: 'db.example.invalid', RAGIC_API_KEY: 'fixture-key',
      LINE_MESSAGING_TOKENS: 'fixture-token', NODE_OPTIONS: '--no-warnings', NODE_PATH: tmp,
      HOME: process.env.HOME || process.env.USERPROFILE || tmp, TZ: 'Asia/Taipei',
    }, 'pull');
    assert.equal(r.code, 0, r.out);
    assert.equal(read(RP, 'fixture.txt'), localAddress);
  });

  check('pull：unit 失敗只回報紅檔名並回滾', () => {
    write(OTHER, 'server/test/sync-fixture.test.js', `
      require('node:test')('red case', () => {
        console.log('synthetic stdout marker');
        console.error('synthetic stderr marker');
        const text = require('node:fs').readFileSync('../fixture.txt', 'utf8');
        require('node:assert/strict').equal(text, 'expected-marker@example.invalid');
      });
    `);
    commit(OTHER, 'fail assertion on restored fixture');
    g(OTHER, 'push', '-q', 'origin', 'main');
    const head = g(RP, 'rev-parse', 'HEAD');
    const base = g(RP, 'rev-parse', 'refs/github-sync/github');
    const before = fs.existsSync(path.join(RP, 'server/test/sync-fixture.test.js'))
      ? read(RP, 'server/test/sync-fixture.test.js') : null;
    const r = toolWithEnv({ HOME: process.env.HOME || process.env.USERPROFILE || tmp, TZ: 'Asia/Taipei' }, 'pull');
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /新增失敗：server\/test\/sync-fixture\.test\.js（已還原/, r.out);
    assert.doesNotMatch(r.out, /stdout marker|stderr marker|expected-marker|example\.invalid|red case/);
    assert.equal(g(RP, 'rev-parse', 'HEAD'), head);
    assert.equal(g(RP, 'rev-parse', 'refs/github-sync/github'), base);
    assert.equal(g(RP, 'status', '--porcelain', '--untracked-files=no'), '');
    if (before !== null) assert.equal(read(RP, 'server/test/sync-fixture.test.js'), before);
    else assert.equal(fs.existsSync(path.join(RP, 'server/test/sync-fixture.test.js')), false);
  });

  check('pull：上游刪除時接受同一種基準相等證明', () => {
    g(OTHER, 'rm', '-q', '--', 'delete-literal.js', 'delete-restored.js');
    commit(OTHER, 'delete synthetic fixtures');
    g(OTHER, 'push', '-q', 'origin', 'main');
    const r = tool('pull', '--no-test');
    assert.equal(r.code, 0, r.out);
    for (const file of ['delete-literal.js', 'delete-restored.js']) {
      assert.equal(fs.existsSync(path.join(RP, file)), false);
    }
  });

  check('pull 遇到兩邊改同一行：自動還原，Replit 不留任何改動', () => {
    g(OTHER, 'pull', '-q', '--rebase');
    write(OTHER, 'b.js', '// cloud\n');
    g(OTHER, 'rm', '-q', '--', 'already-diverged.js');
    commit(OTHER, 'overlapping cloud edits');
    g(OTHER, 'push', '-q', 'origin', 'main');
    write(RP, 'b.js', '// replit\n'); commit(RP, 'replit b');
    const head = g(RP, 'rev-parse', 'HEAD');
    const base = g(RP, 'rev-parse', 'refs/github-sync/github');
    assert.doesNotMatch(tool('status').out, /already-diverged\.js/);
    const r = tool('pull', '--no-test');
    assert.equal(r.code, 1, r.out);
    assert.match(r.out, /衝突：[^\n]*already-diverged\.js b\.js/);
    assert.equal(g(RP, 'rev-parse', 'HEAD'), head);
    assert.equal(g(RP, 'rev-parse', 'refs/github-sync/github'), base);
    assert.equal(g(RP, 'status', '--porcelain', '--untracked-files=no'), '');
    assert.equal(read(RP, 'b.js'), '// replit\n');
    assert.equal(read(RP, 'already-diverged.js'), '// older Replit-only edit\n');
  });
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

if (failures) { console.error(`github_sync_test: ${failures} FAIL`); process.exit(1); }
console.log('PASS github-sync：init／push／未知個資擋下／pull／sync／衝突還原，GitHub 從未出現真值');
