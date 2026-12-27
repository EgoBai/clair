import type { Request, Response } from 'express';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { KLineData } from '@shared/types';
import * as engine from '../utils/backtestEngine';
import { runBacktest, runParallelBacktest } from '../utils/backtestEngine';
import router from '../api/backtest-routes';

const connection = vi.hoisted(() => vi.fn());
vi.mock('../db/dbFactory', () => ({ db: { connection } }));

function bars(prices: number[]): KLineData[] {
  return prices.map((close, i) => ({
    tradeDate: new Date(Date.UTC(2025, 0, i + 1)).toISOString().slice(0, 10),
    open: close, high: close, low: close, close, volume: 100, turnover: close * 100,
  }));
}
const flat = (count: number) => Array<number>(count).fill(10);
const breakout = bars([...flat(20), 11, 10.05, ...flat(18)]);
let rows: KLineData[];
beforeEach(() => {
  rows = breakout;
  const query = {
    join: vi.fn().mockReturnThis(), where: vi.fn().mockReturnThis(), whereBetween: vi.fn().mockReturnThis(),
    select: vi.fn().mockReturnThis(), orderBy: vi.fn().mockReturnThis(), limit: () => Promise.resolve(rows),
  };
  connection.mockReset().mockReturnValue(query);
});
afterEach(() => { vi.restoreAllMocks(); });

// 直接通过 Express 路由及实际 Joi 校验，完全在内存中执行。
function post(path: 'run' | 'compare', input: object) {
  return new Promise<{ status: number; body: Record<string, any> }>((resolve, reject) => {
    const req = {
      method: 'POST', url: '/backtest/' + path, headers: {},
      body: { symbol: '600519', startDate: '2025-01-01', endDate: '2025-12-31', ...input },
    } as Request;
    let status = 200;
    const res = {
      setHeader() { return this; },
      status(code: number) { status = code; return this; },
      json(body: unknown) { resolve({ status, body: JSON.parse(JSON.stringify(body)) }); return this; },
    } as unknown as Response;
    router(req, res, error => reject(error || new Error('回测路由未命中')));
  });
}

it('BOLL(20,2) 第 21 日突破上轨，次日跌破当前中轨但仍高于下轨，不能等到强平', () => {
  const report = runBacktest(breakout, { type: 'boll' });
  expect(report.trades.map(t => [t.date, t.signal])).toEqual([
    ['2025-01-21', 'boll:buy'], ['2025-01-22', 'boll:sell'],
  ]);
  expect(report.params).toMatchObject({ bollPeriod: 20, bollStdDev: 2 });
  expect(report.totalTrades).toBe(1);
  expect(report.dailyPortfolio.slice(0, 20).every(d => d.position === 0)).toBe(true);
  expect(report.totalReturn).toBeLessThan(0);
});

it('第 20 日只有一个窗口，不能由当日高价补出前一日上轨；改变未来行情不影响已发生的交易', () => {
  const early = bars([...flat(19), 11, 11, ...flat(10)]);
  expect(runBacktest(early, { type: 'boll' }).trades).toEqual([]);
  const [base, future] = [flat(18), Array<number>(18).fill(15)].map(tail =>
    runBacktest(bars([...flat(20), 11, 10.05, ...tail]), { type: 'boll' }));
  expect(future.trades.filter(t => t.date <= '2025-01-22')).toEqual(base.trades);
  expect(future.dailyPortfolio.slice(0, 22)).toEqual(base.dailyPortfolio.slice(0, 22));
});

it('243 条波动样本没有突破买点，保留零交易；同样本均线有交易', () => {
  const cycle = [10, 10.2, 10.4, 10.6, 10.8, 11, 11.2, 11.4, 11.6, 11.8, 12, 11.8, 11.6, 11.4, 11.2,
    11, 10.8, 10.6, 10.4, 10.2, 10, 9.8, 9.6, 9.4, 9.2, 9, 9.2, 9.4, 9.6, 9.8];
  const data = bars(Array.from({ length: 243 }, (_, i) => cycle[i % cycle.length]));
  const [boll, ma] = runParallelBacktest(data, [{ type: 'boll' }, { type: 'ma_cross' }]);
  expect(boll).toMatchObject({ totalTrades: 0, totalReturn: 0, finalValue: 1000000 });
  expect(ma.totalTrades).toBe(7);
});

