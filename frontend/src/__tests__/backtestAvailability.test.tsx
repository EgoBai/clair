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
function start(strategy?: string) {
  render(<BacktestPage />);
  if (strategy) fireEvent.click(screen.getByText(strategy));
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

function settlement(mode: '留仓' | '强平' | '卖出' | '无成交') {
  const base = flat();
  const date = base.endDate;
  const held = mode === '留仓';
  const closed = mode === '强平' || mode === '卖出';
  const value = { 留仓: 998702.69069, 强平: 996409.2777, 卖出: 904107.9396318, 无成交: 1000000 }[mode];
  const buy = {
    date: held ? date : dayjs(date).subtract(1, 'day').format('YYYY-MM-DD'),
    type: 'buy', quantity: 90700, signal: 'boll:buy', price: 11.011, amount: 998697.7, commission: 299.60931,
  };
  const sell = { date, type: 'sell', quantity: 90700, ...(mode === '强平'
    ? { signal: 'boll:force_sell', price: 10.989, amount: 996702.3, commission: 1295.71299 }
    : { signal: 'boll:sell', price: 9.97002, amount: 904280.814, commission: 1175.5650582 }) };
  return {
    ...base, strategy: 'boll', params: { type: 'boll' }, finalValue: Math.round(value * 100) / 100,
    totalReturn: Math.round((value / base.initialCapital - 1) * 10000) / 100,
    trades: closed ? [buy, sell] : held ? [buy] : [],
    totalTrades: closed ? 1 : 0, losingTrades: closed ? 1 : 0,
    dailyPortfolio: [{ date, position: held ? 90700 : 0, totalValue: value }], equityCurve: [{ date, value }],
    warnings: held ? ['受 T+1 限制，末日买入的 90700 股未平仓。期末持仓按当日收盘价计值。'] : [],
  };
}

it.each([
  ['留仓', '998,702.69', '299.61'],
  ['强平', '996,409.28', '1,595.32'],
  ['卖出', '904,107.94', '1,475.17'],
  ['无成交', '1,000,000.00', '无成交'],
] as const)('期末%s按返回金额显示到分，核对费用、已平仓统计和导出', async (mode, asset, cost) => {
  const finish = defer();
  start('布林带策略');
  const data = settlement(mode);
  await act(async () => finish(success(data)));
  expect(screen.getByText('最终资产').closest('.ant-statistic')?.textContent).toBe('最终资产¥' + asset);
  const text = document.body.textContent!;
  expect(text).toContain('已平仓 ' + data.totalTrades + ' 笔');
  expect(text).toContain('收盘价为基准');
  expect(text).toContain('滑点');
  expect(text).toContain('T+1');
  expect(text).toContain(cost);
  expect(text).not.toMatch(/未计入手续费与滑点|0\.03%|0\.1%/);
  if (mode === '留仓') expect(text).toContain('90700 股未平仓');
  if (mode === '强平') expect(text).toContain('期末强制平仓');
  else expect(text).not.toContain('强制平仓');
  if (data.totalTrades) expect(text).toContain('含卖出印花税');
  else expect(text).not.toContain('含卖出印花税');
  expect(await exported()).toMatchObject({ request: sent(), dataSource: 'real', result: data });
});

it('旧版缺少费用和持仓证据时保留来源及说明，不推断费率、复权或平仓方式', async () => {
  const finish = defer();
  start();
  const data = { ...flat(), source: 'unknown', note: '旧报告', totalTrades: 1, losingTrades: 1 };
  await act(async () => finish(success(data)));
  expect(document.body.textContent).toContain('旧报告');
  expect(document.body.textContent).toMatch(/无法确认.*手续费.*滑点/);
  expect(document.body.textContent).not.toMatch(/前复权|未计入手续费|强制平仓|本次无成交/);
  expect(document.body.textContent).toContain('已平仓 1 笔');
});

it.each(['来源未知', '末值不符', '买卖同日'])('%s时不能直接套用当前引擎的结算说明', async mode => {
  const finish = defer();
  start('布林带策略');
  const data = settlement('强平');
  if (mode === '末值不符') data.dailyPortfolio[0].totalValue = 998702.69069;
  if (mode === '买卖同日') data.trades[0].date = data.endDate;
  await act(async () => finish(success({ ...data, source: mode === '来源未知' ? 'unknown' : undefined })));
  expect(document.body.textContent).toMatch(/无法确认.*手续费/);
  expect(document.body.textContent).not.toMatch(/前复权|本次已在期末强制平仓|含卖出印花税/);
});

it('费用为零与缺失分开，重试失败撤下说明和导出', async () => {
  const first = defer();
  const next = defer();
  const failure = defer();
  start('布林带策略');
  const data = settlement('留仓');
  const zero = { ...data, params: { type: 'boll', slippage: 0, commission: 0 },
    trades: [{ ...data.trades[0], price: 11, amount: 997700, commission: 0 }],
    dailyPortfolio: [{ ...data.dailyPortfolio[0], totalValue: 1000000 }],
    equityCurve: [{ date: data.endDate, value: 1000000 }], finalValue: 1000000, totalReturn: 0 };
  await act(async () => first(success(zero)));
  expect(document.body.textContent).toMatch(/手续费合计[¥￥]0\.00/);
  expect(document.body.textContent).toContain('滑点为零');
  fireEvent.click(screen.getByText('开始回测'));
  expect(request).toHaveBeenCalledTimes(2);
  await act(async () => next(success({ ...data, trades: [{ ...data.trades[0], commission: null }] })));
  expect(document.body.textContent).toMatch(/无法确认.*手续费/);
  expect(document.body.textContent).not.toContain('滑点为零');
  fireEvent.click(screen.getByText('开始回测'));
  expect(request).toHaveBeenCalledTimes(3);
  await act(async () => failure(new Response('SYNTHETIC_DETAIL_ONLY', { status: 500 })));
  noResult();
  expect(document.body.textContent).not.toMatch(/回测口径说明|未平仓|SYNTHETIC_DETAIL_ONLY/);
});

it.each([
  ['real', 'partial', 'partial'], ['partial', 'real', 'partial'],
  ['real', 'unavailable', 'unavailable'], ['unavailable', 'real', 'unavailable'],
  ['partial', 'unavailable', 'unavailable'], [undefined, undefined, 'partial'],
])('来源外层 %s 内层 %s 按较弱状态 %s 处理', async (outer, inner, expected) => {
  const finish = defer();
  start('布林带策略');
  const data = settlement('无成交');
  await act(async () => finish(new Response(JSON.stringify({
    success: true, dataSource: outer, data: { ...data, dataSource: inner },
  }))));
  expect(getPageDataSource()).toBe(expected);
  if (expected === 'unavailable') {
    noResult();
    expect(screen.getByTestId('api-status-notice').dataset.status).toBe('unavailable');
  } else {
    expect(document.body.textContent).toContain('部分可用');
    expect(await exported()).toMatchObject({ dataSource: expected, result: { ...data, dataSource: expected } });
  }
});

it.each([
  ['曲线末日', '权益曲线末日'], ['曲线末值', '权益曲线末值'], ['组合末日', '每日资产末日'],
  ['组合末值', '每日资产末值'], ['条数冲突', 'K 线条数'], ['条数无效', 'K 线条数'],
  ['数值缺失', '权益曲线'], ['日期无效', '权益曲线'],
])('报告冲突 %s 撤销导出和结算说明，重试恢复', async (mode, reason) => {
  const first = defer();
  const retry = defer();
  start('布林带策略');
  const data = settlement('强平');
  const earlier = dayjs(data.endDate).subtract(1, 'day').format('YYYY-MM-DD');
  const curve = data.equityCurve[0];
  if (mode === '曲线末日') curve.date = earlier;
  if (mode === '曲线末值') curve.value = 1000000;
  if (mode === '组合末日') data.dailyPortfolio[0].date = earlier;
  if (mode === '组合末值') data.dailyPortfolio[0].totalValue = data.finalValue + 0.01;
  if (mode === '条数冲突') data.actualRange.klineCount++;
  if (mode === '条数无效') data.actualRange.klineCount = -1;
  if (mode === '数值缺失') curve.value = NaN;
  if (mode === '日期无效') curve.date = '2026-02-30';
  await act(async () => first(success(data)));
  noResult();
  expect(screen.getByTestId('api-status-notice').textContent).toContain(reason);
  expect(document.body.textContent).not.toContain('成交手续费合计');
  fireEvent.click(screen.getByRole('button', { name: /重\s*试/ }));
  const valid = settlement('强平');
  // 简版只带首末两点，日历日期不连续；曲线按分显示，组合保留原始精度。
  valid.equityCurve = [{ date: valid.startDate, value: 1000000 }, { date: valid.endDate, value: valid.finalValue }];
  await act(async () => retry(success(valid)));
  expect(getPageDataSource()).toBe('real');
  expect(await exported()).toMatchObject({ request: sent(1), result: valid });
});

it('权益曲线默认覆盖全区间，支持键盘查询首末与极值', async () => {
  const finish = defer();
  start('布林带策略');
  const data = settlement('强平');
  const middle = dayjs(data.endDate).subtract(1, 'day').format('YYYY-MM-DD');
  data.equityCurve = [
    { date: data.startDate, value: 1000000 },
    { date: middle, value: 1020000 },
    { date: data.endDate, value: 996409.2777 },
  ];
  await act(async () => finish(success(data)));
  const curve = screen.getByTestId('equity-curve');
  const slider = screen.getByRole('slider', { name: /权益曲线/ });
  expect(curve.textContent).toContain(`${data.startDate} · ¥1,000,000.00`);
  expect(curve.textContent).toContain(`${data.endDate} · ¥996,409.28`);
  expect(curve.textContent).toContain(`区间最高 ${middle} · ¥1,020,000.00`);
  expect(curve.textContent).toContain(`区间最低 ${data.endDate} · ¥996,409.28`);
  expect(slider.getAttribute('aria-valuetext')).toContain(data.endDate);
  expect(slider.getAttribute('aria-valuetext')).toContain('¥996,409.28');
  fireEvent.keyDown(slider, { key: 'Home' });
  expect(slider.getAttribute('aria-valuetext')).toContain(data.startDate);
  expect(slider.getAttribute('aria-valuetext')).toContain('¥1,000,000.00');
  fireEvent.keyDown(slider, { key: 'ArrowRight' });
  expect(slider.getAttribute('aria-valuetext')).toContain(middle);
  expect(slider.getAttribute('aria-valuetext')).toContain('¥1,020,000.00');
  fireEvent.keyDown(slider, { key: 'End' });
  expect(slider.getAttribute('aria-valuetext')).toContain(data.endDate);
});

it('长区间权益曲线不按点生成节点，末点与极值仍可查询', async () => {
  const finish = defer();
  start('布林带策略');
  const data = settlement('无成交');
  const end = dayjs(data.endDate);
  data.equityCurve = Array.from({ length: 243 }, (_, i) => ({
    date: end.subtract(242 - i, 'day').format('YYYY-MM-DD'),
    value: i === 60 ? 1200000 : i === 180 ? 800000 : 1000000,
  }));
  await act(async () => finish(success(data)));
  const curve = screen.getByTestId('equity-curve');
  expect(curve.querySelectorAll('*').length).toBeLessThan(30);
  expect(curve.querySelectorAll('svg path').length).toBeGreaterThanOrEqual(2);
  expect(curve.textContent).toContain('区间最高');
  expect(curve.textContent).toContain('¥1,200,000.00');
  expect(curve.textContent).toContain('¥800,000.00');
  expect(curve.textContent).toContain(`${data.endDate} · ¥1,000,000.00`);
  const slider = screen.getByRole('slider', { name: /权益曲线/ });
  fireEvent.keyDown(slider, { key: 'Home' });
  expect(slider.getAttribute('aria-valuetext')).toContain(data.equityCurve[0].date);
  fireEvent.keyDown(slider, { key: 'End' });
  expect(slider.getAttribute('aria-valuetext')).toContain(data.endDate);
});

it('成交价格保留必要精度且金额到分、原因可见', async () => {
  const finish = defer();
  start('布林带策略');
  const data = settlement('卖出');
  const withReasons = {
    ...data,
    trades: data.trades.map((trade, i) => ({
      ...trade,
      reason: i === 0 ? '收盘价突破布林带上轨' : '收盘价跌破布林带中轨',
    })),
  };
  await act(async () => finish(success(withReasons)));
  expect(screen.getByText('11.011')).toBeTruthy();
  expect(screen.getByText('9.97002')).toBeTruthy();
  expect(screen.getAllByText('90700', { selector: 'span' })).toHaveLength(2);
  expect(screen.getByText('¥998,697.70')).toBeTruthy();
  expect(screen.getByText('¥904,280.81')).toBeTruthy();
  expect(document.body.textContent).toContain('收盘价突破布林带上轨');
  expect(document.body.textContent).toContain('收盘价跌破布林带中轨');
  expect(document.querySelectorAll('.ant-table-tbody td')).toHaveLength(12);
});

it('统计卡片使用可换行网格，不再固定四列', async () => {
  const finish = defer();
  start('布林带策略');
  await act(async () => finish(success(settlement('强平'))));
  expect(document.querySelectorAll('.backtest-stats-grid').length).toBeGreaterThanOrEqual(2);
  expect(document.querySelectorAll('.backtest-stat-card')).toHaveLength(12);
  expect(document.querySelectorAll('.ant-col-6, .ant-col-xs-12, .ant-col-sm-12')).toHaveLength(0);
});
