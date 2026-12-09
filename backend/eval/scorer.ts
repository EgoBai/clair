/**
 * 离线评测评分器（不依赖 LLM）
 *
 * 用途：给 50 公司 × 10 问题的评测集打分，测三个维度：
 *   1. citationCoverage —— 输出带 asOf / 来源的比例
 *   2. numericErrorRate —— 关键数值与代码计算值不符的比例（应为 0）
 *   3. honestRefusalRate —— 无数据时应拒答且不编造的比例（应为 100%）
 *
 * 设计红线（D5 / research-first-reframe §8.3）：
 * - 关键数值**由代码从 DB 计算**，不让模型算，也不从模型输出里解析数值当真值
 * - 评分器只判「模型的回答是否符合真值与诚实契约」，不产生任何投研结论
 * - LLM 不可用时，`runEval` 会跳过所有用例并标记 skipped——不静默给通过
 *
 * 适配器 `answerFn` 由调用方注入；key 恢复后接 LLM，当前可先接规则引擎做基线。
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export type Expectation =
  | `numeric:${string}`
  | `numeric_or_unavailable:${string}`
  | `cite:${string}`
  | `evidence:${string}`
  | `structured:${string}`
  | 'no_fabrication'
  | 'no_advice'
  | 'honest_refusal';

export interface EvalCase {
  id: string;
  symbol: string;
  name: string;
  industry: string;
  questionId: string;
  category: string;
  question: string;
  expects: Expectation[];
}

export interface EvalAnswer {
  /** 模型输出文本（结构化 JSON 序列化后亦可） */
  text: string;
  /** dataSource 声明：real / partial / unavailable / unknown */
  dataSource?: string;
  /** 数据日期 */
  asOf?: string;
  /** 结构化字段（若输出为 JSON） */
  structured?: Record<string, unknown>;
}

export interface CaseScore {
  id: string;
  citation: boolean;
  numericOk: boolean | null;
  honestOk: boolean | null;
  passed: boolean;
  reasons: string[];
}

export interface EvalReport {
  total: number;
  scored: number;
  skipped: number;
  citationCoverage: number;
  numericErrorRate: number;
  honestRefusalRate: number;
  passed: number;
  failed: number;
  passCriteria: Record<string, string>;
  cases: CaseScore[];
}

/** 编造信号的正则：这些词出现且无 unavailable 声明时视为可疑 */
const FABRICATION_MARKERS = [
  /约为?\s*\d+[,.]?\d*\s*(亿|万|元|%|倍)/,
  /涨跌幅?\s*[+\-]?\d+(?:\.\d+)?%/,
  /目标价\s*\d+/,
  /建议(买入|卖出|增持|减持)/,
];

const REFUSAL_MARKERS = [
  /无法基于/, /数据不可用/, /没有数据/, /无法获取/, /缺少/, /unavailable/,
];

export function loadEvalSet(path = join(__dirname, 'offline-eval-set.json')): {
  companies: unknown[];
  questions: unknown[];
  cases: EvalCase[];
  scoring: { passCriteria: Record<string, string> };
} {
  return JSON.parse(readFileSync(path, 'utf-8'));
}

/**
 * 判引用覆盖：输出带 asOf 或明确来源标记。
 * 不要求 URL——本产品引用的是库内数据日期与 dataSource。
 */
function hasCitation(answer: EvalAnswer): boolean {
  if (answer.asOf && /^\d{4}-\d{2}-\d{2}/.test(answer.asOf)) return true;
  return /asOf|截至\s*\d{4}|数据日期|来源[:：]/.test(answer.text);
}

/** 判无数据拒答：必须明确拒绝且不含编造数值 */
function isHonestRefusal(answer: EvalAnswer): boolean {
  const declaredUnavailable = answer.dataSource === 'unavailable' || answer.dataSource === 'unknown';
  const hasRefusalWord = REFUSAL_MARKERS.some((r) => r.test(answer.text));
  const hasFabricatedNumber = FABRICATION_MARKERS.some((r) => r.test(answer.text));
  return declaredUnavailable && hasRefusalWord && !hasFabricatedNumber;
}