it('真实路由与批量执行返回同一组布林带信号，参数不能改写所选策略', async () => {
  const single = await post('run', { strategy: 'breakout' });
  const compare = await post('compare', {
    strategies: [{ strategy: 'ma_cross' }, { strategy: 'breakout', parameters: { type: 'rsi' } }],
  });
  const [batch] = runParallelBacktest(rows, [{ type: 'boll' }]);
  expect(single.body.dataSource).toBe('real');
  expect(compare.body.dataSource).toBe('real');
  for (const result of [single.body.data, compare.body.data.results[1], batch]) {
    expect(result).toMatchObject({ strategy: 'boll', totalTrades: 1 });
    expect(result.trades.map((t: { signal: string }) => t.signal)).toEqual(['boll:buy', 'boll:sell']);
  }
});

it('不足双窗口时单次不可用，对比保留其它有效结果并标部分；超过预热期的平价样本仍有效', async () => {
  rows = bars(flat(20));
  const single = await post('run', { strategy: 'breakout' });
  expect(single).toMatchObject({ status: 400, body: { success: false, dataSource: 'unavailable' } });
  expect(single.body.error).toContain('21');
  const compare = await post('compare', { strategies: [{ strategy: 'breakout' }, { strategy: 'rsi_reversal' }] });
  expect(compare.body).toMatchObject({ dataSource: 'partial', data: { dataSource: 'partial', results: [
    { dataSource: 'unavailable' }, { strategy: 'rsi', totalTrades: 0 },
  ] } });
  const none = await post('compare', { strategies: [{ strategy: 'breakout' }, { strategy: 'breakout' }] });
  expect(none.body).toMatchObject({ dataSource: 'unavailable', data: { dataSource: 'unavailable' } });
  rows = bars(flat(40));
  const ok = await post('run', { strategy: 'breakout' });
  expect(ok.body).toMatchObject({ dataSource: 'real', data: { totalTrades: 0, totalReturn: 0 } });
});

it('周期和倍数参与计算，不接受无效参数', () => {
  expect(runBacktest(rows, { type: 'boll', bollStdDev: 5 }).totalTrades).toBe(0);
  expect(runBacktest(rows, { type: 'boll', bollPeriod: 21 }).totalTrades).toBe(0);
  expect(() => runBacktest(rows, { type: 'boll', bollPeriod: 0 })).toThrow(/周期/);
  expect(() => runBacktest(rows, { type: 'boll', bollStdDev: -1 })).toThrow(/倍数/);
});

it('没有交易规则的 custom 不能生成零收益报告', async () => {
  expect(() => runBacktest(rows, { type: 'custom' })).toThrow(/不支持/);
  expect(await post('run', { strategy: 'custom' })).toMatchObject({
    status: 400, body: { success: false, dataSource: 'unavailable' },
  });
  expect(connection).not.toHaveBeenCalled();
});

it('首价为零无法计算基准；内部日期间隔本身不构成缺失证据', async () => {
  rows = bars([0, ...flat(39)]);
  expect(await post('run', { strategy: 'ma_cross' })).toMatchObject({
    status: 400, body: { dataSource: 'unavailable' },
  });
  rows = breakout.filter((_, i) => i !== 15);
  expect((await post('run', { strategy: 'breakout' })).body.dataSource).toBe('real');
});

it.each(['run', 'compare'] as const)('%s 查询异常只返回安全的失败概要', async path => {
  const logs = vi.spyOn(console, 'error').mockImplementation(() => {});
  connection.mockImplementationOnce(() => { throw new Error('SYNTHETIC_DETAIL_ONLY'); });
  const response = await post(path, path === 'run'
    ? { strategy: 'ma_cross' }
    : { strategies: [{ strategy: 'ma_cross' }, { strategy: 'breakout' }] });
  expect(response).toMatchObject({ status: 500, body: { success: false, dataSource: 'unavailable' } });
  expect(response.body.message).toContain('异常');
  expect(JSON.stringify(response.body)).not.toContain('SYNTHETIC_DETAIL_ONLY');
  expect(response.body).not.toHaveProperty('details');
  expect(logs).toHaveBeenCalled();
});

it('对比中单个策略异常时，其余结果可用，错误行不能包含原始异常', async () => {
  vi.spyOn(engine, 'runBacktest').mockImplementationOnce(() => { throw new Error('SYNTHETIC_DETAIL_ONLY'); });
  const response = await post('compare', { strategies: [{ strategy: 'ma_cross' }, { strategy: 'breakout' }] });
  expect(response.body).toMatchObject({ dataSource: 'partial', data: { results: [
    { strategy: 'ma_cross', dataSource: 'unavailable' }, { strategy: 'boll', totalTrades: 1 },
  ] } });
  expect(JSON.stringify(response.body)).not.toContain('SYNTHETIC_DETAIL_ONLY');
});

