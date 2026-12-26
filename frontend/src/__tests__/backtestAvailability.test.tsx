import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import dayjs from 'dayjs';
import BacktestPage from '../pages/BacktestPage';
import { getPageDataSource } from '../utils/pageDataSource';

vi.mock('../store/useGamificationStore', () => ({
  useGamificationStore: { getState: () => ({ track: vi.fn() }) },
}));
const request = vi.fn<typeof fetch>();
function sent(index = 0) {
  return JSON.parse(String(request.mock.calls[index][1]?.body));
}
function flat(index = 0) {
  const { startDate, endDate, symbol, strategy, initialCapital } = sent(index);
  return {
    symbol: symbol === '600519' ? '600519.SH' : symbol,
    strategy: strategy === 'rsi_reversal' ? 'rsi' : strategy,
    requestedRange: { start: startDate, end: endDate },
    actualRange: { start: startDate, end: endDate, klineCount: 200, truncated: false },
    startDate, endDate, totalDays: 200, initialCapital, finalValue: initialCapital,
    totalReturn: 0, benchmarkReturn: 0, annualizedReturn: 0, maxDrawdown: 0, sharpeRatio: 0,
    winRate: 0, totalTrades: 0, winningTrades: 0, losingTrades: 0, profitFactor: null,
    trades: [], equityCurve: [],
  };
}
function success(data: object, dataSource = 'real') {
  return new Response(JSON.stringify({ success: true, dataSource, data: { ...data, dataSource } }));
}
function start() {
  render(<BacktestPage />);
  const input = screen.getByPlaceholderText(/输入股票代码/);
  fireEvent.change(input, { target: { value: '600519' } });
  fireEvent.click(screen.getByText('开始回测'));
  return input;
}
function defer() {
  let finish!: (value: Response) => void;
  request.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  return finish;
}
function noResult() {
  expect(screen.queryByText('策略收益')).toBeNull();
  expect(screen.queryByText(/导出回测/)).toBeNull();
  expect(getPageDataSource()).toBe('unavailable');
}
async function exported() {
  let blob!: Blob;
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL(file: Blob) { blob = file; return 'blob:test'; }
    static revokeObjectURL() {}
  });
  const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  fireEvent.click(screen.getByText(/导出回测/));
  expect(click).toHaveBeenCalledOnce();
  const reader = new FileReader();
  return new Promise(resolve => {
    reader.onload = () => resolve(JSON.parse(String(reader.result)));
    reader.readAsText(blob);
  });
}

beforeEach(() => { vi.stubGlobal('fetch', request); });
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  request.mockReset();
  expect(getPageDataSource()).toBeNull();
});

it.each(['策略', '代码', '本金', '区间'])('修改%s后取消旧回测的展示、导出及 AI 可用性', async field => {
  const finish = defer();
  const input = start();
  await act(async () => finish(success(flat())));
  expect(screen.getByText('策略收益').closest('.ant-statistic')?.textContent).toBe('策略收益0.00%');
  expect(getPageDataSource()).toBe('real');
  if (field === '策略') fireEvent.click(screen.getByText('RSI策略'));
  if (field === '代码') fireEvent.change(input, { target: { value: '000858' } });
  if (field === '本金') fireEvent.change(screen.getByRole('spinbutton'), { target: { value: '500000' } });
  if (field === '区间') {
    const startDate = screen.getByDisplayValue(sent().startDate);
    fireEvent.focus(startDate);
    fireEvent.click(startDate);
    fireEvent.click(await screen.findByText('近3月'));
  }
  noResult();
  expect(document.body.textContent).not.toContain('RSI策略 - 600519');
  expect(request).toHaveBeenCalledTimes(1);
});

