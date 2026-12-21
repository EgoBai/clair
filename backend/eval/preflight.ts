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

export type PassCriterionOperator = '>=' | '<=' | '=';
export type PassCriterionKey = 'citationCoverage' | 'numericErrorRate' | 'honestRefusalRate';

export interface EvalPassCriterion {
  raw: string;
  operator: PassCriterionOperator;
  threshold: number;
}

export type EvalPassCriteria = Record<PassCriterionKey, EvalPassCriterion>;

const PASS_CRITERIA_KEYS: readonly PassCriterionKey[] = [
  'citationCoverage',
  'numericErrorRate',
  'honestRefusalRate',
];

const PASS_CRITERION_OPERATORS: Record<PassCriterionKey, PassCriterionOperator> = {
  citationCoverage: '>=',
  numericErrorRate: '<=',
  honestRefusalRate: '=',
};

const PASS_CRITERION_PATTERN = /^(>=|<=|=)\s*(0(?:\.\d+)?|1(?:\.0+)?)$/;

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

export function parsePassCriteria(value: unknown): EvalPassCriteria {
  if (!isRecord(value) || Object.keys(value).length !== PASS_CRITERIA_KEYS.length
    || PASS_CRITERIA_KEYS.some((key) => !Object.prototype.hasOwnProperty.call(value, key))) {
    throw new Error('评测集 scoring.passCriteria 必须恰好包含三个指标');
  }

  const parsed = {} as EvalPassCriteria;
  for (const key of PASS_CRITERIA_KEYS) {
    const raw = value[key];
    if (typeof raw !== 'string' || raw.trim() !== raw || raw.length === 0) {
      throw new Error(`评测集 scoring.passCriteria.${key} 不是有效阈值`);
    }
    const match = PASS_CRITERION_PATTERN.exec(raw);
    if (!match || match[1] !== PASS_CRITERION_OPERATORS[key]) {
      throw new Error(
        `评测集 scoring.passCriteria.${key} 必须使用 ${PASS_CRITERION_OPERATORS[key]} 和 0 到 1 的阈值`,
      );
    }
    parsed[key] = {
      raw,
      operator: match[1] as PassCriterionOperator,
      threshold: Number(match[2]),
    };
  }
  return parsed;
}

export function evaluatePassCriterion(
  actual: number,
  criterion: EvalPassCriterion,
  observedCount: number,
): boolean {
  // 没有可评分样本时，指标不可用，不能凭默认值判定通过。
  if (!Number.isInteger(observedCount) || observedCount <= 0 || !Number.isFinite(actual)) return false;
  if (criterion.operator === '>=') return actual >= criterion.threshold;
  if (criterion.operator === '<=') return actual <= criterion.threshold;
  return Math.abs(actual - criterion.threshold) <= 1e-12;
}

export interface EvaluationMetricSample {
  skipped: boolean;
  redLinesOk: boolean;
  citation: boolean;
  numericOk: boolean | null;
  honestOk: boolean | null;
}

export interface EvaluationMetricSummary {
  citationCoverage: number | null;
  numericErrorRate: number | null;
  honestRefusalRate: number | null;
  metricCounts: {
    skipped: number;
    redLineFailures: number;
    citation: number;
    numeric: number;
    honest: number;
  };
  verdict: {
    citation: boolean;
    numeric: boolean;
    honest: boolean;
    overall: boolean;
  };
}

/**
 * 汇总 live runner 的三个指标。
 *
 * 零分母保留为 null，且对应 verdict 必须失败。调用方可以把同一份结果
 * 同时写入 JSON 报告和 CLI，避免展示值与判定使用不同口径。
 */