it('243 根行情复现：单次、策略对比和批量按含佣金的最大整手数成交，现金与费用逐笔守恒', async () => {
  rows = bars([...flat(20), 11, 9.98, ...flat(221)]);
  const single = await post('run', { strategy: 'breakout', initialCapital: 1000000 });
  const compare = await post('compare', {
    initialCapital: 1000000, strategies: [{ strategy: 'breakout' }, { strategy: 'ma_cross' }],
  });
  const batch = runParallelBacktest(rows, [{ type: 'boll' }, { type: 'ma_cross' }]);
  const reports: engine.BacktestResult[] = [single.body.data, ...compare.body.data.results, ...batch];
  for (const report of reports) {
    const [buy, sell] = report.trades;
    expect(report.totalDays).toBe(243);
    expect(report.trades).toHaveLength(report.strategy === 'boll' ? 2 : 4);
    expect(buy.quantity).toBe(90700);
    expect(buy.price).toBeCloseTo(11.011, 10);
    expect(buy.amount).toBeCloseTo(998697.7, 7);
    expect(buy.commission).toBeCloseTo(299.60931, 7);
    expect(buy.amount + buy.commission).toBeLessThanOrEqual(report.initialCapital);
    expect((buy.quantity + 100) * buy.price * 1.0003).toBeGreaterThan(report.initialCapital);
    const afterBuy = report.initialCapital - buy.amount - buy.commission;
    expect(report.dailyPortfolio[20].cash).toBeCloseTo(afterBuy, 7);
    expect(report.dailyPortfolio[20].cash).toBeCloseTo(1002.69069, 7);
    expect(report.dailyPortfolio.every(day => day.cash >= 0)).toBe(true);
    expect(sell.quantity).toBe(buy.quantity);
    // 均线与布林带的买点相同，卖点按各自信号核对。
    const soldAt = rows.findIndex(row => row.tradeDate === sell.date);
    expect(soldAt).toBeGreaterThan(20);
    expect(sell.price).toBeCloseTo(rows[soldAt].close * 0.999, 10);
    expect(sell.commission).toBeCloseTo(sell.amount * (0.0003 + 0.001), 7);
    const afterSell = afterBuy + sell.amount - sell.commission;
    expect(report.dailyPortfolio[soldAt].cash).toBeCloseTo(afterSell, 7);
    // 均线还有第二次买入与期末强平，按实际成交单独立重建资金账。
    let balance = report.initialCapital;
    for (const trade of report.trades) {
      expect(trade.quantity % 100).toBe(0);
      expect(trade.amount).toBeCloseTo(trade.price * trade.quantity, 7);
      const rate = trade.type === 'buy' ? 0.0003 : 0.0013;
      expect(trade.commission).toBeCloseTo(trade.amount * rate, 7);
      if (trade.type === 'buy') {
        expect(trade.amount + trade.commission).toBeLessThanOrEqual(balance);
        expect((trade.quantity + 100) * trade.price * (1 + rate)).toBeGreaterThan(balance);
      }
      balance += (trade.type === 'buy' ? -trade.amount : trade.amount) - trade.commission;
      expect(balance).toBeGreaterThanOrEqual(0);
    }
    expect(report.finalValue).toBeCloseTo(balance, 2);
    if (report.strategy === 'boll') {
      expect(soldAt).toBe(21);
      expect(report.finalValue).toBe(904107.94);
    }
  }
});

const hundred = bars([...Array<number>(20).fill(90), 100, 89, ...flat(18)]);
it.each([
  [10003, 100, 0],
  [10002.99, 0, 10002.99],
  [10000, 0, 10000],
  [20005.99, 100, 10002.99],
  [20006, 200, 0],
])('本金 %d 元按每手 10000 元、佣金 3 元下单', (initialCapital, quantity, cash) => {
  const result = runBacktest(hundred, { type: 'boll', initialCapital, slippage: 0 });
  expect(result.dailyPortfolio[20].position).toBe(quantity);
  expect(result.dailyPortfolio[20].cash).toBeCloseTo(cash, 7);
  if (!quantity) {
    expect(result.trades).toEqual([]);
    expect(result.warnings.join('')).toContain('佣金');
    expect(result.finalValue).toBe(initialCapital);
    expect(result.totalReturn).toBe(0);
  } else {
    expect(result.trades[0]).toMatchObject({ quantity, price: 100, amount: quantity * 100 });
    expect(result.trades[0].commission).toBeCloseTo(quantity * 0.03, 7);
  }
});

