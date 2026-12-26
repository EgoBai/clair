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