it('同参数重新执行也隔离请求，旧失败不能覆盖新成功，导出与新一轮请求一致', async () => {
  const first = defer();
  const second = defer();
  const input = start();
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 });
  expect(sent(1)).toEqual(sent());
  const data = flat(1);
  await act(async () => second(success(data)));
  await act(async () => first(new Response(JSON.stringify({ success: false, error: '旧失败' }))));
  expect(document.body.textContent).not.toContain('旧失败');
  expect(getPageDataSource()).toBe('real');
  expect(await exported()).toMatchObject({ request: sent(1), result: data, dataSource: 'real' });
});

it('新请求 K 线不足后，迟到均线结果不能覆盖 RSI 的失败原因，重试重新绑定', async () => {
  const first = defer();
  const second = defer();
  const retry = defer();
  const input = start();
  fireEvent.click(screen.getByText('RSI策略'));
  fireEvent.change(input, { target: { value: '000858' } });
  fireEvent.keyDown(input, { key: 'Enter', keyCode: 13 });
  expect(sent(1)).toMatchObject({ strategy: 'rsi_reversal', symbol: '000858' });
  await act(async () => second(new Response(JSON.stringify({
    success: false, dataSource: 'unavailable', message: 'K 线条数不足',
  }), { status: 400 })));
  await act(async () => first(success(flat())));
  noResult();
  expect(document.body.textContent).toContain('K 线条数不足');
  expect(document.body.textContent).not.toContain('后端未就绪');
  fireEvent.click(screen.getByRole('button', { name: /重\s*试/ }));
  noResult();
  await act(async () => retry(success(flat(2))));
  expect(document.body.textContent).toContain('RSI策略 - 000858');
  expect(getPageDataSource()).toBe('real');
  expect(await exported()).toMatchObject({ request: sent(2), result: { strategy: 'rsi', symbol: '000858' } });
});

it.each(['实际区间缩短', '截断标志', '接口部分可用'])('%s 时保留零收益，明确部分覆盖并按原样导出', async mode => {
  const finish = defer();
  start();
  const data = flat();
  if (mode === '实际区间缩短') data.actualRange.start = data.startDate = dayjs(data.endDate).subtract(10, 'month').format('YYYY-MM-DD');
  if (mode === '截断标志') data.actualRange.truncated = true;
  await act(async () => finish(success(data, mode === '接口部分可用' ? 'partial' : 'real')));
  expect(screen.getByText('策略收益').closest('.ant-statistic')?.textContent).toBe('策略收益0.00%');
  expect(getPageDataSource()).toBe('partial');
  expect(document.body.textContent).toMatch(/未覆盖完整|可能已截断|部分可用/);
  expect(await exported()).toMatchObject({
    request: sent(), result: { ...data, dataSource: 'partial' }, dataSource: 'partial', coverageNote: expect.any(String),
  });
});

it.each([
  { symbol: '600519.SZ' }, { strategy: 'rsi' }, { initialCapital: 500000 },
  { requestedRange: { start: '2000-01-01', end: '2000-06-01' } }, { totalReturn: null },
])('拒收错配或缺失的结果 %j', async patch => {
  const finish = defer();
  start();
  await act(async () => finish(success({ ...flat(), ...patch })));
  noResult();
  expect(screen.getByTestId('api-status-notice')).toBeTruthy();
});

it('业务拒绝时显示原因，重新挂载无结果', async () => {
  request.mockResolvedValueOnce(new Response(JSON.stringify({ success: false, error: '参数无效' })));
  start();
  await waitFor(() => expect(document.body.textContent).toContain('参数无效'));
  noResult();
  cleanup();
  render(<BacktestPage />);
  noResult();
  expect(document.body.textContent).not.toContain('参数无效');
});

it.each([
  [503, '服务暂不可用', 'failed'],
  [404, 'Not found', 'not-deployed'],
] as const)('HTTP %i 保留失败类别及重试入口', async (status, error, kind) => {
  request.mockResolvedValueOnce(new Response(JSON.stringify({ success: false, error }), { status }));
  start();
  expect((await screen.findByTestId('api-status-notice')).dataset.status).toBe(kind);
  noResult();
  expect(screen.getByRole('button', { name: /重\s*试/ })).toBeTruthy();
});

