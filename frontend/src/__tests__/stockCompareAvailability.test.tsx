import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import StockComparePage from '../pages/StockComparePage';
import { buildDataAvailabilityClause } from '../utils/aiDataAvailability';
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
      quoteDate: '2024-02-29' as string | null | undefined,
      annualPeriod: '2023-12-31', disclosedOn: '2024-02-01',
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

function hold<T>(value: T) {
  let send!: () => void;
  const response = new Promise<T>(resolve => { send = () => resolve(value); });
  return { response, send };
}

async function startRefresh(next = fixture(), priorCalls = 2) {
  // 缺项已经显示时，AntD 仍可能拦截 loading 按钮的点击，即使原生 disabled 为 false。
  const button = await waitFor(() => {
    const target = screen.getByRole('button', { name: /刷新对比/ });
    expect(target.matches(':disabled, .ant-btn-loading')).toBe(false);
    return target;
  });
  expect(getPageDataSource()).toBe('partial');
  expect(get).toHaveBeenCalledTimes(priorCalls);
  const quote = hold(next.compare);
  const radar = hold(next.radar);
  get.mockReturnValueOnce(quote.response).mockReturnValueOnce(radar.response);
  expect(fireEvent.click(button)).toBe(true);
  const params = { symbols: symbols.join(',') };
  expect(get.mock.calls.slice(priorCalls)).toEqual([['/compare', params], ['/compare/radar', params]]);

  function expectPending() {
    expect(getPageDataSource()).toBe('unavailable');
    expect(screen.queryByTestId('radar')).toBeNull();
    expect(document.querySelector('.ant-statistic, time')).toBeNull();
  }
  expectPending();
  return async (first: 'quote' | 'radar') => {
    const [one, other] = first === 'quote' ? [quote, radar] : [radar, quote];
    await act(async () => one.send());
    expectPending();
    await act(async () => other.send());
    expect(get).toHaveBeenCalledTimes(priorCalls + 2);
  };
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
  render(<StockComparePage />);
  await screen.findByText(/000001 未返回/);
  expect(getPageDataSource()).toBe('partial');
  expect(screen.getAllByTestId('series')).toHaveLength(2);
  const finish = await startRefresh();
  expect(screen.queryByText(/000001 未返回/)).toBeNull();
  await finish('quote');
  await waitFor(() => expect(getPageDataSource()).toBe('real'));
  expect(screen.getAllByTestId('series')).toHaveLength(3);
  expect(quoteCard('000001').textContent).toContain('2024-02-29');
});

function quoteCard(symbol: string) {
  const title = screen.getByText('股票' + symbol, { selector: '.ant-statistic-title' });
  return title.closest('.ant-card')!;
}

it('同一有效报价日逐卡可回查，闰日和真实零涨跌幅不降级', async () => {
  respond();
  render(<StockComparePage />);
  await screen.findByTestId('radar');
  expect(getPageDataSource()).toBe('real');
  for (const symbol of symbols) {
    const card = quoteCard(symbol);
    expect(card.textContent).toContain('+0%');
    expect(card.querySelector('time')?.dateTime).toBe('2024-02-29');
    expect(card.textContent).toMatch(/报价日\s*2024-02-29/);
  }
  expect(document.body.textContent).not.toMatch(/报价日不一致|2023-12-31|2024-02-01/);
});

it('异日乱序按代码回查，明确限制同日比较；刷新后清除过期日期和提醒', async () => {
  const pair = fixture();
  pair.compare.data.stocks[2].quoteDate = '2024-02-26';
  pair.compare.data.stocks.reverse();
  respond(pair);
  render(<StockComparePage />);
  await screen.findByTestId('radar');
  expect(getPageDataSource()).toBe('partial');
  expect(buildDataAvailabilityClause(getPageDataSource())).toContain('dataSource=partial');
  expect(quoteCard('000001').textContent).toContain('2024-02-26');
  expect(quoteCard('600519').textContent).toContain('2024-02-29');
  expect(document.body.textContent).toMatch(/报价日不一致.*不能.*同日/);
  const finish = await startRefresh();
  expect(document.body.textContent).not.toContain('2024-02-26');
  await finish('radar');
  await waitFor(() => expect(getPageDataSource()).toBe('real'));
  expect(quoteCard('000001').textContent).toContain('2024-02-29');
  expect(document.body.textContent).not.toContain('报价日不一致');
});

