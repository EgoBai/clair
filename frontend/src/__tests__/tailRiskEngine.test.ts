import { describe, it, expect } from 'vitest';
import { analyzeTailRisk, ReturnSeries } from '../utils/tailRiskEngine';

describe('尾部风险管理引擎', () => {
  const makeReturns = (code: string, n: number, weight: number): ReturnSeries => ({
    code,
    returns: Array.from({ length: n }, () => {
      const u1 = Math.random();
      const u2 = Math.random();
      const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
      return 0.0005 + 0.02 * z;
    }),
    weights: weight,
  });

  const returns: ReturnSeries[] = [
    makeReturns('A', 252, 0.5),
    makeReturns('B', 252, 0.3),
    makeReturns('C', 252, 0.2),
  ];

  it('应该计算组合VaR', () => {
    const result = analyzeTailRisk(returns);
    expect(result.portfolio.var95).toBeLessThan(0);
    expect(result.portfolio.var99).toBeLessThanOrEqual(result.portfolio.var95);
  });

  it('应该计算CVaR', () => {
    const result = analyzeTailRisk(returns);
    expect(result.portfolio.cvar95).toBeLessThanOrEqual(result.portfolio.var95);
  });

  it('应该计算偏度和峰度', () => {
    const result = analyzeTailRisk(returns);
    expect(typeof result.portfolio.skewness).toBe('number');
    expect(typeof result.portfolio.kurtosis).toBe('number');
  });

  it('应该计算最大回撤', () => {
    const result = analyzeTailRisk(returns);
    expect(result.portfolio.maxDrawdown).toBeLessThanOrEqual(0);
  });

  it('应该分析极端事件概率', () => {
    const result = analyzeTailRisk(returns);
    expect(result.extremeEvents.length).toBe(4);
    for (const e of result.extremeEvents) {
      expect(e.probability).toBeGreaterThanOrEqual(0);
      expect(e.probability).toBeLessThanOrEqual(1);
    }
  });

  it('应该生成对冲建议', () => {
    const result = analyzeTailRisk(returns);
    expect(Array.isArray(result.hedgingRecs)).toBe(true);
  });

  it('应该生成压力测试', () => {
    const result = analyzeTailRisk(returns);
    expect(result.stressTests.length).toBeGreaterThan(0);
    for (const st of result.stressTests) {
      expect(typeof st.loss).toBe('number');
    }
  });

  it('应该分析个股尾部风险', () => {
    const result = analyzeTailRisk(returns);
    expect(result.individual.length).toBe(3);
    for (const ind of result.individual) {
      expect(ind.metrics.var95).toBeDefined();
    }
  });

  it('应该计算风险预算', () => {
    const result = analyzeTailRisk(returns);
    expect(result.riskBudget).toBeGreaterThanOrEqual(0);
    expect(result.riskBudget).toBeLessThanOrEqual(1);
  });

  it('空数据应抛出错误', () => {
    expect(() => analyzeTailRisk([])).toThrow();
  });

  it('应该计算尾部风险指标', () => {
    const result = analyzeTailRisk(returns);
    expect(result.portfolio.tailRisk).toBeGreaterThanOrEqual(0);
  });
});

describe('最大回撤按日收益原始顺序与历史峰值计算', () => {
  const single = (returns: number[]) => analyzeTailRisk([{ code: 'A', weights: 1, returns }]);

  it.each([
    { name: '首日下跌从初始净值 1 起算', returns: [-0.2, 0.25], expected: -0.2 },
    { name: '400 → 380 → 361', returns: [380 / 400 - 1, 361 / 380 - 1], expected: -0.0975 },
    { name: '先涨后连续跌，相对于峰值', returns: [0.5, -0.1, -0.2], expected: -0.28 },
    { name: '恢复创新高后按新高重新计算', returns: [-0.1, 0.5, -0.2, -0.1], expected: -0.28 },
    { name: '恢复后仍保留此前更大回撤', returns: [-0.2, -0.1, 0.5, -0.1], expected: -0.28 },
    { name: '平盘', returns: [0, 0, 0], expected: 0 },
    { name: '持续上涨', returns: [0.1, 0.2], expected: 0 },
    { name: '净值归零后不再跌破零', returns: [-0.2, -1, -0.5, 1], expected: -1 },
  ])('$name', ({ returns, expected }) => {
    const result = single(returns);
    expect(result.portfolio.maxDrawdown).toBeCloseTo(expected, 12);
    expect(result.individual[0].metrics.maxDrawdown).toBeCloseTo(expected, 12);
  });

  it('同一组日收益不同次序只改变回撤，不改变分位数和尾部均值', () => {
    const together = single([0.25, -0.1, -0.1]).portfolio;
    const apart = single([-0.1, 0.25, -0.1]).portfolio;
    expect(together.maxDrawdown).toBeCloseTo(-0.19, 12);
    expect(apart.maxDrawdown).toBeCloseTo(-0.1, 12);
    expect(together).toEqual({ ...apart, maxDrawdown: together.maxDrawdown });
    expect(together).toMatchObject({ var95: -0.1, var99: -0.1, cvar95: -0.1, cvar99: -0.1 });
  });

  it('先合成每天的组合收益，逐日复合，不平均单个标的回撤', () => {
    const result = analyzeTailRisk([
      { code: 'A', weights: 0.5, returns: [-0.1, 0] },
      { code: 'B', weights: 0.5, returns: [0, -0.1] },
    ]);
    expect(result.portfolio.maxDrawdown).toBeCloseTo(-0.0975, 12);
    for (const asset of result.individual) expect(asset.metrics.maxDrawdown).toBeCloseTo(-0.1, 12);
    expect(result.portfolio.var95).toBe(-0.05);
    expect(result.portfolio.cvar95).toBe(-0.05);
  });

  it.each([[], [NaN], [Infinity], [-1.01], [0, null], [-1, NaN]].map(returns => ({ returns })))(
    '无效序列 $returns 不补零', ({ returns }) => {
      expect(() => single(returns as number[])).toThrow();
    });

  it('不截断错位的日收益或隐式接受无效权重', () => {
    const a = { code: 'A', weights: 0.5, returns: [0] };
    expect(() => analyzeTailRisk([a, { code: 'B', weights: 0.5, returns: [0, -0.1] }])).toThrow();
    expect(() => analyzeTailRisk([{ ...a, weights: NaN }])).toThrow();
  });
});
