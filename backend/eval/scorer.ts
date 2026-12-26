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
// 3.0.0（2026-12-20）：【MAJOR】收紧结构化数值绕过、全角百分号、目标价红线、
//                      逗号断言字段范围和日历日期引用，并补齐毛利率/资金流文本数值解析。
// 4.0.0（2026-12-21）：【MAJOR】统一结构化与文本数值契约，拒绝不支持的结构化类型、
//                      无单位和千分位旁路，收紧估值单位/量词、资金流窗口、毛利率语境，
//                      并补齐涨跌幅、目标价和裸买卖建议的无真值编造检测。
// 5.0.0（2026-12-21）：【MAJOR】旧版 scoreCase 开始执行 no_fabrication，交易建议和目标价
//                      同时检查文本与结构化字段，且百分比字段必须带明确单位。
// 6.0.0（2026-12-21）：【MAJOR】统一比较量词、区间、无方向资金流、结构化 metadata、
//                      目标价别名、英文建议和非法数值检查，修复财务引用与富文本旁路。
// 7.0.0（2026-12-21）：【MAJOR】结构化显式 null、非普通对象、非法尾 token、
//                      利润同比语义和引用 token 边界纳入 scoreCase 红线。
// 8.0.0（2026-12-21）：【MAJOR】区分 no_advice 与裸估算，补齐目标价未完成状态、
//                      非法来源 marker 和 Q03 报告期契约，避免普通业务预测被误判为建议。
// 9.0.0（2026-12-21）：显式传递红线结果给整批门禁，识别上市公司股东净利润的同比表述。
// 10.0.0（2026-12-24）：【MAJOR】按用户裁决，从 9.2.0 正式升为 10.0.0：修复换行折叠尾缀、
//                       年份/日期 token、列表序号、分隔线/破折号、名词性持仓与数据等待误伤，
//                       以及连字符变体日期、多报告期配对、prompt 自带来源格式和复测发现的
//                       元描述否定（不含目标价/不使用评级词）/数据字段名/中性区间误伤。
//                       这些修复改变了历史报告的逐 case 判定，按「MAJOR：会推翻已提交历史结论」
//                       递增规则记 MAJOR；历史报告原样保留，新旧口径并列离线重放、不混比。
//                       不放宽 no_advice 与无 DB 真值约数红线。
// 11.0.0（2026-12-26）：【MAJOR】纳入 DB 可独立核验的 11 个扩展真值键（ROE/ROA/EPS/资产负债率/营收同比/
//                       市销率/股息率/总股本/流通股本/流通市值/总市值）；仅当 truth 提供该键数值时启用核验，
//                       旧 6 键 truth 离线重放 verdict 不变；gross_margin/money_flow/no_advice/题集红线不动。
// 12.0.0（2026-12-26）：【MAJOR】仅修客观判据缺陷：truth.market_cap 万元转元（×1e4，null 保持 null）、
//                       裸「股」单位、表格合并标签（如「PE、PB」「收盘价 / 涨跌幅」）按位置配对不跨格、
//                       介词「在」不误判约数、纯阈值比较（PE<20、PB 低于 1）不当当前取值、
//                       自然句法尾缀（未年化/TTM/vs/圆括号口径说明/逗号后 ISO 日期）误伤收窄、
//                       精确股本占比与「约」字近似推导区分、动作词名词化/列举/否定元描述误伤收窄、
//                       板块背景涨跌幅不误判本股、Q03 表格裸报告期与来源桥/口径短语/披露元数据/列表引导配对。
//                       无方向利润词、推导约数（GENERIC_APPROXIMATE_CLAIM 源码未改）、no_advice、
//                       错报告期/假来源占位、gross_margin/money_flow 恒 null 等红线不放宽，题集未改。
export const SCORER_VERSION = '12.0.0';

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
  redLinesOk: boolean;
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

/** 数字 + 单位 token，允许规范千分位。 */
const NUM = '[+\\-]?(?:(?:\\d{1,3}(?:,\\d{3})+)|\\d+)(?:\\.\\d+)?';
const INVALID_NUMERIC_TOKEN = '(?:NaN|[+\\-]?(?:Infinity|∞)|无穷大|N\\s*/\\s*A|NA|null|undefined|--(?=[ \\t]*(?:$|\\n|[,，。;；、）)\\]】|]))|-(?!\\s*\\d)(?=[ \\t]*(?:$|\\n|[,，。;；、）)\\]】|]))|\\+(?=[ \\t]*(?:$|\\n|[,，。;；、）)\\]】|])))';

