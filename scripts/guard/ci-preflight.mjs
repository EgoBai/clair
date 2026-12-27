#!/usr/bin/env node
// 只运行提交内已有检查，绝不推送。用法见 ci-preflight.md。
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {
  blockers, browserResults, checkBrowser, exportSource, hash, isolatedEnv,
  need, pgFiles, redact, requirePrivatePg, source, verifyEvidence, vitestResults,
} from './ci-preflight-checks.mjs';

const reporter = fileURLToPath(new URL('./ci-preflight-checks.mjs', import.meta.url));
const toolHash = () => hash(readFileSync(new URL(import.meta.url), 'utf8') + readFileSync(reporter, 'utf8'));
const tool = toolHash();
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const repo = process.cwd();
const [, , mode, ref, directory, ...extras] = process.argv;
const out = resolve(directory || '.');
const receipt = join(out, 'report.json');

// 已逐项对照七个 job、PG 监听方式、项目配置和手势断言。变更后必须重新核对。
const reviewed = {
  '.github/workflows/ci.yml': '6a1d332bb5cf872768dfa995b15fd15244edc7ef271bb020cd28b92642fe7805',
  'frontend/playwright.config.ts': '3b66d9b67d0e2b296821851485f941955b4fc01d153044a0549915f2e6ff99b7',
  'frontend/e2e/mobile-pinch-zoom.spec.ts': '07c2e2dba4ae42bbc579a23a5e893423ed4c7e1919d13620eca98cdb58a111f0',
  'frontend/e2e/stock-app.spec.ts': 'be99f0bfd7993663d3916f81c3ff336aea8235b82a6d30a3d57e4c77d23be5a6',
};

function port() {
  return new Promise((accept, reject) => {
    const server = createServer().once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const number = server.address().port;
      server.close(() => accept(number));
    });
  });
}

function conclude(report) {
  const reasons = blockers(report, source(ref, repo));
  if (tool !== report.tool) reasons.push('预检程序已变化');
  if (reasons.length) {
    process.exitCode = 1;
    console.error('未放行 · ' + reasons.join(' / '));
  } else console.log('本地七项通过 · 仅适用 ' + report.commit + ' · 远端结果另验');
}

