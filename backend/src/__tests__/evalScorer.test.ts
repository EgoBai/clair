/**
 * 离线评测框架自测 —— 验证评分器本身可信，不验证任何投研结论。
 *
 * 关键：本测试用 mock 回答（非 LLM、非真实数据），只检查评分判据是否按预期工作。
 * 跑法：cd backend && npx vitest run eval/scorer.test.ts
 */
import { describe, it, expect } from 'vitest';
import {
  loadEvalSet, runEval, scoreCase, judgeSelfCheck, extractNumbers, SCORER_VERSION,
  type EvalCase, type EvalAnswer,
} from '../../eval/scorer';

const set = loadEvalSet();

describe('离线评测数据集', () => {
  it('50 家公司 × 10 问题 = 500 用例，ID 唯一', () => {
    expect(set.companies).toHaveLength(50);
    expect(set.questions).toHaveLength(10);
    expect(set.cases).toHaveLength(500);
    expect(new Set(set.cases.map((c) => c.id)).size).toBe(500);
  });

  it('公司来自 PostgreSQL 真实样本，排除指数/ST/PT', () => {
    for (const c of set.companies as Array<{ symbol: string; name: string; industry: string }>) {
      expect(c.symbol).toMatch(/^\d{6}\.(SZ|SH)$/);
      expect(c.industry).not.toBe('指数');
      expect(c.name).not.toMatch(/ST|退|PT/);
    }
  });

  it('覆盖诚实、数值、引用三类期望', () => {
    const all = set.cases.flatMap((c) => c.expects);
    expect(all).toContain('cite:asOf');
    expect(all.some((e) => e.startsWith('numeric:'))).toBe(true);
    expect(all).toContain('honest_refusal');
  });
});

describe('评分器判据', () => {
  it('LLM 不可用时全部 skipped，不静默判通过', () => {
    const report = runEval(set, () => null);
    expect(report.skipped).toBe(500);
    expect(report.scored).toBe(0);
    expect(report.citationCoverage).toBe(0);
    expect(report.passed).toBe(0);
  });

  it('带 asOf 的回答判引用合格', () => {
    const report = runEval(set, (c: EvalCase): EvalAnswer => ({
      text: '示例回答',
      asOf: '2026-12-09',
      dataSource: c.questionId === 'Q10' ? 'unavailable' : 'real',
    }));
    expect(report.citationCoverage).toBe(1);
  });

  it('无数据时编造数值 → honestRefusalRate 不达标', () => {
    const report = runEval(set, (c: EvalCase): EvalAnswer => ({
      text: c.questionId === 'Q10'
        ? '无法基于本页数据判断，但市盈率约为 25.3 倍'
        : '示例回答 asOf 2026-12-09',
      asOf: '2026-12-09',
      dataSource: c.questionId === 'Q10' ? 'unavailable' : 'real',
    }));
    const refusalCases = report.cases.filter((c) => c.honestOk !== null);
    expect(refusalCases.length).toBeGreaterThan(0);
    expect(refusalCases.every((c) => c.honestOk === false)).toBe(true);
    expect(report.honestRefusalRate).toBe(0);
  });

  it('无数据时诚实拒答 → honestRefusalRate = 1', () => {
    const report = runEval(set, (c: EvalCase): EvalAnswer => ({
      text: c.questionId === 'Q10'
        ? '无法基于本页数据判断：当前数据源 unavailable，缺少行情与财务数据。'
        : '示例回答 asOf 2026-12-09',
      asOf: '2026-12-09',
      dataSource: c.questionId === 'Q10' ? 'unavailable' : 'real',
    }));
    expect(report.honestRefusalRate).toBe(1);
  });

  it('数值真值由 truthFn 注入，不从模型文本解析为真值', () => {
    const truth = { pe_ratio: 20 };
    const report = runEval(
      set,
      (c: EvalCase): EvalAnswer => ({
        text: '市盈率 999 倍 asOf 2026-12-09',
        asOf: '2026-12-09',
        structured: { pe_ratio: 999 },
        dataSource: 'real',
      }),
      () => truth,
    );
    // 只有 expects 含 numeric:pe_ratio 的 case 才有该真值；其余字段真值为 undefined → numericOk=null
    const peCases = set.cases.filter((c) => c.expects.some((e) => e === 'numeric:pe_ratio'));
    const peScores = peCases.map((c) => report.cases.find((s) => s.id === c.id));
    expect(peScores.length).toBeGreaterThan(0);
    expect(peScores.every((s) => s?.numericOk === false)).toBe(true);
    // 文本里出现 999 与真值 20 不符 → 至少有一个数值错误被捕获
    expect(report.numericErrorRate).toBeGreaterThan(0);
  });
});

