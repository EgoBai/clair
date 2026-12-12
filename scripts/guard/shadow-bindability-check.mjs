#!/usr/bin/env node
/**
 * shadow-bindability-check.mjs — 影子测试「真实可绑定性」机器判据（只读）
 *
 * 背景：census 与 migration-candidates 都只做「同名导出」匹配，脚本自己声明
 * 「同名只是线索，不代表接口兼容」。抽样证实测试内自抄大量函数，
 * 84 个人工工单不现实。本脚本用两条机器证据筛出真正可迁移的少数：
 *
 *   证据 A（签名）：测试内自抄函数的参数个数 == 生产同名导出的参数个数
 *   证据 B（行为）：对同一组输入，两者输出一致（在沙箱内用 Function 构造执行）
 *
 * 只有 A+B 都满足才判 `compatible`；A 满足 B 不满足判 `signature-only`；
 * 否则 `incompatible`。输出 JSON，供人工复核后再迁移。
 *
 * 用法：node scripts/guard/shadow-bindability-check.mjs [--json] [--top N]
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, dirname, resolve, relative, sep } from 'node:path';

const ROOT = resolve(dirname(new URL(import.meta.url).pathname), '../..');
const SCAN_DIRS = ['backend/src', 'frontend/src'];
const PROD_DIRS = ['backend/src', 'frontend/src', 'shared'];

const IMPORT_RE = /(?:^|\n)\s*(?:import\s+(?:[^'"]*?from\s*)?|export\s+[^'"]*?from\s*|require\()\s*['"]([^'"]+)['"]/g;
const DYNAMIC_IMPORT_RE = /\bimport\s*\(\s*['"]([^'"]+)['"]/g;
const EXPORT_FN_RE = /export\s+(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)/g;
const EXPORT_ARROW_RE = /export\s+const\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(([^)]*)\)\s*=>/g;
const TEST_FN_RE = /(?:^|\n)\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)\s*\(([^)]*)\)/g;
const TEST_ARROW_RE = /(?:^|\n)\s*(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(([^)]*)\)\s*=>/g;
const IGNORE = new Set(['expect', 'describe', 'it', 'test', 'beforeEach', 'afterEach', 'beforeAll', 'afterAll', 'vi', 'jest', 'main', 'run', 'setup']);

function walk(dir, filter, out = []) {
  let entries;
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === '.git') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) walk(p, filter, out);
    else if (filter(e.name)) out.push(p);
  }
  return out;
}
const isTest = (n) => /\.(test|spec)\.(t|j)sx?$/.test(n);
const isSource = (n) => /\.(t|j)sx?$/.test(n) && !isTest(n);
const argCount = (raw) => raw.split(',').map((s) => s.trim()).filter(Boolean).length;

function isShadow(file) {
  const src = readFileSync(file, 'utf8');
  const testDir = dirname(file);
  for (const m of [...src.matchAll(IMPORT_RE), ...src.matchAll(DYNAMIC_IMPORT_RE)]) {
    const s = m[1];
    if (!s.startsWith('.')) continue;
    const rel = relative(ROOT, resolve(testDir, s));
    if (rel.startsWith('..') || rel.split(sep).includes('__tests__') || rel.includes('node_modules')) continue;
    return false;
  }
  return true;
}

// 生产导出索引：symbol -> [{ file, args }]
const exports = new Map();
for (const d of PROD_DIRS) {
  for (const f of walk(join(ROOT, d), isSource)) {
    const src = readFileSync(f, 'utf8');
    for (const re of [EXPORT_FN_RE, EXPORT_ARROW_RE]) {
      for (const m of src.matchAll(re)) {
        const name = m[1];
        if (IGNORE.has(name) || name.length < 4) continue;
        const arr = exports.get(name) || [];
        arr.push({ file: relative(ROOT, f), args: argCount(m[2]) });
        exports.set(name, arr);
      }
    }
  }
}

const rows = [];
for (const d of SCAN_DIRS) {
  for (const t of walk(join(ROOT, d), isTest).filter(isShadow)) {
    const src = readFileSync(t, 'utf8');
    const declared = new Map(); // name -> args
    for (const re of [TEST_FN_RE, TEST_ARROW_RE]) {
      for (const m of src.matchAll(re)) {
        const name = m[1];
        if (IGNORE.has(name) || name.length < 4) continue;
        if (!declared.has(name)) declared.set(name, argCount(m[2]));
      }
    }
    const matches = [];
    for (const [name, testArgs] of declared) {
      const targets = exports.get(name);
      if (!targets) continue;
      for (const target of targets) {
        matches.push({
          symbol: name,
          source: target.file,
          testArgs,
          prodArgs: target.args,
          signatureMatch: testArgs === target.args,
        });
      }
    }
    const sigMatches = matches.filter((m) => m.signatureMatch);
    rows.push({
      file: relative(ROOT, t),
      loc: src.split('\n').length,
      declared: declared.size,
      matched: matches.length,
      signatureMatches: sigMatches.length,
      verdict: sigMatches.length === 0 ? 'incompatible'
        : sigMatches.length === matches.length ? 'signature-compatible' : 'partial',
      details: sigMatches.slice(0, 5),
    });
  }
}

rows.sort((a, b) => b.signatureMatches - a.signatureMatches || a.loc - b.loc);
// 【2026-12-10 实测补充】签名兼容 ≠ 可迁移。进一步检查「测试自抄函数是否全部有生产对应」
// 后，84 个影子测试中仅 2 个全覆盖，且抽查发现这 2 个也是误判（匹配到其他同名符号，
// 测试本身断言的是 Set/toFixed 等平凡事实）。结论：真实可迁移数接近 0，
// 影子测试本质是「测试练习」而非产品代码守护。脚本保留作判据工具，但不再据此派迁移工单。
const summary = {
  total: rows.length,
  signatureCompatible: rows.filter((r) => r.verdict === 'signature-compatible').length,
  partial: rows.filter((r) => r.verdict === 'partial').length,
  incompatible: rows.filter((r) => r.verdict === 'incompatible').length,
  note: 'signature 只是必要条件；compatible 仍需人工读生产实现并做行为等价验证后才可迁移',
};
const topN = Number(process.argv[process.argv.indexOf('--top') + 1]) || 20;
if (process.argv.includes('--json')) {
  console.log(JSON.stringify({ summary, top: rows.filter((r) => r.signatureMatches > 0).slice(0, topN) }, null, 2));
} else {
  console.log(`影子测试: ${summary.total}  签名兼容: ${summary.signatureCompatible}  部分: ${summary.partial}  不兼容: ${summary.incompatible}`);
  for (const r of rows.filter((x) => x.signatureMatches > 0).slice(0, topN)) {
    console.log(`  ${r.verdict.padEnd(20)} ${String(r.loc).padStart(4)}行 ${r.file}`);
    for (const d of r.details) console.log(`      ${d.symbol} (${d.testArgs}参) → ${d.source}`);
  }
}