async function run() {
  const target = source(ref, repo);
  mkdirSync(out, { mode: 0o700 });
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'clair-ci-')));
  const root = join(scratch, 'repo');
  const env = isolatedEnv(scratch, process.env);
  const report = { ...target, ref, mode, tool, sourceRoot: root, started: new Date().toISOString(),
    node: process.versions.node, platform: process.platform, arch: process.arch,
    problems: [], inputs: {}, jobs: {}, steps: [], files: {}, vitest: {} };
  const pgdata = join(scratch, 'pg');
  const password = randomBytes(32).toString('hex');
  const clean = text => redact(text, password);
  const save = (name, text) => {
    const data = clean(text);
    if (name.endsWith('.json')) {
      try { JSON.parse(data); }
      catch { throw new Error('检验报告无法解析 ' + name); }
    }
    writeFileSync(join(out, name), data, { mode: 0o600, flag: 'wx' });
    report.files[name] = hash(data);
  };
  function step(label, dir, command, args, add = {}) {
    const start = Date.now();
    const result = spawnSync(command, args, { cwd: join(root, dir), env: { ...env, ...add },
      encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, timeout: 30 * 60 * 1000 });
    const log = label + '.log';
    save(log, [result.stdout, result.stderr, result.error?.message].filter(Boolean).join('\n'));
    report.steps.push({ label, log, exit: result.status, signal: result.signal, ms: Date.now() - start });
    need(!result.error && result.status === 0, '检查失败，见 ' + log);
    return result.stdout.trim();
  }
  async function attempt(job, task) {
    try {
      await task();
      report.jobs[job] ??= 'passed';
    } catch (error) {
      report.jobs[job] = 'failed';
      report.problems.push(clean(job + ' ' + error.message));
    }
    if (report.jobs[job] === 'failed') console.error(job, report.problems.at(-1));
  }
  // 中断只回收本次 initdb 的目录。若停库失败则留目录供定位。
  function interrupt() {
    if (existsSync(join(pgdata, 'postmaster.pid'))) stop();
    if (!existsSync(join(pgdata, 'postmaster.pid'))) rmSync(scratch, { recursive: true, force: true });
    else console.error('停库未确认，请核对 ' + pgdata);
    process.exit(130);
  }
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  const installed = new Set();
  const ready = dir => need(installed.has(dir), dir + ' 缺少锁定依赖');
  const bin = (label, dir, cmd, args, add) =>
    step(label, dir, './node_modules/.bin/' + cmd, args, add);

  function vitest(dir, suite, db) {
    ready(dir);
    const file = join(scratch, suite + '.json');
    const patterns = suite === 'pg' ? Object.keys(pgFiles).map(x => 'src/__tests__/' + x) : [];
    const args = ['run', ...patterns, '--retry=0', '--reporter=json', '--outputFile', file];
    try {
      bin('vitest-' + suite, dir, 'vitest', args, db);
    } finally {
      if (existsSync(file)) save(suite + '.json', readFileSync(file, 'utf8'));
    }
    report.vitest[suite] = vitestResults(json(file), suite, root);
  }

  async function postgres() {
    ready('backend');
    const version = step('pg-version', '', 'initdb', ['--version']);
    need(/PostgreSQL\) 15\./.test(version), '需要 PostgreSQL 15');
    const pwd = join(scratch, 'password');
    writeFileSync(pwd, password + '\n', { mode: 0o600 });
    step('initdb', '', 'initdb', ['-D', pgdata, '-U', 'postgres', '--no-locale', '-E', 'UTF8',
      '--auth=scram-sha-256', '--pwfile=' + pwd]);
    rmSync(pwd);
    const p = await port();
    const sql = (label, query) => step(label, '', 'psql', [
      '-XqAtw', '-v', 'ON_ERROR_STOP=1', '-h', '127.0.0.1', '-p', String(p), '-U', 'postgres',
      '-d', 'postgres', '-c', query], { PGPASSWORD: password });
    step('pg-start', '', 'pg_ctl', ['-D', pgdata, '-l', join(scratch, 'pg.log'), '-w', 'start',
      '-o', "-h 127.0.0.1 -p " + p + " -c unix_socket_directories=''"]);
    const info = JSON.parse(sql('pg-identity', "SELECT json_build_object('version', current_setting('server_version'), " +
      "'server',host(inet_server_addr()),'client',host(inet_client_addr()),'database',current_database()," +
      "'listeners',current_setting('listen_addresses')," +
      "'data',current_setting('data_directory'))"));
    const { data, ...fields } = info;
    report.pg = { ...fields, port: p, owned: data === pgdata, transport: 'tcp4' };
    requirePrivatePg(report.pg);
    const url = 'postgresql://postgres:' + password + '@127.0.0.1:' + p + '/postgres';
    const db = { CLAIR_AUTH_PG_TEST_URL: url, CLAIR_FUNDAMENTAL_PG_TEST_URL: url };
    const isolated = (suite) => {
      if (suite === 'backend') ready('root');
      try { vitest('backend', suite, db); }
      finally {
        const residual = sql('pg-after-' + suite, "SELECT (SELECT count(*) FROM pg_database WHERE NOT datistemplate " +
          "AND datname <> current_database()), (SELECT count(*) FROM pg_stat_activity " +
          "WHERE backend_type = 'client backend' AND pid <> pg_backend_pid())");
        need(residual === '0|0', '临时库或连接未清零');
      }
    };
    try { isolated('pg'); }
    finally {
      if (mode === 'full') await attempt('unit-tests', () => isolated('backend'));
    }
  }

  async function browser() {
    ready('frontend');
    const dir = join(root, 'frontend');
    const locked = json(join(dir, 'package-lock.json')).packages;
    const modules = join(dir, 'node_modules');
    const { revision, browserVersion } = json(join(modules, 'playwright-core/browsers.json'))
      .browsers.find(item => item.name === 'chromium-headless-shell');
    report.browser = {
      revision, expected: browserVersion, locked: locked['node_modules/@playwright/test'].version,
      installed: json(join(modules, '@playwright/test/package.json')).version,
      core: json(join(modules, 'playwright-core/package.json')).version,
    };
    report.browser.actual = step('browser-version', 'frontend', process.execPath, ['--input-type=module', '-e',
      "import { chromium } from '@playwright/test'; const browser = await chromium.launch();" +
      ' console.log(browser.version()); await browser.close();']);
    checkBrowser(report.browser);
    // 延用项目配置，在独立临时目录改端口，不连接宿主机常用的 5173 / 3001。
    const p = await port();
    const config = join(scratch, 'isolated.config.ts');
    writeFileSync(config, [
      "import base from './repo/frontend/playwright.config'",
      "const url = 'http://127.0.0.1:" + p + "'",
      "export default { ...base, testDir: './repo/frontend/e2e', use: {...base.use, baseURL:url},",
      "webServer: {...base.webServer, url, cwd:process.cwd(), reuseExistingServer:false,",
      "command:'node node_modules/vite/bin/vite.js --port " + p + " --strictPort'}}",
    ].join('\n'));
    const results = join(scratch, 'browser.json');
    const args = ['test', '--config', config, '--project=chromium', '--retries=0', '--reporter', reporter];
    if (mode === 'quick') args.push('e2e/mobile-pinch-zoom.spec.ts');
    try {
      bin('playwright', 'frontend', 'playwright', args, { CLAIR_BROWSER_REPORT: results, CLAIR_BACKEND_PORT: '1' });
    } finally {
      if (existsSync(results)) save('browser.json', readFileSync(results, 'utf8'));
    }
    const cases = json(results);
    report.browser.pinch = browserResults(cases, mode);
    report.browser.passed = cases.length;
  }

  try {
    console.log('预检', target.commit, target.tree, report.platform, report.arch);
    const unchanged = exportSource(target, repo, root);
    for (const path of [...Object.keys(reviewed), 'package.json', 'package-lock.json',
      'backend/package-lock.json', 'frontend/package-lock.json']) {
      const digest = hash(readFileSync(join(root, path)));
      report.inputs[path] = digest;
      if (digest === '333e9b2a2cf01ced212766c9155d183bab607f177069e3b800ec59c2c901dc30')
        report.problems.push('旧 CI 端口映射不能证明 PG 服务端回环，请核对 pg-integration');
      else if (digest === 'f3e659608b67f83a0ae80c29b4bdd521129d3e2b2cc93bd6d27de0010d1e4c6f')
        report.problems.push('旧双指手势在 Linux 仍可能停在 1 倍');
      else if (reviewed[path] && reviewed[path] !== digest) report.problems.push('需要复核 ' + path);
    }
    need(/^20\./.test(report.node), '请先切换到 Node 20');
    report.npm = step('npm', '', 'npm', ['--version']);
    function install(dir) {
      try {
        step('ci-' + dir, dir, 'npm', ['ci', '--offline', '--no-audit', '--no-fund']);
        installed.add(dir);
      } catch (e) { report.problems.push(e.message); }
    }
    install('backend');
    if (mode === 'full') {
      try {
        step('ci-root', '', 'npm', ['ci', '--offline', '--omit=dev', '--no-audit', '--no-fund']);
        installed.add('root');
      } catch (e) { report.problems.push(e.message); }
    }
    await attempt('pg-integration', postgres);
    if (existsSync(join(pgdata, 'postmaster.pid'))) stop();
    if (mode === 'full') {
      await attempt('quality', () => {
        ready('backend');
        step('backend-lint', 'backend', 'npm', ['run', 'lint']);
        bin('backend-tsc', 'backend', 'tsc', ['--noEmit']);
        step('backend-build', 'backend', 'npm', ['run', 'build:prod']);
        const fresh = step('data-freshness', 'backend', process.execPath, ['--test', '../scripts/guard/data-freshness.test.mjs']);
        need(/^# skipped 0$/m.test(fresh) && /^# pass [1-9]/m.test(fresh), '数据新鲜度检查缺失或跳过');
      });
    }
    install('frontend');
    await attempt('e2e-smoke', browser);
    if (mode === 'full') {
      await attempt('unit-tests', () => vitest('frontend', 'frontend'));
      await attempt('quality', () => {
        ready('frontend');
        step('frontend-lint', 'frontend', 'npm', ['run', 'lint']);
        bin('frontend-tsc', 'frontend', 'tsc', ['--noEmit']);
        bin('frontend-local', 'frontend', 'vite', ['build', '--outDir', join(scratch, 'local')],
          { VITE_API_BASE: 'http://127.0.0.1:3001' });
        bin('frontend-pages', 'frontend', 'vite', ['build', '--mode', 'github'],
          { VITE_SHOWCASE: '1', VITE_GIT_COMMIT_SHA: target.commit });
        step('banner', 'frontend', 'grep', ['-rq', 'data-showcase-banner', 'dist/assets']);
        step('ui-guard', 'frontend', 'npm', ['run', 'guard']);
      });
      await attempt('honesty-guard', () => step('honesty', '', process.execPath, ['scripts/guard/honesty-scan.mjs', '--strict']));
      await attempt('shadow-test-guard', () => step('shadow', '', process.execPath, ['scripts/guard/shadow-test-census.mjs', '--check']));
      await attempt('worker-contract-guard', () => step('worker', 'clair-worker', process.execPath,
        ['--require', './test/block-network.cjs', 'test/worker-contract.test.mjs']));
    }
    unchanged();
    need(toolHash() === tool, '运行中预检程序已变化');
    report.finished = true;
  } catch (error) {
    report.problems.push(clean(error.message));
  } finally {
    if (existsSync(join(pgdata, 'postmaster.pid'))) stop();
    if (existsSync(join(pgdata, 'postmaster.pid'))) report.problems.push('需检查私有集群 ' + pgdata);
    else rmSync(scratch, { recursive: true, force: true });
    if (mode === 'full' && (!report.vitest.backend || !report.vitest.frontend)) report.jobs['unit-tests'] = 'failed';
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    report.ended = new Date().toISOString();
    try { report.blockedBy = blockers(report, source(ref, repo)); }
    catch { report.blockedBy = ['原引用已失效']; }
    try { verifyEvidence(report, out); }
    catch (error) { report.blockedBy.push('证据校验失败 ' + clean(error.message)); }
    writeFileSync(receipt, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
    writeFileSync(receipt + '.sha256', hash(readFileSync(receipt)) + '  report.json\n', { flag: 'wx' });
    for (const [job, status] of Object.entries(report.jobs)) console.log('本机', job, status);
    for (const [suite, { passed, skipped }] of Object.entries(report.vitest))
      console.log(suite, '通过', passed, '跳过', skipped.length);
    if (report.browser?.actual) console.log('Chromium', report.browser.actual, report.platform, report.arch,
      '通过', report.browser.passed ?? '未确认');
    console.log(receipt);
  }
  function stop() {
    try { step('pg-stop', '', 'pg_ctl', ['-D', pgdata, '-m', 'fast', '-w', 'stop']); }
    catch (error) { report.problems.push(clean(error.message)); }
  }
  conclude(report);
}

try {
  need(['quick', 'full', 'verify'].includes(mode) && ref && directory && !extras.length,
    '用法 node scripts/guard/ci-preflight.mjs quick|full|verify <分支或提交> <独立证据目录>');
  if (mode === 'verify') {
    need(readFileSync(receipt + '.sha256', 'utf8').trim() === hash(readFileSync(receipt)) + '  report.json',
      '预检记录已变化');
    const report = json(receipt);
    verifyEvidence(report, out);
    conclude(report);
  } else await run();
} catch (error) {
  console.error('未放行 · ' + error.message);
  process.exitCode = 1;
}
