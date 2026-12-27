import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  redact, isolatedEnv, requirePrivatePg, vitestResults, browserResults, checkBrowser,
  blockers, hash, verifyEvidence, jobs, pgFiles, pgRunSummary, source, exportSource,
} from './ci-preflight-checks.mjs';

test('只接受预检自己创建的 PG15 回环实例，路由指向本机也不替代服务器证明', () => {
  const pg = { version: '15.17', listeners: '127.0.0.1', server: '127.0.0.1', client: '127.0.0.1', owned: true, database: 'postgres' };
  assert.doesNotThrow(() => requirePrivatePg(pg));
  for (const change of [{ server: '172.18.0.2' }, { client: '10.0.0.1' }, { server: null },
    { listeners: '*' }, { owned: false }, { database: 'clair' }, { version: '16.1' }]) {
    assert.throws(() => requirePrivatePg({ ...pg, ...change }));
  }
});

test('子进程不继承正式库、用户配置、代理、令牌、浏览器覆盖或 Node 注入', () => {
  const bad = 'EXAMPLE_ONLY_DO_NOT_USE';
  const keys = ['PGUSER', 'PGDATABASE', 'PGHOST', 'PGPORT', 'PGPASSWORD', 'PGSERVICE', 'PGPASSFILE',
    'DATABASE_URL', 'CLAIR_AUTH_PG_TEST_URL', 'CLAIR_FUNDAMENTAL_PG_TEST_URL', 'CLAIR_ALLOW_REMOTE_PG',
    'NODE_OPTIONS', 'NODE_PATH', 'NPM_TOKEN', 'GITHUB_TOKEN', 'HTTPS_PROXY', 'OPENAI_API_KEY',
    'PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH', 'VITE_API_BASE', 'CI_JOB_TOKEN', 'npm_config_userconfig'];
  const env = isolatedEnv('/tmp/empty-home', { PATH: '/usr/bin', HOME: '/tmp/ordinary',
    ...Object.fromEntries(keys.map(k => [k, bad])) });
  assert.ok(!JSON.stringify(env).includes(bad));
  assert.equal(env.HOME, '/tmp/empty-home');
  assert.equal(env.CI, 'true');
  assert.equal(env.npm_config_offline, 'true');
});

function pgReport() {
  return { success: true, testResults: Object.entries(pgFiles).map(([file, count]) => ({
    name: '/copy/backend/src/__tests__/' + file, status: 'passed',
    assertionResults: Array.from({ length: count }, (_, i) => ({ status: 'passed', ancestorTitles: ['test'], title: String(i), fullName: 'test ' + i })),
  })) };
}
const pgTotal = Object.values(pgFiles).reduce((sum, count) => sum + count, 0);

test('PG 必须逐文件执行 5+11，退出 0 或中间汇总 passed 不掩盖整套跳过', () => {
  assert.equal(vitestResults(pgReport(), 'pg').passed, pgTotal);
  for (const breakReport of [
    r => r.testResults.pop(),
    r => r.testResults[0].assertionResults.pop(),
    r => { r.testResults[0].assertionResults[0].fullName = 'test 1'; },
    r => r.testResults[1].assertionResults.forEach(a => { a.status = 'pending'; }),
    r => { r.testResults[1].assertionResults[1].status = 'skipped'; },
    r => { r.testResults[0].status = 'failed'; },
    r => { r.testResults[1] = r.testResults[0]; },
    r => { r.success = false; },
  ]) {
    const report = pgReport();
    breakReport(report);
    assert.throws(() => vitestResults(report, 'pg'));
  }
});

