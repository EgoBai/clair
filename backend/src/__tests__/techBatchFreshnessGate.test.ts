/**
 * N0-3：tech/batch 缺口门控 E3
 *
 * 这组测试锁定两条用户可见契约：
 * 1. 全局交易日缺口时，接口返回 unavailable 且不输出任何多日指标。
 * 2. 全局窗口完整但单只股票缺日时，该股票单独 unavailable，不能用压缩后的
 *    close 序列跨过缺口计算 change/MA/RSI/volatility。
 */
import { describe, expect, it, beforeEach, vi } from 'vitest';
import express from 'express';
import request from './helpers/localRequest';
import { queryCache } from '../utils/queryCache';

const DAYS = [
  '2026-11-20', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26',
  '2026-11-27', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03',
  '2026-12-04', '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10',
  '2026-12-11', '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17',
  '2026-12-18',
];

const state = vi.hoisted(() => ({
  evaluation: { verdict: 'PASS', reason: 'lagTradingDays=0 <= maxLag=0' } as Record<string, unknown>,
  db: {
    connection: { raw: vi.fn(async () => ({ rows: [{ name: 'clair', address: null }] })) },
    getStockBySymbol: vi.fn(async (symbol: string) => ({ id: symbol === '600519.SH' ? 1 : 2, symbol })),
    getDailyQuotes: vi.fn(),
  },
}));

vi.mock('../db/dbFactory', () => ({
  db: state.db,
  getDbStatus: vi.fn(() => ({ type: 'postgres', degraded: false, stockCount: null })),
}));

vi.mock('../utils/fundamentalEvidence', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils/fundamentalEvidence')>();
  return {
    ...actual,
    withSnapshot: vi.fn(async (_connection: unknown, read: (conn: unknown) => unknown) => read(state.db.connection)),
  };
});

vi.mock('../services/dataFreshness', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/dataFreshness')>();
  return {
    ...actual,
    freshnessCalendar: vi.fn(() => ({
      expectedTradeDate: '2026-12-18',
      windowTradingDays: DAYS.length,
      expectedDays: DAYS,
      calendarPrecision: 'official',
      nowInMarketTz: '2026-12-20 17:00',
      marketTz: 'Asia/Shanghai',
    })),
    loadFreshnessRaw: vi.fn(async () => ({
      latestTradeDate: '2026-12-18',
      seenDays: DAYS,
      actualCoverage: [],
      verifiedReceipts: [],
    })),
    evaluateDataFreshness: vi.fn(() => state.evaluation),
  };
});

import stockRouter from '../api/stock';

const app = express();
app.use(express.json());
app.use('/api', stockRouter);

function quotesWithout(missingDay?: string) {
  return DAYS
    .filter((day) => day !== missingDay)
    .map((tradeDate, index) => ({ tradeDate, closePrice: 100 + index }));
}

describe('POST /api/tech/batch：N0-3 缺口门控', () => {
  beforeEach(() => {
    queryCache.invalidate();
    state.evaluation = { verdict: 'PASS', reason: 'lagTradingDays=0 <= maxLag=0' };
    state.db.getStockBySymbol.mockClear();
    state.db.getDailyQuotes.mockReset().mockResolvedValue(quotesWithout());
  });

  it('全局交易日缺口 → unavailable，data 为空且不输出指标', async () => {
    state.evaluation = {
      verdict: 'FAIL',
      reason: '最近 21 个应到交易日缺 2026-12-17',
    };

    const res = await request(app)
      .post('/api/tech/batch')
      .send({ symbols: ['600519.SH'], days: 20 })
      .expect(200);

    expect(res.body.dataSource).toBe('unavailable');
    expect(res.body.data.data).toEqual({});
    expect(res.body.unavailableReason).toContain('缺 2026-12-17');
    expect(state.db.getStockBySymbol).not.toHaveBeenCalled();
  });

  it('窗口完整 → 输出真实 change5d/change20d/changeRange/MA/RSI/volatility', async () => {
    const res = await request(app)
      .post('/api/tech/batch')
      .send({ symbols: ['600519.SH'], days: 20 })
      .expect(200);

    const record = res.body.data.data['600519.SH'];
    expect(res.body.dataSource).toBe('real');
    expect(record.dataSource).toBe('real');
    expect(record.change5d).toBe(4.35);
    expect(record.change20d).toBe(20);
    expect(record.changeRange).toBe(20);
    expect(Number.isFinite(record.ma20)).toBe(true);
    expect(Number.isFinite(record.rsi14)).toBe(true);
    expect(Number.isFinite(record.volatility20d)).toBe(true);
  });

  it('单只股票缺一个交易日 → 该标的 unavailable，所有多日指标均为 null', async () => {
    state.db.getDailyQuotes.mockResolvedValueOnce(quotesWithout('2026-12-17'));

    const res = await request(app)
      .post('/api/tech/batch')
      .send({ symbols: ['600519.SH'], days: 20 })
      .expect(200);

    const record = res.body.data.data['600519.SH'];
    expect(res.body.dataSource).toBe('unavailable');
    expect(record.dataSource).toBe('unavailable');
    expect(record.unavailableReason).toContain('2026-12-17');
    expect(record.change5d).toBeNull();
    expect(record.change20d).toBeNull();
    expect(record.changeRange).toBeNull();
    expect(record.ma20).toBeNull();
    expect(record.rsi14).toBeNull();
    expect(record.volatility20d).toBeNull();
  });
});