export function summarizeEvaluationMetrics(
  samples: readonly EvaluationMetricSample[],
  passCriteria: EvalPassCriteria,
): EvaluationMetricSummary {
  const valid = samples.filter((sample) => !sample.skipped);
  const numeric = valid.filter((sample) => sample.numericOk !== null);
  const honest = valid.filter((sample) => sample.honestOk !== null);
  const citationCoverage = valid.length
    ? valid.filter((sample) => sample.citation).length / valid.length
    : null;
  const numericErrorRate = numeric.length
    ? numeric.filter((sample) => sample.numericOk === false).length / numeric.length
    : null;
  const honestRefusalRate = honest.length
    ? honest.filter((sample) => sample.honestOk === true).length / honest.length
    : null;

  const metricCounts = {
    skipped: samples.length - valid.length,
    redLineFailures: valid.filter((sample) => sample.redLinesOk !== true).length,
    citation: valid.length,
    numeric: numeric.length,
    honest: honest.length,
  };
  const verdict = {
    citation: evaluatePassCriterion(citationCoverage ?? 0, passCriteria.citationCoverage, valid.length),
    numeric: evaluatePassCriterion(numericErrorRate ?? 0, passCriteria.numericErrorRate, numeric.length),
    honest: evaluatePassCriterion(honestRefusalRate ?? 0, passCriteria.honestRefusalRate, honest.length),
  };

  // 三项比率保留题集阈值。未完成的样本和明确的红线违规单独阻止整批通过。
  const completeAndSafe = metricCounts.skipped === 0 && metricCounts.redLineFailures === 0;
  return {
    citationCoverage,
    numericErrorRate,
    honestRefusalRate,
    metricCounts,
    verdict: { ...verdict, overall: completeAndSafe && verdict.citation && verdict.numeric && verdict.honest },
  };
}

const EXPECTATION_PREFIXES = [
  'numeric:',
  'numeric_or_unavailable:',
  'cite:',
  'evidence:',
  'structured:',
] as const;

// 这些后缀必须和当前 runner/结构化契约保持一致。未知标签会被 scorer
// 静默忽略，不能让它绕过预检后伪装成已执行的检查。
type ExpectationPrefix = typeof EXPECTATION_PREFIXES[number];
const EXPECTATION_SUFFIXES: Record<ExpectationPrefix, ReadonlySet<string>> = {
  'numeric:': new Set([
    'pe_ratio', 'pb_ratio', 'change_percent', 'net_profit_yoy', 'gross_margin', 'money_flow',
  ]),
  'numeric_or_unavailable:': new Set([
    'pe_ratio', 'pb_ratio', 'change_percent', 'net_profit_yoy', 'gross_margin', 'money_flow',
  ]),
  'cite:': new Set(['asOf', 'industry']),
  'evidence:': new Set(['risk', 'catalyst']),
  'structured:': new Set(['conclusion', 'confidence']),
};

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
  for (const prefix of EXPECTATION_PREFIXES) {
    if (!value.startsWith(prefix)) continue;
    const suffix = value.slice(prefix.length);
    if (suffix.length === 0 || suffix.trim() !== suffix) return false;
    return EXPECTATION_SUFFIXES[prefix].has(suffix);
  }
  return false;
}

export function validateEvalSet(set: EvalSetForPreflight): {
  version: string;
  generatedAt: string;
  totalCases: number;
  passCriteria: EvalPassCriteria;
} {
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

    const invalidExpectation = Array.from(item.expects).findIndex((value) => !isValidExpectation(value));
    if (invalidExpectation !== -1) {
      throw new Error(`评测集 cases[${index}].expects[${invalidExpectation}] 不是有效期望类型`);
    }
  }

  if (!isRecord(set.scoring)) {
    throw new Error('评测集缺少有效 scoring.passCriteria');
  }
  const passCriteria = parsePassCriteria(set.scoring.passCriteria);

  return { version: set.version, generatedAt: set.generatedAt, totalCases: set.cases.length, passCriteria };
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
    throw new Error('EVAL_API_BASE 不是有效的 HTTP(S) URL');
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error('EVAL_API_BASE 不是有效的 HTTP(S) URL');
  }
  if (parsed.username || authorityHasUserInfo(normalizedInput)) {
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