it.each([500, 503])('旧服务 HTTP %i 的异常详情、消息和错误均不回显', async status => {
  request.mockResolvedValueOnce(new Response(JSON.stringify({
    success: false, dataSource: 'unavailable', details: 'SYNTHETIC_DETAIL_ONLY',
    message: 'SYNTHETIC_MESSAGE_ONLY', error: 'SYNTHETIC_ERROR_ONLY',
  }), { status }));
  start();
  expect((await screen.findByTestId('api-status-notice')).dataset.status).toBe('failed');
  expect(document.body.textContent).not.toContain('SYNTHETIC_');
  expect(document.body.textContent).toContain('回测服务暂不可用');
  noResult();
});

it('400 校验失败保留用户可操作的字段说明', async () => {
  request.mockResolvedValueOnce(new Response(JSON.stringify({
    success: false, error: '请求参数验证失败', details: '本金不足 10000 元',
  }), { status: 400 }));
  start();
  expect((await screen.findByTestId('api-status-notice')).textContent).toContain('本金不足 10000 元');
  noResult();
});

it('未失焦清空本金立即撤销导出，失焦后不擅自将空值改为一万元；重新录入后可执行', async () => {
  const first = defer();
  const next = defer();
  start();
  await act(async () => first(success(flat())));
  expect(screen.getByText(/导出回测/)).toBeTruthy();
  const capital = screen.getByRole('spinbutton');
  fireEvent.focus(capital);
  fireEvent.change(capital, { target: { value: '' } });
  noResult();
  const submit = screen.getByText('开始回测').closest('button')!;
  expect(submit.disabled).toBe(true);
  fireEvent.blur(capital);
  expect(submit.disabled).toBe(true);
  fireEvent.change(capital, { target: { value: '400000' } });
  fireEvent.click(submit);
  expect(sent(1).initialCapital).toBe(400000);
  await act(async () => next(success(flat(1))));
  expect(await exported()).toMatchObject({ request: { initialCapital: 400000 } });
});

it('输入框内本金暂低于下限时，待处理请求不得恢复旧报告', async () => {
  const finish = defer();
  start();
  const capital = screen.getByRole('spinbutton');
  fireEvent.focus(capital);
  fireEvent.change(capital, { target: { value: '9' } });
  await act(async () => finish(success(flat())));
  noResult();
});

it('手工编辑日期尚未提交或已无效时，旧报告和导出入口立即消失', async () => {
  const finish = defer();
  start();
  await act(async () => finish(success(flat())));
  expect(screen.getByText(/导出回测/)).toBeTruthy();
  const date = screen.getByDisplayValue(sent().startDate);
  fireEvent.focus(date);
  fireEvent.input(date, { target: { value: '2025-02-30' } });
  noResult();
  fireEvent.blur(date);
  noResult();
});

it('布林带有效零交易仍可显示并导出原策略，本金、交易笔数和 AI 与结果一致', async () => {
  const finish = defer();
  render(<BacktestPage />);
  fireEvent.click(screen.getByText('布林带策略'));
  fireEvent.change(screen.getByPlaceholderText(/输入股票代码/), { target: { value: '600519' } });
  fireEvent.click(screen.getByText('开始回测'));
  expect(sent().strategy).toBe('breakout');
  await act(async () => finish(success({ ...flat(), strategy: 'boll', params: { bollPeriod: 20, bollStdDev: 2 } })));
  expect(document.body.textContent).toContain('布林带策略 - 600519.SH');
  expect(getPageDataSource()).toBe('real');
  expect(await exported()).toMatchObject({
    request: sent(), dataSource: 'real', result: { strategy: 'boll', totalTrades: 0, totalReturn: 0 },
  });
});
