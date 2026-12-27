// @vitest-environment jsdom
/**
 * 静态展示站「已确认未部署」后的页面操作门禁：
 * 仅在展示模式 + 端点确认为 not-deployed 时，停止同参重复请求并给出原因；
 * 普通部署、临时 503（failed）与可正常展示的结果保留原有重试/刷新。
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import StockComparePage from '../pages/StockComparePage';
import BacktestPage from '../pages/BacktestPage';
import { apiService } from '../services/api';

vi.mock('../services/api', () => ({ apiService: { get: vi.fn() } }));
vi.mock('../store/useGamificationStore', () => ({
  useGamificationStore: { getState: () => ({ track: vi.fn() }) },
}));
vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: React.PropsWithChildren) => children,
  RadarChart: ({ data, children }: React.PropsWithChildren<{ data: unknown }>) =>
    <div data-testid="radar">{JSON.stringify(data)}{children}</div>,
  Radar: ({ dataKey }: { dataKey: string }) => <div data-testid="series">{dataKey}</div>,
  PolarGrid: () => null, PolarAngleAxis: () => null, PolarRadiusAxis: () => null, Legend: () => null,
  BarChart: () => null, Bar: () => null, Tooltip: () => null, XAxis: () => null, YAxis: () => null, CartesianGrid: () => null,
}));

const get = vi.mocked(apiService.get);
const fetchMock = vi.fn<typeof fetch>();

function notDeployed(endpoint: string) {
  return Object.assign(new Error('Request failed with status code 404'), {
    __clairApiStatus: { kind: 'not-deployed', httpStatus: 404, endpoint },
  });
}

const compareFixture = () => {
  const symbols = ['600519', '000858', '000001'];
  return {
    compare: { success: true, dataSource: 'real', data: {
      metrics: [{ key: 'roe', label: '净资产收益率', unit: '%', higher: 'better' }],
      stocks: symbols.map(symbol => ({
        symbol, name: '股票' + symbol, price: 10, quoteDate: '2024-02-29',
        changePercent: 0, metrics: { roe: 0 },
      })),
    } },
    radar: { success: true, dataSource: 'real', data: {
      indicators: ['a', 'b', 'c'].map(key => ({ key, label: key, fullMark: 100 })),
      stocks: symbols.map((symbol, i) => ({ symbol, name: '股票' + symbol, scores: { a: i, b: 0, c: 10 } })),
    } },
  };
};

function backtestSent(index = 0) {
  return JSON.parse(String(fetchMock.mock.calls[index][1]?.body));
}

// antd Button 的 loading 状态经 effect 同步到内部状态；错误态 DOM 出现后按钮可能仍带 ant-btn-loading，
// 此时点击会被按钮吞掉。等待按钮可点后再触发（慢机/并发下必要）。
async function clickReady(target: HTMLElement) {
  const button = target.closest('button') ?? target;
  await waitFor(() => expect(button.classList.contains('ant-btn-loading')).toBe(false));
  fireEvent.click(target);
}

beforeEach(() => {
  get.mockReset();
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('VITE_SHOWCASE', '1');
});
afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  get.mockReset();
});

it('展示站对比端点未部署：首次失败后说明原因，点击刷新不再发送相同选股请求', async () => {
  get.mockRejectedValueOnce(notDeployed('/api/compare')).mockRejectedValueOnce(notDeployed('/api/compare/radar'));
  render(<StockComparePage />);
  const hint = await screen.findByTestId('compare-not-deployed-blocked');
  expect(hint.textContent).toContain('静态展示站');
  expect(hint.textContent).toContain('不会重复发送');
  expect(get).toHaveBeenCalledTimes(2);

  const refresh = screen.getByRole('button', { name: /刷新对比/ });
  expect(refresh.hasAttribute('disabled')).toBe(false);
  await clickReady(refresh);
  expect(get).toHaveBeenCalledTimes(2);
  // 再次点击仍被拦住
  await clickReady(refresh);
  expect(get).toHaveBeenCalledTimes(2);
});

it('展示站对比改选股票（新输入）后允许重新尝试一次', async () => {
  get.mockRejectedValueOnce(notDeployed('/api/compare')).mockRejectedValueOnce(notDeployed('/api/compare/radar'));
  const { container } = render(<StockComparePage />);
  await screen.findByTestId('compare-not-deployed-blocked');
  expect(get).toHaveBeenCalledTimes(2);

  get.mockRejectedValueOnce(notDeployed('/api/compare')).mockRejectedValueOnce(notDeployed('/api/compare/radar'));
  fireEvent.click(container.querySelector('.ant-tag-close-icon')!);
  await waitFor(() => expect(get).toHaveBeenCalledTimes(4));
  expect(get.mock.calls.slice(2)).toEqual([
    ['/compare', { symbols: '000858,000001' }],
    ['/compare/radar', { symbols: '000858,000001' }],
  ]);
  await screen.findByTestId('compare-not-deployed-blocked');
});

it('普通部署或 503 时刷新对比仍可重新发送', async () => {
  // 非展示站：即使 404 not-deployed 也保留重试
  vi.stubEnv('VITE_SHOWCASE', '0');
  get.mockRejectedValueOnce(notDeployed('/api/compare')).mockRejectedValueOnce(notDeployed('/api/compare/radar'));
  render(<StockComparePage />);
  await screen.findByTestId('api-status-notice');
  expect(screen.queryByTestId('compare-not-deployed-blocked')).toBeNull();
  get.mockRejectedValueOnce(notDeployed('/api/compare')).mockRejectedValueOnce(notDeployed('/api/compare/radar'));
  await clickReady(screen.getByRole('button', { name: /刷新对比/ }));
  await waitFor(() => expect(get).toHaveBeenCalledTimes(4));
});

it('展示站对比为临时失败（failed/503）时不拦重试', async () => {
  const failed = Object.assign(new Error('HTTP 503'), {
    __clairApiStatus: { kind: 'failed', httpStatus: 503, endpoint: '/api/compare' },
  });
  get.mockRejectedValueOnce(failed).mockRejectedValueOnce(failed);
  render(<StockComparePage />);
  await screen.findByTestId('api-status-notice');
  expect(screen.queryByTestId('compare-not-deployed-blocked')).toBeNull();
  const pair = compareFixture();
  get.mockResolvedValueOnce(pair.compare).mockResolvedValueOnce(pair.radar);
  await clickReady(screen.getByRole('button', { name: /刷新对比/ }));
  await waitFor(() => expect(get).toHaveBeenCalledTimes(4));
});

it('展示站回测端点未部署：点击或回车不再重发同参请求，改输入后可重新提交', async () => {
  const missing = () => new Response(JSON.stringify({ success: false, error: 'Not found' }), { status: 404 });
  fetchMock.mockImplementation(async () => missing());
  render(<BacktestPage />);
  const input = screen.getByPlaceholderText(/输入股票代码/);
  fireEvent.change(input, { target: { value: '600519' } });
  fireEvent.click(screen.getByText('开始回测'));
  const hint = await screen.findByTestId('backtest-not-deployed-blocked');
  expect(hint.textContent).toContain('静态展示站');
  expect(hint.textContent).toContain('不会重复发送');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(backtestSent(0).symbol).toBe('600519');

  // 再次点击与回车都命中同一参数门禁
  await clickReady(screen.getByText('开始回测'));
  fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
  expect(fetchMock).toHaveBeenCalledTimes(1);

  // 新输入撤销旧结果与门禁，允许重新尝试一次
  fireEvent.change(input, { target: { value: '000001' } });
  expect(screen.queryByTestId('backtest-not-deployed-blocked')).toBeNull();
  await clickReady(screen.getByText('开始回测'));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  expect(backtestSent(1).symbol).toBe('000001');
  await screen.findByTestId('backtest-not-deployed-blocked');
});

it('展示站回测遇到 503 临时失败时仍可重试', async () => {
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ success: false, error: '服务暂不可用' }), { status: 503 }));
  render(<BacktestPage />);
  fireEvent.change(screen.getByPlaceholderText(/输入股票代码/), { target: { value: '600519' } });
  fireEvent.click(screen.getByText('开始回测'));
  await screen.findByTestId('api-status-notice');
  expect(screen.queryByTestId('backtest-not-deployed-blocked')).toBeNull();
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ success: false, error: '服务暂不可用' }), { status: 503 }));
  await clickReady(screen.getByText('开始回测'));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
});

it('非展示站回测遇到 404 仍保留页面操作重试', async () => {
  vi.stubEnv('VITE_SHOWCASE', '0');
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ success: false, error: 'Not found' }), { status: 404 }));
  render(<BacktestPage />);
  fireEvent.change(screen.getByPlaceholderText(/输入股票代码/), { target: { value: '600519' } });
  fireEvent.click(screen.getByText('开始回测'));
  await screen.findByTestId('api-status-notice');
  expect(screen.queryByTestId('backtest-not-deployed-blocked')).toBeNull();
  fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ success: false, error: 'Not found' }), { status: 404 }));
  await clickReady(screen.getByText('开始回测'));
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
});
