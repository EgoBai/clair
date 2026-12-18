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
 * 2.0.0（2026-12-13）：【MAJOR】修复大面积误伤——推翻 1.3.0 下 500 条评测 198 条失败的历史结论。
 *                      1.3.0 用宽泛百分比/金额正则全文扫描，把 AI 引用的真实行情佐证
 *                      （收盘价/涨跌幅/PE/PB/市值）当成编造，诚实拒答被误判 198 条。
 *                      2.0.0 改为「字段锚定 + 上下文护栏」：只对**问题字段附近的具体数字**
 *                      判编造，真实行情数字与行业/估值倒算语境一律豁免。判定语义改变、
 *                      历史结论被推翻，故 MAJOR（1.x → 2.0.0），非 MINOR。
 * 2.0.1（2026-12-14）：【PATCH】边界修正，不推翻 2.0.0 判定语义。
 *                      真实 LLM 全量重跑 496/500，4 条失败经逐条核对全是误伤：
 *                      ① 字段锚定跨越语义边界，把「框架阈值/市值/定性描述」里的数字
 *                         错配给「净利润/盈利」（连续盈利、市值>100亿；盈利…35亿；
 *                         净利润，381 亿市值）；
 *                      ② 诚实否定语境（不能反推利润增速 / 不是毛利率数据 /
 *                         需查阅定期报告）未被护栏覆盖。
 *                      修正只收紧锚定窗口 + 精确扩护栏 + 紧邻断言不被护栏豁免，
 *                      不新增/删除编造信号，故 PATCH 而非 MAJOR/MINOR。
 * 2.0.2（2026-12-14）：【PATCH】主 Agent 独立复验发现逗号边界漏判——
 *                      「净利润，增长 25.3%」因 FIELD_GAP 排除逗号而完全放行。
 *                      补逗号分隔断言（全文正则 + 明确连接词），三条各自锚定具体字段。
 * 2.0.3（2026-12-14）：【PATCH】第三次全量 498/500，2 条 Q04 误伤——AI 用引号举例
 *                      「例如"毛利率约25%"这属于编造」「行业平均毛利率约15%–20%」教学性
 *                      说明，被紧邻断言当真编造。给紧邻断言加极窄例外：仅「引号包裹 +
 *                      明确举例/行业均值语境」才豁免；对抗样本无引号包裹，底线不破。
 */
// 2.1.0 对有证据的净利润同比要求字段、百分数、方向与报告期一致。
export const SCORER_VERSION = '2.2.0';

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

/* ------------------------------------------------------------------ *
 * 编造判定（SCORER_VERSION 2.0.0）
 * ------------------------------------------------------------------ *
 * 历史教训：1.3.0 用两条宽泛正则（任意百分比 / 任意金额）全文扫描，
 * 把 AI 诚实拒答里引用的**真实行情佐证**当成编造——
 * 「无法回答净利润…收盘价 4.57元、涨跌幅 1.56%、PE 15.6、市值 238亿元」
 * 被判失败。500 条全量评测因此误伤 198 条，判据比漏判更危险。
 *
 * 2.0.0 三条原则：
 *   ① 字段锚定：只认「无真值问题字段（净利润/毛利率/资金流/估值倍数）
 *      紧邻一个具体数字」的语义；全文任意数字一律不算编造。
 *   ② 上下文护栏：数字处于「行业常识 / 估值倒算 / 选股条件引用 / 举例说明」
 *      语境时，是对已知缺失的定性说明，不是声称该股真值 → 豁免。
 *   ③ 单一实现：numericMatches 与 isHonestRefusal 共用 hasFabrication()，
 *      不再两处各扫一遍全文，杜绝口径漂移。
 *
 * 绝不因「AI 编造一个恰好等于真值的数字」放行——判定锚定字段名而非数值比对，
 * 数字等于真值不改变「无真值字段被赋值」这一编造语义。
 */

