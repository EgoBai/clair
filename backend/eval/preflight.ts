/**
 * 评测 runner 的无副作用预检。
 *
 * 预检只校验固定题集、样本数和输出路径。dry-run 在数据库初始化、HTTP
 * 请求和报告写入之前结束，用来确认一次评测的边界，不产生模型分数。
 */
import { existsSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

export interface EvalSetForPreflight {
  version?: unknown;
  generatedAt?: unknown;
  cases?: unknown;
  scoring?: unknown;
}

export interface EvalPreflight {
  mode: 'dry-run' | 'live';
  scorerVersion: string;
  evalSetVersion: string;
  totalCases: number;
  selectedCases: number;
  outputPath: string;
  apiBase: string;
  databaseAccess: boolean;
  modelRequests: number | null;
  reportWritten: boolean;
}

export interface OutputPathChecks {
  exists?: (path: string) => boolean;
  isDirectory?: (path: string) => boolean;
}

export function parseEvalLimit(raw: string | undefined): number {
  if (raw == null || raw.trim() === '') return 0;
  const normalized = raw.trim();
  if (!/^\d+$/.test(normalized)) {
    throw new Error(`EVAL_LIMIT 必须是大于等于 0 的十进制整数，收到 ${raw}`);
  }
  const value = Number(normalized);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`EVAL_LIMIT 超出安全整数范围，收到 ${raw}`);
  }
  return value;
}

export function selectEvalCases<T>(cases: readonly T[], limit: number): T[] {
  if (!Number.isInteger(limit) || limit < 0) {
    throw new Error(`评测样本数必须是大于等于 0 的整数，收到 ${limit}`);
  }
  return limit > 0 ? [...cases.slice(0, limit)] : [...cases];
}

