import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, normalize, relative } from 'node:path';

export const jobs = ['quality', 'unit-tests', 'honesty-guard', 'shadow-test-guard',
  'worker-contract-guard', 'e2e-smoke', 'pg-integration'];
export const pgFiles = { 'authSessionPersistence.pg.test.ts': 5, 'm1CloudPgAndSecurity.pg.test.ts': 11 };
export const hash = data => createHash('sha256').update(data).digest('hex');

export function redact(text, temporary) {
  return text.replaceAll(temporary, '[temporary]').replace(/postgres(?:ql)?:\/\/[^\s"'\\]+/gi, '[temp-url]');
}

export function need(condition, message) {
  if (!condition) throw new Error(message);
}

// 不从工作区拷贝文件。按提交逐个核对归档内容，拒绝跳过文件、替换标记和符号链接。
function git(cwd, ...args) {
  return execFileSync('git', ['--no-replace-objects', ...args], {
    cwd, maxBuffer: 128 * 1024 * 1024, env: { PATH: process.env.PATH, GIT_OPTIONAL_LOCKS: '0' },
  });
}
export function source(ref, cwd) {
  need(/^[\w./-]+$/.test(ref) && !ref.startsWith('-'), '请指定分支或完整提交号');
  const rev = suffix => git(cwd, 'rev-parse', '--verify', '--end-of-options', ref + suffix).toString().trim();
  const commit = rev('^{commit}');
  return { commit, tree: git(cwd, 'rev-parse', commit + '^{tree}').toString().trim() };
}

export function exportSource(target, cwd, dest) {
  const entries = git(cwd, 'ls-tree', '-rz', target.tree).toString().split('\0').filter(Boolean);
  const files = new Map();
  for (const entry of entries) {
    const [, id, name] = /^100(?:644|755) blob ([a-f0-9]+)\t(.+)$/.exec(entry) ?? [];
    need(name && !name.split('/').some(p => ['..', '.git', 'node_modules', '.npmrc', '.pgpass'].includes(p) ||
      (/^\.env($|\.)/.test(p) && p !== '.env.example')), '归档含链接、依赖或私有配置，已停止');
    files.set(name, { id, executable: entry.startsWith('100755') });
  }
  mkdirSync(dest, { mode: 0o700 });
  execFileSync('tar', ['-xf', '-', '-C', dest], { input: git(cwd, 'archive', '--format=tar', target.tree) });
  const verify = () => {
    for (const [name, { id, executable }] of files) {
      const path = join(dest, name);
      const stat = lstatSync(path);
      need(stat.isFile() && Boolean(stat.mode & 0o111) === executable, '净副本文件模式不符 ' + name);
      const bytes = readFileSync(path);
      const actual = createHash(id.length === 40 ? 'sha1' : 'sha256')
        .update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
      need(actual === id, '净副本内容有变化 ' + name);
    }
  };
  verify();
  return verify;
}

// 白名单传递，绝不向测试继承数据库、API、登录、代理或自定义 Node 设置。
export function isolatedEnv(home, env) {
  return {
    PATH: [dirname(process.execPath), ...env.PATH.split(delimiter).filter(isAbsolute)].join(delimiter),
    HOME: home, TMPDIR: home, CI: 'true', NO_COLOR: '1', LANG: 'C.UTF-8',
    npm_config_logs_dir: join(home, 'npm-logs'),
    npm_config_cache: join(env.HOME, '.npm'), npm_config_offline: 'true',
    npm_config_userconfig: join(home, 'user.conf'), npm_config_globalconfig: join(home, 'global.conf'),
    npm_config_audit: 'false', npm_config_fund: 'false',
    PLAYWRIGHT_BROWSERS_PATH: env.PLAYWRIGHT_BROWSERS_PATH ||
      join(env.HOME, process.platform === 'darwin' ? 'Library/Caches' : '.cache', 'ms-playwright'),
    PLAYWRIGHT_SKIP_BROWSER_GC: '1',
  };
}
export function requirePrivatePg(pg) {
  need(/^15\./.test(pg.version) && pg.server === '127.0.0.1' && pg.client === '127.0.0.1' &&
    pg.listeners === '127.0.0.1' && pg.owned === true && pg.database === 'postgres', 'PG15 私有目录或实际回环地址未核实');
}

// 后端 Vitest 1.x 的完整名称含根套件的空标题。保留分组，防止同文件其他断言替换行情跳过项。
const inGroup = (group, ...titles) => titles.map(title => ['', group, title].join(' '));
const marketSkips = new Set([
  ...inGroup('P0-FABRICATE · /api/compare：charCodeAt seed 编造行情已清除',
    '真实数据可得 → 返回库内真实价格，不是 charCodeAt 派生值',
    '同一 seed 派生的 000001 与 600519 不再产生「整数凑整」的假指标',
    '东财财报源不可达 → 财务指标为 null，绝不是 0（0 会被读成「真实为 0」）',
    'quoteDate 是合法 ISO 日期（口径标注不能是 Date.toString 的 "Mon Oct 12"）',
    'quoteDate 与库内真实交易日一致（防 toISOString 时区回退一天）'),
  ...inGroup('P0-FABRICATE · /api/compare/radar：雷达分不再凭空生成',
    '财报源不可达 → 依赖财报的维度为 null，绝不是 0（0 分会被读成「评分最差」）'),
  ...inGroup('P0-FABRICATE · /api/sectors/analysis：charCodeAt seed 已清除',
    'avgPE 不再是 charCodeAt 派生的整数（实测旧值 avgPE=11 / avgPB=3.3）',
    'avgPE 真实时与库内直查一致（防「假接真源」）',
    '详情端点 code=真实行业名 → 成分股来自 DB 且权重是真实市值占比',
    '详情端点 avgROE 仍为 null、marketCapDistribution 为 null（无真实来源不编）',
    '未知 code → 404 且不返回任何编造板块指标'),
]);
// evalScorer 四组既有参数各渲染出两个相同名称，JSON 报告没有参数索引。
const scorerPairs = new Set([
  ...inGroup('评分器边界复核：ASCII 标点键值编造', '无真值下阻止 Q03'),
  ...inGroup('评分器 5.0.0 红线与单位旁路复核', '未知结构化字段的任意非空值都不能成为拒答旁路：{"foo":null}'),
  ...inGroup('评分器最新红线回归：视觉分隔、非法目标价、来源哨兵与方向符号',
    '方向词与显式符号冲突时拒绝 net_profit_yoy', '方向词与显式符号冲突时拒绝 money_flow'),
]);

export function vitestResults(report, suite, root) {
  need(report.success === true && report.testResults?.length, 'Vitest 失败或没有测试');
  // 旧归档没有净副本根目录。用必跑的 PG 契约确定唯一前缀，不按各文件独立截取后缀。
  const anchor = 'backend/src/__tests__/authSessionPersistence.pg.test.ts';
  const firstPg = report.testResults.find(f => f.name.endsWith('/' + anchor));
  const base = root ?? firstPg?.name.slice(0, -anchor.length);
  const counts = new Map(), skipped = [], files = new Set();
  let passed = 0;
  for (const file of report.testResults) {
    const path = base ? relative(base, file.name) : normalize(file.name);
    need(!files.has(path), '重复 Vitest 文件 ' + path);
    files.add(path);
    const name = basename(file.name);
    need(file.status === 'passed' && file.assertionResults.length, '套件未执行或异常 ' + name);
    const cases = file.assertionResults;
    const seen = new Map();
    for (const item of cases) {
      const { fullName, ancestorTitles, title } = item;
      if (Object.hasOwn(pgFiles, name)) {
        need(Array.isArray(ancestorTitles) && ancestorTitles.every(t => typeof t === 'string') &&
          typeof title === 'string' && title.trim(), name + ' 用例标题不完整');
      }
      need(typeof fullName === 'string' && fullName.trim() && (!ancestorTitles ||
        [...ancestorTitles, title].join(' ') === fullName), name + ' 用例标题不完整');
      const limit = suite === 'backend' && path === 'backend/src/__tests__/evalScorer.test.ts' &&
        scorerPairs.has(fullName) ? 2 : 1;
      const count = (seen.get(fullName) ?? 0) + 1;
      need(count <= limit, '重复 Vitest 用例 ' + path + ' ' + fullName);
      seen.set(fullName, count);
      if (item.status === 'passed') passed++;
      else if (suite === 'backend' && path === 'backend/src/__tests__/fabricatedEndpointsRemoved.test.ts' &&
        ancestorTitles && marketSkips.has(fullName) && ['skipped', 'pending'].includes(item.status)) skipped.push(title);
      else throw new Error(name + ' 存在未通过用例 ' + item.title);
    }
    if (Object.hasOwn(pgFiles, name)) {
      need(path === 'backend/src/__tests__/' + name, 'PG 套件路径不符');
      counts.set(name, cases.length);
    }
  }
  need(passed > 0 && skipped.length <= marketSkips.size, '无通过项或跳过超出已知范围');
  if (suite !== 'frontend') {
    for (const [name, minimum] of Object.entries(pgFiles)) {
      need(counts.get(name) >= minimum, name + ' 实跑不足 ' + minimum);
    }
    if (suite === 'pg') need(report.testResults.length === counts.size, 'PG 文件范围不符');
  }
  return { files: report.testResults.length, passed, skipped, pg: Object.fromEntries(counts) };
}

// 托管日志仅输出固定文件名、计数、序号及已知故障类别。错误正文、测试标题和 stderr 均可能含凭据。
export function pgRunSummary(result, file, root) {
  const signals = ['SIGABRT', 'SIGKILL', 'SIGSEGV', 'SIGTERM', 'SIGINT'];
  const codes = ['EACCES', 'EAGAIN', 'ENOBUFS', 'ENOENT', 'ENOMEM', 'ETIMEDOUT'];
  const causes = ['getaddrinfo ENOTFOUND localhost', 'getaddrinfo EAI_AGAIN localhost',
    'ECONNREFUSED', 'ECONNRESET', 'EADDRINUSE', 'Test timed out', 'Hook timed out'];
  const stderr = String(result.stderr ?? '');
  const summary = {
    ok: false, status: result.status,
    signal: result.signal ? (signals.includes(result.signal) ? result.signal : 'other') : null,
    error: result.error ? (codes.includes(result.error.code) ? result.error.code : 'other') : null,
    cause: causes.find(text => stderr.includes(text)) ?? null, report: 'unreadable', suites: [],
  };
  let data;
  try {
    data = JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') summary.report = 'missing';
    if (error instanceof SyntaxError) summary.report = 'invalid-json';
    return summary;
  }
  summary.report = 'rejected';
  for (const [name, minimum] of Object.entries(pgFiles)) {
    const path = join(root, 'backend/src/__tests__', name);
    const suite = Array.isArray(data?.testResults) && data.testResults.find(s => s?.name === path);
    const rows = Array.isArray(suite?.assertionResults) ? suite.assertionResults : [];
    const passed = rows.filter(t => t?.status === 'passed').length;
    const firstNotPassed = rows.findIndex(t => t?.status !== 'passed') + 1 || null;
    summary.suites.push({ name, minimum, passed, total: rows.length, firstNotPassed });
  }
  try {
    vitestResults(data, 'pg', root);
  } catch {
    return summary;
  }
  summary.report = 'passed';
  summary.ok = result.status === 0 && !result.signal && !result.error;
  return summary;
}

export function checkBrowser(b) {
  need(b.locked && b.locked === b.installed && b.locked === b.core && b.actual && b.revision &&
    b.actual === b.expected, 'Playwright 或 Chromium 与锁定版本不一致');
}

// 作为 Playwright reporter 保存首轮和实际经过的断言。poll 内的过渡采样不算测试重跑。
export default class BrowserReporter {
  cases = [];
  onTestEnd(test, result) {
    const titles = [];
    function visit(step) {
      if (step.category === 'expect' && !step.error && step.parent?.title !== step.title) titles.push(step.title);
      step.steps.forEach(visit);
    }
    result.steps.forEach(visit);
    const count = re => titles.filter(title => re.test(title)).length;
    const project = test.parent.project();
    this.cases.push({ file: relative(project.testDir, test.location.file), title: test.title,
      titlePath: test.titlePath(), project: project.name, expected: test.expectedStatus, status: result.status,
      retry: result.retry, error: result.error?.message?.slice(0, 1000),
      checks: { scale: count(/"toBeCloseTo"/), zoom: count(/poll toBeCloseTo/),
        focus: count(/toBeFocused/), outline: count(/toHaveCSS/), visible: count(/缩放后应能看到获焦控件/) } });
  }
  onError(error) { console.error(error.message); }
  onEnd() { writeFileSync(process.env.CLAIR_BROWSER_REPORT, JSON.stringify(this.cases, null, 2)); }
}

export function browserResults(cases, mode) {
  need(cases.length >= (mode === 'full' ? 92 : 2), 'Chromium 执行数不足');
  const seen = new Set();
  const legacy = cases.every(c => c.titlePath === undefined);
  for (const c of cases) {
    need(c.project === 'chromium' && c.retry === 0 && c.status === 'passed' && c.expected === 'passed',
      'Chromium 首跑未通过或跳过 ' + c.title);
    const titles = legacy ? [c.title] : c.titlePath;
    need(c.file && c.title && Array.isArray(titles) && titles.at(-1) === c.title, 'Chromium 文件或标题不完整');
    const id = JSON.stringify([c.project, c.file, titles]);
    need(!seen.has(id), '重复 Chromium 用例 ' + id);
    seen.add(id);
  }
  const pinch = cases.filter(c => c.file === 'mobile-pinch-zoom.spec.ts');
  for (const width of [375, 768]) {
    const matches = pinch.filter(c => c.title.includes('（' + width + '）'));
    const checks = matches[0]?.checks;
    need(matches.length === 1 && checks?.scale >= 5 && checks.zoom >= 2 && checks.focus >= 11 &&
      checks.outline >= 11 && checks.visible >= 11, width + ' 缩放、缩回或焦点断言不足');
  }
  return pinch;
}

export function verifyEvidence(report, dir) {
  for (const [file, digest] of Object.entries(report.files)) {
    need(basename(file) === file && hash(readFileSync(join(dir, file))) === digest, '证据不符 ' + file);
  }
  if (report.blockedBy.length) return;
  const load = name => {
    need(report.files[name], '缺少预检证据 ' + name);
    return JSON.parse(readFileSync(join(dir, name), 'utf8'));
  };
  requirePrivatePg(report.pg);
  checkBrowser(report.browser);
  browserResults(load('browser.json'), report.mode);
  for (const suite of ['backend', 'frontend', 'pg']) vitestResults(load(suite + '.json'), suite, report.sourceRoot);
  need(report.steps.every(s => s.exit === 0 && report.files[s.log]), '存在失败或缺失步骤');
  const recorded = new Set(report.steps.map(s => s.label));
  for (const label of ['ci-root', 'ci-backend', 'ci-frontend', 'pg-start', 'pg-stop', 'vitest-pg', 'vitest-backend',
    'vitest-frontend', 'browser-version', 'playwright', 'backend-lint', 'backend-tsc', 'backend-build',
    'data-freshness', 'frontend-lint', 'frontend-tsc', 'frontend-local', 'frontend-pages', 'banner',
    'ui-guard', 'honesty', 'shadow', 'worker']) {
    need(recorded.has(label), '缺少步骤 ' + label);
  }
}

export function blockers(report, current) {
  const reasons = [...report.problems, ...(report.blockedBy ?? [])];
  if (!report.finished) reasons.push('预检未完成');
  if (report.mode !== 'full') reasons.push('专项诊断未覆盖七项');
  if (!report.commit || report.commit !== current.commit || report.tree !== current.tree)
    reasons.push('提交或树已变动');
  if (!/^20\./.test(report.node)) reasons.push('需要 Node 20');
  if (report.platform !== 'linux' || report.arch !== 'x64') reasons.push('未验 Linux x64');
  for (const job of jobs) if (report.jobs[job] !== 'passed') reasons.push(job);
  return [...new Set(reasons)];
}