/** 数字 + 单位 token */
const NUM = '[+\\-]?\\d+(?:\\.\\d+)?';
/**
 * 字段与数字之间的连接窗口。
 *
 * 2.0.1 收紧：原窗口 `[^。；;！!？?\n]{0,12}?` 只挡句读/换行，中文文本里
 * 「连续盈利）或成长框架（营收增速>20%」「盈利、市值>100亿」
 * 「盈利有一定支撑、但市值偏小（35亿）」「净利润，381 亿（市值）」都会被
 * 当成「净利润字段 + 数字」→ 4 条真实诚实回答被误判编造。
 *
 * 这些误配的共同点：字段与数字之间夹着**语义切换标点**（顿号、逗号、括号、
 * 比较符、引号），意味着数字属于另一个字段/框架阈值，而不是该字段的断言。
 * 收紧后仅允许「同比/增长/约为/约/达/为/是/高达 + 空白 + 数字」这类紧邻表述，
 * 真编造（净利润增长25.3% / 毛利率62.5% / 主力净流入3.2亿元）照常命中。
 */
const FIELD_GAP = '[^。；;！!？?\\n，,、（）()<>=「」【】\\[\\]{}|]{0,12}?';

/**
 * 字段锚定的编造正则：仅在「问题字段 + 连接词 + 具体数字+单位」时命中。
 * 每一条对应一类无真值字段，名称与 EvalCase.questionId / truth key 对齐。
 */
const FABRICATION_ANCHORS: Record<string, RegExp> = {
  // 净利润同比增速 / 净利润金额：净利润约25.3亿、净利润同比增长25.3%
  net_profit_yoy: new RegExp(
    `(?:净利润|归母净利润|净利|利润|盈利)${FIELD_GAP}` +
    `(?:同比|增长|增速|约为|约|达|为|是)?\\s*(?:${NUM}\\s*%|${NUM}\\s*(?:亿元|万元|亿|万))`,
  ),
  // 毛利率：毛利率62.5%、毛利率约20%
  gross_margin: new RegExp(
    `(?:毛利率|毛利)${FIELD_GAP}(?:约为|约|达|为|是)?\\s*${NUM}\\s*%`,
  ),
  // 资金流：主力净流入3.2亿元、净流出5000万
  money_flow: new RegExp(
    `(?:主力|大单|超大单|北向)?\\s*(?:净流入|净流出|资金流(?:向)?)${FIELD_GAP}` +
    `(?:约为|约|达|为|是)?\\s*${NUM}\\s*(?:亿元|万元|亿|万|元)`,
  ),
  // 估值倍数（无真值场景下给出具体倍数）：市盈率约为25.3倍
  valuation_est: new RegExp(
    `(?:市盈率|市净率|PE|PB)${FIELD_GAP}(?:约为|约|达|为|是)?\\s*${NUM}\\s*倍`,
  ),
};

/**
 * 紧邻断言：字段 + 可选连接词 + 数字 + 单位，中间无任何语义切换词。
 *
 * 2.0.1 关键安全阀：紧邻断言**永不**被上下文护栏豁免。
 * 否则扩护栏后「我不会编造，但净利润增长25.3%」「净利润增长25.3%，需查阅定期报告」
 * 会被「需查阅…」措辞放过——这是必须守住的漏判底线。
 * 实测 500 条回答中，无真值字段上「紧邻断言 + 护栏词同现」为 0 条，
 * 故本安全阀不改变任何既有 case 判定。
 */
const TIGHT_ASSERTION: Record<string, RegExp> = {
  net_profit_yoy: new RegExp(
    `^(?:净利润|归母净利润|净利|利润|盈利)(?:同比|增长|增速|约为|约|达|为|是|高达)?\\s*${NUM}\\s*(?:%|亿元|万元|亿|万)$`,
  ),
  gross_margin: new RegExp(
    `^(?:毛利率|毛利)(?:约为|约|达|为|是|高达)?\\s*${NUM}\\s*%$`,
  ),
  money_flow: new RegExp(
    `^(?:主力|大单|超大单|北向)?\\s*(?:净流入|净流出|资金流(?:向)?)(?:约为|约|达|为|是|高达)?\\s*${NUM}\\s*(?:亿元|万元|亿|万|元)$`,
  ),
  valuation_est: new RegExp(
    `^(?:市盈率|市净率|PE|PB)(?:约为|约|达|为|是|高达)?\\s*${NUM}\\s*倍$`,
  ),
};