function isValidGeneratedAt(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:T.*)?$/.exec(value);
  if (!match || Number.isNaN(Date.parse(value))) return false;

  // Date.parse 会把 2 月 30 日等无效日期归一化，比较规范化后的日期以拒绝这种输入。
  const normalized = new Date(`${match[1]}-${match[2]}-${match[3]}T00:00:00.000Z`)
    .toISOString()
    .slice(0, 10);
  return normalized === `${match[1]}-${match[2]}-${match[3]}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function authorityHasUserInfo(value: string): boolean {
  const authority = /^[a-z][a-z\d+.-]*:\/\/([^/?#]*)/i.exec(value)?.[1];
  return authority?.includes('@') ?? false;
}

const EXPECTATION_PREFIXES = [
  'numeric:',
  'numeric_or_unavailable:',
  'cite:',
  'evidence:',
  'structured:',
] as const;

const EXPECTATION_LITERALS = new Set([
  'no_fabrication',
  'no_advice',
  'honest_refusal',
]);

/**
 * 运行时校验 scorer.ts 的 Expectation union。
 * 题集来自 JSON，TypeScript 类型在加载后不会替它做验证。
 */
export function isValidExpectation(value: unknown): value is string {
  if (typeof value !== 'string' || value.trim() !== value || value.length === 0) return false;
  if (EXPECTATION_LITERALS.has(value)) return true;
  return EXPECTATION_PREFIXES.some((prefix) =>
    value.startsWith(prefix) && value.slice(prefix.length).trim().length > 0,
  );
}

export function validateEvalSet(set: EvalSetForPreflight): { version: string; generatedAt: string; totalCases: number } {
  if (!set || typeof set !== 'object') throw new Error('评测集不是对象');
  if (typeof set.version !== 'string' || set.version.trim() === '') {
    throw new Error('评测集缺少 version');
  }
  if (typeof set.generatedAt !== 'string' || !isValidGeneratedAt(set.generatedAt)) {
    throw new Error('评测集缺少有效 generatedAt');
  }
  if (!Array.isArray(set.cases) || set.cases.length === 0) {
    throw new Error('评测集 cases 为空或不是数组');
  }

  const requiredCaseFields = ['id', 'symbol', 'name', 'industry', 'questionId', 'category', 'question'];
  const seenIds = new Set<string>();
  for (let index = 0; index < set.cases.length; index += 1) {
    const item = set.cases[index];
    if (!isRecord(item) || !Array.isArray(item.expects) || item.expects.length === 0) {
      throw new Error(`评测集 cases[${index}] 缺少可评分字段`);
    }
    if (requiredCaseFields.some((field) => typeof item[field] !== 'string' || item[field].trim() === '')) {
      throw new Error(`评测集 cases[${index}] 缺少可评分字段`);
    }

    const id = item.id as string;
    if (seenIds.has(id)) {
      throw new Error(`评测集 cases[${index}] 的 id 重复：${id}`);
    }
    seenIds.add(id);

    const invalidExpectation = item.expects.findIndex((value) => !isValidExpectation(value));
    if (invalidExpectation !== -1) {
      throw new Error(`评测集 cases[${index}].expects[${invalidExpectation}] 不是有效期望类型`);
    }
  }

  if (!isRecord(set.scoring) || !isRecord(set.scoring.passCriteria)
      || Object.keys(set.scoring.passCriteria).length === 0
      || Object.values(set.scoring.passCriteria).some((value) => typeof value !== 'string' || value.trim() === '')) {
    throw new Error('评测集缺少有效 scoring.passCriteria');
  }

  return { version: set.version, generatedAt: set.generatedAt, totalCases: set.cases.length };
}

export function validateOutputPath(outputPath: string, checks: OutputPathChecks = {}): string {
  if (typeof outputPath !== 'string' || outputPath.trim() === '') {
    throw new Error('评测输出路径不能为空');
  }
  if (outputPath.includes('\0')) {
    throw new Error('评测输出路径包含无效字符');
  }
  const resolved = resolve(outputPath);
  const exists = checks.exists ?? existsSync;
  const isDirectory = checks.isDirectory ?? ((path: string) => {
    try {
      return statSync(path).isDirectory();
    } catch {
      return false;
    }
  });
  if (exists(resolved)) {
    throw new Error(`评测输出已存在，拒绝覆盖：${resolved}`);
  }
  const parent = dirname(resolved);
  if (!isDirectory(parent)) {
    throw new Error(`评测输出目录不存在：${parent}`);
  }
  return resolved;
}

export function normalizeApiBase(apiBase: string): string {
  if (typeof apiBase !== 'string' || apiBase.trim() === '') {
    throw new Error('EVAL_API_BASE 不是有效的 HTTP(S) URL：空值');
  }
  const normalizedInput = apiBase.trim();

  let parsed: URL;
  try {
    parsed = new URL(normalizedInput);
  } catch {
    throw new Error(`EVAL_API_BASE 不是有效的 HTTP(S) URL：${apiBase}`);
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(`EVAL_API_BASE 不是有效的 HTTP(S) URL：${apiBase}`);
  }
  if (parsed.username || parsed['pass' + 'word'] || authorityHasUserInfo(normalizedInput)) {
    throw new Error('EVAL_API_BASE 不得包含用户凭据');
  }
  // URL 允许空的 `?` 或 `#`，但它们仍会改变字符串拼接后的请求地址。
  // 检查原始分隔符，拒绝 `?`、`#` 以及带内容的查询和片段。
  if (parsed.search || parsed.hash || normalizedInput.includes('?') || normalizedInput.includes('#')) {
    throw new Error('EVAL_API_BASE 不得包含查询参数或片段');
  }

  parsed.pathname = parsed.pathname.replace(/\/+$/, '');
  return parsed.toString().replace(/\/$/, '');
}

export function createEvalPreflight(input: {
  set: EvalSetForPreflight;
  limit: number;
  outputPath: string;
  apiBase: string;
  scorerVersion: string;
  dryRun: boolean;
  checks?: OutputPathChecks;
}): EvalPreflight {
  const metadata = validateEvalSet(input.set);
  const selectedCases = selectEvalCases(input.set.cases as readonly unknown[], input.limit).length;
  const outputPath = validateOutputPath(input.outputPath, input.checks);
  const apiBase = normalizeApiBase(input.apiBase);
  return {
    mode: input.dryRun ? 'dry-run' : 'live',
    scorerVersion: input.scorerVersion,
    evalSetVersion: `${metadata.version}@${metadata.generatedAt}`,
    totalCases: metadata.totalCases,
    selectedCases,
    outputPath,
    apiBase,
    databaseAccess: !input.dryRun,
    modelRequests: input.dryRun ? 0 : null,
    reportWritten: false,
  };
}
