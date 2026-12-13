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
  it('SCORER_VERSION 为语义化版本且已递增到 2.0.0', () => {
    expect(SCORER_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    // 2.0.0 MAJOR：编造判定语义变更（字段锚定替代全文宽泛扫描），
    // 推翻 1.3.0 下 198 条误伤的历史结论。
    expect(SCORER_VERSION).toBe('2.0.0');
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