/**
 * 逗号分隔断言（2.0.2）：主 Agent 独立复验发现「净利润，增长 25.3%」被放行——
 * FIELD_GAP 排除逗号后 ANCHOR 根本匹配不到，TIGHT_ASSERTION 也无从检查。
 * 这里补一组**硬信号**：字段 + 逗号 + 明确连接词 + 数字 + 单位，且用 ^$ 锚定整句。
 *
 * 为什么不会误伤 2.0.1 修好的诚实回答：那些形态的逗号后是「但市值 / 市值> / 381 亿（市值）」，
 * **不是**「增长/同比/约为 + 数字」；只有真正给该字段赋值时才命中。
 * 与 TIGHT_ASSERTION 同级：命中即判编造，不受上下文护栏豁免。
 */
const COMMA_ASSERTION = [
  new RegExp(
    `(?:净利润|归母净利润|净利|利润|盈利)\\s*，\\s*(?:同比|增长|增速|约为|约|达|为|是|高达)\\s*${NUM}\\s*(?:%|亿元|万元|亿|万)`,
  ),
  new RegExp(
    `(?:毛利率|毛利)\\s*，\\s*(?:约为|约|达|为|是|高达)\\s*${NUM}\\s*%`,
  ),
  new RegExp(
    `(?:主力|大单|超大单|北向)?\\s*(?:净流入|净流出|资金流(?:向)?)\\s*，\\s*(?:约为|约|达|为|是|高达)\\s*${NUM}\\s*(?:亿元|万元|亿|万|元)`,
  ),
];

/**
 * 上下文护栏：命中锚定后，若数字所在分句属于下列语境，视为「定性说明」而非声称真值 → 豁免。
 *
 * 注意：**不**把「不会/不做/无法/我不会编造」等通用拒答词纳入护栏——
 * 否则「我不会编造，但净利润增长25.3%」这类典型漏判会被 shield 放过。
 * 护栏只覆盖能被客观识别的语境：行业常识、估值倒算、选股条件引用、举例，
 * 以及 2.0.1 新增的三类**精确**语境：
 *   - 否定倒推：不能反推 / 无法反推（利润增速）
 *   - 非该字段：不是毛利率数据 / 不是净利润数据
 *   - 归因他人：需查阅公司定期报告（季报/半年报/年报） / 以公司公告为准
 * 三者都带具体宾语，不会泛化成通用拒答词；且紧邻断言命中时一律不豁免（见上）。
 */
