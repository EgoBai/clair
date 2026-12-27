import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import RiskCenterPage from '../pages/RiskCenterPage';
import * as correlationEngine from '../utils/correlationEngine';
import * as tailEngine from '../utils/tailRiskEngine';
import * as stressEngine from '../utils/portfolioStressEngine';
import { accountId, setAuthTokens, setStoredUser } from '../utils/authToken';
import { getPageDataSource, subscribePageDataSource } from '../utils/pageDataSource';
import { buildDataAvailabilityClause } from '../utils/aiDataAvailability';

const request = vi.fn();
const holding = {
  symbol: '600519.SH', name: '甲持仓', quantity: 100, costPrice: 10, currentPrice: 10, returns: [0.1, -1 / 11],
};
const good = { dataSource: 'real', holdings: [holding], priceDates: ['2026-12-23', '2026-12-24', '2026-12-25'] };

function response(data: object, extra: object = {}) {
  return { ok: true, json: async () => ({ success: true, data, ...extra }) };
}

async function checkSource(source: string) {
  await waitFor(() => expect(getPageDataSource()).toBe(source));
  expect(Boolean(buildDataAvailabilityClause(getPageDataSource()))).toBe(source !== 'real');
  expect(screen.queryByText(/正在加载持仓/)).toBeNull();
}

async function refreshRisk(expectedRequests: number) {
  // 页面已广播数据状态时，AntD 按钮仍可能在 loading 中并忽略点击。
  const button = await waitFor(() => {
    const refresh = screen.getByRole('button', { name: /刷\s*新/ });
    expect(refresh.classList.contains('ant-btn-loading')).toBe(false);
    return refresh;
  });
  fireEvent.click(button);
  await waitFor(() => expect(request).toHaveBeenCalledTimes(expectedRequests));
}

function scenario(name = '白酒行业黑天鹅') {
  return screen.getByText(name).closest('tr')?.textContent;
}

function recoveryCell(name: string) {
  return screen.getByText(name).closest('tr')?.lastElementChild?.textContent;
}

beforeEach(() => {
  setAuthTokens('fixture');
  setStoredUser({ id: 'A' });
  vi.stubGlobal('fetch', request);
  request.mockResolvedValue(response(good));
});

afterEach(() => {
  cleanup();
  expect(getPageDataSource()).toBeNull();
  localStorage.clear();
  request.mockReset();
  vi.unstubAllGlobals();
});

describe('风控页的情景与市场身份', () => {
  it.each([
    ['600519.SH', '-26.00%'], ['600519', '-26.00%'], ['sh600519', '-26.00%'],
    ['600519.SZ', '-4.00%'], ['000858.SZ', '-28.00%'],
  ])('持仓 %s 的行业冲击为 %s，原代码仍可核对', async (symbol, loss) => {
    request.mockResolvedValue(response({ ...good, holdings: [{ ...holding, symbol }] }));
    render(<RiskCenterPage />);
    await checkSource('real');
    expect(scenario()).toContain(loss + '甲持仓 ' + loss);
    expect(screen.getAllByText(symbol).length).toBeGreaterThan(0);
    expect(scenario('大盘急跌 -10%')).toContain('-10.00%');
  });

  it('引擎抛错后本地降级仍按相同市场匹配', async () => {
    const engine = vi.spyOn(stressEngine, 'stressTestPortfolio').mockImplementation(() => { throw Error('fixture'); });
    const sources: (string | null)[] = [];
    const unsubscribe = subscribePageDataSource(() => sources.push(getPageDataSource()));
    try {
      render(<RiskCenterPage />);
      await screen.findByText(/降级为本地计算/);
      expect(scenario()).toContain('-26.00%甲持仓 -26.00%');
      expect(scenario()).toMatch(/——$/);
      expect(screen.getByText(/组合韧性评分/).textContent).toMatch(/—$/);
      expect(screen.getByText(/VaR 冲击、恢复期和韧性评分/)).toBeTruthy();
      expect(screen.getByText(/数据来源：部分可用/)).toBeTruthy();
      expect(screen.getByText('组合年化波动率').parentElement?.textContent).toContain('214.29%');
      expect(screen.queryByText(/波动为零/)).toBeNull();
      await checkSource('partial');
      expect(sources).not.toContain('real');
    } finally {
      unsubscribe();
      engine.mockRestore();
    }
  });

  it('同码跨市场分别匹配，000001.SH 不承受深市个股的加息冲击', async () => {
    request.mockResolvedValue(response({ ...good, holdings: [
      { ...holding, symbol: '000001.SH', name: '沪市标的' },
      { ...holding, symbol: '000001.SZ', name: '深市持仓' },
    ] }));
    render(<RiskCenterPage />);
    await checkSource('real');
    expect(scenario('加息 利率 +50bp')).toContain('-4.50%深市持仓 -3.00%');
    expect(screen.getAllByText('000001.SH').length).toBeGreaterThan(0);
    expect(screen.getAllByText('000001.SZ').length).toBeGreaterThan(0);
  });
});