test('托管单测、PG 和 Chromium 禁止自动重试，失败首轮保留 trace', () => {
  const read = path => readFileSync(new URL('../../' + path, import.meta.url), 'utf8');
  const ci = read('.github/workflows/ci.yml');
  assert.equal(ci.match(/^\s*npx vitest run --retry=0$/gm)?.length, 2);
  assert.match(ci, /'run', \.\.\.patterns, '--retry=0'/);
  assert.match(ci, /npx playwright test --project=chromium --retries=0 --trace=retain-on-failure$/m);
  assert.match(ci, /if: failure\(\)[\s\S]*frontend\/test-results\//);
  assert.match(ci, /import \{ pgFiles, pgRunSummary \} from '\.\.\/scripts\/guard\/ci-preflight-checks.mjs'/);
  assert.match(ci, /pgRunSummary\(result, file, resolve\('\.\.'\)\)/);
  assert.deepEqual(pgFiles, { 'authSessionPersistence.pg.test.ts': 5, 'm1CloudPgAndSecurity.pg.test.ts': 11 });
  const config = read('frontend/playwright.config.ts');
  assert.match(config, /retries: 0,/);
  assert.match(config, /trace: 'retain-on-failure'/);
  const launcher = read('scripts/guard/ci-preflight.mjs');
  for (const path of ['.github/workflows/ci.yml', 'frontend/playwright.config.ts',
    'frontend/e2e/mobile-pinch-zoom.spec.ts', 'frontend/e2e/stock-app.spec.ts']) {
    assert.ok(launcher.includes("'" + path + "': '" + hash(read(path)) + "'"), path);
  }
});

test('PG 子进程与逐项报告分别判定，输出仅含固定字段、白名单原因和用例序号', t => {
  const dir = mkdtempSync(join(tmpdir(), 'clair-pg-result-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'report.json');
  const marker = 'PRIVATE_FIXTURE';
  const child = { status: 0, signal: null, stderr: Buffer.from('') };
  const run = extra => {
    const summary = pgRunSummary({ ...child, ...extra }, file, '/copy');
    assert.doesNotMatch(JSON.stringify(summary), /PRIVATE_FIXTURE|invalid\.example|::error::/);
    return summary;
  };
  const early = run({ status: 1, stderr: Buffer.from('getaddrinfo ENOTFOUND localhost\n' + marker.repeat(150)) });
  assert.equal(early.report, 'missing');
  assert.equal(early.cause, 'getaddrinfo ENOTFOUND localhost');
  assert.equal(early.ok, false);
  writeFileSync(file, marker);
  assert.equal(run().report, 'invalid-json');
  const report = pgReport();
  writeFileSync(file, JSON.stringify(report));
  assert.equal(run().ok, true);
  for (const failed of [{ status: 1 }, { status: null, signal: 'SIGTERM' },
    { status: null, error: { code: 'ENOENT', message: marker } },
    { error: { code: marker } }]) {
    const result = run(failed);
    assert.equal(result.ok, false);
    assert.equal(result.report, 'passed');
  }
  const first = report.testResults[1].assertionResults[0];
  Object.assign(first, { status: 'failed', title: marker, failureMessages: ['::error::' + marker] });
  writeFileSync(file, JSON.stringify(report));
  const failure = run({ stderr: Buffer.from('https://invalid.example/' + marker) });
  assert.equal(failure.ok, false);
  assert.equal(failure.report, 'rejected');
  assert.equal(failure.suites[1].firstNotPassed, 1);
  assert.equal(failure.suites[1].passed, 10);
});

test('PG 即使已有 11 个成功项，追加重名、空名、缺分组或标题不符也拒绝', () => {
  for (const change of [{}, { fullName: '  ' }, { ancestorTitles: undefined, fullName: 'extra' },
    { fullName: 'wrong group' }, { title: '', fullName: 'test ' }]) {
    const report = pgReport();
    const cases = report.testResults[1].assertionResults;
    cases.push({ ...cases[0], ...change });
    assert.throws(() => vitestResults(report, 'pg', '/copy'));
  }
});

function assertion(group, title, status = 'passed') {
  const ancestorTitles = ['', group];
  return { ancestorTitles, title, fullName: [...ancestorTitles, title].join(' '), status };
}

test('行情跳过只准指定文件和完整名称，每项一次，恢复执行时允许减少', () => {
  const result = pgReport();
  const group = 'P0-FABRICATE · /api/compare：charCodeAt seed 编造行情已清除';
  const allowed = assertion(group, '真实数据可得 → 返回库内真实价格，不是 charCodeAt 派生值', 'skipped');
  const required = assertion(group, '每个指标都披露来源，取不到的标 unavailable（而非静默填值）');
  const extra = { name: '/copy/backend/src/__tests__/fabricatedEndpointsRemoved.test.ts',
    status: 'passed', assertionResults: [allowed, required] };
  result.testResults.push(extra);
  const check = () => vitestResults(result, 'backend', '/copy');
  assert.deepEqual(check().skipped, [allowed.title]);
  assert.throws(() => vitestResults(result, 'frontend'));
  allowed.status = 'passed';
  assert.deepEqual(check().skipped, []);
  required.status = 'skipped';
  assert.throws(check, /未通过用例/);
  extra.assertionResults = [assertion('其他分组', allowed.title, 'pending')];
  assert.throws(check, /未通过用例/);
  allowed.status = 'pending';
  extra.assertionResults = [allowed, { ...allowed }];
  assert.throws(check, /重复/);
  extra.assertionResults = [allowed];
  assert.equal(check().skipped.length, 1);
  extra.name = '/copy/other/backend/src/__tests__/fabricatedEndpointsRemoved.test.ts';
  assert.throws(check, /未通过用例/);
  assert.throws(() => vitestResults(result, 'backend'), /未通过用例/);
  assert.throws(() => vitestResults({ success: true, testResults: [] }, 'frontend'));
});

test('Vitest 同文件重复不能顶替其他用例，允许跨文件或分组同名与新增用例', () => {
  const a = assertion('a', 'same'), b = assertion('b', 'same');
  const file = { name: '/copy/frontend/src/one.test.ts', status: 'passed', assertionResults: [a, b] };
  const report = { success: true, testResults: [file, { ...file, name: '/copy/frontend/src/two.test.ts' }] };
  const check = () => vitestResults(report, 'frontend');
  assert.equal(check().passed, 4);
  file.assertionResults = [a, b, assertion('c', 'new')];
  assert.equal(check().passed, 5);
  file.assertionResults[1] = { ...a };
  assert.throws(check, /重复/);
  file.assertionResults = [a, b];
  report.testResults.push({ ...file });
  assert.throws(check, /重复/);
});

test('evalScorer 的既有重名参数用例允许两次，第三条或挪到其他文件均拦截', () => {
  const report = pgReport();
  const a = assertion('评分器边界复核：ASCII 标点键值编造', '无真值下阻止 Q03');
  const file = { name: '/copy/backend/src/__tests__/evalScorer.test.ts', status: 'passed',
    assertionResults: [a, { ...a }] };
  report.testResults.push(file);
  const check = () => vitestResults(report, 'backend', '/copy');
  assert.equal(check().passed, pgTotal + 2);
  file.assertionResults.push({ ...a });
  assert.throws(check, /重复/);
  file.assertionResults.pop();
  file.name = '/copy/backend/src/other/evalScorer.test.ts';
  assert.throws(check, /重复/);
});

test('运行的 shell 版本、Playwright 实装及锁定版本必须一致', () => {
  const pair = { locked: '1.63.0', installed: '1.63.0', core: '1.63.0',
    expected: '153.0.8010.12', actual: '153.0.8010.12', revision: '1243' };
  assert.doesNotThrow(() => checkBrowser(pair));
  for (const change of [{ actual: '149.0.7827.55' }, { installed: '1.61.1' },
    { core: '1.61.1' }, { expected: undefined }, { actual: undefined }]) {
    assert.throws(() => checkBrowser({ ...pair, ...change }));
  }
});

function pinch(width) {
  return { file: 'mobile-pinch-zoom.spec.ts', title: '双指放大后能看见导航及弹层焦点并缩回（' + width + '）',
    project: 'chromium', expected: 'passed', status: 'passed', retry: 0,
    checks: { scale: 5, zoom: 2, focus: 11, outline: 11, visible: 11 } };
}
test('两宽均实跑缩放、缩回与可见焦点，缺宽、重试、无断言、缺全套均拒绝', () => {
  const good = [pinch(375), pinch(768)];
  assert.equal(browserResults(good, 'quick').length, 2);
  for (const bad of [good.slice(0, 1), [good[0], good[0]], ...[
    { status: 'skipped' }, { expected: 'failed' }, { project: 'mobile-chrome' }, { retry: 1 },
    { checks: { ...good[0].checks, zoom: 1 } }, { checks: { ...good[0].checks, visible: 0 } },
  ].map(change => [good[0], { ...good[1], ...change }])]) {
    assert.throws(() => browserResults(bad, 'quick'));
  }
  assert.throws(() => browserResults(good, 'full'));
});

test('Chromium 92 条中只有 91 个不同用例时拒绝，保留同标题不同分组及后续增量', () => {
  const cases = [pinch(375), pinch(768), ...Array.from({ length: 90 }, (_, i) =>
    ({ ...pinch(375), file: 'sample.spec.ts', title: String(i) }))];
  const check = () => browserResults(cases, 'full');
  assert.equal(check().length, 2);
  cases[3] = structuredClone(cases[2]);
  assert.throws(check, /重复/);
  for (const row of cases) row.titlePath = ['chromium', row.file, 'one', row.title];
  assert.throws(check, /重复/);
  cases[3].titlePath[2] = 'two';
  cases.push({ ...cases[2], title: 'new', titlePath: ['chromium', 'sample.spec.ts', 'one', 'new'] });
  assert.equal(check().length, 2);
  delete cases[3].titlePath;
  assert.throws(check, /标题/);
});

test('主机不匹配、首错、依赖缺失、工作流变化、只跑专项或换提交均不能放行', () => {
  const target = { commit: 'a'.repeat(40), tree: 'b'.repeat(40) };
  const report = { ...target, mode: 'full', platform: 'linux', arch: 'x64', node: '20.20.2',
    problems: [], jobs: Object.fromEntries(jobs.map(key => [key, 'passed'])), finished: true };
  assert.deepEqual(blockers(report, target), []);
  for (const change of [{ commit: 'c'.repeat(40) }, { tree: 'd'.repeat(40) }, { node: '25.0' },
    { mode: 'quick' }, { platform: 'darwin' }, { arch: 'arm64' }, { finished: false }, { jobs: {} },
    { problems: ['workflow drift'] }, { problems: ['npm ci failed'] },
    { jobs: { ...report.jobs, 'e2e-smoke': 'failed' } }]) {
    assert.ok(blockers({ ...report, ...change }, target).length);
  }
});

test('净副本取 Git 对象，已暂存/未暂存、未跟踪 .env 和旧 node_modules 均不进入', t => {
  const root = mkdtempSync(join(tmpdir(), 'clair-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo'), dest = join(root, 'clean');
  mkdirSync(repo);
  const env = { PATH: process.env.PATH, HOME: root, GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.invalid' };
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, stdio: 'pipe' });
  git('init', '-q');
  const file = join(repo, 'test.txt');
  writeFileSync(file, 'committed');
  git('add', 'test.txt');
  git('commit', '-qm', 'fixture');
  const original = source('HEAD', repo);
  writeFileSync(file, 'index');
  git('add', 'test.txt');
  writeFileSync(file, 'uncommitted');
  writeFileSync(join(repo, '.env'), 'SYNTHETIC');
  mkdirSync(join(repo, 'node_modules'));
  const verify = exportSource(original, repo, dest);
  assert.equal(readFileSync(join(dest, 'test.txt'), 'utf8'), 'committed');
  assert.throws(() => readFileSync(join(dest, '.env')), { code: 'ENOENT' });
  assert.equal(existsSync(join(dest, 'node_modules')), false);
  writeFileSync(join(dest, 'test.txt'), 'changed after checkout');
  assert.throws(verify, /净副本内容有变化/);
  git('commit', '--allow-empty', '-qm', 'same tree', '--only');
  const next = source('HEAD', repo);
  assert.notEqual(next.commit, original.commit);
  assert.equal(next.tree, original.tree);
  git('commit', '-qm', 'changed');
  assert.notEqual(source('HEAD', repo).commit, original.commit);
  git('add', '.env');
  git('commit', '-qm', 'fake env');
  assert.throws(() => exportSource(source('HEAD', repo), repo, join(root, 'bad')));
});

test('脱敏不能破坏含 URL 的 JSON 标签，也不泄漏临时口令', () => {
  const marker = 'EXAMPLE_ONLY_DO_NOT_USE';
  const uri = 'postgresql://user:' + marker + '@invalid.example/unused';
  const before = { items: ['sample ' + uri, uri, 'next'], note: marker, empty: null };
  const after = redact(JSON.stringify(before), marker);
  assert.ok(!after.includes(marker) && !after.includes('invalid.example'));
  assert.equal(JSON.parse(after).items[2], 'next');
});

test('verify 逐件核对报告，对缺失、被替换或跳过测试的证据拒绝放行', t => {
  const dir = mkdtempSync(join(tmpdir(), 'clair-receipt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const report = { mode: 'full', steps: [], blockedBy: [], files: {},
    pg: { version: '15.17', listeners: '127.0.0.1', server: '127.0.0.1', client: '127.0.0.1',
      owned: true, database: 'postgres' },
    browser: { locked: '1.63.0', installed: '1.63.0', core: '1.63.0',
      expected: '153.0.8010.12', actual: '153.0.8010.12', revision: '1243' } };
  function put(name, data) {
    writeFileSync(join(dir, name), JSON.stringify(data));
    report.files[name] = hash(JSON.stringify(data));
  }
  const other = Array.from({ length: 90 }, (_, i) => ({ ...pinch(375), file: 'other.spec.ts', title: String(i) }));
  put('browser.json', [pinch(375), pinch(768), ...other]);
  for (const file of ['pg.json', 'backend.json', 'frontend.json']) put(file, pgReport());
  for (const name of ['ci-root', 'ci-backend', 'ci-frontend', 'pg-start', 'pg-stop', 'vitest-pg', 'vitest-backend',
    'vitest-frontend', 'browser-version', 'playwright', 'backend-lint', 'backend-tsc', 'backend-build',
    'data-freshness', 'frontend-lint', 'frontend-tsc', 'frontend-local', 'frontend-pages', 'banner',
    'ui-guard', 'honesty', 'shadow', 'worker']) {
    put(name + '.log', 'ok');
    report.steps.push({ label: name, exit: 0, log: name + '.log' });
  }
  verifyEvidence(report, dir);
  const last = report.steps.pop();
  assert.throws(() => verifyEvidence(report, dir));
  report.steps.push(last);
  writeFileSync(join(dir, 'pg.json'), 'changed');
  assert.throws(() => verifyEvidence(report, dir), /证据不符/);
  const skipped = pgReport();
  skipped.testResults[0].assertionResults[0].status = 'skipped';
  put('pg.json', skipped);
  assert.throws(() => verifyEvidence(report, dir), /未通过/);
});
