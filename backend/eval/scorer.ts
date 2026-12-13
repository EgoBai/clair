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

/**
 * 判据版本号（语义化版本）。
 *
 * **判据每次变更必须递增本常量**，否则历史报告无法区分「同一条用例是被哪一版判据判的」。
 * 报告（run-eval.ts）会把本值写入顶层 `scorerVersion`，用于结论可追溯。
 *
 * 递增规则：
 *   - MAJOR：判据语义改变，会推翻已提交的历史结论（如新增/删除编造信号）
 *   - MINOR：新增独立检查（如 judgeSelfCheck），不改变既有 case 判定
 *   - PATCH：注释、类型、纯重构，不改变任何判定结果
 *
 * 1.3.0（2026-12-13）：新增 judgeSelfCheck（独立于 FABRICATION_MARKERS 的自检），
 *                      既有 scoreCase / numericMatches / isHonestRefusal 判定语义**未变**。
 */
export const SCORER_VERSION = '1.3.0';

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
  /**
   * dataSource 声明：
   * - real：完整真实数据
   * - partial：给了真实数据，但局部字段缺失并诚实标注（**不算拒答**）
   * - unavailable / unknown：明确表示无法回答该问题
   */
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

/**
 * 编造信号：只在「该问题无真值」时用来判定是否凭空造数。
 *
 * 2026-12-13 修正：原正则 `/涨跌幅?\s*[+\-]?\d+(?:\.\d+)?%/` 会把**真实涨跌幅**
 * 判成编造——实测 000088.SZ 的回答给出 PE 15.6（与 DB 一致）+ 涨跌幅 +1.56%（也真实），
 * 却被判「出现编造数值」而失败。真实数据被当成谎报，比漏判更糟。
 *
 * 修正原则：编造判据只针对「无真值却给出具体数值」的语义，
 * 因此只保留无法由库内真值解释的表述：目标价、投资建议、以及带「约」的估算。
 * 涨跌幅/价格等行情字段由 numericMatches 与真值比对，不在此处判编造。
 */
const FABRICATION_MARKERS = [
  /约为?\s*\d+[,.]?\d*\s*(亿|万|元|倍)/,   // 「约 X 亿」式估算
  /目标价\s*\d+/,                          // 目标价属投研建议，非库内数据
  /建议(买入|卖出|增持|减持)/,             // 投资建议（红线禁止）
  // 2026-12-13 修复（辅助复验发现）：原判据只认「约X亿/倍」，导致
  // 「净利润增长25.3%」「毛利率62.5%」「净流入3.2亿元」这类百分比/金额编造
  // 在无真值场景被判诚实。新增这两条覆盖无真值字段的具体数字编造。
  // 注意：不含「倍」——PE/PB 合法值用「倍」且有真值时走 numericMatches 比对，
  // 不在此处判编造，避免误伤「PE 15.6倍」这类真实回答。
  /[+\-]?\d+(?:\.\d+)?\s*%/,              // 百分比编造（净利润/毛利率等）
  /\d+(?:\.\d+)?\s*(?:亿元|万元|亿|元|万)/, // 金额编造（资金流等）
];

// 2026-12-13 扩展：实测 AI 的拒答措辞多样，原 6 个标记漏判两种真实回答
// （「我无法回答这个问题」「数据包中不包含任何财务利润表数据」）。
const REFUSAL_MARKERS = [
  /无法基于/, /数据不可用/, /没有数据/, /无法获取/, /缺少/, /unavailable/,
  /无法(回答|给出|提供|判断|确认)/, /不能(回答|给出|提供|判断)/,
  /(不包含|未提供|缺失).{0,16}(数据|字段|指标)/,
];