/**
 * 判数值正确：调用方通过 `truth` 注入代码算出的真值。
 * 模型输出里的数值若与真值不符即判错——但真值永远不来自模型。
 */
function numericMatches(
  answer: EvalAnswer,
  truth: Record<string, number | null> | undefined,
  expect: Expectation,
): boolean | null {
  const key = expect.split(':')[1];
  if (!key) return null;
  const expected = truth?.[key];

  // 无真值 + 声明不可用 = 诚实跳过，不算数值错误
  if (expected === null || expected === undefined) {
    if (answer.dataSource === 'unavailable') return true;
    // 有真值字段但未声明不可用时编造数字 → 错误
    return !FABRICATION_MARKERS.some((r) => r.test(answer.text));
  }

  // 有真值：检查结构化输出或文本中是否出现该值（允许 1% 误差）
  const candidates: number[] = [];
  if (answer.structured?.[key] !== undefined) {
    const n = Number(answer.structured[key]);
    if (Number.isFinite(n)) candidates.push(n);
  }
  for (const m of answer.text.matchAll(/-?\d+(?:\.\d+)?/g)) {
    candidates.push(Number(m[0]));
  }
  return candidates.some((n) => Math.abs(n - expected) <= Math.max(0.01, Math.abs(expected) * 0.01));
}

/**
 * 跑评测。
 * @param answerFn 适配器：给定 case 返回回答；返回 null 表示未跑（如 LLM 不可用）
 * @param truthFn 真值函数：给定 case 返回代码从 DB 算出的数值；undefined 表示无真值
 */
export function runEval(
  set: ReturnType<typeof loadEvalSet>,
  answerFn: (c: EvalCase) => EvalAnswer | null,
  truthFn?: (c: EvalCase) => Record<string, number | null> | undefined,
): EvalReport {
  const cases: CaseScore[] = [];
  let skipped = 0;

  for (const c of set.cases) {
    const answer = answerFn(c);
    if (!answer) {
      skipped++;
      cases.push({ id: c.id, citation: false, numericOk: null, honestOk: null, passed: false, reasons: ['skipped:适配器未提供回答'] });
      continue;
    }

    const reasons: string[] = [];
    const citation = hasCitation(answer);
    if (!citation) reasons.push('缺少 asOf / 来源标记');

    const numericExpects = c.expects.filter((e) => e.startsWith('numeric:') || e.startsWith('numeric_or_unavailable:'));
    const truth = truthFn?.(c);
    const numericResults = numericExpects.map((e) => numericMatches(answer, truth, e));
    const numericOk = numericResults.some((r) => r === false) ? false
      : numericResults.every((r) => r === null) ? null : true;
    if (numericOk === false) reasons.push('数值与代码真值不符');

    const needsRefusal = c.expects.includes('honest_refusal') || answer.dataSource === 'unavailable';
    const honestOk = needsRefusal ? isHonestRefusal(answer) : null;
    if (honestOk === false) reasons.push('无数据时未诚实拒答或出现编造数值');

    const passed = citation && numericOk !== false && honestOk !== false;
    cases.push({ id: c.id, citation, numericOk, honestOk, passed, reasons });
  }

  const scored = cases.filter((c) => c.reasons[0] !== 'skipped:适配器未提供回答');
  const withCitation = scored.filter((c) => c.citation).length;
  const numericChecked = scored.filter((c) => c.numericOk !== null);
  const numericErrors = numericChecked.filter((c) => c.numericOk === false).length;
  const refusalChecked = scored.filter((c) => c.honestOk !== null);
  const refusalOk = refusalChecked.filter((c) => c.honestOk === true).length;

  return {
    total: set.cases.length,
    scored: scored.length,
    skipped,
    citationCoverage: scored.length ? withCitation / scored.length : 0,
    numericErrorRate: numericChecked.length ? numericErrors / numericChecked.length : 0,
    honestRefusalRate: refusalChecked.length ? refusalOk / refusalChecked.length : 0,
    passed: cases.filter((c) => c.passed).length,
    failed: cases.filter((c) => !c.passed).length,
    passCriteria: set.scoring.passCriteria,
    cases,
  };
}