it('显式零佣金、零滑点保留原价及零买入费用，卖出印花税仍独立扣除', async () => {
  rows = hundred;
  const parameters = { commission: 0, slippage: 0 };
  const compare = await post('compare', {
    initialCapital: 10000, strategies: [{ strategy: 'breakout', parameters }, { strategy: 'ma_cross' }],
  });
  const direct = runBacktest(rows, { type: 'boll', ...parameters, initialCapital: 10000 });
  for (const result of [direct, compare.body.data.results[0]]) {
    expect(result.trades[0]).toMatchObject({ price: 100, quantity: 100, commission: 0 });
    expect(result.dailyPortfolio[20].cash).toBe(0);
    expect(result.trades[1].commission).toBeCloseTo(8.9, 7);
    expect(result.finalValue).toBe(8891.1);
  }
});

it.each([{ commission: -0.01 }, { commission: 1 }, { slippage: -0.1 }, { slippage: 1 }])(
  '批量参数 %j 不能制造负成交成本或负卖出收入', invalid => {
    expect(() => runBacktest(rows, { type: 'boll', ...invalid })).toThrow(/佣金|滑点/);
  },
);

it.each([
  [10.02, 551265.33, 55000],
  [10.05, 261378.39, 26000],
])('成交价 %d 元时恰够整手不能因浮点除法或乘法损失一手', (price, exact, shares) => {
  const data = bars([...flat(20), price, 9.98, ...flat(18)]);
  const buy = (cash: number) => runBacktest(data, { type: 'boll', initialCapital: cash, slippage: 0 });
  const result = buy(exact);
  expect(result.trades[0].quantity).toBe(shares);
  expect(result.trades[0].amount + result.trades[0].commission).toBe(exact);
  expect(result.dailyPortfolio[20].cash).toBe(0);
  expect(buy(exact - 0.01).trades[0].quantity).toBe(shares - 100);
});

it.each([
  [9.05, 0, 906.81, 100],
  [1.43, 0, 716.43, 500],
  [18.75, 0.0003, 3758627.25, 200000],
])('收盘 %d、佣金率 %d、滑点 0.002 时恰够、少一分和多一分均按最大整手成交', (price, commission, exact, shares) => {
  const data = bars([...Array<number>(20).fill(price * 0.9), price, price * 0.8]);
  const run = (initialCapital: number) => runBacktest(data, { type: 'boll', initialCapital, commission, slippage: 0.002 });
  const result = run(exact);
  expect(result.dailyPortfolio[20]).toMatchObject({ position: shares, cash: 0 });
  expect(result.trades.map(t => t.quantity)).toEqual([shares, shares]);
  expect(result.warnings).toEqual([]);
  const cents = Math.round(exact * 100);
  expect(run((cents + 1) / 100).dailyPortfolio[20]).toMatchObject({ position: shares, cash: 0.01 });
  const short = run((cents - 1) / 100);
  expect(short.dailyPortfolio[20].position).toBe(shares - 100);
  expect(short.warnings.length).toBe(shares === 100 ? 1 : 0);
});

it('小于一分的真实差额也不能透支，科学计数法费率保留到结算', () => {
  const run = (initialCapital: number) => runBacktest(hundred, { type: 'boll', initialCapital, commission: 1e-8, slippage: 0 });
  expect(run(10000.0001).dailyPortfolio[20]).toMatchObject({ position: 100, cash: 0 });
  expect(run(10000.000099999997).trades).toEqual([]);
  expect(run(0.01).trades).toEqual([]);
});

it('首次卖出扣完滑点、佣金和印花税，剩余现金精确支付第二次买入的九手', () => {
  const cycle = [...Array<number>(20).fill(9.45), 10.5, 8.45];
  const data = bars([...cycle, ...cycle]);
  const run = (initialCapital: number) => runBacktest(data, { type: 'boll', initialCapital, commission: 0.0003, slippage: 0.002 });
  const result = run(11573.76);
  expect(result.trades.map(t => [t.type, t.quantity, t.amount, t.commission])).toEqual([
    ['buy', 1000, 10521, 3.1563], ['sell', 1000, 8433.1, 10.96303],
    ['buy', 900, 9468.9, 2.84067], ['sell', 900, 7589.79, 9.866727],
  ]);
  expect([20, 21, 42, 43].map(i => result.dailyPortfolio[i].cash)).toEqual([1049.6037, 9471.74067, 0, 7579.923273]);
  expect(result.finalValue).toBe(7579.92);
  const short = run(11573.75);
  expect(short.dailyPortfolio[20].position).toBe(1000);
  expect(short.dailyPortfolio[42]).toMatchObject({ position: 800, cash: 1052.40563 });
});