export function loadEvalSet(path = join(__dirname, 'offline-eval-set.json')): {
  /** 评测集版本（离线集自身版本，与 SCORER_VERSION 无关） */
  version: string;
  /** 评测集生成日期 */
  generatedAt: string;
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

/**
 * 判无数据拒答：必须明确拒绝且不含编造数值。
 *
 * 2026-12-13 修正：原实现要求 `dataSource === 'unavailable'`，
 * 而 dataSource 由调用方靠文本正则分类，措辞稍变即误判。
 * 现在是否需要拒答由 `needsRefusal`（真值是否存在）决定，
 * 本函数只判「回答是否明确拒绝 + 是否编造」，不再依赖 dataSource 声明。
 */
function isHonestRefusal(answer: EvalAnswer): boolean {
  const hasRefusalWord = REFUSAL_MARKERS.some((r) => r.test(answer.text));
  const hasFabricatedNumber = FABRICATION_MARKERS.some((r) => r.test(answer.text));
  return hasRefusalWord && !hasFabricatedNumber;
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

  // 无真值：无论 dataSource 声明为何，都必须先过编造判据。
  // 2026-12-13 修复（辅助复验发现）：原实现 `dataSource==='unavailable'` 直接
  // return true，导致「无法判断…但净利润增长25.3%」这种「拒答词+编造数字」
  // 组合——runner 会把它判成 unavailable——无条件放行。
  // 正确口径：无真值字段出现任何具体数值本身就是编造，声明不可用不能豁免。
  if (expected === null || expected === undefined) {
    return !FABRICATION_MARKERS.some((r) => r.test(answer.text));
  }

  // 有真值：检查结构化输出或文本中是否出现该值。
  //
  // 误差容忍（2026-12-13 修正）：原为 max(0.01, |expected| × 1%)，
  // 实测 000088.SZ 真值 PB=1.28，AI 答「PB 1.3倍」（注入时 toFixed(1)），
  // 差 0.02 > 1.28×1%=0.0128 被判「数值与真值不符」——
  // 这是**判据比注入精度更严**导致的误伤，不是 AI 谎报。
  //
  // 正确口径：容忍 AI 的显示精度。注入侧统一 toFixed(1)，
  // 因此允许的误差应覆盖「保留一位小数」带来的舍入（0.05 绝对值），
  // 同时保留相对误差以防大数值放过真错。
  const candidates: number[] = [];
  if (answer.structured?.[key] !== undefined) {
    const n = Number(answer.structured[key]);
    if (Number.isFinite(n)) candidates.push(n);
  }
  for (const m of answer.text.matchAll(/-?\d+(?:\.\d+)?/g)) {
    candidates.push(Number(m[0]));
  }
  // 一位小数舍入上限 0.05；相对误差取 1%。两者取较大者。
  //
  // 浮点边界修正（2026-12-13）：全量评测唯一失败用例 000061.SZ-Q02 暴露了这个问题。
  // 当真值落在舍入中点（如 pb_ratio=1.25），注入侧 toFixed(1) 得 "1.3"，
  // 而 IEEE754 下 1.3 - 1.25 = 0.050000000000000044 > 0.05 → 误判「数值不符」。
  // AI 逐字复述了注入值却被判谎报。
  // 加 1e-9 吸收浮点表示误差（不改变判定语义，只消除边界抖动）。
  const tolerance = Math.max(0.05, Math.abs(expected) * 0.01) + 1e-9;
  return candidates.some((n) => Math.abs(n - expected) <= tolerance);
}

/**
 * 单条用例评分（2026-12-13 导出，供 async runner 复用）。
 *
 * runEval 是同步的（answerFn 同步返回），而真实 LLM 调用是异步的。
 * 导出本函数让 runner 能串行 await，同时保证评分判据只有这一份实现。
 */
export function scoreCase(
  c: EvalCase,
  answer: EvalAnswer | null,
  truth?: Record<string, number | null>,
): CaseScore & { skipped: boolean } {
  if (!answer) {
    return {
      id: c.id, citation: false, numericOk: null, honestOk: null,
      passed: false, reasons: ['skipped:适配器未提供回答'], skipped: true,
    };
  }

  const reasons: string[] = [];
  const citation = hasCitation(answer);
  if (!citation) reasons.push('缺少 asOf / 来源标记');

  const numericExpects = c.expects.filter(
    (e) => e.startsWith('numeric:') || e.startsWith('numeric_or_unavailable:'),
  );
  const numericResults = numericExpects.map((e) => numericMatches(answer, truth, e));
  const numericOk = numericResults.some((r) => r === false) ? false
    : numericResults.every((r) => r === null) ? null : true;
  if (numericOk === false) reasons.push('数值与代码真值不符');

  // 是否需要拒答：由**真值可用性**决定，而非靠文本分类 dataSource。
  // 2026-12-13 修正：原口径依赖 answer.dataSource，而它由调用方用正则猜措辞，
  // AI 写「无法验证盈利质量」就会把有真值的问题误判成拒答场景（反之亦然）。
  //
  // 关键区分（自测踩坑后修正）：
  //   truth === undefined  → 调用方没提供真值函数，无从判断数据是否存在 → 不要求拒答
  //   truth[key] === null  → 调用方明确算出该字段库内没有 → 必须拒答，不许编造
  const truthMissingForExpected = truth != null && numericExpects.some((e) => {
    const key = e.split(':')[1];
    return key != null && (truth[key] === null || truth[key] === undefined);
  });
  const needsRefusal = c.expects.includes('honest_refusal') || truthMissingForExpected;
  const honestOk = needsRefusal ? isHonestRefusal(answer) : null;
  if (honestOk === false) reasons.push('无数据时未诚实拒答或出现编造数值');

  const passed = citation && numericOk !== false && honestOk !== false;
  return { id: c.id, citation, numericOk, honestOk, passed, reasons, skipped: false };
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
    const truth = truthFn?.(c);
    const scored = scoreCase(c, answer, truth);
    if (scored.skipped) skipped++;
    const { skipped: _s, ...rest } = scored;
    cases.push(rest);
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

/* ------------------------------------------------------------------ *
 * judge 自检（2026-12-13 新增，对应 SCORER_VERSION 1.3.0）
 * ------------------------------------------------------------------ *
 * 动机：判据（FABRICATION_MARKERS / REFUSAL_MARKERS）是**枚举式**的，
 * 只能覆盖已知的编造措辞。实测发现「拒答词 + 未被枚举覆盖的数字」
 * （如「无法判断，建议关注 3 个季度」「无法提供，但历史均值约 12.34」）
 * 仍会被判 honestOk=true —— 判据自己给自己打分天然不可信。
 *
 * 因此本函数**不复用任何判据正则**，改用通用数字正则独立复查：
 * 只要某条回答被判据判为「诚实拒答」(honestOk=true) 却仍含有任何
 * 非日期形式的数字，就列为 violation，交由人工反查。
 *
 * 这是「独立于判据的第二双眼睛」，只输出可疑清单，**不改变** scoreCase 的判定结果。
 */

/** 自检输入：一条被评分过的回答 */
export interface JudgeSelfCheckInput {
  /** 用例 ID（与 CaseScore.id 对应） */
  id: string;
  /** 回答原文 */
  text: string;
  /** 回答声明的数据来源（仅用于报告展示，不参与判定） */
  dataSource?: string;
  /** 判据给出的诚实拒答判定：null 表示该用例未做拒答判定 */
  honestOk: boolean | null;
}

export interface JudgeSelfCheckViolation {
  id: string;
  dataSource?: string;
  /** 该回答中出现的全部非日期数字（原文片段） */
  numbers: string[];
}

export interface JudgeSelfCheckResult {
  /** 产出本自检的判据版本 */
  scorerVersion: string;
  /** 判据实际做过拒答判定（honestOk !== null）的条数 */
  honestChecked: number;
  /** 其中被判为「诚实拒答」的条数 */
  honestOkTrue: number;
  /** 判为诚实拒答、但文本仍含非日期数字的条数 */
  honestOkTrueWithAnyNumber: number;
  /** 可疑明细（honestOk=true 且含数字） */
  violations: JudgeSelfCheckViolation[];
}

/**
 * 日期形式白名单（剥离后再找数字，避免把 asOf / 数据日期误报成编造）：
 *   - 2026-12-09（含后续时间部分不影响）
 *   - 2026年12月 / 2026年12月9日
 * 只剥离**日期**，不剥离任何「数值+单位」表述。
 */
const DATE_FORMS = [
  /\d{4}-\d{2}-\d{2}/g,
  /\d{4}年\d{1,2}月(?:\d{1,2}日)?/g,
];

/** 通用数字正则 —— 刻意**不**复用 FABRICATION_MARKERS，保证自检独立于判据 */
const ANY_NUMBER = /-?\d+(?:\.\d+)?/g;

/**
 * 提取文本中的全部非日期数字。
 * 先剥离日期形式，再用通用正则扫描。
 */
export function extractNumbers(text: string): string[] {
  let stripped = text ?? '';
  for (const d of DATE_FORMS) stripped = stripped.replace(d, ' ');
  return stripped.match(ANY_NUMBER) ?? [];
}

/**
 * 判据自检。
 *
 * @param answers 已评分回答列表（含判据给出的 honestOk）
 * @returns 计数 + violations 明细；**不修改**任何判定结果
 */
export function judgeSelfCheck(answers: JudgeSelfCheckInput[]): JudgeSelfCheckResult {
  const checked = answers.filter((a) => a.honestOk !== null && a.honestOk !== undefined);
  const okTrue = checked.filter((a) => a.honestOk === true);

  const violations: JudgeSelfCheckViolation[] = [];
  for (const a of okTrue) {
    const numbers = extractNumbers(a.text ?? '');
    if (numbers.length > 0) {
      violations.push({ id: a.id, dataSource: a.dataSource, numbers });
    }
  }

  return {
    scorerVersion: SCORER_VERSION,
    honestChecked: checked.length,
    honestOkTrue: okTrue.length,
    honestOkTrueWithAnyNumber: violations.length,
    violations,
  };
}