function closingPrices(...series: number[][]) {
  return response({
    ...good,
    priceDates: series[0].map((_, i) =>
      new Date(Date.UTC(2026, 11, 26 - series[0].length + i)).toISOString().slice(0, 10)),
    holdings: series.map((prices, i) => ({
      ...holding, symbol: ['600519.SH', '000001.SZ', '600036.SH'][i], name: '甲乙丙'[i] + '持仓',
      currentPrice: prices[prices.length - 1],
      returns: prices.slice(1).map((price, j) => price / prices[j] - 1),
    })),
  });
}

function matrixCells(name: string) {
  const row = screen.getByText(name).closest('tr')!;
  return Array.from(row.cells).slice(1);
}

describe('相关性缺口与页面广播', () => {
  it.each([
    { prices: [[4, 4.2, 4.41], [5, 5.3, 5.4]], days: 8, constant: '甲持仓' },
    { prices: [[4, 4.2, 4.4], [6, 6, 6]], days: 176, constant: '乙持仓' },
    { prices: [[4, 3.8, 3.61], [36, 37.8, 39.69], [17, 17, 17.01]], days: 1066, constant: '甲持仓' },
    { prices: [[400, 420, 441.01], [400, 420, 441]], days: 14850, constant: '乙持仓' },
  ])('恒定持仓没有自相关或配对读数，组合恢复 $days 天仍保留', async ({ prices, days, constant }) => {
    const sources: (string | null)[] = [];
    const unsubscribe = subscribePageDataSource(() => sources.push(getPageDataSource()));
    try {
      request.mockResolvedValue(closingPrices(...prices));
      render(<RiskCenterPage />);
      await screen.findByText('相关性矩阵');
      for (const cell of matrixCells(constant)) {
        expect(cell.textContent).toBe('—');
        expect(cell.querySelector('[style*="background"]')).toBeNull();
      }
      expect(screen.getByText(/收益恒定.*相关性无法计算/)).toBeTruthy();
      expect(screen.getByText('平均相关性 —')).toBeTruthy();
      expect(scenario('大盘急跌 -10%')).toContain('-10.00%');
      expect(recoveryCell('大盘急跌 -10%')).toBe(days + ' 天');
      expect(screen.getByText('最大回撤').parentElement?.textContent).toBe('最大回撤0.00%');
      await checkSource('partial');
      expect(sources).not.toContain('real');
    } finally {
      unsubscribe();
    }
  });

  it.each([false, true])('三标的只统计有效的一对，组合零波动不分摊贡献，降级 %s', async degraded => {
    const engine = degraded ? vi.spyOn(correlationEngine, 'calculateCorrelationMatrix')
      .mockImplementation(() => { throw Error('fixture'); }) : undefined;
    try {
      request.mockResolvedValue(closingPrices([36, 37.8, 35.91], [36, 34.2, 35.91], [8, 8, 8]));
      render(<RiskCenterPage />);
      await screen.findByText('相关性矩阵');
      expect(matrixCells('甲持仓').map(cell => cell.textContent)).toEqual(['1.00', '-1.00', '—']);
      expect(matrixCells('丙持仓').map(cell => cell.textContent)).toEqual(['—', '—', '—']);
      expect(screen.getByText(/平均相关性 -1.00.*1\/3/)).toBeTruthy();
      expect(screen.getByText(/组合波动为零.*风险贡献/)).toBeTruthy();
      expect(Boolean(screen.queryByText(/降级为本地计算/))).toBe(degraded);
      await checkSource('partial');
    } finally {
      engine?.mockRestore();
    }
  });

  it.each([
    { a: [10, 11, 11, 9.9], b: [10, 11, 9.9, 10.89], expected: '0.00' },
    { a: [400, 420, 441.00000000001], b: [5, 5.3, 5.4], expected: '-1.00' },
    { a: [8, 8.4, 9], b: [4, 4.2, 4.5], expected: '1.00' },
  ])('有方差的有效相关性 $expected 保留读数和颜色', async ({ a, b, expected }) => {
    request.mockResolvedValue(closingPrices(a, b));
    render(<RiskCenterPage />);
    await checkSource('real');
    const pair = matrixCells('甲持仓')[1];
    expect(pair.textContent).toBe(expected);
    expect(pair.querySelector('[style*="background"]')).toBeTruthy();
    expect(screen.getByText('平均相关性 ' + expected)).toBeTruthy();
  });

  it('引擎返回非有限值时用本地计算保留真零，广播降级状态', async () => {
    const original = correlationEngine.calculateCorrelationMatrix;
    const engine = vi.spyOn(correlationEngine, 'calculateCorrelationMatrix')
      .mockImplementation(input => ({ ...original(input), matrix: [[1, NaN], [NaN, 1]] }));
    try {
      request.mockResolvedValue(closingPrices([10, 11, 11, 9.9], [10, 11, 9.9, 10.89]));
      render(<RiskCenterPage />);
      await checkSource('partial');
      expect(screen.getByText(/降级为本地计算/)).toBeTruthy();
      expect(matrixCells('乙持仓')[0].textContent).toBe('0.00');
      expect(screen.getByText('平均相关性 0.00')).toBeTruthy();
    } finally {
      engine.mockRestore();
    }
  });

  it('新账号只有单一持仓时配对不适用，旧账号迟到的缺口不会覆盖新状态', async () => {
    let finish!: (value: unknown) => void;
    const partial = closingPrices([4, 4.2, 4.4], [6, 6, 6]);
    request.mockResolvedValueOnce(partial).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const view = render(<RiskCenterPage />);
    await checkSource('partial');
    await refreshRisk(2);
    setStoredUser({ id: 'B' });
    view.rerender(<RiskCenterPage />);
    await checkSource('real');
    await act(async () => { finish(partial); });
    expect(request).toHaveBeenCalledTimes(3);
    expect(screen.getByText(/单一持仓.*不适用/)).toBeTruthy();
    expect(screen.queryByText(/相关性无法计算/)).toBeNull();
    await checkSource('real');
  });
});