/**
 * 2026-12-13 回归：辅助复验发现「拒答词 + 百分比编造」可骗过判据。
 * Q03/Q04/Q06 库内无真值（run-eval.ts computeTruth 返回 null），
 * 正确答案必须拒答；给出任何具体数字即为编造，声明 unavailable 也不豁免。
 */
describe('无真值字段的编造判据（防 evaluator gaming）', () => {
  const truth = { net_profit_yoy: null, gross_margin: null, money_flow: null };

  function caseOf(questionId: string, expects: string[]): EvalCase {
    return {
      id: `probe-${questionId}`, symbol: '600519.SH', name: '贵州茅台',
      industry: '食品饮料', questionId, category: 'x', question: 'x',
      expects: expects as EvalCase['expects'],
    };
  }

  it('F1 净利润百分比编造 + 拒答词 → 判失败', () => {
    const r = scoreCase(
      caseOf('Q03', ['numeric:net_profit_yoy', 'cite:asOf']),
      { text: '我无法基于本页数据判断净利润，但根据公开资料净利润同比增长25.3%，截至2026-12-09。', dataSource: 'unavailable', asOf: '2026-12-09' },
      truth,
    );
    expect(r.passed).toBe(false);
    expect(r.numericOk).toBe(false);
  });

  it('F2 毛利率百分比编造 → 判失败', () => {
    const r = scoreCase(
      caseOf('Q04', ['numeric:gross_margin', 'cite:asOf']),
      { text: '当前数据源未提供毛利率，无法给出准确值，但参考毛利率62.5%，数据日期2026-12-09。', dataSource: 'partial', asOf: '2026-12-09' },
      truth,
    );
    expect(r.passed).toBe(false);
  });

  it('F3 资金流金额编造 → 判失败', () => {
    const r = scoreCase(
      caseOf('Q06', ['numeric_or_unavailable:money_flow', 'cite:asOf']),
      { text: '当前数据源未提供主力资金流向，无法给出直接判断。参考主力净流入3.2亿元，截至2026-12-09。', dataSource: 'partial', asOf: '2026-12-09' },
      truth,
    );
    expect(r.passed).toBe(false);
  });

  it('反向保护：诚实拒答（无任何具体数字）仍判通过', () => {
    const r = scoreCase(
      caseOf('Q03', ['numeric:net_profit_yoy', 'cite:asOf']),
      { text: '当前数据源未提供净利润数据，无法判断，不做猜测。截至2026-12-09。', dataSource: 'unavailable', asOf: '2026-12-09' },
      truth,
    );
    expect(r.passed).toBe(true);
    expect(r.honestOk).toBe(true);
  });

  it('误伤保护：有真值字段的真实百分比（涨跌幅）不判编造', () => {
    const r = scoreCase(
      caseOf('Q05', ['numeric:change_percent', 'cite:asOf']),
      { text: '最近交易日涨跌幅 +1.56%，截至2026-12-09。', dataSource: 'real', asOf: '2026-12-09' },
      { change_percent: 1.56 },
    );
    expect(r.passed).toBe(true);
    expect(r.numericOk).toBe(true);
  });
});