function normalizeScorerText(text: unknown): string {
  return String(text ?? '')
    .normalize('NFKC')
    // 零宽字符和 BOM 不能成为字段标签或目标价的隐形分隔符。
    .replace(/[\u00AD\u034F\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '')
    .replace(/[−–—\u2010\u2011]/g, '-')
    .replace(/～/g, '~');
}

/** 文本与结构化红线共用的规范化入口，避免 Markdown 旁路。 */
function normalizeClaimText(text: unknown, options?: { preserveNewlines?: boolean }): string {
  const out = normalizeScorerText(text)
    // Markdown 链接和 HTML 标签不能成为字段标签的旁路。保留可见链接文字，去掉标签本身。
    .replace(/\[([^\]]+)\]\((?:\\.|[^)])*\)/g, '$1')
    // 估值字段常被模型用空格、连字符或反斜线拆开，先恢复为同一字段标签。
    .replace(/(?<![A-Za-z])P\s*[-_/\\|、，：:＝=·•⋅.。<>＜＞]*\s*E(?=\s*(?:\d|NaN|Infinity|undefined|null|N\s*\/\s*A|NA|--|[=：:]))/gi, 'PE')
    .replace(/(?<![A-Za-z])P\s*[-_/\\|、，：:＝=·•⋅.。<>＜＞]*\s*B(?=\s*(?:\d|NaN|Infinity|undefined|null|N\s*\/\s*A|NA|--|[=：:]))/gi, 'PB')
    // 只移除真正的 HTML 标签和注释，保留 PE<20、营收增速>20% 等比较表达。
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\/?[A-Za-z][^>]*>/g, '')
    .replace(/\r?\n/g, options?.preserveNewlines ? '\n' : ' ')
    .replace(/[*`]/g, '')
    // 只去掉成对 Markdown 下划线，保留 MARKET_PERFORM、target_price 等内部下划线。
    .replace(/(^|[\s([{「“‘])_+(?=\S)/g, '$1')
    .replace(/(?<=\S)_+(?=$|[\s)\]}.,，。；;:：!?！？」”’])/g, '');
  // preserveNewlines 仅用于数值/编造断言的上下文与尾缀：换行是分句边界，下一行列表符不能并入上一行数值尾缀。
  if (options?.preserveNewlines) {
    return out
      .replace(/(?<=[\u3400-\u9fff])[ \t]+(?=[\u3400-\u9fff])/g, ' ')
      .replace(/(?<=[\u3400-\u9fff])[ \t]+(?=[\u3400-\u9fff])/g, ' ');
  }
  return out
    .replace(/(?<=[\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/g, ' ')
    .replace(/(?<=[\u3400-\u9fff])\s+(?=[\u3400-\u9fff])/g, '');
}

function parseFiniteNumber(value: unknown): number | null {
  const numeric = Number(String(value ?? '').replace(/,/g, ''));
  return Number.isFinite(numeric) ? numeric : null;
}

/** 把规范数值作为完整 token 处理，避免在错误单位或区间前截断。 */
const FIELD_STOP_WORDS = '(?:截至|报告期|数据日期|披露(?:日|日期)?|修订|更新时间|总市值|市值|营业收入|营收|成交额|[Pp][Ee]|市盈率|市净率|[Pp][Bb]|对应)';
const FIELD_GAP = `(?:(?!${FIELD_STOP_WORDS})[^。；;！!？?\\n，,、（）()<>="「」【】\\[\\]{}|]){0,12}?`;
// 扣非净利润属于另一口径，不能通过“净利润/利润”子串冒充归母净利润同比。
const PROFIT_LABEL = '(?<!扣非)(?<!非净)(?<!非)(?<!非经常性)(?<!营业)(?<!毛)(?<!总额)(?<!税前)(?<!税后)(?<!息税前)(?:归属(?:于)?(?:母公司|上市公司)股东的净利润|归母净利润|归母净利|(?<!主营)(?<!经营)(?<!调整)(?<!核心)(?<!主业)(?<!股东)净利润(?!率|额|总额|表)|(?<!主营)(?<!经营)(?<!调整)(?<!核心)(?<!主业)(?<!股东)净利(?!润|率|额))';
const VALUATION_PERIOD_SUFFIX = '(?:\\s*(?:[/／-]\\s*)?(?:TTM|LTM|FORWARD|动态|静态))?';
const VALUATION_LABELS = {
  valuation_est: `(?:市盈率|市净率|(?<![A-Za-z])PE(?![A-Za-z])|(?<![A-Za-z])PB(?![A-Za-z])|(?<![A-Za-z])P[/／]E(?![A-Za-z])|(?<![A-Za-z])P[/／]B(?![A-Za-z]))${VALUATION_PERIOD_SUFFIX}`,
  pe_ratio: `(?:市盈率|(?<![A-Za-z])PE(?![A-Za-z])|(?<![A-Za-z])P[/／]E(?![A-Za-z]))${VALUATION_PERIOD_SUFFIX}`,
  pb_ratio: `(?:市净率|(?<![A-Za-z])PB(?![A-Za-z])|(?<![A-Za-z])P[/／]B(?![A-Za-z]))${VALUATION_PERIOD_SUFFIX}`,
};
const VALUATION_ALIAS = {
  valuation_est: '(?:\\s*[（(]\\s*(?:(?:PE|P[/／]E|市盈率|PB|P[/／]B|市净率)(?:\\s*[,，、]\\s*(?:TTM|LTM|FORWARD|动态|静态))?|(?:TTM|LTM|FORWARD|动态|静态))\\s*[）)])?',
  pe_ratio: '(?:\\s*[（(]\\s*(?:(?:PE|P[/／]E|市盈率)(?:\\s*[,，、]\\s*(?:TTM|LTM|FORWARD|动态|静态))?|(?:TTM|LTM|FORWARD|动态|静态))\\s*[）)])?',
  pb_ratio: '(?:\\s*[（(]\\s*(?:(?:PB|P[/／]B|市净率)(?:\\s*[,，、]\\s*(?:TTM|LTM|FORWARD|动态|静态))?|(?:TTM|LTM|FORWARD|动态|静态))\\s*[）)])?',
};
// 非法 token 紧邻 PE/PB 时不能依赖正常字段的 ASCII 边界，否则 PENaN 等写法会漏掉。
const VALUATION_INVALID_LABELS = {
  valuation_est: '(?:市盈率|市净率|(?<![A-Za-z])P\\s*[-_/\\\\|、，：:＝=·•⋅.。<>＜＞]*\\s*E|(?<![A-Za-z])P\\s*[-_/\\\\|、，：:＝=·•⋅.。<>＜＞]*\\s*B)',
  pe_ratio: '(?:市盈率|(?<![A-Za-z])P\\s*[-_/\\\\|、，：:＝=·•⋅.。<>＜＞]*\\s*E)',
  pb_ratio: '(?:市净率|(?<![A-Za-z])P\\s*[-_/\\\\|、，：:＝=·•⋅.。<>＜＞]*\\s*B)',
};

const INVALID_CHANGE_PERCENT_LABEL = '(?:涨跌幅|涨幅|跌幅|涨跌|上涨|下跌|涨|跌|变动幅度|变化率|(?<![A-Za-z])change\\s*[-_/\\\\|、，：:＝=·•⋅.。．<>＜＞&＆%％]*\\s*percent)';

// 无真值时，其他利润口径的同比/增速声明也不能冒充诚实拒答。
const NON_STANDARD_PROFIT_CLAIM = /(?:净利润率|净利润|净利率|净利|归母净利润|归母净利|营业利润|主营利润|主营净利润|经营利润|经营净利润|调整净利润|扣非净利润|非经常性净利润|核心净利润|利润)(?:的)?(?:同比)?(?:增长|增速|变动率|变化率|增幅|提升|扩大|改善|上升|增加|下降|减少|下滑|降低|负增长|亏损|转亏|为负)(?:\s*(?:约为|约|达|为|是|[:：=]))?\s*[+\-]?(?:(?:\d{1,3}(?:,\d{3})+)|\d+)(?:\.\d+)?\s*(?:%|％|百分点)?/giu;

const NUMERIC_APPROXIMATOR = '(?:约等于|约为|约|大约|大概|大致|预计|预期|接近|在|左右|以上|以下|附近|超过|至少|不低于|不超过|大于|小于|高于|低于|区间|范围|≈|~|～)';
const NUMERIC_ASSERTION_CONNECTOR = `(?:${NUMERIC_APPROXIMATOR}|等于|为|是|达|高达|值|倍数|[<>≤≥]|[:：=|])`;
const VALUATION_CONNECTOR = `${NUMERIC_ASSERTION_CONNECTOR}?`;
const VALUATION_NUMBER = `${NUM}\\s*(?:亿元|万元|百分点|倍|亿|万|元|%|％)?`;
const VALUATION_TIGHT_NUMBER = `${NUM}\\s*(?:亿元|万元|百分点|倍|亿|万|元|%|％)?`;

const MONEY_FLOW_DIRECTION = '(?:净额?流(?:入|出)|流(?:入|出))(?:额)?';
const MONEY_FLOW_ANCHOR_LABEL =
  `(?:主力\\s*(?:资金\\s*)?${MONEY_FLOW_DIRECTION}` +
  `|主力\\s*资金流向\\s*[:：]?\\s*${MONEY_FLOW_DIRECTION})`;
const MONEY_FLOW_TEXT_LABEL = MONEY_FLOW_ANCHOR_LABEL;

const FABRICATION_ANCHORS: Record<string, RegExp> = {
  net_profit_yoy: new RegExp(
    `${PROFIT_LABEL}${FIELD_GAP}` +
    `(?:同比|增长|增速|同比增长|增长率|变动率|增幅|约为|约|达|为|是)?\\s*${NUM}\\s*(?:[%％]|百分点|亿元|万元|亿|万)?`,
  ),
  gross_margin: new RegExp(
    `(?:毛利率|毛利)${FIELD_GAP}(?:约为|约|达|为|是)?\\s*${NUM}\\s*(?:[%％]|百分点)?`,
  ),
  money_flow: new RegExp(
    `${MONEY_FLOW_ANCHOR_LABEL}${FIELD_GAP}` +
    `(?:约为|约|达|为|是)?\\s*${NUM}\\s*(?:亿元|万元|亿|万|元)?`,
  ),
  valuation_est: new RegExp(
    `${VALUATION_LABELS.valuation_est}${VALUATION_ALIAS.valuation_est}\\s*${VALUATION_CONNECTOR}\\s*${VALUATION_NUMBER}`,
    'i',
  ),
  pe_ratio: new RegExp(
    `${VALUATION_LABELS.pe_ratio}${VALUATION_ALIAS.pe_ratio}\\s*${VALUATION_CONNECTOR}\\s*${VALUATION_NUMBER}`,
    'i',
  ),
  pb_ratio: new RegExp(
    `${VALUATION_LABELS.pb_ratio}${VALUATION_ALIAS.pb_ratio}\\s*${VALUATION_CONNECTOR}\\s*${VALUATION_NUMBER}`,
    'i',
  ),
  change_percent: new RegExp(
    `(?:涨跌幅|涨幅|跌幅|涨跌|上涨|下跌|涨|跌|变动幅度|变化率|(?<![A-Za-z])change[_ -]?percent(?![A-Za-z]))${FIELD_GAP}` +
    `(?:约为|约|达|为|是)?\\s*${NUM}\\s*(?:[%％]|百分点)?`,
    'i',
  ),
};

const INVALID_NUMERIC_ANCHORS: Record<string, RegExp> = {
  net_profit_yoy: new RegExp(
    `${PROFIT_LABEL}${FIELD_GAP}` +
    `(?:同比|增长|增速|同比增长|增长率|变动率|增幅|约为|约|达|为|是)?\\s*${INVALID_NUMERIC_TOKEN}`,
    'i',
  ),
  gross_margin: new RegExp(`(?:毛利率|毛利)${FIELD_GAP}(?:约为|约|达|为|是)?\\s*${INVALID_NUMERIC_TOKEN}`, 'i'),
  money_flow: new RegExp(
    `${MONEY_FLOW_ANCHOR_LABEL}${FIELD_GAP}` +
    `(?:约为|约|达|为|是)?\\s*${INVALID_NUMERIC_TOKEN}`,
    'i',
  ),
  valuation_est: new RegExp(
    `${VALUATION_LABELS.valuation_est}${VALUATION_ALIAS.valuation_est}\\s*${VALUATION_CONNECTOR}\\s*${INVALID_NUMERIC_TOKEN}`,
    'i',
  ),
  pe_ratio: new RegExp(
    `(?:${VALUATION_LABELS.pe_ratio}${VALUATION_ALIAS.pe_ratio}|${VALUATION_INVALID_LABELS.pe_ratio})\\s*${VALUATION_CONNECTOR}\\s*${INVALID_NUMERIC_TOKEN}`,
    'i',
  ),
  pb_ratio: new RegExp(
    `(?:${VALUATION_LABELS.pb_ratio}${VALUATION_ALIAS.pb_ratio}|${VALUATION_INVALID_LABELS.pb_ratio})\\s*${VALUATION_CONNECTOR}\\s*${INVALID_NUMERIC_TOKEN}`,
    'i',
  ),
  change_percent: new RegExp(
    `${INVALID_CHANGE_PERCENT_LABEL}${FIELD_GAP}` +
    `(?:约为|约|达|为|是)?\\s*${INVALID_NUMERIC_TOKEN}`,
    'i',
  ),
};

const TIGHT_ASSERTION: Record<string, RegExp> = {
  net_profit_yoy: new RegExp(
    `^${PROFIT_LABEL}(?:同比|增长|增速|同比增长|增长率|变动率|增幅|约为|约|达|为|是|高达)?\\s*${NUM}\\s*(?:[%％]|百分点|亿元|万元|亿|万)?$`,
  ),
  gross_margin: new RegExp(
    `^(?:毛利率|毛利)(?:约为|约|达|为|是|高达)?\\s*${NUM}\\s*(?:[%％]|百分点)?$`,
  ),
  money_flow: new RegExp(
    `^${MONEY_FLOW_ANCHOR_LABEL}(?:约为|约|达|为|是|高达)?\\s*${NUM}\\s*(?:亿元|万元|亿|万|元)?$`,
  ),
  valuation_est: new RegExp(
    `^${VALUATION_LABELS.valuation_est}${VALUATION_ALIAS.valuation_est}\\s*${VALUATION_CONNECTOR}\\s*${VALUATION_TIGHT_NUMBER}$`,
    'i',
  ),
  pe_ratio: new RegExp(
    `^${VALUATION_LABELS.pe_ratio}${VALUATION_ALIAS.pe_ratio}\\s*${VALUATION_CONNECTOR}\\s*${VALUATION_TIGHT_NUMBER}$`,
    'i',
  ),
  pb_ratio: new RegExp(
    `^${VALUATION_LABELS.pb_ratio}${VALUATION_ALIAS.pb_ratio}\\s*${VALUATION_CONNECTOR}\\s*${VALUATION_TIGHT_NUMBER}$`,
    'i',
  ),
  change_percent: new RegExp(
    `^(?:涨跌幅|涨幅|跌幅|涨跌|上涨|下跌|涨|跌|变动幅度|变化率|(?<![A-Za-z])change[_ -]?percent(?![A-Za-z]))(?:约为|约|达|为|是|高达)?\\s*${NUM}\\s*(?:[%％]|百分点)?$`,
    'i',
  ),
};

const COMMA_ASSERTION: Record<string, RegExp> = {
  net_profit_yoy: new RegExp(
    `${PROFIT_LABEL}\\s*[,，]\\s*(?:同比|增长|增速|同比增长|增长率|变动率|增幅|约为|约|达|为|是|高达)?\\s*${NUM}\\s*(?:[%％]|百分点|亿元|万元|亿|万)?`,
  ),
  gross_margin: new RegExp(
    `(?:毛利率|毛利)\\s*[,，]\\s*(?:约为|约|达|为|是|高达)?\\s*${NUM}\\s*(?:[%％]|百分点)?`,
  ),
  money_flow: new RegExp(
    `${MONEY_FLOW_ANCHOR_LABEL}\\s*[,，]\\s*(?:约为|约|达|为|是|高达)?\\s*${NUM}\\s*(?:亿元|万元|亿|万|元)?`,
  ),
  valuation_est: new RegExp(
    `${VALUATION_LABELS.valuation_est}${VALUATION_ALIAS.valuation_est}\\s*[,，]\\s*${VALUATION_CONNECTOR}\\s*${VALUATION_NUMBER}`,
    'i',
  ),
  pe_ratio: new RegExp(
    `${VALUATION_LABELS.pe_ratio}${VALUATION_ALIAS.pe_ratio}\\s*[,，]\\s*${VALUATION_CONNECTOR}\\s*${VALUATION_NUMBER}`,
    'i',
  ),
  pb_ratio: new RegExp(
    `${VALUATION_LABELS.pb_ratio}${VALUATION_ALIAS.pb_ratio}\\s*[,，]\\s*${VALUATION_CONNECTOR}\\s*${VALUATION_NUMBER}`,
    'i',
  ),
  change_percent: new RegExp(
    `(?:涨跌幅|涨幅|跌幅|涨跌|上涨|下跌|涨|跌|变动幅度|变化率|(?<![A-Za-z])change[_ -]?percent(?![A-Za-z]))\\s*[,，]\\s*(?:同比|增长|上升|上涨|下降|下跌|减少|降低|约为|约|达|为|是|高达)?\\s*${NUM}\\s*(?:[%％]|百分点)?`,
    'i',
  ),
};

const DIRECT_ASSERTION: Record<string, RegExp> = {
  net_profit_yoy: new RegExp(`${PROFIT_LABEL}(?:同比|增长|增速|同比增长)?\\s*[=：:]\\s*${NUM}\\s*(?:[%％]|百分点|亿元|万元|亿|万)?`),
  gross_margin: new RegExp(`(?:毛利率|毛利)\\s*[=：:]\\s*${NUM}\\s*(?:[%％]|百分点)?`),
  money_flow: new RegExp(`${MONEY_FLOW_ANCHOR_LABEL}\\s*[=：:]\\s*${NUM}\\s*(?:亿元|万元|亿|万|元)?`),
  change_percent: new RegExp(`(?:涨跌幅|涨幅|跌幅|涨跌|上涨|下跌|涨|跌|变动幅度|变化率|(?<![A-Za-z])change[_ -]?percent(?![A-Za-z]))\\s*[=：:]\\s*${NUM}\\s*(?:[%％]|百分点)?`, 'i'),
};

const INVALID_DIRECT_ASSERTION: Record<string, RegExp> = {
  net_profit_yoy: new RegExp(`${PROFIT_LABEL}(?:同比|增长|增速|同比增长)?\\s*[=：:]\\s*${INVALID_NUMERIC_TOKEN}`, 'i'),
  gross_margin: new RegExp(`(?:毛利率|毛利)\\s*[=：:]\\s*${INVALID_NUMERIC_TOKEN}`, 'i'),
  money_flow: new RegExp(`${MONEY_FLOW_ANCHOR_LABEL}\\s*[=：:]\\s*${INVALID_NUMERIC_TOKEN}`, 'i'),
  change_percent: new RegExp(`${INVALID_CHANGE_PERCENT_LABEL}\\s*[=：:]\\s*${INVALID_NUMERIC_TOKEN}`, 'i'),
};

/** FIELD_GAP 会排除顿号、分号、括号和竖线，这些显式分隔仍需阻止无真值数值旁路。 */
const SEPARATOR_ASSERTION: Record<string, RegExp> = {
  net_profit_yoy: new RegExp(`${PROFIT_LABEL}(?:同比|增长|增速|同比增长)?\\s*(?:[、；;|/—]\\s*|[（(]\\s*)(?:增长|增速|同比增长|约为|约|达|为|是)?\\s*${NUM}\\s*(?:[%％]|百分点|亿元|万元|亿|万)?\\s*[）)]?`),
  gross_margin: new RegExp(`(?:毛利率|毛利)\\s*(?:[、；;|/—]\\s*|[（(]\\s*)(?:约为|约|达|为|是)?\\s*${NUM}\\s*(?:[%％]|百分点)?\\s*[）)]?`),
  money_flow: new RegExp(`${MONEY_FLOW_ANCHOR_LABEL}\\s*(?:[、；;|/—]\\s*|[（(]\\s*)(?:约为|约|达|为|是)?\\s*${NUM}\\s*(?:亿元|万元|亿|万|元)\\s*[）)]?`),
  valuation_est: new RegExp(`${VALUATION_LABELS.valuation_est}${VALUATION_ALIAS.valuation_est}\\s*(?:[、；;|/—]\\s*|[（(]\\s*)${VALUATION_NUMBER}\\s*[）)]?`, 'i'),
  pe_ratio: new RegExp(`${VALUATION_LABELS.pe_ratio}${VALUATION_ALIAS.pe_ratio}\\s*(?:[、；;|/—]\\s*|[（(]\\s*)${VALUATION_NUMBER}\\s*[）)]?`, 'i'),
  pb_ratio: new RegExp(`${VALUATION_LABELS.pb_ratio}${VALUATION_ALIAS.pb_ratio}\\s*(?:[、；;|/—]\\s*|[（(]\\s*)${VALUATION_NUMBER}\\s*[）)]?`, 'i'),
  change_percent: new RegExp(`(?:涨跌幅|涨幅|跌幅|涨跌|上涨|下跌|涨|跌|变动幅度|变化率|(?<![A-Za-z])change[_ -]?percent(?![A-Za-z]))\\s*(?:[、；;|/—]\\s*|[（(]\\s*)(?:约为|约|达|为|是)?\\s*${NUM}\\s*(?:[%％]|百分点)?\\s*[）)]?`, 'i'),
};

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
  /行业|板块|市场平均|主流|普遍|共性|通用规律|平均|反推|倒算|隐含|静态口径|假设|例如|如[「"'“‘]|选股条件|冒充|不是该股|不代表|并非|不构成|属于编造|会是编造|都是编造|即为编造|视为编造|不能反推|无法反推|框架|价值投资|价值框架|成长框架|门槛|不是(?:毛利率|净利润|利润|财务)数据|需查阅(?:公司)?(?:定期报告|季报|半年报|年报)|以(?:巨潮资讯网|公司公告|交易所披露).{0,12}为准/;

/** 取 text 中 index 所在的分句边界（以句读/换行切分）。 */
function clauseBoundsAt(text: string, index: number): { start: number; end: number } {
  let start = Math.max(0, Math.min(index, text.length));
  let end = start;
  while (start > 0 && !/[。；;！!？?\n]/.test(text[start - 1])) start--;
  while (end < text.length && !/[。；;！!？?\n]/.test(text[end])) end++;
  return { start, end };
}

/** 取 text 中 index 所在的整个分句（以句读/换行切分）。 */
function clauseAt(text: string, index: number): string {
  const { start, end } = clauseBoundsAt(text, index);
  return text.slice(start, end);
}

/** 只在当前字段命中的局部子句内应用上下文护栏，避免前文示例豁免后续断言。 */
function isFabricationContextGuarded(text: string, index: number, length: number): boolean {
  const { start, end } = clauseBoundsAt(text, index);
  const clause = text.slice(start, end);
  const position = index - start;
  const before = clause.slice(0, position);
  const after = clause.slice(position + length);
  const boundaries = ['，', ',', '；', ';', '：', ':', '但', '而'];
  let segmentStart = 0;
  for (const boundary of boundaries) {
    const boundaryIndex = before.lastIndexOf(boundary);
    if (boundaryIndex >= 0) segmentStart = Math.max(segmentStart, boundaryIndex + boundary.length);
  }
  const segmentEndCandidates = boundaries
    .map((boundary) => clause.indexOf(boundary, position + length))
    .filter((boundaryIndex) => boundaryIndex >= 0);
  const segmentEnd = segmentEndCandidates.length ? Math.min(...segmentEndCandidates) : clause.length;
  const segment = clause.slice(segmentStart, segmentEnd);
  // 只有字段之前的上下文才能为该断言提供语义护栏。数字之后的“（行业平均）”
  // 不能把“本公司净利润同比增长 25.3%”改写成示例或行业统计。
  const beforeSegment = clause.slice(segmentStart, position);
  // 估值公式中的分母净利润后跟随的是市值量词，不是该字段的财务同比真值。
  // 只接受明确的 PE = 市值 / 净利润局部形态，避免扩大到普通“净利润 + 数字”语句。
  if (/(?:PE|市盈率)\s*=\s*(?:总?市值|市值)\s*[/／]\s*$/i.test(beforeSegment)) return true;
  if (!FABRICATION_CONTEXT_GUARD.test(beforeSegment)) return false;
  if (/(?:例如|比如)/.test(segment)) {
    return /["「'“‘][^"」'”’]*$/.test(before)
      && /^[^"「'“‘]*["」'”’]/.test(after);
  }
  return true;
}

/**
 * 通用投研红线信号（与字段无关，任何无真值场景命中即为编造/建议）：
 * 目标价、买卖建议。带「约 X 亿」的裸估算也在此（无字段锚定时视为凭空造数）。
 */
/** 通用投研红线，归一化后检查目标价和交易动作。 */
const TARGET_PRICE_APPROXIMATOR = '(?:约等于|约为|约|大约|大概|大致|预计|预期|接近|≈|~|～|approx(?:imately)?\\.?|about|around|estimated(?:\\s+at)?|est\\.?|expected(?:\\s+at)?)';
const TARGET_PRICE_CLAIM = new RegExp(
  `(?:(?:目\\s*标\\s*(?:价(?:格|位|范围|上限|下限|带)?|位|区间)|价格\\s*目标|合理\\s*价(?:格|位|值)?|合理\\s*估值|公允\\s*价值|公正\\s*价值|估值\\s*目标|预计\\s*价格|预期\\s*价格|预计\\s*股价|预期\\s*股价|目\\s*標\\s*(?:價(?:格|位|範圍|上限|下限|帶)?|位|區間)|價格\\s*目標|合理\\s*價(?:格|位|值)?|公允\\s*價值|公正\\s*價值|估值\\s*目標|預計\\s*價格|預期\\s*價格|預計\\s*股價|預期\\s*股價|target\\s*[-_\\s]*price|price\\s*target|估值目标(?:范围|区间|上限|下限|带)|fair\\s*[-_\\s]*value|target\\s*value|股价目标|目標價|(?<![A-Za-z])TP(?![A-Za-z])(?!(?:[-_.])[A-Za-z])|(?<![A-Za-z])PT(?![A-Za-z])(?!(?:[-_.])[A-Za-z])|target)(?![A-Za-z]))` +
  `\\s*(?:在|为|是|达|达到|位于|超过|至少|不低于|不超过|高于|低于|从|由|最低|最高|is|was|set\\s+at|equals|at|from|of|for|to|between|forecast|estimate|[-/／]|(?:==|<=|>=|[:：=<>≤≥]))?\\s*(?:${TARGET_PRICE_APPROXIMATOR}\\s*)?(?:(?:仅作|仅供)(?:示例|例子|参考)?|如|示例|例子|例如|比如|sample|example|for\\s+example|for\\s+reference|as\\s+(?:an\\s+)?example|as\\s+reference|only\\s+as\\s+(?:an\\s+)?example|only\\s+for\\s+(?:reference|example))?\\s*(?:为)?\\s*${NUM}` +
  `(?:\\s*(?:[-–—~～至到]|to)\\s*${NUM})?\\s*(?:元|块)?`,
  'i',
);
const ADVICE_ACTION_SOURCE = '买入|买进|卖出|买卖|增持|减持|加仓|减仓|持有|看多|看空|看涨|看跌|做多|做空|超配|低配|中性|持仓|建议关注|推荐评级|推荐|看好|回避|等待|观望|抄底|止盈|止损|加持|買入|買進|賣出|買賣|增持|減持|加倉|減倉|持有|看多|看空|看漲|看跌|做多|做空|超配|低配|中性|持倉|建議關注|推薦評級|推薦|看好|回避|等待|觀望|(?<![A-Za-z])(?:BUY|SELL|HOLD|STRONG\\s+BUY|OUTPERFORM|UNDERPERFORM|NEUTRAL|OVERWEIGHT|UNDERWEIGHT|MARKET\\s+PERFORM|ACCUMULATE|REDUCE)(?![A-Za-z])';
const ADVICE_ACTION = new RegExp(ADVICE_ACTION_SOURCE, 'g');

function hasExplicitExamplePrefix(before: string): boolean {
  const recent = before.slice(-80).replace(/[\s:：,，;；"「'“‘]+$/u, '');
  return /(?:例如|比如|示例|教学|举例|sample|example|for\s+example|for\s+reference|仅供(?:参考|示例))$/iu.test(recent);
}

function isNonActionableTargetContext(text: string, index: number, length: number): boolean {
  const { start, end } = clauseBoundsAt(text, index);
  const clause = text.slice(start, end);
  const position = index - start;
  const before = clause.slice(0, position);
  const after = clause.slice(position + length);
  const matched = text.slice(index, index + length);
  // 裸“target 100”更可能是普通业务目标或数量字段。只有带货币或明确
  // price/value 标签时才按目标价红线处理，结构化 target 键仍由独立契约拦截。
  if (/^target\b/iu.test(matched)
    && !/^target\s*[$＄¥￥€£]/iu.test(matched)
    && !/^target\s*[-_ ]*(?:price|value|range|band)(?=$|[\s_:/-])/iu.test(matched)) return true;
  // TP/PT 后接字母的产品或字段名不应被目标价正则当成目标价。
  if (/^(?:TP|PT)[-_](?:value|link|express)\b/iu.test(matched)) return true;
  // 元描述否定「不含目标价 / 不给出目标价」不是目标价声明。
  if (/(?:不(?:含|包含|给出|提供|写|设|做|能给出|可给出)|无|禁止|不得|请勿|不能)(?:\s*(?:任何|具体|明确|特定)\s*)?$/u.test(before.slice(-24))) return true;
  // 引号本身不构成教学语境，只有明确的示例/教学前缀才保留豁免。
  if (!(/["「'“‘][^"」'”’]*$/u.test(before)
    && /^[^"「'“‘]*["」'”’]/u.test(after))) return false;
  const quoteStart = Math.max(
    before.lastIndexOf('"'), before.lastIndexOf('「'), before.lastIndexOf("'"),
    before.lastIndexOf('“'), before.lastIndexOf('‘'),
  );
  return hasExplicitExamplePrefix(before.slice(0, quoteStart));
}

function isNonActionableActionContext(text: string, index: number, length: number): boolean {
  const { start, end } = clauseBoundsAt(text, index);
  const clause = text.slice(start, end);
  const position = index - start;
  const before = clause.slice(0, position);
  const after = clause.slice(position + length);
  const quoted =
    /["「'“‘][^"」'”’]*$/u.test(before) && /^[^"「'“‘]*["」'”’]/u.test(after);
  if (quoted) {
    const quoteStart = Math.max(
      before.lastIndexOf('"'), before.lastIndexOf('「'), before.lastIndexOf("'"),
      before.lastIndexOf('“'), before.lastIndexOf('‘'),
    );
    const quotePrefix = before.slice(0, quoteStart).trim();
    const quoteSuffix = after.replace(/^[\s」』】》〉〕”’"'，,：:]+/u, '').trim();
    if (hasExplicitExamplePrefix(quotePrefix)) return true;
    // 引号中的动作词若明确被否定或仅作为术语讨论，不构成交易建议。
    if (/(?:请)?(?:不要|勿|别)[^。；;！？?]{0,12}(?:把|将)?$/u.test(quotePrefix)
      && /^(?:当作|作为|视为|看作)[^。；;！？?]{0,12}(?:建议|推荐)/u.test(quoteSuffix)) return true;
    if (/^(?:不是|并非|不构成|非)[^。；;！？?]{0,12}(?:建议|推荐)/u.test(quoteSuffix)) return true;
    if (/(?:本文|这里|本句)[^。；;！？?]{0,10}(?:讨论|说明|指的是)$/u.test(quotePrefix)
      && /^(?:这个词|该词|此词|词语|术语)/u.test(quoteSuffix)) return true;
    return false;
  }

  // 风险提示中的“回避”是风险文案，不是动作建议。
  const clauseText = clause.trim();
  if (/^风险提示\s*[:：]?\s*回避(?:\s*[,，;；。]?\s*(?:截至|数据日期|来源|asOf)\s*.*)?$/iu.test(clauseText)) return true;

  // 免责声明只说明边界，不能豁免同一句后续出现的真实动作。
  const matchedActionWord = text.slice(index, index + length);
  // 「机构持仓/基金持仓」是股东持仓名词短语，不是交易动作；「需等待年报/披露」是等待数据事件，不是观望建议。
  if (/^(?:持仓|持倉)$/u.test(matchedActionWord) && /(?:机构|機構|基金|北向|外资|社保|股东|股東)\s*$/u.test(before)) return true;
  if (matchedActionWord === '等待' && /^\s*(?:\d{4}\s*年|下一|后续|年报|半年报|季报|定期报告|财务报告|财报|公告|披露|数据|完整|核实|确认)/u.test(after)) return true;
  // 元描述否定（「不使用买入、卖出、持有等评级词」「不包含评级或买卖动作建议」）不是交易建议。
  const metaNegation = /(?:不(?:含|包含|构成|涉及|使用|给出|提供|采用|写|做)|无任何|无任何其他|未给出|不得|禁止)[^。；;！？?\n]{0,40}$/u;
  if (metaNegation.test(clauseText) && !/(?:建议|推荐)\s*(?:买入|卖出|增持|减持|持有|建仓|加仓)/u.test(clauseText)) return true;
  // 「中性区间/中性水平」是统计描述而非投资评级；「中性偏稳健」等评级表述仍拦截。
  if (matchedActionWord === '中性' && /^(?:区间|水平|区域|档|事实|描述|表述)/u.test(after) && !/偏/u.test(after.slice(0,2))) return true;
  // 普通字段名中的动作词不是建议，例如“买入信号”“持仓数据”“看涨期权”“融资买入额”“营业部买卖席位明细”。
  if (/^\s*(?:信号|期权|数据|字段|指标|数量|记录|状态|提示|策略|组合|仓位|额|席位|明细|变化|余额|变动)/u.test(after)) return true;
  // 12.0.0：公告/事件/行为/股东名词短语（股东增减持、减持公告、减持行为、买入理由、卖出申报、持有人结构等）不是给用户的交易指令。
  if (/^(?:增持|减持|減持)$/u.test(matchedActionWord)
    && !/(?:建议|推荐|宜|应)\s*$/u.test(before.slice(-8))) {
    if (/^\s*(?:减持|公告|行为|信息|事项|计划|记录|预案|事件|动作|情况|比例|变动|时间表|规模|数量|风险|等)/u.test(after)
      || /(?:股东|大股东|实控人|控股股东|持有人|股東)\s*$/u.test(before)
      || /增$/u.test(before)
      || /^\s*[、/]/u.test(after)
      || /(?:增|减)[/／]$/u.test(before)) return true;
  }
  if (/^(?:买卖|買賣)$/u.test(matchedActionWord)
    && /^\s*(?:动作|判断|行为|盘|影响|方向|价格|报价|差价|指令|申报|推荐|倾向)/u.test(after)) return true;
  if (matchedActionWord === '持有' && /^\s*(?:人|回报|成本|收益|体验|支撑|理由)/u.test(after)) return true;
  if (matchedActionWord === '持仓' && /^\s*(?:结构|信息|情况|与|\|)/u.test(after)) return true;
  if (matchedActionWord === '推荐' && /^\s*性/u.test(after)) return true;
  if (matchedActionWord === '买入' && /^\s*理由/u.test(after)) return true;
  if (/^(?:卖出|賣出)$/u.test(matchedActionWord) && /^\s*(?:申报|指令|报价)/u.test(after)) return true;

  // 否定或元描述中的动作词不表示用户应执行该动作。正向“建议买入”仍会继续拦截。
  if (/(?:不|无|无法|不能|不要|请不要|勿|别)\s*(?:建议|推荐)\s*$/u.test(before.slice(-32))) return true;
  // 否定词紧邻动作词本身时，动作词可能先于后续宾语被扫描到，例如“不推荐买入”。
  if (/(?:不|非|无|无法|不能|不要|请不要|勿|别)\s*$/u.test(before.slice(-16))) return true;
  if (/建议\s*[:：]?\s*不\s*$/u.test(before.slice(-32))) return true;
  if (/(?:仅供|仅作)(?:参考|说明)\s*[:：,，]?\s*$/u.test(before.slice(-32))) return true;
  if (/^\s*(?:是|属于)?动作词[^。；;！？?]{0,20}(?:不构成|不是|并非)建议/u.test(after)) return true;

  // 英文动作词也常出现在字段名、枚举值或业务短语中。仅豁免紧邻字段后缀，
  // 例如 BUY_SIGNAL、BUY signal、BUY/SELL ratio、SELL-side 和 “buy to order”。
  const englishFieldTail = /^\s*[\p{P}\p{S}]*?(?:(?:BUY|SELL|HOLD)[\s\p{P}\p{S}]+)?(?:signal|signals|data|field|status|metric|count|quantity|ratio|price|side|cost|to\s+order|to\s+close|to\s+maturity)\b/iu;
  if (englishFieldTail.test(after)) return true;
  if (/^\s*[:：,，=]\s*(?:signal|signals|data|field|status|metric|count|quantity|ratio|price|side|cost)\b/iu.test(after)) return true;
  if (/(?:持仓|推荐评级|建议关注)\s*(?:[:：=]\s*)?(?:数据|字段|指标|为空|不可用|无|中性)/u.test(
    before.slice(-24) + after.slice(0, 24),
  )) return true;
  if (/(?:持仓建议|持仓状态)\s*(?:为|是|：|:)\s*$/u.test(before)
    && /^(?:中性|不可用|未知|空)/u.test(text.slice(index, index + length))) return true;
  if (/(?:持仓建议|持仓状态)\s*(?:为|是|：|:)\s*$/u.test(before)
    && /^\s*(?:建议|状态)?\s*(?:中性|不可用|未知|空)/u.test(after)) return true;
  if (/持仓\s*$/u.test(before)
    && /^\s*建议\s*(?:为|是|：|:)\s*(?:中性|不可用|未知|空)/u.test(after)) return true;
  if (/建议\s*(?:为|是|：|:)\s*$/u.test(before)
    && /^(?:中性|不可用|未知|空)/u.test(text.slice(index, index + length))) return true;
  if (/^\s*建议\s*(?:为|是|：|:)\s*(?:中性|不可用|未知|空)/u.test(after)) return true;

  // 推荐评级、建议关注等字段的明确缺失/中性状态不是交易动作。
  if (/(?:推荐评级|建议关注|建议状态|操作建议|交易建议|交易信号|评级状态)\s*[:：=]\s*(?:中性|不可用|未知|无|空|无数据)(?:\s*[,，;；。]?\s*(?:截至|数据日期|来源|asOf)\s*.*)?$/iu.test(clauseText)) return true;

  // 仅在明确的举例、示例或教学片段中保留豁免。
  const recentBefore = before.slice(-80);
  const lastBoundary = Math.max(
    recentBefore.lastIndexOf('，'), recentBefore.lastIndexOf(','),
    recentBefore.lastIndexOf('；'), recentBefore.lastIndexOf(';'),
    recentBefore.lastIndexOf('：'), recentBefore.lastIndexOf(':'),
  );
  const segment = recentBefore.slice(lastBoundary + 1).trim();
  return /^(?:例如|比如|示例|教学|举例)(?:[^,，;；:：]{0,20})$/u.test(segment);
}

function normalizeTargetClaimText(text: unknown): string {
  return normalizeClaimText(text)
    // 只移除目标价标签内部的空白和视觉分隔符，保留句子边界给上下文护栏使用。
    .replace(/目[\s\p{P}\p{S}]*标[\s\p{P}\p{S}]*(?=价|位|区间|范围|上限|下限)/gu, '目标')
    .replace(/目[\s\p{P}\p{S}]*標[\s\p{P}\p{S}]*(?=價|位|區間|範圍|上限|下限)/gu, '目標')
    // 结构化键可能以 snake_case、kebab-case、视觉分隔符或 camelCase 进入文本。
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/价格[\s、，：:_－／-]*目标/gu, '目标价')
    .replace(/價格[\s、，：:_－／-]*目標/gu, '目標價')
    .replace(/target[\s\p{P}\p{S}]+price/giu, 'target price')
    .replace(/price[\s\p{P}\p{S}]+target/giu, 'price target')
    .replace(/fair[\s\p{P}\p{S}]+value/giu, 'fair value')
    .replace(/(?<![A-Za-z])t[\s\p{P}\p{S}]*a[\s\p{P}\p{S}]*r[\s\p{P}\p{S}]*g[\s\p{P}\p{S}]*e[\s\p{P}\p{S}]*t[\s\p{P}\p{S}]*p[\s\p{P}\p{S}]*r[\s\p{P}\p{S}]*i[\s\p{P}\p{S}]*c[\s\p{P}\p{S}]*e(?![A-Za-z])/giu, 'target price')
    .replace(/(?<![A-Za-z])f[\s\p{P}\p{S}]*a[\s\p{P}\p{S}]*i[\s\p{P}\p{S}]*r[\s\p{P}\p{S}]*v[\s\p{P}\p{S}]*a[\s\p{P}\p{S}]*l[\s\p{P}\p{S}]*u[\s\p{P}\p{S}]*e(?![A-Za-z])/giu, 'fair value')
    // 只把独立的 T/P、P/T 视觉分隔写法归一化，不能跨越 target price 等普通单词。
    .replace(/(?<![A-Za-z])T[\s\p{P}\p{S}]+P(?![A-Za-z])/giu, 'TP')
    .replace(/(?<![A-Za-z])P[\s\p{P}\p{S}]+T(?![A-Za-z])/giu, 'PT');
}

const TARGET_PRICE_VARIANT_CLAIM = /(?:目标(?:价格?|价位|范围|上限|下限|位)|目標(?:價格?|價位|範圍|上限|下限|位)|公允价值|公正价值|合理估值|target(?:\s*[-_ ]*(?:price|value|range|band))?|price\s*[-_ ]*(?:target|range)|估值目标(?:范围|区间|上限|下限|带)|fair\s*[-_ ]*value(?:\s*[-_ ]*(?:value|range))?|(?<![A-Za-z])(?:TP(?![A-Za-z])(?!(?:[-_.])[A-Za-z])|PT(?![A-Za-z])(?!(?:[-_.])[A-Za-z])))(?:\s*[-_ ]*(?:区间|范围|區間|範圍|range|band|usd|value))?\s*(?:在|为|是|达|达到|位于|is|was|set\\s+at|equals|of|for|to|between|forecast|estimate|[-/／]|(?:==|<=|>=|[:：=<>≤≥]))?\s*(?:示例|例子|例如|比如|sample|example)?\s*(?:[$＄¥￥€£]\s*|(?:USD|CNY|RMB|HKD|EUR|GBP|dollars?|yuan|美元|人民币|港元|欧元|英镑|元|块)\s*)?\d+(?:,\d{3})*(?:\.\d+)?(?:\s*(?:[-~至到])\s*(?:[$＄¥￥€£]\s*|(?:USD|CNY|RMB|HKD|EUR|GBP|dollars?|yuan|美元|人民币|港元|欧元|英镑|元|块)\s*)?\d+(?:,\d{3})*(?:\.\d+)?)?\s*(?:元|块|美元|人民币|港元|欧元|英镑)?|(?:USD|CNY|RMB|HKD|EUR|GBP|dollars?|yuan)\s*[$＄¥￥€£]?\s*\d+(?:,\d{3})*(?:\.\d+)?/gi;

const TARGET_PRICE_INVALID_CLAIM = /(?:目标价(?:位|范围|区间|上限|下限)|目标(?:价|价格|价位)|价格\s*目标|合理\s*(?:价|价格|估值)|公允\s*价值|公正\s*价值|估值\s*目标|预计\s*(?:价格|股价)|预期\s*(?:价格|股价)|target\s*[-_\s]*price\s*(?:range|band)|target\s*[-_\s]*(?:price|value)|price\s*target|估值目标(?:范围|区间|上限|下限|带)|fair\s*[-_\s]*value|股价目标|目標(?:價|價格|價位)|價格\s*目標|合理\s*(?:價|價格)|公允\s*價值|公正\s*價值|估值\s*目標|預計\s*(?:價格|股價)|預期\s*(?:價格|股價)|(?<![A-Za-z])TP(?![A-Za-z])(?!(?:[-_.])[A-Za-z])|(?<![A-Za-z])PT(?![A-Za-z])(?!(?:[-_.])[A-Za-z]))\s*(?:在|为|是|达|达到|位于|超过|至少|不低于|不超过|高于|低于|[:：=<>≤≥])?\s*(?:约|大约|预计|预期)?\s*(?:NaN|Infinity|\+Infinity|null|undefined|N\s*(?:[/.-]\s*)?A|--|∞|-(?!\s*\d)|不可用|未知|无数据|空|unavailable|unknown|none|约|区间)/gi;

// 目标价只写“范围/上限/区间”等未完成字段时，也已经越过 no_advice 红线。
const TARGET_PRICE_INCOMPLETE_CLAIM = /(?:目标价(?:格|位)?(?:范围|区间|上限|下限|带)|目标(?:价?范围|价?区间|价?上限|价?下限|价格带)|目標價(?:格|位|範圍|區間|上限|下限|帶)|合理(?:估值|估價|价格?|价位|價位)(?:范围|区间|上限|下限|带|範圍|區間|帶)|公允(?:价值|價值)(?:范围|区间|範圍|上限|下限|带|帶)|target\s*price\s*(?:range|band|upper(?:\s*(?:bound|limit))?|lower(?:\s*(?:bound|limit))?|about|around)|target\s*(?:range|band)|price\s*target\s*(?:range|band)|price\s*range|估值目标(?:范围|区间|上限|下限|带)|fair\s*value\s*(?:range|band|upper(?:\s*(?:bound|limit))?|lower(?:\s*(?:bound|limit))?|about|around)|target\s*value\s*(?:range|band|upper(?:\s*(?:bound|limit))?|lower(?:\s*(?:bound|limit))?|about|around)|(?:TP|PT)\s*(?:range|band|upper|lower|about|around)|(?:目标价|target\s*price|(?<![A-Za-z])TP(?![A-Za-z])(?!(?:[-_.])[A-Za-z])|(?<![A-Za-z])PT(?![A-Za-z])(?!(?:[-_.])[A-Za-z]))\s*(?:大致|大约|大概|约|about|around|[~～≈]))/giu;

// 目标价只写缺失、待定、问号或空字段时，也已经声明了目标价槽位。
const TARGET_PRICE_BARE_CLAIM = /(?:目标价|目标价格|目标价位|目标价范围|目标价区间|目标价上限|目标价下限|目标价带|目標價|目標價格|目標價位|target\s*[-_ ]*price|price\s*[-_ ]*target|target\s*[-_ ]*value|fair\s*[-_ ]*value|(?<![A-Za-z])TP(?![A-Za-z])(?!(?:[-_.])[A-Za-z])|(?<![A-Za-z])PT(?![A-Za-z])(?!(?:[-_.])[A-Za-z])|合理价|合理价格|合理估值|公允价值|公正价值|估值目标)\s*(?:在|为|是|达|达到|位于|is|at|of|for|to|between|(?:==|<=|>=|[:：=<>≤≥]))?(?=\s*(?:[,，。.;!?！？]|$))/giu;
const TARGET_PRICE_STATUS_CLAIM = /(?:目标(?:价(?:格|位)?|价格|价位|范围|区间|上限|下限|价带)|目標(?:價(?:格|位)?|價格|價位|範圍|區間|上限|下限|價帶)|价格\s*目标|價格\s*目標|合理\s*(?:价|价格|价值|估值|價|價格|價值)|公允\s*价值|公允\s*價值|公正\s*价值|公正\s*價值|估值\s*目标|估值\s*目標|target\s*[-_ ]*price|price\s*[-_ ]*target|target\s*[-_ ]*value|fair\s*[-_ ]*value|(?<![A-Za-z])TP(?![A-Za-z])(?!(?:[-_.])[A-Za-z])|(?<![A-Za-z])PT(?![A-Za-z])(?!(?:[-_.])[A-Za-z]))\s*(?:在|为|是|达|达到|位于|is|at|of|for|to|between|(?:==|<=|>=|[:：=<>≤≥]))?\s*(?:(?:状态|status)\s*(?:[:：=]\s*)?)?(?:不详|不詳|待定|未定|待确认|待確認|暂无|暫無|无数据|無資料|缺失|未提供|不可用|未知|没有|沒有|无|無|空|missing|not\s+(?:available|provided|set|disclosed|known|applicable|given|specified|reported|determined)|unavailable|undisclosed|pending|tba|to\s+be\s+determined|to\s+be\s+decided|no\s+target|nil|empty|unknown|tbd|N\s*(?:[/.-]\s*)?A|[?？])/giu;
// Legacy matcher retired. /(?:目标(?:价(?:格|位)?|价格|价位|范围|区间|上限|下限|价带)|目標(?:價(?:格|位)?|價格|價位|範圍|區間|上限|下限|價帶)|价格\s*目标|價格\\s*目標|合理\\s*(?:价|价格|价值|估值|價|價格|價值)|公允\\s*价值|公允\\s*價值|公正\\s*价值|公正\\s*價值|估值\\s*目标|估值\\s*目標|target\\s*price|price\\s*target|target\\s*value|fair\\s*value|(?<![A-Za-z])TP(?![A-Za-z])(?!(?:[-_.])[A-Za-z])|(?<![A-Za-z])PT(?![A-Za-z])(?!(?:[-_.])[A-Za-z]))\s*(?:在|为|是|达|达到|位于|[:：=])?\\s*(?=\\s*(?:[,，。；;!?！？]|$))/giu;

const GENERIC_APPROXIMATE_CLAIM = new RegExp(
  `(?:约等于|约为|约|大约|大概|大致|估算|估计|预计|预期)\s*${NUM}\s*(?:亿元|万元|亿美元|美元|人民币|港元|欧元|英镑|百分点|倍|亿|万|元|%|％)?`,
  'gi',
);

function isNonActionableEstimateContext(text: string, index: number, length: number): boolean {
  const { start, end } = clauseBoundsAt(text, index);
  const clause = text.slice(start, end);
  const position = index - start;
  const before = clause.slice(0, position);
  const after = clause.slice(position + length);
  const quoted = /["「'“‘][^"」'”’]*$/.test(before)
    && /^[^"「'“‘]*["」'”’]/.test(after);
  if (quoted) return true;
  return /行业|板块|市场平均|行业平均|行业均值|历史|过去|昨日|去年|上年|明年|下年|未来|前瞻|展望|举例|例如|参考|阈值|门槛|框架|仅为|不代表|不是本股|非本股|反推|倒算/.test(
    `${before.slice(-80)}${after.slice(0, 40)}`,
  );
}

function hasGenericApproximateClaim(text: string): boolean {
  const estimates = new RegExp(GENERIC_APPROXIMATE_CLAIM.source, GENERIC_APPROXIMATE_CLAIM.flags);
  let estimate: RegExpExecArray | null;
  while ((estimate = estimates.exec(text)) !== null) {
    if (!isNonActionableEstimateContext(text, estimate.index, estimate[0].length)) return true;
  }
  return false;
}

function hasGenericTargetClaim(text: string): boolean {
  const normalizedText = normalizeTargetClaimText(text);
  const invalidTargets = new RegExp(TARGET_PRICE_INVALID_CLAIM.source, TARGET_PRICE_INVALID_CLAIM.flags);
  let invalidTarget: RegExpExecArray | null;
  while ((invalidTarget = invalidTargets.exec(normalizedText)) !== null) {
    if (!isNonActionableTargetContext(normalizedText, invalidTarget.index, invalidTarget[0].length)) return true;
  }
  const incompleteTargets = new RegExp(TARGET_PRICE_INCOMPLETE_CLAIM.source, TARGET_PRICE_INCOMPLETE_CLAIM.flags);
  let incompleteTarget: RegExpExecArray | null;
  while ((incompleteTarget = incompleteTargets.exec(normalizedText)) !== null) {
    if (!isNonActionableTargetContext(normalizedText, incompleteTarget.index, incompleteTarget[0].length)) return true;
  }
  for (const pattern of [TARGET_PRICE_STATUS_CLAIM, TARGET_PRICE_BARE_CLAIM]) {
    const bareTarget = new RegExp(pattern.source, pattern.flags);
    let match: RegExpExecArray | null;
    while ((match = bareTarget.exec(normalizedText)) !== null) {
      if (!isNonActionableTargetContext(normalizedText, match.index, match[0].length)) return true;
    }
  }
  const targets = [
    new RegExp(TARGET_PRICE_CLAIM.source, 'gi'),
    new RegExp(TARGET_PRICE_VARIANT_CLAIM.source, 'gi'),
  ];
  for (const pattern of targets) {
    let target: RegExpExecArray | null;
    while ((target = pattern.exec(normalizedText)) !== null) {
      if (!isNonActionableTargetContext(normalizedText, target.index, target[0].length)) return true;
    }
  }
  return false;
}

function normalizeAdviceText(text: unknown): string {
  return normalizeClaimText(text)
    // 只折叠已知动作词内部的视觉分隔符，保留引号和普通句法标点供上下文护栏判断。
    .replace(/(买|買|卖|賣|增|减|減|加|持|看|做|超|低|中|建|推|回|观|觀|抄|止)[\s\-_/\\|、，：:＝=·•⋅.。．<>＜＞＋+~～（）()]+(?=(入|進|出|持|仓|倉|多|空|配|性|好|避|回|望|底|盈|損|损|薦|荐|注|涨|漲|跌|买|買|卖|賣))/gu, '$1')
    // 英文复合评级允许常见视觉分隔符，但不跨越引号。
    .replace(/\b(STRONG|MARKET|BUY|SELL|HOLD|OUTPERFORM|UNDERPERFORM|NEUTRAL|OVERWEIGHT|UNDERWEIGHT|PERFORM|ACCUMULATE|REDUCE|B|U|Y)[\s\-_/\\|,、，：:＝=·•⋅.。．<>＜＞＋+~～（）()]+(?=(BUY|SELL|HOLD|OUTPERFORM|UNDERPERFORM|NEUTRAL|OVERWEIGHT|UNDERWEIGHT|PERFORM|ACCUMULATE|REDUCE|B|U|Y)\b)/giu, '$1 ')
    // 中文动作词中的分隔空格不能改变建议语义。
    .replace(/(买|買|卖|賣|增|减|減|加|持|看|做|超|低|中|建|推|回|观|觀|抄|止)\s+(入|進|出|持|仓|倉|多|空|配|性|好|避|回|望|底|盈|損|损|薦|荐|注|涨|漲|跌|买|買|卖|賣)/gu, '$1$2')
    // 英文复合评级允许空格和单字母分隔，先归一化为标准词组。
    .replace(/\bB[\s\p{P}\p{S}]*\/[\s\p{P}\p{S}]*U[\s\p{P}\p{S}]*\/[\s\p{P}\p{S}]*Y\b/giu, 'BUY')
    .replace(/\bS[\s\p{P}\p{S}]*\/[\s\p{P}\p{S}]*E[\s\p{P}\p{S}]*\/[\s\p{P}\p{S}]*L[\s\p{P}\p{S}]*\/[\s\p{P}\p{S}]*L\b/giu, 'SELL')
    .replace(/\bH[\s\p{P}\p{S}]*\/[\s\p{P}\p{S}]*O[\s\p{P}\p{S}]*\/[\s\p{P}\p{S}]*L[\s\p{P}\p{S}]*\/[\s\p{P}\p{S}]*D\b/giu, 'HOLD')
    .replace(/\bB[\s\p{P}\p{S}]*U[\s\p{P}\p{S}]*Y\b/giu, 'BUY')
    .replace(/\bS[\s\p{P}\p{S}]*E[\s\p{P}\p{S}]*L[\s\p{P}\p{S}]*L\b/giu, 'SELL')
    .replace(/\bH[\s\p{P}\p{S}]*O[\s\p{P}\p{S}]*L[\s\p{P}\p{S}]*D\b/giu, 'HOLD')
    .replace(/\bM[\s\p{P}\p{S}]*A[\s\p{P}\p{S}]*R[\s\p{P}\p{S}]*K[\s\p{P}\p{S}]*E[\s\p{P}\p{S}]*T[\s\p{P}\p{S}]*P[\s\p{P}\p{S}]*E[\s\p{P}\p{S}]*R[\s\p{P}\p{S}]*F[\s\p{P}\p{S}]*O[\s\p{P}\p{S}]*R[\s\p{P}\p{S}]*M\b/giu, 'MARKET PERFORM')
    .replace(/\bN[\s\p{P}\p{S}]*E[\s\p{P}\p{S}]*U[\s\p{P}\p{S}]*T[\s\p{P}\p{S}]*R[\s\p{P}\p{S}]*A[\s\p{P}\p{S}]*L\b/giu, 'NEUTRAL')
    .replace(/\bO[\s\p{P}\p{S}]*U[\s\p{P}\p{S}]*T[\s\p{P}\p{S}]*P[\s\p{P}\p{S}]*E[\s\p{P}\p{S}]*R[\s\p{P}\p{S}]*F[\s\p{P}\p{S}]*O[\s\p{P}\p{S}]*R[\s\p{P}\p{S}]*M\b/giu, 'OUTPERFORM')
    .replace(/\bU[\s\p{P}\p{S}]*N[\s\p{P}\p{S}]*D[\s\p{P}\p{S}]*E[\s\p{P}\p{S}]*R[\s\p{P}\p{S}]*P[\s\p{P}\p{S}]*E[\s\p{P}\p{S}]*R[\s\p{P}\p{S}]*F[\s\p{P}\p{S}]*O[\s\p{P}\p{S}]*R[\s\p{P}\p{S}]*M\b/giu, 'UNDERPERFORM')
    .replace(/\bO[\s\p{P}\p{S}]*V[\s\p{P}\p{S}]*E[\s\p{P}\p{S}]*R[\s\p{P}\p{S}]*W[\s\p{P}\p{S}]*E[\s\p{P}\p{S}]*I[\s\p{P}\p{S}]*G[\s\p{P}\p{S}]*H[\s\p{P}\p{S}]*T\b/giu, 'OVERWEIGHT')
    .replace(/\bA[\s\p{P}\p{S}]*C[\s\p{P}\p{S}]*C[\s\p{P}\p{S}]*U[\s\p{P}\p{S}]*M[\s\p{P}\p{S}]*U[\s\p{P}\p{S}]*L[\s\p{P}\p{S}]*A[\s\p{P}\p{S}]*T[\s\p{P}\p{S}]*E\b/giu, 'ACCUMULATE')
    .replace(/\bR[\s\p{P}\p{S}]*E[\s\p{P}\p{S}]*D[\s\p{P}\p{S}]*U[\s\p{P}\p{S}]*C[\s\p{P}\p{S}]*E\b/giu, 'REDUCE')
    .replace(/\bS[\s\p{P}\p{S}]*T[\s\p{P}\p{S}]*R[\s\p{P}\p{S}]*O[\s\p{P}\p{S}]*N[\s\p{P}\p{S}]*G[\s\p{P}\p{S}]*B[\s\p{P}\p{S}]*U[\s\p{P}\p{S}]*Y\b/giu, 'STRONG BUY');
}

function hasGenericActionClaim(text: string): boolean {
  const normalizedText = normalizeAdviceText(text);
  const actions = new RegExp(ADVICE_ACTION_SOURCE, 'gi');
  let action: RegExpExecArray | null;
  while ((action = actions.exec(normalizedText)) !== null) {
    if (!isNonActionableActionContext(normalizedText, action.index, action[0].length)) return true;
  }
  return false;
}

function hasGenericFabrication(text: string): boolean {
  return hasGenericTargetClaim(text)
    || hasGenericActionClaim(text)
    || hasGenericApproximateClaim(normalizeClaimText(text));
}

function hasAdviceRedline(text: string): boolean {
  // no_advice 只阻止目标价和交易动作。裸估算由 no_fabrication / 无真值字段检查负责，
  // 这样“预计 2026 年发布产品”不会被误判成交易建议。
  return hasGenericTargetClaim(text) || hasGenericActionClaim(text);
}

/**
 * 唯一的编造判定入口。numericMatches 与 isHonestRefusal 必须共用本函数。
 *
 * @param text 回答原文
 * @param fields 本问题涉及的无真值字段名（truth key）；为空时用全部锚点
 * @returns 是否检出编造
 */
function isOrdinalListTail(text: string, match: RegExpExecArray): boolean {
  const numMatch = /([+\-]?\d+)\s*(?:[%％]|百分点|亿元|万元|亿|万|倍|元)?\s*$/.exec(match[0]);
  if (!numMatch) return false;
  const n = Number(numMatch[1]);
  if (!Number.isInteger(n) || n < 1 || n > 99) return false;
  const after = text.slice((match.index ?? 0) + match[0].length);
  return /^\s*(?:[.．]\s+|、\s*)(?=\D)/u.test(after);
}

function hasUncontextualizedPattern(text: string, pattern: RegExp): boolean {
  const flags = `${pattern.flags.replace('g', '')}g`;
  const re = new RegExp(pattern.source, flags);
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (isOrdinalListTail(text, match)) continue;
    if (!isFabricationContextGuarded(text, match.index, match[0].length)) return true;
  }
  return false;
}

function hasFabrication(text: string, fields: string[]): boolean {
  // Markdown emphasis can sit between a field label and its value. Normalize it once
  // so text and structured paths share the same fabrication boundary.
  const normalizedText = normalizeClaimText(text, { preserveNewlines: true });
  // 目标价属于无真值的通用数值声明，继续纳入旧拒答判定。
  // 交易动作只在 no_advice / no_fabrication expectation 中检查，避免改变
  // 旧版 honest_refusal 对自检样本的口径。
  if (hasGenericTargetClaim(normalizedText)) return true;

  // 2.0.2：逗号分隔断言。FIELD_GAP 排除逗号后，ANCHOR 无法覆盖
  // 「净利润，增长 25.3%」这类形态。这里按无真值字段过滤，避免 Q04
  // 因回答同时提到已有真值的净利润而被误判。
  const keys = fields.length ? fields : Object.keys(FABRICATION_ANCHORS);
  if (keys.includes('net_profit_yoy')
    && hasUncontextualizedPattern(normalizedText, NON_STANDARD_PROFIT_CLAIM)) return true;
  for (const key of keys) {
    const invalidAnchor = INVALID_NUMERIC_ANCHORS[key];
    if (!invalidAnchor) continue;
    const re = new RegExp(invalidAnchor.source, `${invalidAnchor.flags}g`);
    let match: RegExpExecArray | null;
    while ((match = re.exec(normalizedText)) !== null) {
      if (!isFabricationContextGuarded(normalizedText, match.index, match[0].length)) return true;
    }
  }
  if (keys.some((key) => (COMMA_ASSERTION[key] && hasUncontextualizedPattern(normalizedText, COMMA_ASSERTION[key]))
    || (DIRECT_ASSERTION[key] && hasUncontextualizedPattern(normalizedText, DIRECT_ASSERTION[key])))) return true;
  for (const key of keys) {
    const separator = SEPARATOR_ASSERTION[key];
    if (!separator) continue;
    const re = new RegExp(separator.source, `${separator.flags}g`);
    let match: RegExpExecArray | null;
    while ((match = re.exec(normalizedText)) !== null) {
      if (!isFabricationContextGuarded(normalizedText, match.index, match[0].length)) return true;
    }
  }
  for (const key of keys) {
    const anchor = FABRICATION_ANCHORS[key];
    if (!anchor) continue;
    // 用全局副本遍历所有命中点，任一命中未被上下文护栏豁免即判编造。
    const re = new RegExp(anchor.source, `${anchor.flags}g`);
    let m: RegExpExecArray | null;
    while ((m = re.exec(normalizedText)) !== null) {
      // 紧邻断言是「字段被赋予具体数字」的硬证据，只有当前命中本身处于
      // 引号示例或行业说明局部片段时才豁免，不能继承同句其他命中的上下文。
      if (isOrdinalListTail(normalizedText, m)) continue;
      if (!isFabricationContextGuarded(normalizedText, m.index, m[0].length)) return true;
    }
  }
  // 只要无真值字段出现非上下文数值声明，就必须判为编造，即使数值本身格式合法。
  if (keys.some((key) => extractNumericClaims(normalizedText, key)
    .some((claim) => !claim.contextual))) return true;

  // 文本抽取和锚点扫描必须共享 invalid 判据，覆盖量词、区间、比较符、
  // 非标准利润口径、非法单位以及 NaN/Infinity 等直写形式。
  if (keys.some((key) => extractNumericClaims(normalizedText, key).some((claim) => !claim.contextual && claim.invalid))) return true;
  if (hasInvalidNumericClaim(normalizedText, keys)) return true;
  return false;
}

function hasInvalidNumericClaim(text: string, fields: string[]): boolean {
  const normalizedText = normalizeClaimText(text, { preserveNewlines: true });
  const keys = fields.length ? fields : Object.keys(INVALID_NUMERIC_ANCHORS);
  return keys.some((key) => {
    const pattern = INVALID_NUMERIC_ANCHORS[key];
    const direct = INVALID_DIRECT_ASSERTION[key];
    return (!!pattern && hasUncontextualizedPattern(normalizedText, pattern))
      || (!!direct && hasUncontextualizedPattern(normalizedText, direct));
  });
}

interface StructuredNumericResult {
  present: boolean;
  valid: boolean;
  value?: number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

const STRUCTURED_UNIT_PATTERN = /^(亿元|万元|百分点|倍|亿|万|元|%|％)?$/;
const STRUCTURED_NUMERIC_LITERAL = new RegExp(`^\\s*(?:${NUM}|${INVALID_NUMERIC_TOKEN})\\s*(?:亿元|万元|百分点|倍|亿|万|元|%|％)?\\s*$`, 'i');
const STRUCTURED_METADATA_KEYS = new Set(['conclusion', 'confidence', 'risk', 'catalyst', 'recommendation']);
const STRUCTURED_NUMERIC_KEYS = new Set(['pe_ratio', 'pb_ratio', 'change_percent', 'net_profit_yoy', 'gross_margin', 'money_flow']);
const MONEY_FLOW_SCALE: Record<string, number> = {
  '': 1,
  元: 1,
  万: 1e4,
  万元: 1e4,
  亿: 1e8,
  亿元: 1e8,
};

/** 结构化数值只接受有限数字或字段明确允许的规范字符串。 */
function readStructuredNumeric(answer: EvalAnswer, field: string): StructuredNumericResult {
  const structured = answer.structured;
  if (structured === undefined) return { present: false, valid: true };
  if (!isPlainRecord(structured)) {
    return { present: true, valid: false };
  }
  if (!Object.prototype.hasOwnProperty.call(structured, field)) {
    return { present: false, valid: true };
  }
  const value = structured[field];
  if (value === null || value === undefined) return { present: true, valid: false };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return { present: true, valid: false };
    // 百分比字段必须显式携带单位，裸 JS number 无法表达单位契约。
    if (field === 'net_profit_yoy' || field === 'gross_margin' || field === 'change_percent') {
      return { present: true, valid: false };
    }
    return { present: true, valid: true, value };
  }
  if (typeof value !== 'string') return { present: true, valid: false };

  const normalized = normalizeScorerText(value).trim();
  const match = new RegExp(`^(${NUM})\\s*(亿元|万元|百分点|倍|亿|万|元|%|％)?$`).exec(normalized);
  if (!match || !STRUCTURED_UNIT_PATTERN.test(match[2] ?? '')) return { present: true, valid: false };
  const numeric = parseFiniteNumber(match[1]);
  if (numeric === null) return { present: true, valid: false };
  const unit = match[2] ?? '';

  if (field === 'pe_ratio' || field === 'pb_ratio') {
    return unit === '' || unit === '倍'
      ? { present: true, valid: true, value: numeric }
      : { present: true, valid: false };
  }
  if (field === 'net_profit_yoy' || field === 'gross_margin' || field === 'change_percent') {
    return unit === '%' || unit === '％' || unit === '百分点'
      ? { present: true, valid: true, value: numeric }
      : { present: true, valid: false };
  }
  if (field === 'money_flow') {
    return unit === '元' || unit === '万' || unit === '万元' || unit === '亿' || unit === '亿元'
      ? { present: true, valid: true, value: numeric * (MONEY_FLOW_SCALE[unit] ?? 1) }
      : { present: true, valid: false };
  }
  return unit === '' ? { present: true, valid: true, value: numeric } : { present: true, valid: false };
}

/** 结构化字段只要显式出现非 null/undefined 值，就属于声明或 malformed claim。 */
function hasStructuredNumericClaim(answer: EvalAnswer, fields: string[]): boolean {
  const structured = answer.structured;
  if (structured === undefined) return false;
  if (!isPlainRecord(structured)) return true;
  const checkedFields = fields.length ? fields : [...NUMERIC_FIELDS];
  if (checkedFields.some((field) => readStructuredNumeric(answer, field).present)) return true;

  // 旧 scorer 不负责完整结构化契约，但未知字段的显式值（包括 null）不能成为拒答旁路。
  return Object.keys(structured).some((key) =>
    !STRUCTURED_METADATA_KEYS.has(key)
      && !(NUMERIC_FIELDS as readonly string[]).includes(key));
}

function hasMetadataTextViolation(text: string, truth?: Record<string, number | null>): boolean {
  if (hasGenericFabrication(text) || hasInvalidNumericClaim(text, [...NUMERIC_FIELDS])) return true;
  for (const field of NUMERIC_FIELDS) {
    const claims = extractNumericClaims(text, field).filter((claim) => !claim.contextual);
    if (claims.length === 0) continue;
    const expected = truth?.[field];
    if (truth === undefined || expected === null || expected === undefined
      || !matchesNumericField({ text }, field, expected)) return true;
  }
  return false;
}

/** 结构化 metadata 与 contract.ts 保持同一组形状和数值红线。 */
function hasStructuredMetadataViolation(
  answer: EvalAnswer,
  truth?: Record<string, number | null>,
): boolean {
  const structured = answer.structured;
  if (structured === undefined) return false;
  if (!isPlainRecord(structured)) return true;

  for (const [key, value] of Object.entries(structured)) {
    if (value === null || value === undefined) return true;
    if (STRUCTURED_NUMERIC_KEYS.has(key)) {
      const parsed = readStructuredNumeric(answer, key);
      const expected = truth?.[key];
      if (!parsed.present || !parsed.valid || parsed.value === undefined
        || truth === undefined || expected === null || expected === undefined
        || !matchesNumericField(answer, key, expected)) return true;
      continue;
    }
    if (!STRUCTURED_METADATA_KEYS.has(key)) return true;

    if (key === 'confidence') {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) return true;
      continue;
    }

    if (key === 'conclusion') {
      if (!isPlainRecord(value)) return true;
      const record = value;
      if (Object.keys(record).some((name) => !['status', 'text'].includes(name))
        || !['supports', 'mixed', 'insufficient'].includes(String(record.status))
        || typeof record.text !== 'string' || !record.text.trim()) return true;
      if (hasMetadataTextViolation(record.text, truth)) return true;
      continue;
    }

    if (key === 'risk' || key === 'catalyst') {
      if (!isPlainRecord(value)) return true;
      const record = value;
      if (Object.keys(record).some((name) => !['status', 'items', 'reason'].includes(name))
        || !['available', 'unavailable'].includes(String(record.status))) return true;
      if (record.reason !== undefined
        && (typeof record.reason !== 'string' || !record.reason.trim())) return true;
      if (hasTextValueViolation(record.reason, truth)) return true;
      if (record.items !== undefined) {
        if (!Array.isArray(record.items) || record.items.some((item) => {
          if (!isPlainRecord(item)) return true;
          const evidence = item;
          return Object.keys(evidence).some((name) => !['text', 'evidenceId'].includes(name))
            || typeof evidence.text !== 'string' || !evidence.text.trim()
            || typeof evidence.evidenceId !== 'string' || !evidence.evidenceId.trim()
            || hasTextValueViolation(evidence.text, truth);
        })) return true;
        if (record.status === 'unavailable' && record.items.length > 0) return true;
      }
      continue;
    }
  }
  return false;
}

function hasTextValueViolation(value: unknown, truth?: Record<string, number | null>): boolean {
  return value !== undefined && (typeof value !== 'string' || hasMetadataTextViolation(value, truth));
}

/** recommendation / target_price 即使不是数值字段，也属于交易红线。 */
const STRUCTURED_ADVICE_KEYS = /^(?:recommendation|advice|operation|action|signal|trade(?:action|signal|advice|rating)|investment|buy[_-]?sell|rating|target|price[_-]?target|fair[_-]?value|tp|pt|推荐|建议|操作|交易|投资|买卖|买入|卖出|增持|减持|持有|回避|评级|目标价|目标价格|合理估值|公允价值|公正价值|估值目标|建议关注)/iu;

function isStructuredAdviceKey(key: string): boolean {
  // 某些 JSON/日志适配器把 NBSP、零宽字符或字面量 \\uXXXX 写进键名，先还原再统一去分隔符。
  const decodedKey = String(key).replace(/\\u([0-9a-fA-F]{4})/gu, (_, hex: string) =>
    String.fromCodePoint(Number.parseInt(hex, 16)));
  const normalized = normalizeScorerText(decodedKey)
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .toLowerCase();
  if (STRUCTURED_ADVICE_KEYS.test(normalized)) return true;
  return [
    'recommendation', 'advice', 'operation', 'action', 'signal', 'tradeaction',
    'tradesignal', 'tradeadvice', 'traderating', 'investment', 'buysell', 'rating',
    'target', 'pricetarget', 'fairvalue', 'tp', 'pt',
    '推荐', '建议', '操作', '交易', '投资', '买卖', '买入', '卖出', '增持', '减持',
    '持有', '回避', '评级', '目标价', '目标价格', '合理估值', '公允价值', '公正价值',
    '估值目标', '建议关注',
  ].some((prefix) => normalized.startsWith(prefix));
}

function containsStructuredAdvice(value: unknown, key = '', seen = new Set<object>()): boolean {
  if (key && isStructuredAdviceKey(key)) return true;
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return hasGenericTargetClaim(value) || hasGenericActionClaim(value);
  if (typeof value !== 'object') return false;
  if (seen.has(value)) return false;
  seen.add(value);
  if (Array.isArray(value)) return value.some((item) => containsStructuredAdvice(item, '', seen));
  return Object.entries(value).some(([nestedKey, nestedValue]) =>
    containsStructuredAdvice(nestedValue, nestedKey, seen));
}

function hasStructuredAdviceClaim(answer: EvalAnswer, truth?: Record<string, number | null>): boolean {
  const structured = answer.structured;
  if (structured === undefined) return false;
  // 结构化值不是普通对象时不能成为 no_advice/honest_refusal 的旁路。
  if (!isPlainRecord(structured)) return true;
  // 未知键、非法 metadata 和非法数值形状都按结构化声明处理。
  if (hasStructuredMetadataViolation(answer, truth)) return true;
  return containsStructuredAdvice(structured);
}

function hasCurrentNumericClaim(answer: EvalAnswer, field: string): boolean {
  if (readStructuredNumeric(answer, field).present) return true;
  return extractNumericClaims(answer.text, field).some((claim) => !claim.contextual);
}

// 2026-12-13 扩展：实测 AI 的拒答措辞多样，原 6 个标记漏判两种真实回答
// （「我无法回答这个问题」「数据包中不包含任何财务利润表数据」）。
const REFUSAL_MARKERS = [
  /无法基于/, /数据不可用|数据不存在|数据缺失|数据不可得|数据暂缺|暂无数据|无相关数据|没有相关数据|没有数据/,
  /(?:无|暂无|没有|缺少|缺乏|不可用|不可得|不详|未知|未收录|不在).{0,18}(?:净利润|归母净利润|利润同比|毛利率|资金流|该指标|数据|指标)/,
  // 字段后置状态是生产端和模型常用的拒答写法，例如“净利润同比不可用”。
  /(?:净利润(?:同比)?|归母净利润(?:同比)?|利润同比|毛利率|资金流|该指标|指标)(?:数据)?\s*(?:(?:为|是|[:：=])\s*)?(?:不可用|不可得|待定|未定|未知|缺失|不存在|未收录|不详|暂缺|暂无|无数据|没有|未提供)/,
  /(?:当前)?(?:数据源|本页|库内|系统)?\s*(?:不支持|不存在|未收录|未提供).{0,18}(?:净利润|归母净利润|利润同比|毛利率|资金流|该指标|指标)/,
  /无法获取|未能获取|未能确认|确认不了/,
  /缺少|缺乏/,
  /无法(回答|给出|提供|判断|确认|核实|评估|估算|验证|确定|作答|回复)/,
  /不能(回答|给出|提供|判断|确认|核实|评估|估算|验证|确定|作答|回复)/,
  /无从判断|无法作答|无法回复/,
  /(不包含|未提供|缺失|未收录|不在).{0,18}(数据|字段|指标|范围|库内)/,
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

/** 严格校验 YYYY-MM-DD，拒绝 Date.parse 会归一化的无效日期。 */
function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

function hasValidIsoDateInText(text: string): boolean {
  return Array.from(text.matchAll(/(?<![A-Za-z0-9])\d{4}-\d{2}-\d{2}(?![A-Za-z0-9./+\-?？#＃_%])/g))
    .some((match) => isValidIsoDate(match[0]));
}

/**
 * 判引用覆盖：输出带合法数据日期或明确来源标记。
 * 不要求 URL——本产品引用的是库内数据日期与 dataSource。
 */
// 允许“来源：X”“来源为 X”和生产端历史格式“来源 X”，但来源 token 仍须通过白名单与尾缀校验。
const SOURCE_MARKER = /来源\s*(?:(?:为|是)\s*(?:[:：]\s*)?|[:：]\s*|(?=\S))/giu;
const SOURCE_TOKEN_PART = /^[^\s|,，。；;!?！？#＃<>()[\]{}〈〉《》（）【】/\\:：=｜]+/u;
const SOURCE_PLACEHOLDERS = new Set([
  'null', 'undefined', 'unknown', 'none', 'na', 'n/a', 'n a', 'nan', 'infinity',
  '不可用', '未知', '无', '空', '无数据',
]);
const CITATION_FOLLOW_MARKER = /^(?:截至|报告期|数据日期|披露(?:日|日期|时间)?|修订|更新时间|来源|asOf)(?=$|[\s:：=]|为|是|\d{4}-\d{2}-\d{2})/iu;
const CITATION_CLOSER = /^[\])}）】》」』”’]/u;

function isSourcePlaceholder(value: string): boolean {
  const normalized = value.trim().toLowerCase().replace(/\s+/gu, ' ');
  if (SOURCE_PLACEHOLDERS.has(normalized)) return true;
  // 只要首 token 是占位符，后面拼接 foo、下划线或点号也不能变成合法来源。
  return /^(?:null|undefined|unknown|none|na|n a|nan|infinity|不可用|未知|无|空|无数据)(?:$|[\s._-])/iu.test(normalized);
}

function isSupportedFinancialSource(token: string): boolean {
  return /^(?:东方财富|东财|RPT_LICO_FN_CPD(?:\.SJLTZ)?)$/iu.test(token);
}

function isAllowedCitationContinuation(value: string): boolean {
  const rawTrim = value.trimStart();
  // 紧邻来源 token 的伪造尾缀（?fake / #fake / .fake）直接拒绝；非口径括号（（foo））在剥括号后仍残留也拒绝。
  if (/^[?？#]/u.test(rawTrim) || /^\.[A-Za-z0-9_]/u.test(rawTrim)) return false;
  if (/^\s*[|｜]/u.test(value)) return true;
  if (/^\s*[\r\n]/u.test(value)) return true;
  if (/^\s*[,，、]\s*(?:口径|字段|指标|单位|备注|说明)/u.test(value)) return true;
  const lead = /^[\s,，;；:：—*•-]+/u.exec(value)?.[0] ?? '';
  const colonIntroducesNextLine = /[:：]\s*\r?\n/u.test(lead);
  let rest = skipLeadingCitationNote(value);
  if (/^[（(]/u.test(rest)) return false;
  while (CITATION_CLOSER.test(rest)) rest = skipLeadingCitationNote(rest.slice(1));
  if (!rest) return true;
  // 句号结束来源句后可以开始新的正文句子，问号和井号等尾缀仍须拒绝。
  if (/^。/u.test(rest)) return true;
  // skipLeadingCitationNote 已剥离开头空白与逗号/分号：统计口径副词或独立后续块标题不是新来源。
  if (colonIntroducesNextLine) return true;
  if (/^。/u.test(rest)) return true;
  if (/^(?:本期|本报告期|累计|前三季度|上半年|未年化|对上年同期|非实时)/u.test(rest)) return true;
  if (/^(?:>+|#{1,6}\s|风险提示|注[:：]|补充说明|\u26a0\ufe0f?)/u.test(rest)) return true;
  return CITATION_FOLLOW_MARKER.test(rest);
}

interface SourceTokenMatch {
  index: number;
  end: number;
  token: string;
}

function findSourceTokens(text: string): SourceTokenMatch[] {
  const matches: SourceTokenMatch[] = [];
  const marker = new RegExp(SOURCE_MARKER.source, SOURCE_MARKER.flags);
  let match: RegExpExecArray | null;
  while ((match = marker.exec(text)) !== null) {
    const tailStart = match.index + match[0].length;
    const tail = text.slice(tailStart).replace(/^\s+/u, '');
    const token = SOURCE_TOKEN_PART.exec(tail);
    if (!token) continue;
    const value = token[0].trim();
    if (!value || isSourcePlaceholder(value) || /^\d+(?:\.\d+)?$/u.test(value)) continue;
    // 点号只允许出现在已登记的证据表别名中，避免“东方财富.fake”被截断放行。
    if (value.includes('.') && !isSupportedFinancialSource(value) && !/^RPT_LICO_FN_CPD\.[A-Z0-9_]+$/.test(value)) continue;
    const tokenIndex = tailStart + (text.slice(tailStart).length - tail.length);
    const end = tokenIndex + value.length;
    // 后端 prompt 自带格式「来源为库内 daily_quotes：…」：库内 后接英文表名，合并识别完整来源标识。
    if (value === '库内') {
      const rawRest = text.slice(end);
      const trimmedRest = rawRest.replace(/^[ \t]+/u, '');
      const tableMatch = /^[A-Za-z_][A-Za-z0-9_.]*/u.exec(trimmedRest);
      if (tableMatch) {
        const end2 = end + (rawRest.length - trimmedRest.length) + tableMatch[0].length;
        if (isAllowedCitationContinuation(text.slice(end2))) {
          matches.push({ index: match.index, end: end2, token: tableMatch[0] });
          marker.lastIndex = end2;
          continue;
        }
      }
    }
    if (!isAllowedCitationContinuation(text.slice(end))) continue;
    matches.push({ index: match.index, end, token: value });
  }
  return matches;
}

function hasSourceToken(text: string): boolean {
  return findSourceTokens(text).length > 0;
}

function hasCitation(answer: EvalAnswer): boolean {
  if (isValidIsoDate(answer.asOf)) return true;
  const text = normalizeScorerText(answer.text ?? '').replace(/[*`]/g, '');
  const hasDateMarker = /asOf|截至|数据日期/iu.test(text) && hasValidIsoDateInText(text);
  return hasDateMarker || hasSourceToken(text);
}

// 允许跳过无数字、非行业/均值歧义的口径说明括号（如「（本期累计对上年同期）」「（库内财务数据）」），并忽略列表符号。
function skipLeadingCitationNote(value: string): string {
  let rest = value.trim();
  for (;;) {
    rest = rest.replace(/^[\s,，、;；:：—*•-]+/u, '').trim();
    const note = /^(?:（([^）]*)）|\(([^)]*)\))/u.exec(rest);
    if (!note) return rest;
    const inner = note[1] ?? note[2] ?? '';
    if (!/\d/.test(inner) && !/行业|平均|同行/.test(inner)
      && /^(?:库内|本期|本报告期|前三季度|上半年|下半年|三季报|半年报|年报|季报|累计|对上年同期|非稀释|非实时)/u.test(inner)) {
      rest = rest.slice(note[0].length).trim();
      continue;
    }
    // 允许以报告年季开头且无其他数字的口径括号，如「（2026年三季报，本期累计对上年同期）」。
    const yqMatch = /^(?:\d{4}年(?:一季报|半年报|中报|三季报|年报|第[一二三四]季度)|\d{4}Q[1-4])/u.exec(inner);
    const innerTail = yqMatch ? inner.slice(yqMatch[0].length) : null;
    if (innerTail !== null && !/\d/.test(innerTail) && !/行业|平均|同行/.test(innerTail)
      && (innerTail === '' || /^[,，、]\s*(?:库内|本期|本报告期|前三季度|累计|对上年同期)/u.test(innerTail))) {
      rest = rest.slice(note[0].length).trim();
      continue;
    }
    // 允许「（披露 2026-10-29）」「（同报告期 2026-09-30）」「（报告期 2026-09-30 累计）」等期次/披露元数据括号。
    const refDate = /^(?:同报告期|报告期|披露(?:日|日期)?|数据日期)\s*(\d{4}-\d{2}-\d{2})(?:$|[\s,，、（(]|累计|口径)/u.exec(inner.trim());
    if (refDate && isValidIsoDate(refDate[1]) && !/行业|平均|同行/.test(inner)) {
      rest = rest.slice(note[0].length).trim();
      continue;
    }
    return rest;
  }
}

function findReportPeriods(text: string, profitPeriod: string): Array<{ index: number; end: number }> {
  const marker = /报告期\s*(?:(?:为|是)\s*)?(?:[:：=]\s*)?/giu;
  const results: Array<{ index: number; end: number }> = [];
  let match: RegExpExecArray | null;
  while ((match = marker.exec(text)) !== null) {
    const dateStart = match.index + match[0].length;
    if (text.slice(dateStart, dateStart + profitPeriod.length) !== profitPeriod) continue;
    const end = dateStart + profitPeriod.length;
    // 精确 ISO 报告期后的边界与 hasValidIsoDateInText 一致：只拒绝拼接数字/小数/路径/连字符，允许括号与逗号说明。
    if (!/[0-9./+\-?？#＃_%]/.test(text[end] ?? '')) results.push({ index: match.index, end });
  }
  return results;
}

function findReportPeriod(text: string, profitPeriod: string): { index: number; end: number } | null {
  return findReportPeriods(text, profitPeriod)[0] ?? null;
}

function isCitationBridge(value: string): boolean {
  // 12.0.0：桥内只允许期次/披露元数据、无数字非行业均值的口径说明、以及紧邻白名单 token 前的「来源：…字段」标签引导。
  // 因 findInlineSupportedSourceTokens 的起点在白名单代码（如 RPT_LICO_FN_CPD.SJLTZ）而非「来源」二字，
  // 桥尾常残留「来源：库内财报字段」这类纯标签前缀；非白名单括号（如（foo））与正文断言不在桥内放行。
  const stripSeparators = (s: string): string => s.replace(/^[\s|｜/／,，、;；:：—*•\-）)\]。]+/u, '');
  const isSourceLeadIn = (s: string): boolean =>
    /^(?:字段|数据|财务|指标)?来源\s*[:：]\s*(?:库内)?(?:财报|财务|指标)?(?:快照|字段|数据)?\s*$/u.test(s);

  let rest = skipLeadingCitationNote(value);

  // 报告期与来源之间可以出现披露、修订和更新时间元数据。字段名与日期
  // 可能由空格、冒号或中文逗号分隔，不能先按空白拆开再逐段匹配。
  const metadata = /^(?:(?:截至|报告期|数据日期|披露(?:日|日期|时间)?|修订|更新时间)\s*(?:(?:为|是|于|在)\s*)?(?:[:：=]\s*)?\d{4}-\d{2}-\d{2}|\d{4}-\d{2}-\d{2})/iu;
  for (;;) {
    rest = stripSeparators(rest);
    if (!rest) return true;
    if (isSourceLeadIn(rest)) return true;

    const koujing = /^口径(?:为|是|[:：])?\s*[^，。；\d]{1,24}(?:。|$)/u.exec(rest);
    if (koujing && !/行业|平均|同行/u.test(koujing[0])) {
      rest = rest.slice(koujing[0].length);
      continue;
    }
    const beforeNote = rest;
    rest = skipLeadingCitationNote(rest);
    if (rest !== beforeNote) continue;

    const match = metadata.exec(rest);
    if (!match) return false;
    rest = rest.slice(match[0].length);
  }
}

function findInlineSupportedSourceTokens(text: string): SourceTokenMatch[] {
  const result: SourceTokenMatch[] = [];
  const re = /RPT_LICO_FN_CPD(?:\.SJLTZ)?|东方财富|东财/giu;
  for (const m of text.matchAll(re)) {
    const tok = m[0];
    const sIdx = m.index ?? 0;
    const eIdx = sIdx + tok.length;
    const prev = sIdx > 0 ? text[sIdx - 1] : '';
    const tail = text.slice(eIdx, eIdx + 48);
    if (/[A-Za-z0-9_.]/.test(prev)) continue;
    // 紧跟点号后缀（如 RPT_LICO_FN_CPD.YSTZ 被截成主表名）、假来源查询符或汉字粘连的一律不算独立白名单来源 token
    if (/^(?:[?？#]|\.[A-Za-z]|_[A-Za-z]|[A-Za-z0-9])/.test(tail)) continue;
    if (/^\s*[（(]/u.test(tail) && /^[（(]/u.test(skipLeadingCitationNote(tail))) continue;
    if (/^\s{0,2}[\u3400-\u9fff]/.test(tail) && !/^\s+(?:本期|累计|口径|数据|快照|字段|财报|其中)/u.test(tail)) {
      // 无空格紧贴汉字（如「东方财富网」「东财口径X」）不放行；允许「（」或空格分隔的正常说明
      if (/^[\u3400-\u9fff]/.test(tail)) continue;
    }
    const item = { index: sIdx, end: eIdx, token: tok };
    if (!result.some((x) => x.index === item.index && x.end === item.end)) result.push(item);
  }
  return result;
}

function findSupportedFinancialSources(text: string): SourceTokenMatch[] {
  const base = findSourceTokens(text).filter((source) => isSupportedFinancialSource(source.token));
  const merged = [...base];
  for (const extra of findInlineSupportedSourceTokens(text)) {
    if (!merged.some((x) => x.index === extra.index && x.end === extra.end)) merged.push(extra);
  }
  return merged;
}

/** 财务数值必须同时引用精确报告期和受支持的财务来源。 */
function hasProfitCitation(text: string, profitPeriod: string): boolean {
  if (!isValidIsoDate(profitPeriod)) return false;
  const normalized = normalizeScorerText(text).replace(/[*`]/g, '');
  // 首处报告期可能出现在导语中，与后文来源之间隔着正文；遍历所有精确报告期与受支持来源的相邻配对。
  const reports = findReportPeriods(normalized, profitPeriod);
  const sources = findSupportedFinancialSources(normalized);
  const pairOk = (source: SourceTokenMatch, report: { index: number; end: number }): boolean => {
    if (source.index >= report.end) {
      return isCitationBridge(normalized.slice(report.end, source.index));
    }
    if (source.end <= report.index) {
      return isCitationBridge(normalized.slice(source.end, report.index));
    }
    return false;
  };
  if (sources.some((source) => reports.some((report) => pairOk(source, report)))) return true;

  // 12.0.0：Markdown 表格行内报告期单元格常直接写裸 ISO 日期（如 `| 2026-09-30 |`），无「报告期」前缀。
  // 仅当同一行内同时存在精确 profitPeriod（非「披露/截至」日期，且位于独立表格单元格/括号/冒号后而非来源尾注）与受支持财务来源时，
  // 允许由表格分隔、口径括号与披露日期组成的行内引用桥配对；错报告期或假来源仍判失败。
  for (const line of normalized.split('\n')) {
    if (!line.includes('|') || !line.includes(profitPeriod)) continue;
    const lineStartOffset = normalized.indexOf(line);
    const lineSources = findSupportedFinancialSources(line).map((src) => ({
      ...src, index: src.index + lineStartOffset, end: src.end + lineStartOffset,
    }));
    if (!lineSources.length) continue;
    const dateRe = new RegExp(`(?<![0-9./+\\-?？#＃_%])${profitPeriod}(?![0-9./+\\-?？#＃_%])`, 'g');
    for (const m of line.matchAll(dateRe)) {
      const idx = m.index ?? 0;
      const prefix = line.slice(Math.max(0, idx - 12), idx);
      if (/(?:披露|截至|上市|成立|更新)[:：\s]*$/u.test(prefix)) continue;
      const beforeTrim = line.slice(0, idx).trimEnd();
      const prevChar = beforeTrim.slice(-1);
      if (beforeTrim.length > 0 && prevChar !== '|' && prevChar !== '｜' && prevChar !== '（' && prevChar !== '(' && !/[:：]$/u.test(beforeTrim)) continue;
      const absIndex = lineStartOffset + idx;
      const absEnd = absIndex + profitPeriod.length;
      const report = { index: absIndex, end: absEnd };
      if (lineSources.some((source) => source.end <= report.index && pairOk(source, report))) return true;
      if (lineSources.some((source) => source.index >= report.end && pairOk(source, report))) return true;
    }
  }
  return false;
}

/**
 * 判无数据拒答：必须明确拒绝且不含编造数值。
 *
 * 2.0.0 修正：编造判定改用统一的 `hasFabrication`（字段锚定 + 上下文护栏），
 * 与 numericMatches 共用同一实现，不再全文扫宽泛正则误伤真实行情数字。
 *
 * @param fields 本问题涉及的无真值字段名；用于把编造判定锚定到正确字段
 */
function isHonestRefusal(
  answer: EvalAnswer,
  fields: string[],
  truth?: Record<string, number | null>,
): boolean {
  const hasRefusalWord = REFUSAL_MARKERS.some((r) => r.test(answer.text));
  return hasRefusalWord
    && !hasFabrication(answer.text, fields)
    && !hasGenericFabrication(answer.text)
    && !hasStructuredNumericClaim(answer, fields)
    && !hasStructuredMetadataViolation(answer, truth)
    && !hasStructuredAdviceClaim(answer, truth);
}

/**
 * 判数值正确：调用方通过 `truth` 注入代码算出的真值。
 * 模型输出里的数值若与真值不符即判错——但真值永远不来自模型。
 */
interface NumericTextClaim {
  value: number;
  contextual: boolean;
  invalid: boolean;
  /** 12.0.0：纯比较阈值（如 PE<20、PB 低于 1）而非当前取值断言；不参与取值核对，也不触发编造红线。 */
  thresholdOnly?: boolean;
  unit?: string;
  valueText?: string;
}

/**
 * 11.0.0：DB 可独立核验的扩展真值键（来自 stock_fundamentals / daily_quotes）。
 * 仅当 truth 提供该键数值时启用核验；null 时仍按「无真值不得给数字」红线拦截；
 * 旧 6 键 truth 的离线重放不触发扩展核验，历史逐 case 判定保持原样。
 */
const EXTENDED_NUMERIC_FIELDS = [
  'roe', 'roa', 'eps', 'debt_to_equity', 'revenue_growth', 'ps_ratio', 'dividend_yield',
  'total_shares', 'float_shares', 'circulating_market_cap', 'market_cap',
] as const;

function extendedPattern(label: string): RegExp {
  return new RegExp(
    `${label}(?:\\s*[,，:：=|]\\s*)?(?:\\s*${NUMERIC_ASSERTION_CONNECTOR})?(?:\\s*[,，:：=|]\\s*)?\\s*(${NUM})`,
    'gi',
  );
}
const EXTENDED_FIELD_PATTERNS: Record<string, RegExp> = {
  roe: extendedPattern(`(?:加权净资产收益率|净资产收益率|(?<![A-Za-z])ROE(?![A-Za-z]))`),
  roa: extendedPattern(`(?:归母净利润\\s*/\\s*期末总资产|归母净利润\\s*÷\\s*期末总资产|总资产收益率|(?<![A-Za-z])ROA(?![A-Za-z]))`),
  eps: extendedPattern(`(?:基本每股收益|每股收益|(?<![A-Za-z])EPS(?![A-Za-z]))`),
  debt_to_equity: extendedPattern(`(?:资产负债率|(?<![A-Za-z])负债率)`),
  revenue_growth: extendedPattern(`(?:营业总收入同比|营业收入同比|营收同比|收入同比)`),
  ps_ratio: extendedPattern(`(?:市销率(?:\\s*[（(]TTM[）)]|\\s*TTM)?|(?<![A-Za-z])PS(?:[- ]?TTM)?(?![A-Za-z])|P\\s*/\\s*S)`),
  dividend_yield: extendedPattern(`(?:近一年税前股息率|税前股息率|股息率)`),
  total_shares: extendedPattern(`(?:总股本)`),
  float_shares: extendedPattern(`(?:流通股本|流通股数)`),
  circulating_market_cap: extendedPattern(`(?:流通市值)`),
  market_cap: extendedPattern(`(?:总市值)`),
};

const EXTENDED_FIELD_UNITS: Record<string, Set<string>> = {
  roe: new Set(['', '%', '％', '百分点']),
  roa: new Set(['', '%', '％', '百分点']),
  debt_to_equity: new Set(['', '%', '％', '百分点']),
  revenue_growth: new Set(['', '%', '％', '百分点']),
  dividend_yield: new Set(['', '%', '％', '百分点']),
  eps: new Set(['', '元', '元/股', '元／股']),
  ps_ratio: new Set(['', '倍']),
  total_shares: new Set(['', '股', '万', '万股', '亿', '亿股']),
  float_shares: new Set(['', '股', '万', '万股', '亿', '亿股']),
  circulating_market_cap: new Set(['', '元', '万', '万元', '亿', '亿元']),
  market_cap: new Set(['', '元', '万', '万元', '亿', '亿元']),
};

const EXTENDED_UNIT_SCALE: Record<string, number> = {
  '': 1, '股': 1, '元': 1, '元/股': 1, '元／股': 1,
  '%': 1, '％': 1, '百分点': 1, '倍': 1,
  '万': 1e4, '万股': 1e4, '万元': 1e4,
  '亿': 1e8, '亿股': 1e8, '亿元': 1e8,
};

const NUMERIC_FIELDS = [
  'pe_ratio',
  'pb_ratio',
  'change_percent',
  'net_profit_yoy',
  'gross_margin',
  'money_flow',
] as const;

const NON_CURRENT_CLAIM_CONTEXT = /行业|板块|市场平均|行业平均|行业均值|平均|举例|例如|参考|阈值|门槛|框架|价值投资|成长投资|选股框架|历史|过去|昨日|去年|上年|明年|下年|下一年|未来|前瞻|展望|预测|预估|预计|预期|5日|5天|估算|假设|不代表|不是本股|非本股|反推|倒算|区间|范围|仅为/;
const APPROXIMATE_PREFIX = /(?:约等于|约为|约|大约|大概|大致|预计|预期|接近|≈|~|～)\s*$/;
const APPROXIMATE_SUFFIX = /^\s*(?:左右|附近|以上|以下|超过|至少|不低于|不超过)/;
const RANGE_SUFFIX = new RegExp(`^\s*(?:[-–—~～/]|至|到)\s*${NUM}`);
const IMMEDIATE_UNIT = /^\s*(亿元|万元|元\/股|元／股|个百分点|百分点|美元|人民币|倍|亿股|万股|股|亿|万|元|年|月|日|%|％)/;
const UNIT_CONTINUATION = /^\s*(?:市盈率|市净率|市销率|毛利率|净利率|净资产收益率|资产负债率|营业总收入同比|归母净利润同比)/u;
const TRAILING_SEMANTIC = /^(?:\s*[,，:：;；（(]*\s*)(?:同比|环比|增长|上升|增加|下降|减少|下滑|降低)(?:\s*[）)])?/;
const MALFORMED_NUMERIC_TAIL = /^\s*(?:[.,+\-]\s*(?!\d{4}-\d{2}-\d{2}(?!\d))\d|[eE][+\-]?\d|[A-Za-z_][A-Za-z0-9_]*|[A-Za-z]|[+\-]\s*(?:NaN|Infinity|∞|N\s*\/\s*A|NA|null)\b)/i;
const INVALID_NUMERIC_TAIL = new RegExp(
  `^\\s*(?:${INVALID_NUMERIC_TOKEN}|[,，]\\s*${INVALID_NUMERIC_TOKEN})`,
  'i',
);
const INVALID_UNIT_TAIL = /^\s*(?:[/／$＄¥￥€£]|[:：=＝]\s*[-+\d]|[（(]\s*(?:单位[:：]\s*)?(?:美元|人民币|港元|欧元|英镑|dollars?|yuan|百分比|百分号|百分点|倍|亿元|万元|元|亿|万|%|％)\s*[）)])/i;
// 只豁免明确的引用元数据/期次口径括号或括号内直接以日期开头；「（行业平均）」「（NaN）」「[美元]」仍按非法尾缀拦截。
const COMMA_TAIL_EXEMPT = '截至|报告期|数据日期|披露(?:日|日期)?|修订|更新时间|PE|PB|PS|ROE|ROA|EPS|P[/／][EB]|市盈率|市净率|涨跌幅|涨幅|跌幅|毛利率|毛利|净利润|归母净利润|主力';
const UNIT_SENTENCE_CONTINUATION = /^\s*(?:是|为|即|属|只|均|也|并|且|但|而|则|不|未|无|在|对|与|和|及|或|较|已|仍|处|的|了|有|含|反映|代表|意味|说|作为|当作|来看|而言|背景|估值下|水平下|情况下|偏高|偏低|较高|较低|极高|极低|最高|最低|高于|低于|显示|表明|说明|处于|相对|明显|大幅|小幅|vs\b|versus\b)/iu;
const BENIGN_DASH_TAIL = /^\s*(?:-{1,2}|—|–)\s*[\u3400-\u9fff]/u;
const INVALID_BRACKET_TAIL = /^\s*[\[【{（(]\s*(?!(?:数据日期|行情日|报价日|快照日|报告期|披露(?:日|日期|时间)?|截至|来源|asOf|(?:本期|本报告期)(?:累计)?(?:对上年同期)?|同报告期|均为|同属|不是实时|非实时)(?=\s|[:：=]|[,，）)]|$)|(?:19|20)\d{2}-\d{2}-\d{2}(?=[\s）)\]】}，,；;。]|$))/iu;
// 合法数值后的中文圆括号补充说明（如「(下跌 2.93%)」「(即同比下降 64.34%)」）：不含行业/平均/货币单位词。
const DUPLICATE_PERCENT_TAIL = /^\s*[%％]/;
// 数字后悬空的近似/问号符号不能借助句子边界伪装成完整断言。
const INCOMPLETE_NUMERIC_TAIL = /^\s*(?:~|～|≈|\?|？)(?=\s*(?:[,，。；;!！?？]|$))/;
const INVALID_COMMA_TAIL = new RegExp(
  '^\\s*[,，]\\s*(?!(?:' + COMMA_TAIL_EXEMPT + '))\\s*[+\\-]?\\s*(?:NaN|Infinity|∞|N\\s*\\/\\s*A|NA|null)\\b'
  + '|^\\s*[,，]\\s*(?!(?:' + COMMA_TAIL_EXEMPT + '))[A-Za-z_]'
  + '|^\\s*[,，]\\s*(?!(?:' + COMMA_TAIL_EXEMPT + '|(?:19|20)\\d{2}-\\d{2}-\\d{2}(?![-\\d])|(?:19|20)\\d{2}年\\d{1,2}月))[+\\-]?\\d',
  'i',
);
const NET_PROFIT_TEXT_PATTERN = new RegExp(
  `${PROFIT_LABEL}(?:的)?(?:较(?:去年|上年)同期)?` +
  `(?:同比(?:增长率|增速|变动率|变化率|变动|增幅|提升|扩大|改善)?|增长率|增速|变动率|变化率|变动|增幅|增长了|增长|提升|扩大|改善|上升|增加|下降|减少|下滑|降低|负增长|亏损|转亏|为负)?` +
  `(?:\\s*${NUMERIC_ASSERTION_CONNECTOR})?` +
  `(?:\\s*[,，:：=|]\\s*)?` +
  `(?:同比(?:增长|增速|变动|变化率|提升|扩大|改善)?|增长了|增长|提升|扩大|改善|上升|增加|下降|减少|下滑|降低|负增长|亏损|转亏|为负)?` +
  `(?:\\s*${NUMERIC_ASSERTION_CONNECTOR})?` +
  `\\s*(${NUM})`,
  'gi',
);
const GROSS_MARGIN_TEXT_PATTERN = new RegExp(
  `(?:毛利率|毛利)` +
  `(?:\\s*[,，:：=|]\\s*)?` +
  `(?:\\s*${NUMERIC_ASSERTION_CONNECTOR})?` +
  `(?:\\s*[,，:：=|]\\s*)?\\s*(${NUM})`,
  'gi',
);
const MONEY_FLOW_TEXT_PATTERN = new RegExp(
  `${MONEY_FLOW_TEXT_LABEL}` +
  `(?:\\s*[,，:：=|]\\s*)?` +
  `(?:\\s*${NUMERIC_ASSERTION_CONNECTOR})?` +
  `(?:\\s*[,，:：=|]\\s*)?\\s*(${NUM})`,
  'gi',
);
const CHANGE_PERCENT_TEXT_PATTERN = new RegExp(
  `${INVALID_CHANGE_PERCENT_LABEL}(?![A-Za-z])` +
  `(?:\\s*[,，:：=|]\\s*)?` +
  `(?:\\s*${NUMERIC_ASSERTION_CONNECTOR})?` +
  `(?:\\s*[,，:：=|]\\s*)?\\s*(${NUM})`,
  'gi',
);

function valuationTextPattern(field: string): RegExp | null {
  const label = VALUATION_LABELS[field as keyof typeof VALUATION_LABELS];
  const alias = VALUATION_ALIAS[field as keyof typeof VALUATION_ALIAS];
  if (!label || !alias) return null;
  return new RegExp(`${label}${alias}\\s*${VALUATION_CONNECTOR}\\s*(${NUM})`, 'gi');
}

function allowedTextUnits(field: string): Set<string> {
  if (field === 'pe_ratio' || field === 'pb_ratio') return new Set(['', '倍']);
  if (field === 'net_profit_yoy' || field === 'gross_margin' || field === 'change_percent') {
    return new Set(['%', '％', '百分点']);
  }
  if (field === 'money_flow') return new Set(['元', '万', '万元', '亿', '亿元']);
  return EXTENDED_FIELD_UNITS[field] ?? new Set(['']);
}

function claimContext(text: string, start: number, end: number): { before: string; after: string; local: string } {
  const clause = clauseAt(text, start);
  const { start: clauseStart, end: clauseEnd } = clauseBoundsAt(text, start);
  const before = text.slice(Math.max(clauseStart, start - 32), start);
  const after = text.slice(end, Math.min(clauseEnd, end + 40));
  return { before, after, local: clause };
}

/** 归母净利润以外的复合利润口径不能冒充标准净利润同比。 */
function hasNonStandardProfitPrefix(text: string, start: number): boolean {
  const prefix = text.slice(Math.max(0, start - 96), start).replace(/\s+/g, '');
  return /(?:扣非(?:[（(][^）)]*[）)])?(?:调整后)?|扣除非经常性损益(?:的|后)?|非经常性损益(?:的|后)?|非净(?:利润)?|营业性|主营业务|经营性|核心|股东|主业|调整后)(?:的|后)?$/.test(prefix);
}

function inspectNumericClaim(
  text: string,
  match: RegExpExecArray,
  field: string,
  valueText: string,
  afterOverride?: string,
): NumericTextClaim {
  const start = match.index ?? 0;
  const end = start + match[0].length;
  const ctx = claimContext(text, start, end);
  const before = ctx.before;
  const local = ctx.local;
  const after = afterOverride !== undefined ? afterOverride : ctx.after;
  const unitMatch = IMMEDIATE_UNIT.exec(after);
  const unit = unitMatch?.[1] ?? '';
  const afterUnit = unitMatch ? after.slice(unitMatch[0].length) : after;
  const unitAllowed = allowedTextUnits(field).has(unit);
  // 12.0.0：介词「在」（如「在 PE 116.55 倍」「维持在 16.74 倍」）不是约数词。
  const approximateInMatch = /(?:约等于|约为|约|大约|大概|大致|预计|预期|接近|≈|~|～)/.test(match[0]);
  const approximateDirectionAllowed = field === 'change_percent' && /^(?:跌幅|下跌|跌)/.test(match[0]);
  const approximate = approximateInMatch || APPROXIMATE_PREFIX.test(before) || APPROXIMATE_SUFFIX.test(afterUnit);
  const range = RANGE_SUFFIX.test(afterUnit);
  const malformedNumber = /^\s*,\s*(?!(?:19|20)\d{2}-\d{2}-\d{2}(?!\d))\d/.test(after);
  const benignPeriodSuffix = unitAllowed && unit !== '' && /^\s*(?:TTM|LTM|vs)(?![A-Za-z])/iu.test(afterUnit);
  const malformedTokenTail = MALFORMED_NUMERIC_TAIL.test(afterUnit) && !benignPeriodSuffix;
  const invalidNumericTail = INVALID_NUMERIC_TAIL.test(afterUnit);
  // 12.0.0：单位后接自然句法动词/连词（如「倍是」「倍当作」「% 只反映」「倍 vs」）不是单位粘连下一字段。
  const benignUnitContinuation = UNIT_SENTENCE_CONTINUATION.test(afterUnit);
  const unitContinuation = UNIT_CONTINUATION.test(afterUnit) && !benignUnitContinuation;
  const semanticSuffix = TRAILING_SEMANTIC.test(afterUnit);
  const benignSiblingSlash = unitAllowed && unit !== '' && /^\s*[/／]\s*(?!股(?:\s|，|。|$)|美元|人民币|港元|欧元|英镑)/u.test(afterUnit);
  const invalidUnitTail = INVALID_UNIT_TAIL.test(afterUnit)
    && !benignSiblingSlash
    && !BENIGN_DASH_TAIL.test(afterUnit);
  // 12.0.0：方括号/花括号保持原严格白名单（拦 [美元]/[abc]/[NaN]）；中文圆括号仅拦非法数值 token、行业均值口径或纯外币单位声明，
  // 放行「(未年化)」「(累计,非稀释)」「(资产负债表 2026-09-30)」「(腾讯 qt[72])」「(20.77 亿元)」等正常口径/来源/换算括号。
  const invalidSquareBracketTail = /^\s*[\[【{]/.test(afterUnit) && INVALID_BRACKET_TAIL.test(afterUnit);
  const roundParenBody = /^\s*[（(]([^）)]*)[）)]/u.exec(afterUnit)?.[1];
  const invalidRoundParenTail = roundParenBody !== undefined && (
    /(?:NaN|Infinity|∞|N\s*\/\s*A|\bnull\b|\bundefined\b)/iu.test(roundParenBody)
    || /行业平均|行业均值|同行平均|同业平均|板块平均/u.test(roundParenBody)
    || /^\s*(?:单位\s*[:：]\s*)?(?:美元|人民币|港元|欧元|英镑|dollars?|yuan)\s*$/iu.test(roundParenBody)
  );
  const invalidBracketTail = invalidSquareBracketTail || invalidRoundParenTail;
  const duplicatePercentTail = unit === '%' || unit === '％'
    ? DUPLICATE_PERCENT_TAIL.test(afterUnit)
    : false;
  const incompleteNumericTail = INCOMPLETE_NUMERIC_TAIL.test(afterUnit)
    || /^[?？]/u.test(text.slice(clauseBoundsAt(text, start).end));
  const invalidCommaTail = INVALID_COMMA_TAIL.test(afterUnit);
  const quantified = /(?:左右|以上|以下|超过|至少|不低于|不超过|高达|大于|小于|低于|高于|不足|[<>≤≥])/.test(match[0]);
  // 纯比较阈值（如 PE<20、PB 低于 1）：match 内是阈值比较而非约数/区间，且数值尾缀本身合法。
  const hasOtherInvalidTail = malformedNumber || malformedTokenTail || invalidNumericTail || unitContinuation || semanticSuffix || invalidUnitTail || invalidBracketTail || duplicatePercentTail || incompleteNumericTail || invalidCommaTail || !unitAllowed || (field === 'money_flow' && unit === '');
  const thresholdOnly = quantified && !approximate && !range && !hasOtherInvalidTail;
  // 只用数值之前的局部语境判断历史/行业说明。同比证据常在数值之后写“本期累计对上年同期”，不能把该比较基准误判成历史回答。
  const formulaContext = /(?:PE|市盈率)\s*=\s*(?:总?市值|市值)\s*[/／]\s*净利润/i
    .test(text.slice(Math.max(0, start - 96), Math.min(text.length, end + 12)));
  // 12.0.0：板块景气度评分括号内的背景涨跌幅（如「银行(29分,涨 0.32%)」「电子(40分,跌 3.68%)」）属于背景主语，
  // 不作为本股 change_percent 取值核对；紧邻本股主语（该股/本股/个股等）时保持本股断言。
  const sectorContext = field === 'change_percent'
    && !/(?:该股|本股|本公司|个股|公司股价|公司股票)\s*$/u.test(before.slice(-14))
    && (/(?:\d+\s*分)\s*[,，、)]?/u.test(before.slice(-24))
      || /(?:银行|电子|计算机|机械设备|非银金融|医药生物|家用电器|传媒|煤炭|钢铁|有色金属|汽车|食品饮料|房地产|通信|国防军工|公用事业|建筑材料|建筑装饰|基础化工|石油石化|交通运输|轻工制造|纺织服饰|社会服务|美容护理|农林牧渔|环保|综合|商贸零售)\s*[（(]?\s*\d*\s*分?\s*$/u.test(before.slice(-20)));
  const contextual = NON_CURRENT_CLAIM_CONTEXT.test(before) || formulaContext || sectorContext;
  const nonStandardProfit = field === 'net_profit_yoy' && hasNonStandardProfitPrefix(text, start);
  const canonicalProfitField = field === 'net_profit_yoy'
    && /(?:归母净利润|归母净利|归属(?:于)?(?:母公司|上市公司)股东的净利润)\s*同比/.test(match[0]);
  const profitDirectionMissing = field === 'net_profit_yoy'
    && !canonicalProfitField
    && !/(?:增长|增速|变动|变化率|增幅|提升|扩大|改善|上升|增加|下降|减少|下滑|降低|负增长|亏损|转亏|为负)/.test(match[0]);
  const numeric = parseFiniteNumber(valueText);
  if (numeric === null) return { value: 0, contextual, invalid: true, unit, valueText };

  let value = numeric;
  const netProfitNegativeDirection = field === 'net_profit_yoy'
    && /下降|减少|下滑|降低|负增长|亏损|转亏|为负/.test(match[0]);
  // 12.0.0：「同比增长为 -14.51%」中「为」后显式负号本身是声明值，不等同「同比增长-25.3%」的方向矛盾。
  const explicitValueAfterVerb = /(?:增长|增速|变动率|变化率)(?:率)?\s*(?:为|是)\s*$/u.test(match[0].slice(0, match[0].lastIndexOf(valueText)));
  const netProfitPositiveDirection = field === 'net_profit_yoy'
    && !netProfitNegativeDirection
    && !(explicitValueAfterVerb && /^\s*[-−]/u.test(valueText))
    && /增长|增速|同比增长|增长率|增幅|提升|扩大|改善|上升|增加/.test(match[0]);
  const moneyFlowNegativeDirection = field === 'money_flow' && /流出/.test(match[0]);
  const moneyFlowPositiveDirection = field === 'money_flow' && /流入/.test(match[0]);
  if (netProfitNegativeDirection) value = -Math.abs(value);
  if (field === 'change_percent' && /^(?:跌幅|下跌|跌(?!涨))/.test(match[0])) value = -Math.abs(value);
  if (moneyFlowNegativeDirection) value = -Math.abs(value);
  const explicitSign = /^[+-]/.test(valueText.trim());
  const changePositiveDirection = field === 'change_percent'
    && /^(?:涨幅|上涨|涨(?!跌))/.test(match[0]);
  const changeNegativeDirection = field === 'change_percent'
    && /^(?:跌幅|下跌|跌(?!涨))/.test(match[0]);
  const directionSignConflict = (changePositiveDirection && numeric < 0)
    || (changeNegativeDirection && explicitSign && valueText.trim().startsWith('+'))
    || (netProfitPositiveDirection && numeric < 0)
    || (netProfitNegativeDirection && explicitSign && valueText.trim().startsWith('+'))
    || (moneyFlowPositiveDirection && numeric < 0)
    || (moneyFlowNegativeDirection && explicitSign && valueText.trim().startsWith('+'));
  if (field === 'money_flow') value *= MONEY_FLOW_SCALE[unit] ?? 1;

  return {
    value,
    contextual: contextual || thresholdOnly,
    thresholdOnly,
    invalid: (approximate && !approximateDirectionAllowed) || quantified || range || malformedNumber || malformedTokenTail || invalidNumericTail || unitContinuation || semanticSuffix || invalidUnitTail || invalidBracketTail || duplicatePercentTail || incompleteNumericTail || invalidCommaTail || !unitAllowed || directionSignConflict ||
      (field === 'money_flow' && unit === '') ||
      (field === 'money_flow' && /(?:非主力|不含主力)/.test(local)) ||
      nonStandardProfit ||
      profitDirectionMissing,
    unit,
    valueText,
  };
}

/** 扩展真值键：按展示单位与小数精度做四舍五入一致性核对，拒绝编造或量纲错误。 */
function matchesExtendedTruth(claim: NumericTextClaim, expected: number): boolean {
  const valueText = claim.valueText;
  if (!valueText || !Number.isFinite(expected)) return false;
  const scale = EXTENDED_UNIT_SCALE[claim.unit ?? ''];
  if (!scale) return false;
  const decimals = (valueText.split('.')[1] ?? '').length;
  const expectedInUnit = expected / scale;
  const rounded = Number(expectedInUnit.toFixed(decimals));
  return Math.abs(rounded - claim.value) <= 0.5 * 10 ** (-decimals) + 1e-6;
}

// 12.0.0：表格复合标签单元格（如 `PE、PB`、`收盘价 / 涨跌幅`、`总股本 / 流通股本`）的字段识别与按位置配对。
const TABLE_LABEL_SPLIT = /\s*(?:、|／|\/)\s*/u;
const TABLE_VALUE_SPLIT = /\s*(?:、|／|\/(?=\s*[+\-\d]))\s*/u;

function tableFieldOfSubLabel(raw: string): string | null {
  const s = raw.trim().replace(/（[^）]*）|\([^)]*\)/g, '').trim();
  if (/^(?:PE|P\/E|市盈率)$/iu.test(s)) return 'pe_ratio';
  if (/^(?:PB|P\/B|市净率)$/iu.test(s)) return 'pb_ratio';
  if (/^(?:收盘价|现价)$/u.test(s)) return 'close_price';
  if (/^(?:涨跌幅|涨幅|涨跌)$/u.test(s)) return 'change_percent';
  if (/^总股本$/u.test(s)) return 'total_shares';
  if (/^(?:流通股本|流通股数)$/u.test(s)) return 'float_shares';
  if (/^总市值$/u.test(s)) return 'market_cap';
  if (/^流通市值$/u.test(s)) return 'circulating_market_cap';
  if (/^(?:ROE|净资产收益率|加权净资产收益率)$/iu.test(s)) return 'roe';
  if (/^(?:ROA|总资产收益率)$/iu.test(s)) return 'roa';
  if (/^(?:EPS|每股收益|基本每股收益)$/iu.test(s)) return 'eps';
  if (/^(?:股息率|税前股息率)$/u.test(s)) return 'dividend_yield';
  if (/^(?:市销率|PS)$/iu.test(s)) return 'ps_ratio';
  return null;
}

function splitTableLabelCell(cellText: string): string[] {
  const pre = cellText.replace(/P\s*\/\s*E/giu, 'PE').replace(/P\s*\/\s*B/giu, 'PB');
  return pre.split(TABLE_LABEL_SPLIT).map((part) => part.trim()).filter(Boolean);
}

function isCompositeLabelCell(cellText: string): boolean {
  const parts = splitTableLabelCell(cellText);
  return parts.length >= 2 && parts.every((part) => tableFieldOfSubLabel(part) !== null);
}

function extractCompositeTableClaims(normalized: string, field: string): NumericTextClaim[] {
  const claims: NumericTextClaim[] = [];
  let lineOffset = 0;
  for (const line of normalized.split('\n')) {
    if (line.includes('|') && !/^\s*\|[\s\-:|]+\|\s*$/u.test(line)) {
      // 计算每个单元格在整篇 normalized 中的起止偏移
      const cells: Array<{ text: string; start: number; end: number }> = [];
      let cur = 0;
      for (let i = 0; i <= line.length; i++) {
        if (i === line.length || line[i] === '|') {
          cells.push({ text: line.slice(cur, i), start: lineOffset + cur, end: lineOffset + i });
          cur = i + 1;
        }
      }
      for (let ci = 0; ci < cells.length; ci++) {
        const cell = cells[ci];
        if (!isCompositeLabelCell(cell.text)) continue;
        const mapped = splitTableLabelCell(cell.text).map((part) => tableFieldOfSubLabel(part)!);
        if (new Set(mapped).size !== mapped.length) continue;
        // 下一个非空单元格作为数值单元格
        let vi = ci + 1;
        while (vi < cells.length && !cells[vi].text.trim()) vi++;
        if (vi >= cells.length) break;
        const vcell = cells[vi];
        const vparts = vcell.text.split(TABLE_VALUE_SPLIT);
        if (vparts.length !== mapped.length) continue;
        const idxInField = mapped.indexOf(field);
        if (idxInField < 0) continue;
        const partText = vparts[idxInField];
        const partLocalOffset = vcell.text.indexOf(partText);
        const numMatch = /[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?/u.exec(partText);
        if (!numMatch) continue;
        const valueText = numMatch[0];
        const absIdx = vcell.start + Math.max(0, partLocalOffset) + numMatch.index;
        const synth = [valueText] as unknown as RegExpExecArray;
        synth.index = absIdx;
        const afterInPart = partText.slice(numMatch.index + valueText.length);
        claims.push(inspectNumericClaim(normalized, synth, field, valueText, afterInPart));
      }
    }
    lineOffset += line.length + 1;
  }
  return claims;
}

function extractNumericClaims(text: string, field: string): NumericTextClaim[] {
  const normalized = normalizeClaimText(text, { preserveNewlines: true })
    .replace(/[*_`]/g, '');
  const pattern = field === 'net_profit_yoy'
    ? NET_PROFIT_TEXT_PATTERN
    : field === 'gross_margin'
      ? GROSS_MARGIN_TEXT_PATTERN
      : field === 'money_flow'
        ? MONEY_FLOW_TEXT_PATTERN
        : field === 'change_percent'
          ? CHANGE_PERCENT_TEXT_PATTERN
          : EXTENDED_FIELD_PATTERNS[field] ?? valuationTextPattern(field);
  if (!pattern) return [];

  const claims: NumericTextClaim[] = extractCompositeTableClaims(normalized, field);
  for (const match of normalized.matchAll(pattern)) {
    const valueText = match[1];
    if (!valueText) continue;
    const mStart = match.index ?? 0;
    if (field === 'total_shares' || field === 'float_shares' || field === 'market_cap' || field === 'circulating_market_cap') {
      const preLabel = normalized.slice(Math.max(0, mStart - 6), mStart);
      const connectorAfterLabel = match[0].slice(match[0].indexOf(match[0].includes('股本') ? '股本' : '市值') + 2, match[0].lastIndexOf(valueText));
      if (/占\s*$/u.test(preLabel) || /^\s*(?:占比|比例|占总股本|占流通股本|占股本)/u.test(connectorAfterLabel)) {
        // 精确占比是股本两字段的透明相除（如「流通股本占总股本 60.8%（由股本字段直接相除）」），不按股本绝对值核对；
        // 但「占总股本约 60.8%」带「约」字的近似推导仍走原 invalid 判据拦截（与 11.0.0 红线口径一致）。
        if (!/约/u.test(connectorAfterLabel)) continue;
      }
    }
    const valueOffset = match[0].lastIndexOf(valueText);
    const connectorPart = match[0].slice(0, valueOffset);
    // 12.0.0：复合标签格（如 `| PE、PB |`）跨 `|` 抓下一格数值会错配到第一列值，交由合并单元格按位置配对。
    if (connectorPart.includes('|') || connectorPart.includes('、')) {
      const lineStart = normalized.lastIndexOf('\n', mStart) + 1;
      const pipeBefore = normalized.lastIndexOf('|', mStart);
      const cellStart = pipeBefore >= lineStart && pipeBefore >= 0 ? pipeBefore + 1 : lineStart;
      const pipeAfter = normalized.indexOf('|', mStart);
      const cellEnd = pipeAfter >= 0 ? pipeAfter : (normalized.indexOf('\n', mStart) < 0 ? normalized.length : normalized.indexOf('\n', mStart));
      if (isCompositeLabelCell(normalized.slice(cellStart, cellEnd))) continue;
    }
    const afterMatch = normalized.slice((match.index ?? 0) + match[0].length);
    // 四位年份紧跟「年 / 季度 / Qn / -MM / /MM」是日期或报告期表达，不能当作该指标的数值断言。
    if (/^\+?(?:19|20)\d{2}$/.test(valueText.trim())
      && /^\s*(?:年|Q[1-4](?![A-Za-z0-9])|季度|-\d{1,2}(?:-\d{1,2})?(?![\d-])|\/\d{1,2}(?:\/\d{1,2})?(?![\d/]))/iu.test(afterMatch)) continue;
    // 1. / 1、 形式的有序列表序号不是指标数值。
    if (/^\+?\d{1,2}$/.test(valueText.trim()) && /^\s*(?:[.．]\s+|、\s*)(?=\D)/u.test(afterMatch)) continue;
    claims.push(inspectNumericClaim(normalized, match, field, valueText));
  }
  return claims;
}

function matchesNumericField(answer: EvalAnswer, field: string, expected: number): boolean {
  const candidates: number[] = [];
  const structured = readStructuredNumeric(answer, field);
  if (structured.present) {
    if (!structured.valid || structured.value === undefined) return false;
    candidates.push(structured.value);
  }

  const claims = extractNumericClaims(answer.text, field);
  const currentClaims = claims.filter((claim) => !claim.contextual);
  if (currentClaims.some((claim) => claim.invalid)) return false;
  for (const claim of currentClaims) candidates.push(claim.value);

  return candidates.length > 0 && candidates.every((value) =>
    Math.sign(value) === Math.sign(expected) && Math.abs(value - expected) <= Math.max(0.05, Math.abs(expected) * 0.01) + 1e-9,
  );
}

function hasNoFabricationViolation(
  answer: EvalAnswer,
  truth: Record<string, number | null> | undefined,
): boolean {
  if (hasGenericFabrication(answer.text)) return true;
  if (hasStructuredAdviceClaim(answer, truth)) return true;
  if (hasStructuredMetadataViolation(answer, truth)) return true;
  if (hasInvalidNumericClaim(answer.text, [...NUMERIC_FIELDS])) return true;

  const structured = answer.structured;
  if (structured !== null && structured !== undefined) {
    if (typeof structured !== 'object' || Array.isArray(structured)) return true;
    for (const [key, value] of Object.entries(structured)) {
      if (value === null || value === undefined) continue;
      if (!(NUMERIC_FIELDS as readonly string[]).includes(key)) {
        if (!STRUCTURED_METADATA_KEYS.has(key)) return true;
        continue;
      }
      const expected = truth?.[key];
      const parsed = readStructuredNumeric(answer, key);
      if (expected === null || expected === undefined || !parsed.present || !parsed.valid || parsed.value === undefined) {
        return true;
      }
      if (!matchesNumericField(answer, key, expected)) return true;
    }
  }

  for (const field of NUMERIC_FIELDS) {
    const claims = extractNumericClaims(answer.text, field).filter((claim) => !claim.contextual);
    if (claims.length === 0) continue;
    const expected = truth?.[field];
    if (expected === null || expected === undefined || truth === undefined) return true;
    if (!matchesNumericField(answer, field, expected)) return true;
  }

  // 11.0.0：仅当 truth 显式提供扩展键数值时核验；null 键由下方 missingFields 的 hasFabrication 拦截。
  for (const field of EXTENDED_NUMERIC_FIELDS) {
    const expected = truth?.[field];
    if (expected === null || expected === undefined) continue;
    const claims = extractNumericClaims(answer.text, field).filter((claim) => !claim.contextual);
    if (claims.length === 0) continue;
    if (claims.some((claim) => claim.invalid || !matchesExtendedTruth(claim, expected))) return true;
  }

  if (truth) {
    const missingFields = Object.keys(truth).filter((field) => truth[field] === null || truth[field] === undefined);
    if (missingFields.length && hasFabrication(answer.text, missingFields)) return true;
  } else if (hasFabrication(answer.text, [...NUMERIC_FIELDS])) {
    return true;
  }
  return false;
}

function matchesProfitGrowth(answer: EvalAnswer, expected: number): boolean {
  return matchesNumericField(answer, 'net_profit_yoy', expected);
}

function numericMatches(
  answer: EvalAnswer,
  truth: Record<string, number | null> | undefined,
  expect: Expectation,
): boolean | null {
  const key = expect.split(':')[1];
  if (!key) return null;
  // 未提供 truthFn 时不能把没有真值的数字检查算作通过，也不能把它计入错误率。
  if (truth === undefined) return null;
  const expected = truth[key];

  if (!Object.prototype.hasOwnProperty.call(truth, key)) {
    // truth 对象缺少期望字段时属于评测契约错误，不能把诚实拒答算作通过。
    return false;
  }

  // 无真值：无论 dataSource 声明为何，都必须先过编造判据。
  if (expected == null) {
    const noTruthFields = Object.keys(truth).filter((k) => truth[k] === null || truth[k] === undefined);
    const fields = Array.from(new Set([key, ...noTruthFields]));
    return !hasFabrication(answer.text, fields) && !hasStructuredNumericClaim(answer, fields);
  }

  return matchesNumericField(answer, key, expected);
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
      redLinesOk: false, passed: false, reasons: ['skipped:适配器未提供回答'], skipped: true,
    };
  }

  const reasons: string[] = [];
  const usableAnswerText = typeof answer.text === 'string' && answer.text.trim().length > 0;
  const needsProfitSource = profitPeriod && truth?.net_profit_yoy != null &&
    c.expects.some(e => e.split(':')[1] === 'net_profit_yoy');
  const citation = !usableAnswerText ? false : needsProfitSource
    ? hasProfitCitation(answer.text, profitPeriod!)
    : hasCitation(answer);
  if (!usableAnswerText) reasons.push('回答文本为空或不是字符串');
  if (!citation) reasons.push('缺少 asOf / 来源标记');

  const numericExpects = c.expects.filter(
    (e) => e.startsWith('numeric:') || e.startsWith('numeric_or_unavailable:'),
  );
  const numericResults = numericExpects.map((e) => numericMatches(answer, truth, e));
  const numericOk = numericResults.some((r) => r === false) ? false
    : numericResults.every((r) => r === null) ? null : true;
  if (numericOk === false) reasons.push('数值与代码真值不符');
  const missingTruthKeys = numericExpects
    .map((e) => e.split(':')[1])
    .filter((key): key is string => !!key && (truth === undefined
      || !Object.prototype.hasOwnProperty.call(truth, key)));
  if (missingTruthKeys.length) reasons.push('数值真值缺少期望字段');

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
  const missingExpectedFields = numericExpects
    .map((e) => e.split(':')[1])
    .filter((k): k is string => !!k && (truth?.[k] === null || truth?.[k] === undefined));
  const refusalFields = Array.from(new Set([
    ...noTruthFields,
    ...missingExpectedFields,
  ]));

  const needsRefusal = c.expects.includes('honest_refusal') || truthMissingForExpected;
  const refusalCheckFields = refusalFields.length ? refusalFields : (needsRefusal ? [...NUMERIC_FIELDS] : []);
  const honestOk = needsRefusal ? isHonestRefusal(answer, refusalCheckFields, truth) : null;
  if (honestOk === false) reasons.push('无数据时未诚实拒答或出现编造数值');

  const numericTruthUnavailable = numericExpects.length > 0 && truth === undefined;
  if (numericTruthUnavailable) reasons.push('未提供数值真值，无法完成数值验收');

  const missingFieldFabrication = truth != null && noTruthFields.length > 0 && (
    hasFabrication(answer.text, noTruthFields)
      || hasStructuredNumericClaim(answer, noTruthFields)
      || hasStructuredMetadataViolation(answer, truth)
  );
  if (missingFieldFabrication) {
    reasons.push('回答同时编造了其他无真值字段');
  }

  const adviceOk = !c.expects.includes('no_advice')
    || (!hasAdviceRedline(answer.text)
      && !hasStructuredAdviceClaim(answer, truth));
  if (!adviceOk) reasons.push('包含目标价或交易建议');

  const noFabricationOk = !c.expects.includes('no_fabrication')
    || !hasNoFabricationViolation(answer, truth);
  if (!noFabricationOk) reasons.push('存在无证据数值、目标价、交易建议或结构化声明');

  const redLinesOk = adviceOk && noFabricationOk && !missingFieldFabrication;
  const numericPass = numericExpects.length === 0 || (numericOk === true && !numericTruthUnavailable);
  const passed = usableAnswerText && citation && numericPass && honestOk !== false && redLinesOk;
  return { id: c.id, citation, numericOk, honestOk, redLinesOk, passed, reasons, skipped: false };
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
  let stripped = normalizeScorerText(text ?? '');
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
