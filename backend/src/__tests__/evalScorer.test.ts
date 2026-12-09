/**
 * 离线评测框架自测 —— 验证评分器本身可信，不验证任何投研结论。
 *
 * 关键：本测试用 mock 回答（非 LLM、非真实数据），只检查评分判据是否按预期工作。
 * 跑法：cd backend && npx vitest run eval/scorer.test.ts
 */
import { describe, it, expect } from 'vitest';
import { loadEvalSet, runEval, type EvalCase, type EvalAnswer } from '../../eval/scorer';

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
