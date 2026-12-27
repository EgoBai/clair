import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import PortfolioPage from '../pages/PortfolioPage';
import RiskCenterPage from '../pages/RiskCenterPage';
import { getPageDataSource } from '../utils/pageDataSource';
import { buildDataAvailabilityClause } from '../utils/aiDataAvailability';
import { setAuthTokens, setStoredUser } from '../utils/authToken';

const api = vi.hoisted(() => ({
  getPortfolios: vi.fn(), getPortfolio: vi.fn(), getPortfolioRisk: vi.fn(),
}));
vi.mock('../services/api', () => ({ apiService: api }));

const position = {
  symbol: '600519.SH', name: '甲持仓', quantity: 100, costPrice: 10,
  currentPrice: 10, marketValue: 1000, profit: 0, profitPercent: 0, weight: 100,
};
const detail = {
  id: 1, revision: 'v1', name: '甲组合', quoteDate: '2026-12-25',
  positions: [position], allocation: [], cashBalance: 0, totalValue: 1000,
  totalMarketValue: 1000, totalCost: 1000, totalProfit: 0, totalProfitPercent: 0,
};
const risk = {
  dataSource: 'real', holdings: [{ ...position, returns: [0, 0] }],
  priceDates: ['2026-12-23', '2026-12-24', '2026-12-25'], continuity: { gaps: [] },
};
const empty = { success: true, data: { portfolios: [] } };

function checkSource(source: string) {
  expect(getPageDataSource()).toBe(source);
  expect(Boolean(buildDataAvailabilityClause(getPageDataSource()))).toBe(source !== 'real');
}

beforeEach(() => {
  setAuthTokens('fixture');
  setStoredUser({ id: 'A' });
  api.getPortfolios.mockResolvedValue({ success: true, data: { portfolios: [{ id: 1 }] } });
  api.getPortfolio.mockResolvedValue({ success: true, data: detail });
  api.getPortfolioRisk.mockResolvedValue({ success: true, data: risk });
});
afterEach(() => {
  cleanup();
  expect(getPageDataSource()).toBeNull();
  localStorage.clear();
  vi.unstubAllGlobals();
  Object.values(api).forEach(mock => mock.mockReset());
});