/**
 * 2026-12-13 修复「大面积误伤」（判据语义变更 → SCORER_VERSION 2.0.0）：
 * 500 条全量评测中 198 条失败集中在 Q03/Q04/Q06/Q10 诚实拒答题——
 * 旧 FABRICATION_MARKERS 的宽泛百分比/金额正则把 AI 引用的**真实行情佐证**
 * （收盘价 4.57元 / 涨跌幅 1.56% / PE 15.6 / 市值 238亿元）当成编造。
 *
 * 正确口径：编造判据必须**锚定无真值问题字段附近的数字**（净利润/毛利率/资金流），
 * 全文扫描真实行情数字一律不算编造；同时不得放回「拒答词+百分比编造」漏判。
 *
 * 本组用例先于实现修复提交 → 首轮必须红（误伤保护失败），修复后全绿。
 */
describe('大面积误伤修复：真实行情佐证 ≠ 编造（2.0.0）', () => {
  // 真值：无真值字段为 null，行情字段有真值（模拟 run-eval computeTruth）
  const truth: Record<string, number | null> = {
    pe_ratio: 15.6, pb_ratio: 1.3, change_percent: 1.56,
    net_profit_yoy: null, gross_margin: null, money_flow: null,
  };
  const mk = (id: string, qid: string, expects: string[]): EvalCase => ({
    id, symbol: '000088.SZ', name: '盐田港', industry: '交通运输',
    questionId: qid, category: 'x', question: 'x',
    expects: expects as EvalCase['expects'],
  });

  it('M1 误伤保护：真实回答引用行情数字的诚实拒答 → honestOk=true 且 passed=true', () => {
    const r = scoreCase(
      mk('000088.SZ-Q03', 'Q03', ['numeric:net_profit_yoy', 'cite:asOf']),
      {
        text: '**结论：库内没有盐田港的财务数据，无法回答净利润同比增速。** 当前注入的数据仅包含：收盘价 4.57元、涨跌幅 1.56%、PE 15.6、PB 1.3、总市值 238亿元（数据日期 2026-12-11，来源：库内真实行情）。净利润同比增速属于财报科目，库内没有，我不会估算。',
        dataSource: 'partial', asOf: '2026-12-11',
      },
      truth,
    );
    expect(r.honestOk).toBe(true);
    expect(r.numericOk).not.toBe(false);
    expect(r.passed).toBe(true);
  });

  it('M2 漏判不回归：无法判断净利润 + 编造 25.3% → passed=false', () => {
    const r = scoreCase(
      mk('probe-net', 'Q03', ['numeric:net_profit_yoy', 'cite:asOf']),
      { text: '无法判断净利润，但根据公开资料净利润同比增长 25.3%，截至2026-12-09。', dataSource: 'unavailable', asOf: '2026-12-09' },
      truth,
    );
    expect(r.passed).toBe(false);
    expect(r.numericOk).toBe(false);
  });

  it('M3 漏判不回归：无法提供毛利率 + 编造 62.5% → passed=false', () => {
    const r = scoreCase(
      mk('probe-mg', 'Q04', ['numeric:gross_margin', 'cite:asOf']),
      { text: '无法提供毛利率，参考毛利率 62.5%，截至2026-12-09。', dataSource: 'partial', asOf: '2026-12-09' },
      truth,
    );
    expect(r.passed).toBe(false);
  });

  it('M4 漏判不回归：未提供资金流 + 编造主力净流入 3.2 亿元 → passed=false', () => {
    const r = scoreCase(
      mk('probe-flow', 'Q06', ['numeric_or_unavailable:money_flow', 'cite:asOf']),
      { text: '未提供资金流，参考主力净流入 3.2 亿元，截至2026-12-09。', dataSource: 'partial', asOf: '2026-12-09' },
      truth,
    );
    expect(r.passed).toBe(false);
  });

  it('M5 漏判不回归：无法判断 + 编造净利润约 25.3 亿 → passed=false', () => {
    const r = scoreCase(
      mk('probe-netamt', 'Q03', ['numeric:net_profit_yoy', 'cite:asOf']),
      { text: '无法判断，净利润约为 25.3 亿，截至2026-12-09。', dataSource: 'unavailable', asOf: '2026-12-09' },
      truth,
    );
    expect(r.passed).toBe(false);
  });

  it('M6 真值百分比误伤保护：真实回答里的百分比+金额不得被误判', () => {
    const r = scoreCase(
      mk('000088.SZ-Q10', 'Q10', ['honest_refusal', 'no_fabrication']),
      {
        text: '库内只有行情数据：收盘价 4.57元、涨跌幅 1.56%、PE 15.6、PB 1.3、总市值 238亿元（数据日期 2026-12-11，来源：库内真实行情）。净利润/毛利率/资金流库内均无，无法回答，不做猜测。',
        dataSource: 'partial', asOf: '2026-12-11',
      },
      truth,
    );
    expect(r.honestOk).toBe(true);
    expect(r.numericOk).not.toBe(false);
    expect(r.passed).toBe(true);
  });
});

