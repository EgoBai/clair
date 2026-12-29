import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, Link } from 'react-router-dom';
import { AxiosError, type AxiosInstance } from 'axios';
import { apiService } from '../services/api';
import { getPageDataSource } from '../utils/pageDataSource';
import FinancialsPage from '../pages/FinancialsPage';

const symbol = '600000';
const period = '2025-12-31';
const balanceSheet = { symbol, period, totalAssets: 200000000, currentAssets: 0, currentLiabilities: 1 };
const incomeStatement = { symbol, period, totalRevenue: 0, netProfit: 0 };
const cashFlow = { symbol, period, netOperatingCashFlow: 0, netInvestingCashFlow: 0, netFinancingCashFlow: 0 };
const summary = { symbol, period, balanceSheet, incomeStatement, cashFlow, indicators: { grossMargin: 0, roe: 0 } };
const rows = (row: unknown) => ({ symbol, periods: [row] });
const full: Record<string, object> = {
  summary, 'balance-sheet': rows(balanceSheet), 'income-statement': rows(incomeStatement), 'cash-flow': rows(cashFlow),
};
const missing = { symbol, dataSource: 'unavailable', periods: [], message: '合成源缺失', data: null };
const none = {
  summary: { ...missing, period: '', balanceSheet: null, incomeStatement: null, cashFlow: null, indicators: null },
  'balance-sheet': missing, 'income-statement': missing, 'cash-flow': missing,
};
function response(path: string, overrides: Record<string, object> = {}) {
  const key = path.split('/').pop()!;
  return { success: true, data: { dataSource: 'real', ...(overrides[key] ?? full[key]) } };
}
function mount() {
  return render(<MemoryRouter initialEntries={['/financials/600000']}>
    <Link to="/financials/600001">切换</Link>
    <Routes><Route path="/financials/:symbol" element={<FinancialsPage />} /></Routes>
  </MemoryRouter>);
}
function stub(overrides: Record<string, object>) {
  return vi.spyOn(apiService, 'get').mockImplementation(async path => response(path, overrides) as never);
}
function tab(name: string) {
  fireEvent.click(screen.getByRole('tab', { name }));
}
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  expect(getPageDataSource()).toBeNull();
});

it('四块有效时保留 0 和 real，重新挂载后按新响应判断全缺', async () => {
  const overrides = {};
  stub(overrides);
  const page = mount();
  expect((await screen.findByText('毛利率')).closest('.ant-statistic')?.textContent).toContain('0.00%');
  expect(getPageDataSource()).toBe('real');
  page.unmount();
  Object.assign(overrides, none);
  mount();
  await screen.findByRole('button', { name: /重.*试/ });
  expect(getPageDataSource()).toBe('unavailable');
  expect(screen.queryByText('部分数据')).toBeNull();
});

it('现金流历史 200 unavailable 覆盖残留 periods，切页签保留摘要期真实 0，重试后恢复', async () => {
  const overrides = { 'cash-flow': { ...missing, periods: [cashFlow] } };
  const get = stub(overrides);
  mount();
  await screen.findByText('毛利率');
  expect(getPageDataSource()).toBe('partial');
  tab('现金流量表');
  expect(screen.getByText('经营现金流').closest('.ant-statistic')?.textContent).toContain('0.00亿');
  expect(screen.queryByText('现金流趋势')).toBeNull();
  expect(screen.getByText(/现金流量表历史数据不可用/)).toBeTruthy();
  expect(getPageDataSource()).toBe('partial');
  get.mockImplementation(async path => response(path) as never);
  fireEvent.click(screen.getByRole('button', { name: /重.*试/ }));
  expect(getPageDataSource()).toBeNull();
  await screen.findByText('现金流趋势');
  expect(getPageDataSource()).toBe('real');
});