describe('投资组合页面与 AI 使用相同的数据边界', () => {
  it('缺价保留持仓名称、代码和现金，暂停估值', async () => {
    api.getPortfolio.mockResolvedValue({ success: true, data: {
      ...detail, quoteDate: null, totalValue: null, totalMarketValue: null, totalProfit: null,
      totalProfitPercent: null, positions: [{ ...position, currentPrice: null, marketValue: null,
        profit: null, profitPercent: null, weight: null }],
    } });
    api.getPortfolioRisk.mockResolvedValue({ success: true, dataSource: 'partial', data: { holdings: [] } });
    render(<PortfolioPage />);
    await screen.findByText(/部分持仓缺少当日价格/);
    checkSource('partial');
    expect(screen.getByText('甲持仓')).toBeTruthy();
    expect(screen.getByText(position.symbol)).toBeTruthy();
    expect(screen.getByText('现金余额').parentElement?.textContent).toContain('¥0');
  });

  it.each([
    { totalValue: null }, { totalMarketValue: null }, { totalProfitPercent: null },
    { quoteDate: null }, { positions: [{ ...position, currentPrice: null }] },
  ])('单独缺少必要估值字段 %o', async (patch) => {
    api.getPortfolio.mockResolvedValue({ success: true, data: { ...detail, ...patch } });
    render(<PortfolioPage />);
    await screen.findByText(position.symbol);
    checkSource('partial');
    expect(screen.getByRole('status').textContent).toMatch(/缺少|不完整/);
    if ('positions' in patch) expect(screen.getByText('总资产').parentElement?.textContent).toContain('—');
  });

  it.each([
    { usable: true, gap: '2026-12-22', expected: '仅按最近连续段计算' },
    { usable: false, gap: '2026-12-23', expected: '连续收益已暂停' },
  ])('同一行情缺口，两页都提示 $expected', async ({ usable, gap, expected }) => {
    // 合成路由响应。12 月 21 日在缺口前，最新一段有 3 日时提供两期零收益。
    const priceDates = usable ? risk.priceDates : risk.priceDates.slice(1);
    const dataSource = usable ? 'real' : 'partial';
    const response = { success: true, dataSource, data: {
      dataSource, holdings: usable ? risk.holdings : [], priceDates,
      continuity: {
        gaps: [{ date: gap, reason: 'missing-day', affectedSymbols: [position.symbol] }],
        segments: [{ dates: usable ? ['2026-12-21'] : ['2026-12-21', '2026-12-22'] }, { dates: priceDates }],
      },
    } };
    api.getPortfolioRisk.mockResolvedValue(response);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => response }));
    const portfolio = render(<PortfolioPage />);
    const notice = (await screen.findByText(/1 个交易日缺口/)).textContent;
    expect(notice).toContain(expected);
    checkSource('partial');
    expect(screen.getByText('总资产').parentElement?.textContent).toContain('¥1,000');
    expect(screen.getByText('收益率').parentElement?.textContent).toContain('0.00%');
    portfolio.unmount();

    render(<RiskCenterPage />);
    expect((await screen.findByText(/1 个交易日缺口/)).textContent).toBe(notice);
    checkSource('partial');
    if (usable) {
      expect(document.body.textContent).not.toContain('连续收益已暂停');
      expect(screen.getByText('组合年化波动率').parentElement?.textContent).toContain('0.00%');
    } else {
      expect(screen.queryByText('组合年化波动率')).toBeNull();
    }
  });

  it('有缺口但收益与行情日不匹配时，不能声称可按最近连续段计算', async () => {
    api.getPortfolioRisk.mockResolvedValue({ success: true, data: {
      ...risk, priceDates: ['2026-12-23', '2026-12-23', '2026-12-25'],
      continuity: { gaps: [{ date: '2026-12-22' }] },
    } });
    render(<PortfolioPage />);
    expect((await screen.findByText(/1 个交易日缺口/)).textContent).toContain('连续收益已暂停');
    checkSource('partial');
  });

  it.each([
    { success: false, dataSource: 'real', data: risk },
    { success: true, dataSource: 'partial', data: risk },
    { success: true, data: { dataSource: 'unavailable', holdings: [] } },
    { success: true, data: { dataSource: 'real', holdings: [] } },
    { success: true, data: { ...risk, priceDates: ['2026-12-22', '2026-12-23', '2026-12-24'] } },
    { success: true, data: { ...risk, holdings: [{ ...position, returns: [null, 0] }] } },
    { success: true, data: { ...risk, holdings: [{ ...risk.holdings[0], currentPrice: null }] } },
  ])('历史行情不可确认，保留明细 %o', async (response) => {
    api.getPortfolioRisk.mockResolvedValue(response);
    render(<PortfolioPage />);
    await screen.findByText(position.symbol);
    checkSource('partial');
    expect(screen.getByRole('status').textContent).toMatch(/历史行情/);
  });

  it('行情请求失败不抹去明细，重载恢复真实零收益', async () => {
    api.getPortfolioRisk.mockRejectedValueOnce(new Error('offline'));
    const first = render(<PortfolioPage />);
    await screen.findByText(position.symbol);
    checkSource('partial');
    first.unmount();
    render(<PortfolioPage />);
    await screen.findByText(position.symbol);
    checkSource('real');
    expect(screen.getByText('收益率').parentElement?.textContent).toContain('0.00%');
  });

  it('空清单与无持仓的现金组合无需行情', async () => {
    api.getPortfolios.mockResolvedValueOnce(empty);
    const first = render(<PortfolioPage />);
    await screen.findByText('暂无投资组合');
    checkSource('real');
    first.unmount();
    api.getPortfolio.mockResolvedValue({ success: true, data: {
      ...detail, positions: [], quoteDate: null, totalCost: 0, totalValue: 0, totalMarketValue: 0, totalProfitPercent: null,
    } });
    render(<PortfolioPage />);
    await screen.findByText('暂无持仓');
    checkSource('real');
    expect(api.getPortfolioRisk).not.toHaveBeenCalled();
  });

  it('详情不可用时不展示组合，也不出现创建入口', async () => {
    api.getPortfolio.mockResolvedValue({ success: true, dataSource: 'unavailable', data: detail });
    render(<PortfolioPage />);
    await screen.findByText(/投资组合加载失败/);
    checkSource('unavailable');
    expect(screen.queryByText(position.symbol)).toBeNull();
    expect(screen.queryByText('暂无投资组合')).toBeNull();
  });

  it('清单业务失败不伪装为空，重试后可恢复', async () => {
    api.getPortfolios.mockResolvedValueOnce({ success: false, dataSource: 'real' });
    render(<PortfolioPage />);
    await screen.findByText(/投资组合加载失败/);
    checkSource('unavailable');
    fireEvent.click(screen.getAllByRole('button', { name: /重\s*试/ })[0]);
    await screen.findByText(position.symbol);
    checkSource('real');
  });

  it('换号后旧行情迟到，不能覆盖新账号的空清单', async () => {
    let finish!: (value: unknown) => void;
    api.getPortfolioRisk.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const view = render(<PortfolioPage />);
    await act(async () => { await Promise.resolve(); });
    expect(api.getPortfolioRisk).toHaveBeenCalledOnce();
    expect(getPageDataSource()).toBeNull();
    api.getPortfolios.mockResolvedValue(empty);
    setStoredUser({ id: 'B' });
    view.rerender(<PortfolioPage />);
    await screen.findByText('暂无投资组合');
    await act(async () => { finish({ success: true, dataSource: 'partial', data: { holdings: [] } }); });
    checkSource('real');
    expect(screen.queryByText(position.symbol)).toBeNull();
  });
});