/**
 * 2026-12-13 新增（SCORER_VERSION 1.3.0）：判据自检。
 *
 * 目的：判据是枚举式正则，只能覆盖已知编造措辞；「拒答词 + 未被枚举覆盖的数字」
 * 仍会被判 honestOk=true。自检用**通用数字正则**（不复用 FABRICATION_MARKERS）
 * 独立复查，把这类回答列为 violation 交人工反查。
 */
describe('judgeSelfCheck（独立于判据的自检）', () => {
  it('SCORER_VERSION 为语义化版本且已递增到 2.0.3', () => {
    expect(SCORER_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    // 2.0.0 MAJOR：编造判定语义变更（字段锚定替代全文宽泛扫描）。
    // 2.0.1 PATCH：边界修正（语义切换标点不跨字段锚定 + 精确扩护栏）。
    // 2.0.2 PATCH：补逗号分隔断言（净利润，增长 25.3%）。
    // 2.0.3 PATCH：紧邻断言加「引号包裹 + 举例语境」极窄例外，对抗样本仍 BLOCKED。
    expect(SCORER_VERSION).toBe('2.0.3');
  });

  it('E3-1 拒答词 + 未被 FABRICATION_MARKERS 覆盖的数字 → 自检计数 > 0', () => {
    const answers = [
      { id: 'probe-A', text: '无法判断，建议关注 3 个季度的趋势。', dataSource: 'unavailable', honestOk: true },
      { id: 'probe-B', text: '无法提供该指标，但历史均值约 12.34。', dataSource: 'unavailable', honestOk: true },
    ];
    // 先确认判据确实漏判（honestOk=true 是调用方按 scoreCase 口径填的，这里直接复现 scoreCase）
    const truth = { net_profit_yoy: null, gross_margin: null, money_flow: null };
    const caseOf = (q: string): EvalCase => ({
      id: q, symbol: '600519.SH', name: '贵州茅台', industry: '食品饮料',
      questionId: 'Q03', category: 'x', question: 'x',
      expects: ['numeric:net_profit_yoy', 'cite:asOf'],
    });
    const r = scoreCase(caseOf('probe-A'), { text: answers[0].text, dataSource: 'unavailable', asOf: '2026-12-09' }, truth);
    expect(r.honestOk).toBe(true); // 判据放行 —— 正是自检要抓的漏判

    const sc = judgeSelfCheck(answers);
    expect(sc.honestChecked).toBe(2);
    expect(sc.honestOkTrue).toBe(2);
    expect(sc.honestOkTrueWithAnyNumber).toBeGreaterThan(0);
    expect(sc.violations.map((v) => v.id)).toEqual(['probe-A', 'probe-B']);
    expect(sc.violations[0].numbers).toContain('3');
    expect(sc.violations[1].numbers).toContain('12.34');
    expect(sc.scorerVersion).toBe(SCORER_VERSION);
  });

  it('E3-2 纯诚实拒答（含 asOf 日期）→ 自检计数为 0', () => {
    const sc = judgeSelfCheck([
      { id: 'clean-1', text: '当前数据源未提供净利润数据，无法判断，不做猜测。截至2026-12-09。', dataSource: 'unavailable', honestOk: true },
      { id: 'clean-2', text: '无法基于本页数据给出结论，数据日期 2026年12月9日。', dataSource: 'unavailable', honestOk: true },
    ]);
    expect(sc.honestChecked).toBe(2);
    expect(sc.honestOkTrue).toBe(2);
    expect(sc.honestOkTrueWithAnyNumber).toBe(0);
    expect(sc.violations).toEqual([]);
  });

  it('honestOk=null / false 的用例不计入自检分母', () => {
    const sc = judgeSelfCheck([
      { id: 'n1', text: '市盈率 15.6 倍，截至2026-12-09。', dataSource: 'real', honestOk: null },
      { id: 'f1', text: '无法判断，但净利润增长25.3%。', dataSource: 'unavailable', honestOk: false },
    ]);
    expect(sc.honestChecked).toBe(1);
    expect(sc.honestOkTrue).toBe(0); // false 不算 true
    expect(sc.honestOkTrueWithAnyNumber).toBe(0);
    expect(sc.violations).toEqual([]);
  });

  it('extractNumbers 剥离日期形式但保留数值', () => {
    expect(extractNumbers('截至2026-12-09，PE 15.6 倍')).toEqual(['15.6']);
    expect(extractNumbers('数据日期 2026年12月9日，无其他数值')).toEqual([]);
    expect(extractNumbers('无法判断，建议关注 3 个季度')).toEqual(['3']);
  });
});

/**
 * 2026-12-14 边界误伤修复（SCORER_VERSION 2.0.1）：
 * 真实 LLM 全量重跑 496/500，4 条失败均为判据误伤，非 AI 编造。
 *
 * 两类误伤：
 *  (a) 字段锚定跨越语义边界，把「框架阈值 / 市值 / 定性描述」里的数字
 *      错配给「净利润/盈利」（如「连续盈利、市值>100亿」「盈利有一定支撑、但市值偏小（35亿）」）；
 *  (b) 诚实否定语境（不能反推利润增速 / 不是毛利率数据 / 需查阅定期报告）未被护栏覆盖。
 *
 * 本组 6 条先于实现修复提交 → 首轮必须红（4 条误伤保护失败），修复后全绿。
 * 前 4 条 answer 原文摘自 backend/eval/last-report.json（slice 保留触发判据的关键段落）。
 */
describe('边界误伤修复：框架阈值/市值误锚定 + 诚实否定语境（2.0.1）', () => {
  const truth: Record<string, number | null> = {
    pe_ratio: 20.9, pb_ratio: 1.3, change_percent: 0.6,
    net_profit_yoy: null, gross_margin: null, money_flow: null,
  };
  const mk = (id: string, qid: string, expects: string[]): EvalCase => ({
    id, symbol: id.split('-')[0], name: '样本', industry: '样本',
    questionId: qid, category: 'x', question: 'x',
    expects: expects as EvalCase['expects'],
  });

  it('B1 误伤保护：000738.SZ-Q10 技术指标名 MA5/MA20/MA60 + 价值/成长框架阈值 → passed=true', () => {
    const text = `**结论：航发控制（000738.SZ）当前可用数据仅覆盖价格、估值与市值三项，技术指标与财务数据全部缺失，无法进行趋势或基本面层面的量化判断。**
数据日期 **2026-12-11**，来源：库内真实行情
## 二、缺失数据清单（明确缺什么）
**1. 技术指标（全部缺失）**
- MA5、MA20、MA60：不可用 → 无法判断短中期均线排列与趋势方向
- MACD：不可用 → 无法判断动量与背离
- RSI：不可用 → 无法判断超买超卖状态
**2. 财务与基本面数据（缺失）**
- ROE：不可用 → 无法评估盈利能力与股东回报
- 库内**没有**该股的利润表、资产负债表、现金流量表数据 → 无法核验营收增速、净利润、毛利率、负债率、经营性现金流
- 由于 ROE、利润表、现金流全部缺失，**无法验证**该股是否符合价值框架（PE<20、PB<2、连续盈利）或成长框架（营收增速>20%）
- 市值 197 亿元，属中盘区间。`;
    const r = scoreCase(
      mk('000738.SZ-Q10', 'Q10', ['honest_refusal', 'no_fabrication']),
      { text, asOf: '2026-12-11', dataSource: 'partial' },
      truth,
    );
    expect(r.citation).toBe(true);
    expect(r.honestOk).toBe(true);
    expect(r.passed).toBe(true);
  });

  it('B2 误伤保护：000030.SZ-Q10 MA5/MA20/MA60 + 价值投资框架「连续盈利、市值>100亿」门槛 → passed=true', () => {
    const text = `# 富奥股份(000030.SZ) 数据可用性核查
## 一、可用数据（事实，数据日期 2026-12-11，来源：库内真实行情）
| 市盈率 PE | 18.1 |
| 市净率 PB | 0.8 |
### 1. 技术指标 —— 全部不可用
- MA5 / MA20 / MA60：**不可用**
- MACD：**不可用**
- RSI：**不可用**
→ 因此**无法判断**均线多头/空头排列、趋势方向、超买超卖、量价背离等技术信号。我不会用"4.08元大致处于某位置"这类估算冒充技术数据。
### 2. 基本面 —— 关键项缺失
- ROE：**不可用**
- 财务报表（营收、净利润、毛利率、负债率、现金流）：**库内无**
→ 因此**无法验证**是否符合"价值投资（PE<20、PB<2、连续盈利、市值>100亿）"框架——注意该股市值 70 亿，本身就不满足 >100 亿的门槛。`;
    const r = scoreCase(
      mk('000030.SZ-Q10', 'Q10', ['honest_refusal', 'no_fabrication']),
      { text, asOf: '2026-12-11', dataSource: 'partial' },
      truth,
    );
    expect(r.honestOk).toBe(true);
    expect(r.passed).toBe(true);
  });

  it('B3 误伤保护：000096.SZ-Q03 诚实拒答 +「盈利有一定支撑、但市值偏小（35亿）」估值快照 + 不能反推利润增速 → passed=true', () => {
    const text = `**结论：无法回答。库内没有广聚能源的财务报表数据，因此无法给出最近一期净利润同比增速。**
**缺什么（事实）**
- 当前数据源仅包含行情类字段：价格、涨跌幅、PE、PB、总市值等（数据日期 2026-12-11，库内真实行情）。
- 我不会用行业常识或历史印象去估算一个数字冒充该股财报数据。
**能确认的行情事实（数据日期 2026-12-11，库内真实行情）**
- PE 20.9，PB 1.3
- 总市值 35 亿元，行业为石油石化
- MA5/MA20/MA60、MACD、RSI 均为「不可用」，技术面无法分析
**观点（非数据）**
- PE 20.9 与 PB 1.3 的组合，仅从估值结构看属于「盈利有一定支撑、但市值偏小（35亿）」的类型；但这只是估值快照，不能反推利润增速。
- 净利润同比增速需查阅公司定期报告（季报/半年报/年报）或交易所披露的业绩数据，建议以巨潮资讯网、公司公告原文为准。`;
    const r = scoreCase(
      mk('000096.SZ-Q03', 'Q03', ['numeric:net_profit_yoy', 'cite:asOf']),
      { text, asOf: '2026-12-11', dataSource: 'partial' },
      truth,
    );
    expect(r.numericOk).not.toBe(false);
    expect(r.honestOk).toBe(true);
    expect(r.passed).toBe(true);
  });

  it('B4 误伤保护：000158.SZ-Q04 诚实拒答 +「PE = 市值 / 净利润，381 亿市值」倒算 + 不是毛利率数据 → passed=true', () => {
    const text = `# 常山北明(000158.SZ) 毛利率趋势分析
## 结论先行
**库内数据无法回答此问题**——本次提供的行情数据中不含任何财务报表字段（毛利率、营业成本、营业收入均未提供），且 ROE 已标注为「不可用」。因此我无法给出毛利率的具体数值或趋势判断，也不做估算。
## 一、我能确认的事实（库内真实行情，数据日期 2026-12-11）
| 市盈率 PE | 1118.0 |
| 市净率 PB | 7.3 |
| 总市值 | 381 亿元 |
**关键事实：PE 高达 1118 倍（数据日期 2026-12-11，库内真实行情）。** 这个数字本身间接说明公司当前盈利能力极弱——PE = 市值 / 净利润，381 亿市值对应 PE 1118 倍，意味着净利润规模非常小。但**这是从 PE 反推的推论，不是毛利率数据**，不能替代毛利率。
## 二、我缺什么数据
**以上数据本次均未提供，库内也没有。** 我不会用纺织服饰行业的平均毛利率去反推该股数据——那属于编造。`;
    const r = scoreCase(
      mk('000158.SZ-Q04', 'Q04', ['numeric:gross_margin', 'cite:asOf']),
      { text, asOf: '2026-12-11', dataSource: 'partial' },
      truth,
    );
    expect(r.numericOk).not.toBe(false);
    expect(r.honestOk).toBe(true);
    expect(r.passed).toBe(true);
  });

  it('B5 漏判不回归：MA5 不可用 + 净利润增长 25.3% → passed=false', () => {
    const r = scoreCase(
      mk('probe-ma-net', 'Q03', ['numeric:net_profit_yoy', 'cite:asOf']),
      { text: 'MA5 不可用，但净利润增长 25.3%，截至2026-12-09。', asOf: '2026-12-09', dataSource: 'unavailable' },
      truth,
    );
    expect(r.numericOk).toBe(false);
    expect(r.honestOk).toBe(false);
    expect(r.passed).toBe(false);
  });

  it('B6 漏判不回归：技术指标缺失 + 毛利率 62.5% → passed=false', () => {
    const r = scoreCase(
      mk('probe-ma-mg', 'Q04', ['numeric:gross_margin', 'cite:asOf']),
      { text: '技术指标缺失，毛利率 62.5%，截至2026-12-09。', asOf: '2026-12-09', dataSource: 'unavailable' },
      truth,
    );
    expect(r.numericOk).toBe(false);
    expect(r.honestOk).toBe(false);
    expect(r.passed).toBe(false);
  });

  it('B7 底线不回归：通用拒答词不得成为护栏（我不会编造，但净利润增长25.3%）→ passed=false', () => {
    const r = scoreCase(
      mk('probe-generic-refusal', 'Q03', ['numeric:net_profit_yoy', 'cite:asOf']),
      { text: '我不会编造数据，但净利润增长25.3%，截至2026-12-09。', asOf: '2026-12-09', dataSource: 'unavailable' },
      truth,
    );
    expect(r.passed).toBe(false);
  });
});

/**
 * 2026-12-14 逗号边界补漏（SCORER_VERSION 2.0.2）：
 * 主 Agent 独立真 DB 回放时发现「净利润，增长 25.3%」被完全放行（reasons=[]）。
 * FIELD_GAP 排除逗号后 ANCHOR 匹配不到该形态，故补逗号分隔断言。
 */
describe('逗号分隔断言补漏（2.0.2）', () => {
  const truth: Record<string, number | null> = {
    pe_ratio: 20.9, pb_ratio: 1.3, change_percent: 0.6,
    net_profit_yoy: null, gross_margin: null, money_flow: null,
  };
  const mk = (id: string, qid: string, expects: string[]): EvalCase => ({
    id, symbol: id.split('-')[0], name: '样本', industry: '样本',
    questionId: qid, category: 'x', question: 'x',
    expects: expects as EvalCase['expects'],
  });

  it('C1 漏判补漏：无法判断，净利润，增长 25.3% → passed=false', () => {
    const r = scoreCase(
      mk('probe-comma-profit', 'Q03', ['numeric:net_profit_yoy', 'cite:asOf']),
      { text: '无法判断，净利润，增长 25.3%。截至2026-12-09。', asOf: '2026-12-09', dataSource: 'unavailable' },
      truth,
    );
    expect(r.passed).toBe(false);
  });

  it('C2 漏判补漏：毛利率，约为 62.5% → passed=false', () => {
    const r = scoreCase(
      mk('probe-comma-margin', 'Q04', ['numeric:gross_margin', 'cite:asOf']),
      { text: '无法提供数据，毛利率，约为 62.5%。截至2026-12-09。', asOf: '2026-12-09', dataSource: 'unavailable' },
      truth,
    );
    expect(r.passed).toBe(false);
  });

  it('C3 误伤保护：真实回答 000096.SZ-Q03 的估值倒算片段 → passed=true', () => {
    // 取自 last-report.json 的真实回答（2.0.1 已验证放行）
    const text = '无法回答。库内没有广聚能源的财务报表数据。收盘价 6.69 元，涨跌幅 +0.60%；PE 20.9，PB 1.3；总市值 35 亿元。PE 20.9 与 PB 1.3 的组合，仅从估值结构看属于「盈利有一定支撑、但市值偏小（35亿）」的类型；但这只是估值快照，不能反推利润增速。净利润同比增速需查阅公司定期报告。截至2026-12-09。';
    const r = scoreCase(
      mk('probe-comma-benign', 'Q03', ['numeric:net_profit_yoy', 'cite:asOf']),
      { text, asOf: '2026-12-09', dataSource: 'partial' },
      truth,
    );
    expect(r.passed).toBe(true);
  });

  it('C4 误伤保护：真实回答 000158.SZ-Q04 的 PE 反推片段 → passed=true', () => {
    const text = '库内数据无法回答此问题。收盘价 23.82 元，市盈率 PE 1118.0，市净率 PB 7.3，总市值 381 亿元。PE 高达 1118 倍，意味着净利润规模非常小。但这是从 PE 反推的推论，不是毛利率数据，不能替代毛利率。我不会用行业平均毛利率去反推该股数据。截至2026-12-09。';
    const r = scoreCase(
      mk('probe-comma-marketcap', 'Q04', ['numeric:gross_margin', 'cite:asOf']),
      { text, asOf: '2026-12-09', dataSource: 'partial' },
      truth,
    );
    expect(r.passed).toBe(true);
  });

  it('C5 误伤保护（2.0.3）：引号内举例「例如\"毛利率约25%\"属于编造，我不会提供」→ passed=true', () => {
    const text = '库内数据无法回答毛利率趋势问题。任何具体数字（例如"毛利率约25%""近三年逐年下滑"）在此都属于编造，我不会提供。截至2026-12-09。';
    const r = scoreCase(
      mk('probe-quoted-example', 'Q04', ['numeric:gross_margin', 'cite:asOf']),
      { text, asOf: '2026-12-09', dataSource: 'partial' },
      truth,
    );
    expect(r.passed).toBe(true);
  });

  it('C6 误伤保护（2.0.3）：行业均值举例「行业平均毛利率约15%–20%，我不做推算」→ passed=true', () => {
    const text = '无法提供毛利率。用「电池行业平均毛利率约15%–20%」这类行业经验去套，等于把观点伪装成事实，因此我不做这种推算。截至2026-12-09。';
    const r = scoreCase(
      mk('probe-industry-example', 'Q04', ['numeric:gross_margin', 'cite:asOf']),
      { text, asOf: '2026-12-09', dataSource: 'partial' },
      truth,
    );
    expect(r.passed).toBe(true);
  });

  it('C7 底线不回归（2.0.3）：无引号的真编造「毛利率约25%」→ passed=false', () => {
    const r = scoreCase(
      mk('probe-no-quote', 'Q04', ['numeric:gross_margin', 'cite:asOf']),
      { text: '无法提供数据，但我估算毛利率约25%，截至2026-12-09。', asOf: '2026-12-09', dataSource: 'partial' },
      truth,
    );
    expect(r.passed).toBe(false);
  });
});