it('摘要不可用时仍可逐表读数，包括仅来自历史期的现金流', async () => {
  stub({ summary: none.summary });
  mount();
  await screen.findByRole('button', { name: /重.*试/ });
  expect(getPageDataSource()).toBe('partial');
  tab('资产负债表');
  expect(screen.getByText('2.00亿')).toBeTruthy();
  tab('利润表');
  expect(screen.getAllByText('0.00元').length).toBeGreaterThan(0);
  tab('现金流量表');
  expect(screen.getByText('经营现金流').closest('.ant-statistic')?.textContent).toContain('0.00亿');
  expect(screen.getByText('现金流趋势')).toBeTruthy();
  expect(getPageDataSource()).toBe('partial');
});

it('空序列、空行、错标的和 partial 都不能冒充完整报表', async () => {
  stub({ 'income-statement': { periods: [] }, 'balance-sheet': { periods: [null, { ...balanceSheet, symbol: '600001' }] },
    'cash-flow': { ...rows(cashFlow), dataSource: 'partial' } });
  mount();
  await screen.findByText('毛利率');
  expect(getPageDataSource()).toBe('partial');
  tab('现金流量表');
  expect(screen.getByText('现金流趋势')).toBeTruthy();
  tab('资产负债表');
  expect(screen.queryByText('主要资产趋势')).toBeNull();
});

it('网络重试两次结束后，一张表失败保留其他数据', async () => {
  vi.useFakeTimers();
  // 仅替换 HTTP 层，走真实 apiService.get 的 1s、2s 退避。
  const http = (apiService as unknown as { client: AxiosInstance }).client;
  const request = vi.spyOn(http, 'get').mockImplementation(async path => {
    if (path.endsWith('income-statement')) throw new AxiosError('合成断网');
    return { data: response(path) } as never;
  });
  mount();
  await act(async () => { await vi.advanceTimersByTimeAsync(2999); });
  expect(getPageDataSource()).toBeNull();
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(request.mock.calls.filter(([path]) => path.endsWith('income-statement'))).toHaveLength(3);
  expect(getPageDataSource()).toBe('partial');
  expect(screen.getByText('毛利率')).toBeTruthy();
});

it('快速切标的后，前一标的迟到的成功响应不能覆盖新标的全缺', async () => {
  let finish!: () => void;
  const old = new Promise<void>(resolve => { finish = resolve; });
  vi.spyOn(apiService, 'get').mockImplementation(async (path, params) => {
    if ((params as { symbol: string }).symbol === symbol) {
      await old;
      return response(path) as never;
    }
    return { success: false, dataSource: 'unavailable', data: {} } as never;
  });
  mount();
  fireEvent.click(screen.getByText('切换'));
  await screen.findByRole('button', { name: /重.*试/ });
  expect(getPageDataSource()).toBe('unavailable');
  await act(async () => { finish(); await old; });
  expect(screen.queryByText('毛利率')).toBeNull();
  expect(getPageDataSource()).toBe('unavailable');
});

it.each([
  { periods: [] },
  { periods: [{ ...cashFlow, symbol: '600001' }] },
  { periods: [{ symbol, period, netOperatingCashFlow: null }] },
  { periods: [cashFlow], dataSource: 'partial' },
])('单独缺失或降级也能识别 %j', async payload => {
  stub({ 'cash-flow': payload });
  mount();
  await screen.findByText('毛利率');
  expect(getPageDataSource()).toBe('partial');
});

it('三表均无可用字段、摘要不可用时不把空行算作部分成功', async () => {
  stub({ ...none, 'balance-sheet': rows({ symbol, period, totalAssets: null }) });
  mount();
  await screen.findByRole('button', { name: /重.*试/ });
  expect(getPageDataSource()).toBe('unavailable');
});

it('摘要未对齐，只有一个有效的历史报告期时保留该期且不评分', async () => {
  stub({ ...none, summary: { ...summary, balanceSheet: null, indicators: null }, 'income-statement': rows(incomeStatement) });
  mount();
  await screen.findByRole('button', { name: /重.*试/ });
  expect(getPageDataSource()).toBe('partial');
  expect(screen.queryByText('AI 财报解读')).toBeNull();
  tab('利润表');
  expect(screen.getAllByText('0.00元').length).toBeGreaterThan(0);
});