describe('微小百分比与连续收益样本', () => {
  const flat = (n: number) => Array<number>(n).fill(400);
  const market = '大盘急跌 -10%';

  it.each([
    { prices: [...flat(252), 400.01], annual: '0.0025%', impact: '-0.0004%', days: 79373 },
    { prices: [...flat(252), 399.99], annual: '0.0025%', impact: '-0.0004%', days: 79373 },
    { prices: [...flat(251), 399.99, 400], annual: '0.0035%', impact: '-0.0006%', days: 56013 },
    { prices: [...flat(120), 400.01], annual: '0.0036%', impact: '-0.0006%', days: 54773 },
    { prices: [...flat(60), 400.01], annual: '0.01%', impact: '-0.0009%', days: 38730 },
    { prices: [...flat(20), 400.01], annual: '0.01%', impact: '-0.0015%', days: 22361 },
    { prices: [...flat(3), 400.01], annual: '0.02%', impact: '-0.0038%', days: 8661 },
    { prices: [...flat(2), 400.01], annual: '0.03%', impact: '-0.0047%', days: 7072 },
    { prices: [400, 420, 441.01], annual: '0.03%', impact: '-0.0044%', days: 7425 },
    { prices: Array.from({ length: 253 }, (_, i) => [400, 402, 398, 401][i % 4]),
      annual: '10.88%', impact: '-1.81%', days: 19 },
  ])('样本 %# 年化 $annual，情景冲击 $impact，保留 $days 天', async ({ prices, annual, impact, days }) => {
    request.mockResolvedValue(closingPrices(prices));
    render(<RiskCenterPage />);
    await checkSource('real');
    expect(screen.getByText('组合年化波动率').parentElement?.textContent).toBe('组合年化波动率' + annual);
    const table = screen.getByText(market).closest('table')!;
    expect(screen.getByText(market).closest('tr')?.cells[3].textContent).toBe(impact);
    for (const row of Array.from(table.tBodies[0].rows)) {
      expect(row.cells[3].textContent).toMatch(/^-(?!0\.00%)\d+\.\d+%$/);
    }
    expect(recoveryCell(market)).toBe(days + ' 天');
    expect(screen.getByText(/期连续日收益/).textContent).toContain(
      `${prices.length - 1} 期连续日收益，对应每只持仓 ${prices.length} 个收盘价`);
    expect(screen.getByText(/不预测实际恢复时间/).textContent).toMatch(/日波动率.*情景波动倍数.*一半.*情景损失率.*向上取整/);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('微小跌幅保留回撤与尾险指标的非零读数', async () => {
    request.mockResolvedValue(closingPrices([400, 400, 399.99]));
    render(<RiskCenterPage />);
    await checkSource('real');
    for (const title of ['最大回撤', 'VaR (95%, 单日)', '组合 VaR (95%)', '组合 CVaR (95%)']) {
      expect(screen.getByText(title).parentElement?.textContent).toBe(title + '0.0025%');
    }
  });

  it('微小情景损益保留正负方向，比四位小数更小的变化用范围表示', async () => {
    const original = stressEngine.stressTestPortfolio;
    const shocks = [0.000025, -0.000025, 1e-8, -1e-8, 0];
    const engine = vi.spyOn(stressEngine, 'stressTestPortfolio').mockImplementation((assets, scenarios) =>
      original(assets, scenarios.map((item, i) => ({ ...item, marketReturn: shocks[i], factorShocks: {} }))));
    try {
      render(<RiskCenterPage />);
      await checkSource('real');
      const rows = screen.getByText(market).closest('table')!.tBodies[0].rows;
      expect(Array.from(rows, row => row.cells[1].textContent)).toEqual([
        '+0.0025%', '-0.0025%', '增幅不足 0.0001%', '降幅不足 0.0001%', '0.00%',
      ]);
      expect(recoveryCell(market)).toBe('0 天');
    } finally {
      engine.mockRestore();
    }
  });

  it.each([{ prices: flat(253) }, { prices: [400, 420, 441] }])('样本 %# 恒定收益保留真零，受损恢复期仍缺省', async ({ prices }) => {
    request.mockResolvedValue(closingPrices(prices));
    render(<RiskCenterPage />);
    await checkSource('partial');
    expect(screen.getByText('组合年化波动率').parentElement?.textContent).toBe('组合年化波动率0.00%');
    expect(screen.getByText(market).closest('tr')?.cells[3].textContent).toBe('0.00%');
    expect(recoveryCell(market)).toBe('—');
    expect(screen.getByText(/期连续日收益/).textContent).toContain((prices.length - 1) + ' 期连续日收益');
    expect(screen.getByText(/单一持仓.*不适用/)).toBeTruthy();
  });

  it('两个价格日期仅覆盖一期，后端暂停时不显示估算', async () => {
    request.mockResolvedValue(response({ dataSource: 'partial', holdings: [], priceDates: good.priceDates.slice(1),
      notes: '只有一期收益，未汇总风险' }));
    render(<RiskCenterPage />);
    await checkSource('partial');
    expect(screen.getByText('只有一期收益，未汇总风险')).toBeTruthy();
    expect(screen.queryByText(/期连续日收益|不预测实际恢复时间/)).toBeNull();
    expect(screen.queryByText(market)).toBeNull();
  });
});

describe('组合日收益与压力恢复期', () => {
  it('连续上涨但标准差为零时暂停恢复期并使 AI 降级，刷新到非零样本后恢复可用', async () => {
    request.mockResolvedValueOnce(closingPrices([4, 4.2, 4.41]))
      .mockResolvedValueOnce(closingPrices([4, 4.2, 4.42]));
    const sources: (string | null)[] = [];
    const unsubscribe = subscribePageDataSource(() => sources.push(getPageDataSource()));
    try {
      render(<RiskCenterPage />);
      await checkSource('partial');
      expect(buildDataAvailabilityClause(getPageDataSource())).toContain('dataSource=partial');
      expect(screen.getByText('组合年化波动率').parentElement?.textContent).toBe('组合年化波动率0.00%');
      expect(recoveryCell('白酒行业黑天鹅')).toBe('—');
      expect(sources).toContain('partial');
      expect(sources).not.toContain('real');

      const pressureCard = screen.getByText('压力测试').closest<HTMLElement>('.ant-card')!;
      const warning = within(pressureCard).getByRole('alert');
      expect(within(warning).getByText('恢复期估算已暂停')).toBeTruthy();
      expect(within(warning).getByText('不可信')).toBeTruthy();
      expect(within(warning).getByText(/组合日收益的标准差为 0/)).toBeTruthy();

      await refreshRisk(2);
      await checkSource('real');
      expect(getPageDataSource()).toBe('real');
      expect(buildDataAvailabilityClause(getPageDataSource())).toBe('');
      expect(sources[sources.length - 1]).toBe('real');
      expect(sources.filter(source => source === 'real')).toHaveLength(1);
      expect(recoveryCell('白酒行业黑天鹅')).toMatch(/^[1-9]\d* 天$/);
      expect(screen.queryByText('不可信')).toBeNull();
      expect(screen.queryByText('恢复期估算已暂停')).toBeNull();
    } finally {
      unsubscribe();
    }
  });

  it.each([[400, 420, 441], [400, 380, 361], [400, 400, 400], [4, 3.8, 3.61], [36, 37.8, 39.69]])(
    '连续收盘 %s → %s → %s 的日收益恒定，损益仍可核对', async (first, mid, last) => {
      const returns = [mid / first - 1, last / mid - 1];
      request.mockResolvedValue(response({ ...good, holdings: [{ ...holding, currentPrice: last, returns }] }));
      render(<RiskCenterPage />);
      await screen.findByText('组合年化波动率');
      expect(screen.getByText('组合年化波动率').parentElement?.textContent).toContain('0.00%');
      if (last >= first) expect(screen.getByText('最大回撤').parentElement?.textContent).toBe('最大回撤0.00%');
      else expect(screen.getByText('最大回撤').parentElement?.textContent).toBe('最大回撤9.75%');
      if (last !== first) expect(screen.getByText('VaR (95%, 单日)').parentElement?.textContent).toContain('5.00%');
      expect(scenario('大盘急跌 -10%')).toContain('-10.00%甲持仓 -10.00%0.00%—');
      expect(scenario()).toContain('-26.00%甲持仓 -26.00%0.00%—');
      expect(screen.getByText(/波动为零.*恢复期/)).toBeTruthy();
      await checkSource('partial');
    });

  it.each([false, true])('分价反向相抵，主备尾险均显示精确零且刷新后能识别一分差，降级 %s', async degraded => {
    const engine = degraded
      ? vi.spyOn(tailEngine, 'analyzeTailRisk').mockImplementation(() => { throw Error('fixture'); })
      : undefined;
    const pair = (last: number) => response({ ...good, holdings: [
      { ...holding, currentPrice: 35.91, returns: [37.8 / 36 - 1, 35.91 / 37.8 - 1] },
      { ...holding, symbol: '000001.SZ', name: '乙持仓', currentPrice: last, returns: [34.2 / 36 - 1, last / 34.2 - 1] },
    ] });
    try {
      request.mockResolvedValueOnce(pair(35.91)).mockResolvedValueOnce(pair(35.92));
      render(<RiskCenterPage />);
      await screen.findByText('组合年化波动率');
      for (const title of ['组合年化波动率', '最大回撤', 'VaR (95%, 单日)', '组合 VaR (95%)', '组合 CVaR (95%)']) {
        expect(screen.getByText(title).parentElement?.textContent).toBe(title + '0.00%');
      }
      expect(screen.getByText(/波动为零.*恢复期/)).toBeTruthy();
      expect(scenario()).toContain('-15.00%甲持仓 -13.00%0.00%—');
      expect(Boolean(screen.queryByText(/降级为本地计算/))).toBe(degraded);
      await checkSource('partial');
      await refreshRisk(2);
      await screen.findByText('1104 天');
      expect(recoveryCell('大盘急跌 -10%')).toBe('1104 天');
      expect(screen.queryByText(/波动为零/)).toBeNull();
      await checkSource(degraded ? 'partial' : 'real');
    } finally {
      engine?.mockRestore();
    }
  });

  it('等市值的两只标的日收益反向相抵，情景亏损仍保留', async () => {
    request.mockResolvedValue(response({ ...good, holdings: [
      { ...holding, returns: [0.02, -0.02] },
      { ...holding, symbol: '000858.SZ', name: '乙持仓', returns: [-0.02, 0.02] },
    ] }));
    render(<RiskCenterPage />);
    await screen.findByText('组合年化波动率');
    expect(screen.getByText('组合年化波动率').parentElement?.textContent).toContain('0.00%');
    expect(scenario()).toContain('-27.00%乙持仓 -14.00%0.00%—');
    await checkSource('partial');
  });

  it.each([
    { last: 432, annual: '24.05%', marketDays: 9, sectorDays: 20 },
    { last: 441.01, annual: '0.03%', marketDays: 7425, sectorDays: 17160 },
    { last: 441.0000042, annual: '<0.0001%', marketDays: 17677670, sectorDays: 40855059 },
  ])('非零波动按原始精度计算，最后收盘 $last', async ({ last, annual, marketDays, sectorDays }) => {
    const returns = [420 / 400 - 1, last / 420 - 1];
    request.mockResolvedValue(response({ ...good, holdings: [{ ...holding, currentPrice: last, returns }] }));
    render(<RiskCenterPage />);
    await checkSource('real');
    expect(screen.getByText('组合年化波动率').parentElement?.textContent).toContain(annual);
    if (last === 441.0000042) {
      expect(screen.getByText('大盘急跌 -10%').closest('tr')?.cells[3].textContent).toBe('降幅不足 0.0001%');
    }
    expect(recoveryCell('大盘急跌 -10%')).toBe(marketDays + ' 天');
    expect(recoveryCell('白酒行业黑天鹅')).toBe(sectorDays + ' 天');
    expect(screen.queryByText(/波动为零/)).toBeNull();
  });
});

describe('风险贡献图', () => {
  beforeEach(() => {
    // jsdom 不排版。只提供窄屏图框和文字测量，刻度、鼠标命中和提示由 Recharts 生成。
    const original = HTMLElement.prototype.getBoundingClientRect;
    const measure = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.matches('.recharts-responsive-container, .recharts-wrapper')) return new DOMRect(0, 0, 254, 200);
      if (this.id === 'recharts_measurement_span') return new DOMRect(0, 0, (this.textContent?.length ?? 0) * 7, 14);
      if (this.matches('.recharts-tooltip-wrapper')) return new DOMRect(0, 0, 180, 70);
      return original.call(this);
    });
    return () => { measure.mockRestore(); };
  });

  async function hover(chart: Element, x: number, second: boolean, label: string) {
    fireEvent.mouseMove(chart, { clientX: x, clientY: second ? 128 : 42 });
    await waitFor(() => expect(chart.querySelector('.recharts-tooltip-label')?.textContent).toBe(label));
    return chart.querySelector('.recharts-tooltip-item-value')?.textContent;
  }

  it.each([
    { prices: [[4, 4.2, 4.5], [5, 5.3, 5.4]], low: -76.72264, high: 176.72264 },
    { prices: [[36, 37.8, 35.91], [36, 34.2, 35.92]], low: -31218.14947, high: 31318.14947 },
  ])('窄屏刻度简短，横轴包含零与正负贡献 $low 至 $high', async ({ prices, low, high }) => {
    request.mockResolvedValue(closingPrices(...prices));
    const view = render(<RiskCenterPage />);
    await checkSource('real');
    // ResponsiveContainer 在挂载后才生成 .recharts-wrapper；慢机/并发下需等待图表就绪再取刻度与悬停。
    const chart = await waitFor(() => {
      const el = view.container.querySelector<HTMLElement>('.recharts-wrapper');
      expect(el).not.toBeNull();
      return el!;
    });
    const ticks = Array.from(chart.querySelectorAll('svg text'),
      tick => tick.textContent ?? '').filter(text => text.endsWith('%'));
    expect(ticks.join(' ')).not.toMatch(/\.\d{6,}/);
    expect(ticks.length).toBeGreaterThanOrEqual(3);
    for (const tick of ticks) expect(tick).toMatch(/^-?\d+(\.\d{1,2})?%$/);
    expect(Number(ticks[0].slice(0, -1))).toBeLessThanOrEqual(low);
    expect(Number(ticks[ticks.length - 1].slice(0, -1))).toBeGreaterThanOrEqual(high);
    expect(ticks).toContain('0%');
    expect(view.container.querySelectorAll('.recharts-bar-rectangle')).toHaveLength(2);
    expect(await hover(chart, 110, false, '甲持仓')).toBe(low.toFixed(1) + '%');
    expect(await hover(chart, 218, true, '乙持仓')).toBe(high.toFixed(1) + '%');
  });

  it.each([
    { quantity: 1_000_000, direction: 1, first: '99.99%', expected: '0.01%' },
    { quantity: 1_000_000, direction: -1, first: '100.01%', expected: '-0.01%' },
    { quantity: 200_000_000, direction: 1, first: '99.99995%', expected: '0.00005%' },
    { quantity: 200_000_000, direction: -1, first: '100.00005%', expected: '-0.00005%' },
    { quantity: 20_000_000_000, direction: -1, first: '>100%', expected: '-5.0e-7%' },
    { quantity: 100, direction: 0, first: '100%', expected: '0%' },
    { quantity: 300, direction: 1, first: '75%', expected: '25%' },
  ])('切换悬停行，第二项保留 $expected 且文字与背景可辨', async ({ quantity, direction, first, expected }) => {
    const returns = [0.03, -0.02];
    request.mockResolvedValue(response({ ...good, holdings: [
      { ...holding, name: '持仓600519.SH', quantity, returns },
      { ...holding, symbol: '000001.SZ', name: '持仓000001.SZ', returns: returns.map(r => direction * r) },
    ] }));
    const view = render(<RiskCenterPage />);
    await checkSource(direction === 0 ? 'partial' : 'real');
    const chart = await waitFor(() => {
      const el = view.container.querySelector<HTMLElement>('.recharts-wrapper');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(await hover(chart, 110, false, '持仓600519.SH')).toBe(first);
    expect(await hover(chart, 218, true, '持仓000001.SZ')).toBe(expected);
    const box = chart.querySelector<HTMLElement>('.recharts-default-tooltip')!;
    expect(box.style.whiteSpace).toBe('normal');
    expect(box.style.maxWidth).toBe('100%');
    expect(box.style.backgroundColor).toBe('rgb(15, 23, 42)');
    expect(box.querySelector<HTMLElement>('.recharts-tooltip-label')?.style.color).toBe('rgb(226, 232, 240)');
    expect(box.querySelector<HTMLElement>('.recharts-tooltip-item')?.style.color).toBe('rgb(248, 250, 252)');
    const wrapper = chart.querySelector<HTMLElement>('.recharts-tooltip-wrapper')!;
    expect(wrapper.style.width).toBe('100%');
    expect(wrapper.style.transform).toMatch(/^translate\(0px,/);
  });
});

describe('风控卡片与宽表', () => {
  it('概览和分解指标分别在自适应网格内，保留数值、单位和卡片标题', async () => {
    request.mockResolvedValue(closingPrices([4, 4.2, 4.41], [5, 5.3, 5.4]));
    render(<RiskCenterPage />);
    await checkSource('partial');
    const overview = screen.getByRole('group', { name: '风险概览' });
    const tail = screen.getByRole('group', { name: '组合尾部风险' });
    expect(overview.children).toHaveLength(4);
    expect(tail.children).toHaveLength(2);
    expect(within(overview).getByText('组合年化波动率').parentElement?.textContent).toContain('25.42%');
    for (const title of ['组合 VaR (95%)', '组合 CVaR (95%)']) {
      expect(within(tail).getByText(title).parentElement?.textContent).toBe(title + '3.29%');
    }
    expect(screen.getByText('压力测试')).toBeTruthy();
    expect(screen.getByText('VaR 分解')).toBeTruthy();
  });

  it('两个宽表均可聚焦，完整保留五列压力结果和长恢复天数', async () => {
    request.mockResolvedValue(closingPrices([400, 420, 441.0000042]));
    render(<RiskCenterPage />);
    await checkSource('real');
    for (const name of [/相关性矩阵/, /压力测试/]) {
      const region = screen.getByRole('region', { name });
      expect(region.tabIndex).toBe(0);
      region.focus();
      expect(document.activeElement).toBe(region);
      expect(within(region).getByRole('table')).toBeTruthy();
    }
    const stress = screen.getByRole('region', { name: /压力测试/ });
    expect(within(stress).getAllByRole('columnheader')).toHaveLength(5);
    expect(within(stress).getAllByRole('cell')).toHaveLength(25);
    expect(within(stress).getByText('40855059 天')).toBeTruthy();
    expect(request).toHaveBeenCalledTimes(1);
    await checkSource('real');
  });
});

describe('复合净值最大回撤', () => {
  it.each([false, true])('连续两次下跌 5% 的回撤为 9.75%，尾险降级 %s', async degraded => {
    const engine = degraded
      ? vi.spyOn(tailEngine, 'analyzeTailRisk').mockImplementation(() => { throw Error('fixture'); })
      : undefined;
    try {
      const returns = [380 / 400 - 1, 361 / 380 - 1];
      request.mockResolvedValue(response({ ...good, holdings: [{ ...holding, currentPrice: 361, returns }] }));
      render(<RiskCenterPage />);
      await checkSource('partial');
      expect(screen.getByText('最大回撤').parentElement?.textContent).toContain('9.75%');
      expect(screen.getByText('组合年化波动率').parentElement?.textContent).toContain('0.00%');
      expect(screen.getByText('VaR (95%, 单日)').parentElement?.textContent).toContain('5.00%');
      expect(scenario()).toContain('-26.00%甲持仓 -26.00%0.00%—');
      expect(Boolean(screen.queryByText(/降级为本地计算/))).toBe(degraded);
    } finally {
      engine?.mockRestore();
    }
  });

  it('组合逐日加权后复合，保留其他风险指标与完整状态', async () => {
    request.mockResolvedValue(response({ ...good, holdings: [
      { ...holding, returns: [-0.1, 0] },
      { ...holding, symbol: '000858.SZ', name: '乙持仓', returns: [0, -0.2] },
    ] }));
    const view = render(<RiskCenterPage />);
    await checkSource('real');
    expect(screen.getByText('最大回撤').parentElement?.textContent).toContain('14.50%');
    expect(screen.getByText('VaR (95%, 单日)').parentElement?.textContent).toContain('10.00%');
    expect(screen.getByText('组合年化波动率').parentElement?.textContent).toContain('56.12%');
    expect(scenario()).toContain('-27.00%乙持仓 -14.00%');
    view.unmount();

    const engine = vi.spyOn(tailEngine, 'analyzeTailRisk').mockImplementation(() => { throw Error('fixture'); });
    try {
      render(<RiskCenterPage />);
      await checkSource('partial');
      expect(screen.getByText(/降级为本地计算/)).toBeTruthy();
      expect(screen.getByText('最大回撤').parentElement?.textContent).toContain('14.50%');
      expect(screen.getByText('VaR (95%, 单日)').parentElement?.textContent).toContain('10.00%');
    } finally {
      engine.mockRestore();
    }
  });
});

describe('风控刷新与数据边界', () => {
  it('完整零收益可计算，刷新重新取数，等待时清空旧报告，失败可重试', async () => {
    let finish!: (value: unknown) => void;
    request.mockResolvedValueOnce(response({ ...good, holdings: [{ ...holding, returns: [0, 0] }] }))
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    render(<RiskCenterPage />);
    await screen.findByText('组合年化波动率');
    expect(scenario()).not.toContain('999 天');
    expect(scenario()).toContain('0.00%—');
    expect(screen.getByText(/波动为零.*恢复期/)).toBeTruthy();
    await checkSource('partial');
    expect(screen.getByText('组合年化波动率').parentElement?.textContent).toContain('0.00%');
    await refreshRisk(2);
    expect(getPageDataSource()).toBeNull();
    expect(screen.queryByText('组合年化波动率')).toBeNull();
    await act(async () => { finish({ ok: false, status: 503 }); });
    await checkSource('unavailable');
    expect(screen.queryByText('风险评级')).toBeNull();
    await refreshRisk(3);
    await checkSource('real');
    expect(request).toHaveBeenCalledTimes(3);
    expect(recoveryCell('白酒行业黑天鹅')).toBe('3 天');
    expect(screen.queryByText(/波动为零.*恢复期/)).toBeNull();
    expect(scenario()).toContain('-26.00%');
  });

  it.each([
    ['缺价', { ...good, holdings: [holding, { ...holding, symbol: '000858.SZ', currentPrice: null }] }],
    ['缺收益', { ...good, holdings: [{ ...holding, returns: [0, null] }] }],
    ['跌幅超过 100%', { ...good, holdings: [{ ...holding, returns: [0, -1.01] }] }],
    ['序列过短', { ...good, holdings: [{ ...holding, returns: [0] }] }],
    ['日期未对齐', { ...good, priceDates: good.priceDates.slice(1) }],
    ['重复日期', { ...good, priceDates: ['2026-12-23', '2026-12-23', '2026-12-25'] }],
    ['后端暂停汇总', { dataSource: 'partial', holdings: [], notes: '持仓缺少当日价格' }],
  ])('%s 时不计算风险或误报没有持仓', async (_, data) => {
    request.mockResolvedValue(response(data));
    render(<RiskCenterPage />);
    await checkSource('partial');
    expect(screen.queryByText('组合年化波动率')).toBeNull();
    expect(screen.queryByText('白酒行业黑天鹅')).toBeNull();
    expect(screen.queryByText(/暂无持仓数据/)).toBeNull();
    expect(document.body.textContent).toMatch(/价格|行情|收益/);
  });

  it('早期有缺口时只展示后端提供的最近连续段，保留缺口提示', async () => {
    request.mockResolvedValue(response({ ...good, continuity: { gaps: [{ date: '2026-12-22' }] } }));
    render(<RiskCenterPage />);
    await checkSource('partial');
    expect(screen.getByText(/1 个交易日缺口/)).toBeTruthy();
    expect(screen.getByText(/本次使用 2 期连续日收益/)).toBeTruthy();
    expect(screen.getByText('组合年化波动率')).toBeTruthy();
  });

  it.each([
    [{ success: false }, 'unavailable'], [{ dataSource: 'unavailable' }, 'unavailable'],
    [{ dataSource: 'partial' }, 'partial'],
  ] as const)('顶层响应 %o 不能被持仓覆盖', async (extra, source) => {
    request.mockResolvedValue(response(good, extra));
    render(<RiskCenterPage />);
    await checkSource(source);
    expect(screen.queryByText('风险评级')).toBeNull();
  });

  it('刷新请求未返回时切换账号，新账号不能出现上一份报告', async () => {
    let finish!: (value: unknown) => void;
    const owners: (string | null)[] = [];
    vi.stubGlobal('fetch', (...args: Parameters<typeof fetch>) => {
      owners.push(accountId());
      return request(...args);
    });
    const view = render(<RiskCenterPage />);
    await checkSource('real');
    expect(owners).toEqual(['A']);
    expect(screen.getByText(/期连续日收益/)).toBeTruthy();
    request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce(response({ dataSource: 'partial', holdings: [], notes: '乙持仓缺价' }));
    await refreshRisk(2);
    expect(owners).toEqual(['A', 'A']);
    expect(screen.queryByText(/期连续日收益|不预测实际恢复时间/)).toBeNull();
    expect(getPageDataSource()).toBeNull();
    expect(request.mock.calls[1][1].signal.aborted).toBe(false);
    setStoredUser({ id: 'B' });
    view.rerender(<RiskCenterPage />);
    await checkSource('partial');
    expect(owners).toEqual(['A', 'A', 'B']);
    expect(request.mock.calls[1][1].signal.aborted).toBe(true);
    expect(request.mock.calls[2][1].signal.aborted).toBe(false);
    await act(async () => { finish(response(good)); });
    expect(request).toHaveBeenCalledTimes(3);
    expect(screen.getByText(/乙持仓缺价/)).toBeTruthy();
    expect(screen.queryByText(/期连续日收益|不预测实际恢复时间/)).toBeNull();
    expect(screen.queryByText('风险评级')).toBeNull();
    await checkSource('partial');
  });

  it.each(['成功', '失败'])('换号后旧请求迟到%s，不影响新账号的空状态', async result => {
    let finish!: (value: unknown) => void;
    let fail!: (e: Error) => void;
    request.mockReturnValueOnce(new Promise((resolve, reject) => { finish = resolve; fail = reject; }))
      .mockResolvedValueOnce(response({ dataSource: 'unavailable', holdings: [], notes: '乙账号没有持仓' }));
    const view = render(<RiskCenterPage />);
    setStoredUser({ id: 'B' });
    view.rerender(<RiskCenterPage />);
    expect(request).toHaveBeenCalledTimes(2);
    await checkSource('unavailable');
    await act(async () => {
      if (result === '成功') finish(response(good));
      else fail(new Error('旧账号请求失败'));
    });
    expect(screen.getByText(/乙账号没有持仓/)).toBeTruthy();
    expect(screen.queryByText('风险评级')).toBeNull();
    await checkSource('unavailable');
  });
});