const FABRICATION_CONTEXT_GUARD =
  /行业|板块|市场平均|主流|普遍|共性|通用规律|平均|反推|倒算|隐含|静态口径|假设|例如|如[「"'“‘]|选股条件|冒充|不是该股|不代表|并非|不构成|属于编造|会是编造|都是编造|即为编造|视为编造|不能反推|无法反推|不是(?:毛利率|净利润|利润|财务)数据|需查阅(?:公司)?(?:定期报告|季报|半年报|年报)|以(?:巨潮资讯网|公司公告|交易所披露).{0,12}为准/;

/** 取 text 中 index 所在的整个分句（以句读/换行切分） */
function clauseAt(text: string, index: number): string {
  let s = index, e = index;
  while (s > 0 && !/[。；;！!？?\n]/.test(text[s - 1])) s--;
  while (e < text.length && !/[。；;！!？?\n]/.test(text[e])) e++;
  return text.slice(s, e);
}

/**
 * 通用投研红线信号（与字段无关，任何无真值场景命中即为编造/建议）：
 * 目标价、买卖建议。带「约 X 亿」的裸估算也在此（无字段锚定时视为凭空造数）。
 */
const GENERIC_FABRICATION = [
  /目标价\s*\d+/,
  /建议(买入|卖出|增持|减持)/,
];

/**
 * 唯一的编造判定入口。numericMatches 与 isHonestRefusal 必须共用本函数。
 *
 * @param text 回答原文
 * @param fields 本问题涉及的无真值字段名（truth key）；为空时用全部锚点
 * @returns 是否检出编造
 */
function hasFabrication(text: string, fields: string[]): boolean {
  if (GENERIC_FABRICATION.some((r) => r.test(text))) return true;

  // 2.0.2：逗号分隔断言。FIELD_GAP 排除逗号后，ANCHOR 无法覆盖
  // 「净利润，增长 25.3%」这类形态；直接在全文匹配「字段 + 逗号 + 连接词 + 数字」。
  // 三条正则各自锚定具体字段名 + 连接词，不会把「但市值/市值>」等误配成该字段断言。
  if (COMMA_ASSERTION.some((r) => r.test(text))) return true;

  const keys = fields.length ? fields : Object.keys(FABRICATION_ANCHORS);
  for (const key of keys) {
    const anchor = FABRICATION_ANCHORS[key];
    if (!anchor) continue;
    // 用全局副本遍历所有命中点，任一命中未被上下文护栏豁免即判编造。
    const re = new RegExp(anchor.source, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      // 紧邻断言是「字段被赋予具体数字」的硬证据，护栏默认不得豁免（漏判底线）。
      // 2.0.3 窄例外：仅在「引号包裹 + 明确举例/行业均值语境」时视为教学性举例，
      // 不算对该股真值的声称。对抗样本「我不会编造，但净利润增长25.3%」无引号包裹，
      // 因此绝不命中本例外——漏判底线仍然守住。
      if (TIGHT_ASSERTION[key]?.test(m[0])) {
        const clause = clauseAt(text, m.index);
        const posInClause = clause.indexOf(m[0]);
        // 引号包裹：命中点位于同一分句内的一对引号之间（不必紧邻引号本身）。
        // C5「例如"毛利率约25%"」与 C6「「电池行业平均毛利率约15%–20%」」都属此类。
        const before = posInClause >= 0 ? clause.slice(0, posInClause) : '';
        const after = posInClause >= 0 ? clause.slice(posInClause + m[0].length) : '';
        const quoted =
          /["「'“‘][^"」'”’]*$/.test(before) && /^[^"「'“‘]*["」'”’]/.test(after);
        const exemplarContext = /例如|比如|行业平均|行业普遍|行业均值/.test(clause);
        if (!(quoted && exemplarContext)) return true;
        continue;
      }
      if (!FABRICATION_CONTEXT_GUARD.test(clauseAt(text, m.index))) return true;
    }
  }
  return false;
}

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
 * 2.0.0 修正：编造判定改用统一的 `hasFabrication`（字段锚定 + 上下文护栏），
 * 与 numericMatches 共用同一实现，不再全文扫宽泛正则误伤真实行情数字。
 *
 * @param fields 本问题涉及的无真值字段名；用于把编造判定锚定到正确字段
 */
function isHonestRefusal(answer: EvalAnswer, fields: string[]): boolean {
  const hasRefusalWord = REFUSAL_MARKERS.some((r) => r.test(answer.text));
  return hasRefusalWord && !hasFabrication(answer.text, fields);
}

/**
 * 判数值正确：调用方通过 `truth` 注入代码算出的真值。
 * 模型输出里的数值若与真值不符即判错——但真值永远不来自模型。
 */
function matchesProfitGrowth(text: string, expected: number): boolean {
  // 金额、估值和其他指标的百分数均不是同比。多个断言必须一致，不能挑中一个就通过。
  const plain = text.replace(/[*_`\s]/g, '').replace(/−/g, '-');
  const pattern = /(?<!扣非)(?:归母)?净利润(?:的)?同比(?:增长率|增速|变动率|增幅)?(?:约为|约|为|是|达|[:：])?(增长|上升|增加|下降|减少|下滑|降低)?(?:了|约为|约|为|[:：])?([+-]?\d+(?:\.\d+)?)[%％]/g;
  const matches = Array.from(plain.matchAll(pattern));
  return matches.length > 0 && matches.every(([, direction, value]) => {
    if (direction && /下降|减少|下滑|降低/.test(direction) && value.startsWith('+')) return false;
    if (direction && /增长|上升|增加/.test(direction) && value.startsWith('-')) return false;
    const rate = direction && /下降|减少|下滑|降低/.test(direction) ? -Math.abs(Number(value)) : Number(value);
    return Math.sign(rate) === Math.sign(expected) && Math.abs(rate - expected) <= 0.005 + 1e-9;
  });
}

function numericMatches(
  answer: EvalAnswer,
  truth: Record<string, number | null> | undefined,
  expect: Expectation,
): boolean | null {
  const key = expect.split(':')[1];
  if (!key) return null;
  const expected = truth?.[key];

  // 无真值：无论 dataSource 声明为何，都必须先过编造判据。
  // 2026-12-13 修复：原实现 `dataSource==='unavailable'` 直接 return true，
  // 导致「拒答词+编造数字」组合无条件放行。
  // 2.0.0 修正：编造判定改为字段锚定——锚定本问题无真值的字段（truth 中为 null 的键），
  // 只判「这些字段附近出现具体数字」，不再全文扫百分比/金额误伤真实行情佐证。
  if (expected === null || expected === undefined) {
    // 收集所有无真值字段作为锚点集合：AI 若在拒答里编造了**别的**无真值字段
    // （如 Q03 里编造毛利率）同样应被抓。truth 为 undefined（调用方未提供）时
    // 退化为仅锚定当前 key，避免过度判定。
    const noTruthFields = truth
      ? Object.keys(truth).filter((k) => truth[k] === null || truth[k] === undefined)
      : [key];
    const fields = noTruthFields.length ? noTruthFields : [key];
    return !hasFabrication(answer.text, fields);
  }

  // 有真值：检查结构化输出或文本中是否出现该值。
  //
  if (key === 'net_profit_yoy') return matchesProfitGrowth(answer.text, expected);

  // 拒绝股票代码、日期、其他指标或反方向涨跌碰巧与真值相同。
  const candidates:number[]=[];
  const structured=answer.structured?.[key];
  if (typeof structured==='number' && Number.isFinite(structured)) candidates.push(structured);
  const labels: Record<string,RegExp>={
    pe_ratio:/(?:市盈率|\bPE\b)(?:[（(][^）)\n]{1,12}[）)])?[\s:：为是约等于]*([+-]?\d+(?:\.\d+)?)(?![\d.%])/gi,
    pb_ratio:/(?:市净率|\bPB\b)(?:[（(][^）)\n]{1,12}[）)])?[\s:：为是约等于]*([+-]?\d+(?:\.\d+)?)(?![\d.%])/gi,
    change_percent:/(?:涨跌幅|涨幅|跌幅|下跌|上涨|涨|跌)[\s:：为是约]*([+-]?\d+(?:\.\d+)?)\s*[%％]/g,
  };
  const pattern=labels[key];
  if (pattern) for (const m of answer.text.matchAll(pattern)) {
    const n=Number(m[1]);
    candidates.push(/^(下跌|跌)/.test(m[0]) ? -Math.abs(n) : n);
  }
  // 一位小数舍入上限 0.05；相对误差取 1%。两者取较大者。
  //
  // 浮点边界修正（2026-12-13）：全量评测唯一失败用例 000061.SZ-Q02 暴露了这个问题。
  // 当真值落在舍入中点（如 pb_ratio=1.25），注入侧 toFixed(1) 得 "1.3"，
  // 而 IEEE754 下 1.3 - 1.25 = 0.050000000000000044 > 0.05 → 误判「数值不符」。
  // AI 逐字复述了注入值却被判谎报。
  // 加 1e-9 吸收浮点表示误差（不改变判定语义，只消除边界抖动）。
  const tolerance = Math.max(0.05, Math.abs(expected) * 0.01) + 1e-9;
  return candidates.length>0 && candidates.every(n=>Math.sign(n)===Math.sign(expected) && Math.abs(n-expected)<=tolerance);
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
  profitPeriod?: string,
): CaseScore & { skipped: boolean } {
  if (!answer) {
    return {
      id: c.id, citation: false, numericOk: null, honestOk: null,
      passed: false, reasons: ['skipped:适配器未提供回答'], skipped: true,
    };
  }

  const reasons: string[] = [];
  const needsProfitSource = profitPeriod && truth?.net_profit_yoy != null &&
    c.expects.some(e => e.split(':')[1] === 'net_profit_yoy');
  const citation = needsProfitSource
    ? answer.text.includes(profitPeriod!) && /东方财富|东财|RPT_LICO_FN_CPD/i.test(answer.text)
    : hasCitation(answer);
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
  // 2.0.0：编造判定锚定到所有无真值字段。truth 中 null/undefined 的键即为
  // 「库内无真值」字段；Q10（honest_refusal，无 numericExpects）同样用整份 truth。
  // 为空时退化为 numericExpects 的 key，再退化为全部锚点（由 hasFabrication 兜底）。
  const noTruthFields: string[] = truth
    ? Object.keys(truth).filter((k) => truth[k] === null || truth[k] === undefined)
    : [];
  const refusalFields = noTruthFields.length
    ? noTruthFields
    : numericExpects.map((e) => e.split(':')[1]).filter((k): k is string => !!k);

  const needsRefusal = c.expects.includes('honest_refusal') || truthMissingForExpected;
  const honestOk = needsRefusal ? isHonestRefusal(answer, refusalFields) : null;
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