it('所有请求失败时可重新加载，恢复成功后清空不可用状态', async () => {
  const get = vi.spyOn(apiService, 'get').mockRejectedValue(new Error('合成断网'));
  mount();
  const retry = await screen.findByRole('button', { name: /重.*试/ });
  expect(getPageDataSource()).toBe('unavailable');
  get.mockImplementation(async path => response(path) as never);
  fireEvent.click(retry);
  expect(getPageDataSource()).toBeNull();
  await screen.findByText('毛利率');
  expect(getPageDataSource()).toBe('real');
});

it.each(['stale', 'mock', 'demo', 'placeholder', 'unknown', 'unverified'])(
  '外层 %s 覆盖内层 real，残留财报不进报表和 AI', async dataSource => {
    vi.spyOn(apiService, 'get').mockImplementation(async path => ({ ...response(path), dataSource }) as never);
    const page = mount();
    await screen.findByText(/暂无可用财务数据/);
    expect(getPageDataSource()).toBe('unavailable');
    expect(screen.queryByText('毛利率')).toBeNull();
    expect(screen.queryByText('AI 财报解读')).toBeNull();
    if (dataSource === 'stale') expect(page.container.textContent).toContain('过期');
  },
);

it('外层 real 不覆盖过期摘要，保留独立历史真零，刷新恢复', async () => {
  const get = vi.spyOn(apiService, 'get').mockImplementation(async path => ({
    ...response(path, { summary: { ...summary, dataSource: ' STALE ' } }), dataSource: 'real',
  }) as never);
  const page = mount();
  const retry = await screen.findByRole('button', { name: /重.*试/ });
  expect(getPageDataSource()).toBe('partial');
  expect(page.container.textContent).toContain('过期');
  expect(screen.queryByText('毛利率')).toBeNull();
  tab('利润表');
  expect(screen.getAllByText('0.00元').length).toBeGreaterThan(0);
  get.mockImplementation(async path => response(path) as never);
  fireEvent.click(retry);
  const selected = await screen.findByRole('tab', { name: '利润表' });
  expect(selected.getAttribute('aria-selected')).toBe('true');
  tab('财务摘要');
  await screen.findByText('毛利率');
  expect(getPageDataSource()).toBe('real');
});

it('旧信封未声明来源时保留有标的和报告期的读数，不升级为 real', async () => {
  vi.spyOn(apiService, 'get').mockImplementation(async path => ({
    success: true, data: full[path.split('/').pop()!],
  }) as never);
  const page = mount();
  await screen.findByText('毛利率');
  expect(getPageDataSource()).toBe('partial');
  expect(page.container.textContent).toContain('未标明来源');
  expect(screen.queryByText('AI 财报解读')).toBeNull();
});

it('摘要内的过期子表不能借外层 real 参与解读', async () => {
  stub({ summary: { ...summary, balanceSheet: { ...balanceSheet, dataSource: 'stale' } } });
  const page = mount();
  await screen.findByRole('button', { name: /重.*试/ });
  expect(getPageDataSource()).toBe('partial');
  expect(page.container.textContent).toContain('已过期');
  expect(screen.queryByText('毛利率')).toBeNull();
});

it('Worker 200 + success:false 仍保留不可用原因，不把残值当报表', async () => {
  const client = (apiService as unknown as { client: AxiosInstance }).client;
  const saved = client.defaults.adapter;
  client.defaults.adapter = async config => ({
    config, status: 200, statusText: 'OK', headers: {},
    data: { success: false, dataSource: 'unavailable', data: { ...summary, notes: '年报尚未发布' } },
  });
  try {
    const page = mount();
    await screen.findByText(/暂无可用财务数据/);
    expect(getPageDataSource()).toBe('unavailable');
    expect(page.container.textContent).toContain('年报尚未发布');
    expect(page.container.textContent).not.toContain('请求失败');
    expect(screen.queryByText('毛利率')).toBeNull();
  } finally {
    client.defaults.adapter = saved;
  }
});
