import { describe, expect, it } from 'vitest';
import { portfolioDailyStats, stressTestPortfolio } from '../utils/portfolioStressEngine';

function estimate(returns: number[], marketReturn = -0.1) {
  return stressTestPortfolio(
    [{ code: '600519.SH', weight: 1, beta: 1, returns }],
    [{ name: '合成冲击', description: '恢复期对照', factorShocks: {}, marketReturn, volatilityMultiplier: 1.6 }],
  );
}

describe('分价和组合加权的舍入误差', () => {
  const rates = (first: number, mid: number, last: number) => [mid / first - 1, last / mid - 1];

  it.each([[4, 3.8, 3.61], [36, 37.8, 39.69]])('同收益 %s → %s → %s 不产生伪恢复期', (a, b, c) => {
    const returns = rates(a, b, c);
    expect(returns[0]).not.toBe(returns[1]);
    const result = estimate(returns);
    expect(result.worstCase.estimatedRecoveryDays).toBeNull();
    expect(Math.abs(result.worstCase.varImpact)).toBe(0);
    expect(result.recommendations.join('')).not.toContain('恢复期');
    expect(estimate(returns, 0).worstCase.estimatedRecoveryDays).toBe(0);
  });

  it.each([
    { a: [36, 37.8, 39.69], b: [36, 37.8, 39.69], expected: 0.05 },
    { a: [4, 3.8, 3.61], b: [36, 37.8, 39.69], expected: 451 / 10825 },
    { a: [36, 37.8, 35.91], b: [36, 34.2, 35.91], expected: 0 },
  ])('组合恒定收益 $expected 保留其水平和零波动', ({ a, b, expected }) => {
    const holdings = [a, b].map(([first, mid, last]) => ({
      weight: last / (a[2] + b[2]), returns: rates(first, mid, last),
    }));
    const { portRet, dailyVolatility } = portfolioDailyStats(holdings);
    expect(dailyVolatility).toBe(0);
    expect(portRet[0]).toBe(portRet[1]);
    expect(portRet[0]).toBeCloseTo(expected, 14);
    if (expected === 0) expect(portRet).toEqual([0, 0]);
  });

  it('同一组合只清除抵消日的残差，保留另一天可分辨的极小收益', () => {
    const { portRet, dailyVolatility } = portfolioDailyStats([
      { weight: 0.5, returns: rates(36, 37.8, 35.91) },
      { weight: 0.5, returns: rates(36, 34.2, 35.910000000001) },
    ]);
    expect(portRet[0]).toBe(0);
    expect(portRet[1]).toBeCloseTo(1e-12 / 34.2 / 2, 15);
    expect(dailyVolatility).toBeGreaterThan(0);
  });

  it('不按固定绝对阈值舍弃可分辨的微小变化', () => {
    const returns = [1e-17, 2e-17];
    expect(portfolioDailyStats([{ weight: 1, returns }]).portRet).toEqual(returns);
    expect(estimate(returns).worstCase.varImpact).toBeLessThan(0);
    expect(estimate(rates(400, 420, 441.00000000001)).worstCase.estimatedRecoveryDays).toBeGreaterThan(0);
    const drift = Array.from({ length: 10 }, (_, i) => (1.05 + i * Number.EPSILON) - 1);
    expect(portfolioDailyStats([{ weight: 1, returns: drift }]).portRet).toEqual(drift);
  });
});

describe('压力测试的恢复期与建议', () => {
  it('平价行情保留零波动冲击，无法估算恢复期也不据此推荐', () => {
    const result = estimate([0, 0]);
    expect(result.worstCase.estimatedRecoveryDays).toBeNull();
    expect(Math.abs(result.worstCase.varImpact)).toBe(0);
    expect(result.recommendations.join('')).not.toContain('恢复期');
  });

  it('没有亏损时恢复目标为 0，保留真实的 0 天', () => {
    expect(estimate([0, 0], 0).worstCase.estimatedRecoveryDays).toBe(0);
    expect(estimate([0.05, 0.05], 0.1).worstCase.estimatedRecoveryDays).toBe(0);
    expect(estimate([0.1, -0.1], 0).worstCase.estimatedRecoveryDays).toBe(0);
  });

  it.each([0.05, -0.05])('每天同为 %s 时，方向不等于波动', r => {
    const result = estimate([r, r, r]);
    expect(result.worstCase.portfolioLoss).toBe(-0.1);
    expect(result.worstCase.estimatedRecoveryDays).toBeNull();
    expect(Math.abs(result.worstCase.varImpact)).toBe(0);
    expect(result.recommendations.join('')).not.toContain('恢复期');
  });

  it('先按日加权再计算样本标准差，等权反向相抵、不等权保留波动', () => {
    const scenario = { name: '组合冲击', description: '两标的', marketReturn: -0.1, factorShocks: {}, volatilityMultiplier: 1.6 };
    const pair = (weight: number) => stressTestPortfolio([
      { code: '600519.SH', weight, beta: 1, returns: [0.02, -0.02] },
      { code: '000858.SZ', weight: 1 - weight, beta: 1, returns: [-0.02, 0.02] },
    ], [scenario]).worstCase;
    expect(pair(0.5).estimatedRecoveryDays).toBeNull();
    expect(Math.abs(pair(0.5).varImpact)).toBe(0);
    // 75:25 后日收益为 +1%、−1%，波动与单标的相同。
    expect(pair(0.75).estimatedRecoveryDays).toBe(9);
    expect(pair(0.75).varImpact).toBeCloseTo(-1.65 * 1.6 * Math.SQRT2 * 0.01, 12);
  });

  it('微小非零收益差按原始精度估计', () => {
    const result = estimate([0.05, 0.05000001]);
    expect(result.worstCase.estimatedRecoveryDays).toBe(17677670);
    expect(result.worstCase.varImpact).toBeLessThan(0);
  });

  it('按日波动估计恢复天数，超过 90 天才提醒', () => {
    const short = estimate([0.1, -0.1]);
    expect(short.worstCase.estimatedRecoveryDays).toBe(1);
    expect(short.recommendations.join('')).not.toContain('恢复期');
    const long = estimate([0.01, -0.01]);
    expect(long.worstCase.estimatedRecoveryDays).toBe(9);
    expect(long.recommendations.join('')).not.toContain('恢复期');
    const slow = estimate([0.0001, -0.0001]);
    expect(slow.worstCase.estimatedRecoveryDays).toBe(884);
    expect(slow.recommendations.join('')).toContain('恢复期过长');
  });
});