it.each([
  [null, '未提供'], [undefined, '未提供'], ['2025-02-29', '无效'],
  ['2024-02-29T16:00:00Z', '无效'], ['2999-12-31', '无效'],
] as const)('单只报价日 %s 不得以年报期、披露日或其它股票日期替代', async (date, reason) => {
  const pair = fixture();
  pair.compare.data.stocks[1].quoteDate = date;
  respond(pair);
  render(<StockComparePage />);
  await screen.findByTestId('radar');
  expect(getPageDataSource()).toBe('partial');
  const card = quoteCard('000858');
  expect(card.querySelector('time')).toBeNull();
  expect(card.textContent).toContain('报价日');
  expect(card.textContent).toContain(reason);
  expect(card.textContent).not.toMatch(/\d{4}-\d{2}-\d{2}/);
  expect(card.textContent).toContain('10.00+0%');
  expect(quoteCard('000001').textContent).toContain('2024-02-29');
  expect(document.body.textContent).not.toContain('报价日不一致');
});

it('旧响应全缺报价日仍保留行情，不能断言同日，也不能从财务日期推算', async () => {
  const pair = fixture();
  pair.compare.data.stocks.forEach(stock => { stock.quoteDate = undefined; });
  respond(pair);
  render(<StockComparePage />);
  await screen.findByTestId('radar');
  expect(getPageDataSource()).toBe('partial');
  expect(document.querySelectorAll('time')).toHaveLength(0);
  expect(document.body.textContent).not.toMatch(/2023-12-31|2024-02-01/);
  expect(document.body.textContent).toContain('无法确认');
  for (const symbol of symbols) expect(quoteCard(symbol).textContent).toContain('未提供');
});

it('报价日齐全时无评分和接口自报部分仍为 partial，自报不可用仍为 unavailable', async () => {
  const noScores = fixture();
  noScores.radar.dataSource = 'unavailable';
  respond(noScores);
  const partial = fixture();
  partial.compare.dataSource = 'partial';
  const missing = fixture();
  missing.compare.dataSource = 'unavailable';
  render(<StockComparePage />);
  await screen.findAllByText('股票600519');
  expect(getPageDataSource()).toBe('partial');
  expect(quoteCard('600519').textContent).toContain('2024-02-29');
  expect(screen.queryByTestId('radar')).toBeNull();
  const finishPartial = await startRefresh(partial);
  await finishPartial('radar');
  await screen.findByTestId('radar');
  expect(getPageDataSource()).toBe('partial');
  const finishMissing = await startRefresh(missing, 4);
  await finishMissing('quote');
  await screen.findByTestId('api-status-notice');
  expect(getPageDataSource()).toBe('unavailable');
  expect(document.body.textContent).not.toContain('2024-02-29');
});

it('旧选择的异日报价晚到，不能污染新选择同日结果和 AI 状态', async () => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const old = fixture();
  old.compare.data.stocks[2].quoteDate = '2024-02-26';
  get.mockReturnValueOnce(pending.then(() => old.compare)).mockResolvedValueOnce(old.radar);
  const current = fixture();
  current.compare.data.stocks.shift();
  current.radar.data.stocks.shift();
  respond(current);
  const { container } = render(<StockComparePage />);
  fireEvent.click(container.querySelector('.ant-tag-close-icon')!);
  await screen.findByTestId('radar');
  await act(async () => finish());
  expect(getPageDataSource()).toBe('real');
  expect(quoteCard('000001').textContent).toContain('2024-02-29');
  expect(container.textContent).not.toMatch(/2024-02-26|报价日不一致/);
});
