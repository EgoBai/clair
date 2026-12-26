import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import StockComparePage from '../pages/StockComparePage';
import { getPageDataSource } from '../utils/pageDataSource';
import { apiService } from '../services/api';

vi.mock('../services/api', () => ({ apiService: { get: vi.fn() } }));
// jsdom 没有图表布局，检查送进图表的数据和实际绘制的序列。
vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: React.PropsWithChildren) => children,
  RadarChart: ({ data, children }: React.PropsWithChildren<{ data: unknown }>) =>
    <div data-testid="radar">{JSON.stringify(data)}{children}</div>,
  Radar: ({ dataKey }: { dataKey: string }) => <div data-testid="series">{dataKey}</div>,
  PolarGrid: () => null, PolarAngleAxis: () => null, PolarRadiusAxis: () => null, Legend: () => null,
  BarChart: () => null, Bar: () => null, Tooltip: () => null, XAxis: () => null, YAxis: () => null, CartesianGrid: () => null,
}));

const get = vi.mocked(apiService.get);
const symbols = ['600519', '000858', '000001'];
const fixture = () => ({
  compare: { success: true, dataSource: 'real', data: {
    metrics: [{ key: 'roe', label: '净资产收益率', unit: '%', higher: 'better' }],
    stocks: symbols.map(symbol => ({
      symbol, name: '股票' + symbol as string | null, price: 10 as number | null,
      changePercent: 0 as number | null, metrics: { roe: 0 as number | null },
    })),
  } },
  radar: { success: true, dataSource: 'real', data: {
    indicators: ['a', 'b', 'c'].map(key => ({ key, label: key, fullMark: 100 })),
    stocks: symbols.map((symbol, i) => ({
      symbol, name: '股票' + symbol, scores: { a: i as number | null, b: 0, c: 10 },
    })),
  } },
});
function respond({ compare, radar } = fixture()) {
  get.mockResolvedValueOnce(compare).mockResolvedValueOnce(radar);
}
afterEach(() => {
  cleanup();
  get.mockReset();
  expect(getPageDataSource()).toBeNull();
});

it('缺价、涨跌幅和指标显示缺项，保留真实的零', async () => {
  const pair = fixture();
  Object.assign(pair.compare.data.stocks[2], { name: null, price: null, changePercent: null });
  pair.compare.data.stocks[2].metrics.roe = null;
  respond(pair);
  const { container } = render(<StockComparePage />);
  await screen.findAllByText('股票600519');
  const cards = [...container.querySelectorAll('.ant-statistic')].map(node => node.textContent);
  expect(cards).toEqual(['股票60051910.00+0%', '股票00085810.00+0%', '000001—']);
  expect(getPageDataSource()).toBe('partial');
  expect(container.textContent).toMatch(/000001.*行情/);
  fireEvent.click(screen.getByText('详细对比表'));
  const row = (await screen.findAllByText('净资产收益率'))[0].closest('tr');
  expect(row?.textContent).toBe('净资产收益率0%0%—');
});

it('同名且乱序时按代码绑定，有效零评分仍可画图，重新挂载不沿用旧状态', async () => {
  const pair = fixture();
  pair.radar.data.stocks.reverse().forEach(s => { s.name = '同名'; });
  pair.compare.data.stocks.forEach(s => { s.name = '同名'; });
  respond(pair);
  const view = render(<StockComparePage />);
  const radar = await screen.findByTestId('radar');
  expect(radar.textContent).toContain('"600519":0');
  expect(radar.textContent).toContain('"000001":2');
  expect(getPageDataSource()).toBe('real');
  view.unmount();
  expect(getPageDataSource()).toBeNull();
  pair.compare.data.stocks = [];
  respond(pair);
  render(<StockComparePage />);
  await screen.findByTestId('api-status-notice');
  expect(getPageDataSource()).toBe('unavailable');
  expect(screen.queryByTestId('radar')).toBeNull();
});

it('某只缺一个评分维度，不能按零画出该序列', async () => {
  const pair = fixture();
  pair.radar.data.stocks[2].scores.a = null;
  respond(pair);
  render(<StockComparePage />);
  await screen.findAllByText('股票600519');
  expect(getPageDataSource()).toBe('partial');
  expect(screen.getAllByTestId('series').map(n => n.textContent)).toEqual(['600519', '000858']);
  expect(screen.getByTestId('radar').textContent).not.toContain('000001');
  expect(document.body.textContent).toMatch(/000001.*评分/);
});

it.each(['unavailable', 'failed', 'partial'])('雷达 %s 不能把页面标为完整或清空正常报价', async source => {
  const pair = fixture();
  pair.radar.dataSource = source;
  if (source === 'failed') get.mockResolvedValueOnce(pair.compare).mockRejectedValueOnce(new Error('雷达请求失败'));
  else respond(pair);
  render(<StockComparePage />);
  await waitFor(() => expect(getPageDataSource()).toBe('partial'));
  expect(screen.getAllByText('股票600519').length).toBeGreaterThan(0);
  if (source !== 'partial') expect(screen.queryByTestId('radar')).toBeNull();
  expect(document.body.textContent).toMatch(/雷达.*(缺失|不可用|失败|不完整)/);
});

it('未返回、重复或市场不符的标的不能冒充所选股票', async () => {
  const pair = fixture();
  const rows = pair.compare.data.stocks;
  rows[2] = { ...rows[2], symbol: '000001.SH', name: '错误市场' };
  rows.push({ ...rows[0], name: '重复行情' });
  respond(pair);
  render(<StockComparePage />);
  await waitFor(() => expect(getPageDataSource()).toBe('partial'));
  expect(screen.getByText('股票000858')).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/股票600519|错误市场|重复行情/);
  expect(document.body.textContent).toMatch(/600519.*000001/);
});

it('旧三股请求迟到不能覆盖最新两股的空结果', async () => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const old = fixture();
  get.mockReturnValueOnce(pending.then(() => old.compare)).mockResolvedValueOnce(old.radar);
  const next = fixture();
  next.compare.dataSource = 'unavailable';
  respond(next);
  const { container } = render(<StockComparePage />);
  fireEvent.click(container.querySelector('.ant-tag-close-icon')!);
  await screen.findByTestId('api-status-notice');
  expect(get).toHaveBeenCalledWith('/compare', { symbols: '000858,000001' });
  await act(async () => finish());
  expect(getPageDataSource()).toBe('unavailable');
  expect(screen.queryByText('股票600519')).toBeNull();
});

it('只返回两只时列出缺项，刷新后仅本轮完整结果恢复 real', async () => {
  const pair = fixture();
  pair.compare.data.stocks.pop();
  respond(pair);
  respond();
  render(<StockComparePage />);
  await screen.findByText(/000001 未返回/);
  expect(getPageDataSource()).toBe('partial');
  expect(screen.getAllByTestId('series')).toHaveLength(2);
  fireEvent.click(screen.getByText('刷新对比'));
  expect(getPageDataSource()).toBe('unavailable');
  await waitFor(() => expect(getPageDataSource()).toBe('real'));
  expect(screen.getAllByTestId('series')).toHaveLength(3);
});