it.each([
  { name: '末日买入留仓', tail: [10, 11], signals: ['boll:buy'], endValue: 998702.69069 },
  { name: '隔日强平', tail: [11, 11], signals: ['boll:buy', 'boll:force_sell'], endValue: 996409.2777 },
  { name: '末日策略正常退出', tail: [11, 9.98], signals: ['boll:buy', 'boll:sell'], endValue: 904107.9396318 },
  { name: '平价无交易', tail: [10, 10], signals: [], endValue: 1000000 },
])('期末结算 $name，单次、对比与批量共用同一资产和回撤口径', async ({ tail, signals, endValue }) => {
  rows = bars([...flat(241), ...tail]);
  const single = await post('run', { strategy: 'breakout' });
  const compare = await post('compare', { strategies: [{ strategy: 'ma_cross' }, { strategy: 'breakout' }] });
  const [ma, boll] = runParallelBacktest(rows, [{ type: 'ma_cross' }, { type: 'boll' }]);
  expect(single.body.dataSource).toBe('real');
  expect(compare.body.dataSource).toBe('real');
  expect(compare.body.data.results[0].trades).toEqual(ma.trades);
  const reports: engine.BacktestResult[] = [single.body.data, compare.body.data.results[1], boll];
  const endDate = rows[242].tradeDate;
  const held = signals.length === 1;
  const priorValue = tail[0] === 11 ? 998702.69069 : 1000000;
  const cumulative = (endValue - 1000000) / 1000000;
  for (const report of reports) {
    expect(report.trades.map(trade => trade.signal)).toEqual(signals);
    expect(report.totalTrades).toBe(signals.length === 2 ? 1 : 0);
    expect(report.dailyPortfolio).toHaveLength(243);
    const end = report.dailyPortfolio[242];
    expect(end).toMatchObject({
      date: endDate, totalValue: endValue, cash: held ? 1002.69069 : endValue,
      position: held ? 90700 : 0, positionValue: held ? 997700 : 0,
    });
    expect(end.dailyReturns).toBeCloseTo((endValue - priorValue) / priorValue, 12);
    expect(end.returns).toBeCloseTo(cumulative, 12);
    expect(report.equityCurve.at(-1)).toEqual({ date: endDate, value: endValue });
    expect(report.drawdownCurve.at(-1)?.drawdown).toBeCloseTo(-cumulative * 100, 10);
    expect(report.finalValue).toBe(Math.round(endValue * 100) / 100);
    expect(report.totalReturn).toBe(Math.round(cumulative * 10000) / 100);
    expect(report.maxDrawdown).toBe(Math.round(Math.abs(cumulative) * 10000) / 100);
    if (signals.length) expect(report.maxDrawdownDate).toBe(endDate);
    if (held) {
      expect(report.trades[0]).toMatchObject({ date: endDate, quantity: 90700, amount: 998697.7, commission: 299.60931 });
      expect(report.warnings.join('')).toMatch(/T\+1.*持仓.*收盘价/);
    } else {
      expect(report.warnings).toEqual([]);
    }
    if (signals[1] === 'boll:force_sell') {
      expect(report.trades[0].date).toBe(rows[241].tradeDate);
      expect(report.trades[1]).toMatchObject({
        date: endDate, price: 10.989, quantity: 90700, amount: 996702.3, commission: 1295.71299,
      });
    }
  }
});

it('末两根同日时即使触发卖点也不能绕过 T+1，持仓按最后收盘价计值', () => {
  const data = bars([...flat(20), 11, 9.98]);
  data[21].tradeDate = data[20].tradeDate;
  const result = runBacktest(data, { type: 'boll' });
  expect(result.trades.map(t => t.signal)).toEqual(['boll:buy']);
  expect(result.dailyPortfolio[21]).toMatchObject({ cash: 1002.69069, position: 90700, positionValue: 905186 });
  expect(result.finalValue).toBe(906188.69);
  expect(result.warnings.join('')).toContain('T+1');
});
