/**
 * N0-3：tech/batch 缺口门控 E3
 *
 * 这组测试锁定两条用户可见契约：
 * 1. 全局交易日缺口时，接口返回 unavailable 且不输出任何多日指标。
 * 2. 全局窗口完整但单只股票缺日时，该股票单独 unavailable，不能用压缩后的
 *    close 序列跨过缺口计算 change/MA/RSI/volatility。
 */
import { describe, expect, it, afterEach, beforeEach, vi } from 'vitest';
import express from 'express';
import request from './helpers/localRequest';
import { queryCache } from '../utils/queryCache';
import * as freshnessApi from '../services/dataFreshness';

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
    connection: { raw: vi.fn(async (_sql: string, _bindings?: string[]): Promise<{ rows: Record<string, unknown>[] }> =>
      ({ rows: [{ name: 'clair', address: null }] })) },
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

  it('当前窗口也不允许沪市请求借用同号深市裸码', async () => {
    const stock = { id: 1, symbol: '000001', market: 'SZ' };
    state.db.getStockBySymbol.mockResolvedValueOnce(stock);
    const res = await request(app).post('/api/tech/batch')
      .send({ symbols: ['sh.000001'], days: 20 }).expect(200);
    expect(res.body.dataSource).toBe('unavailable');
    expect(res.body.data.data['sh.000001'].unavailableReason).toContain('市场');
    expect(state.db.getDailyQuotes).not.toHaveBeenCalled();
  });

  it('重复请求同一个市场不符的代码，不把全部缺失降为部分可用', async () => {
    const stock = { id: 1, symbol: '000001', market: 'SZ' };
    state.db.getStockBySymbol.mockResolvedValueOnce(stock).mockResolvedValueOnce(stock);
    const res = await request(app).post('/api/tech/batch')
      .send({ symbols: ['000001.SH', '000001.SH'], days: 20 }).expect(200);
    expect(res.body.dataSource).toBe('unavailable');
    expect(res.body.data.data['000001.SH'].dataSource).toBe('unavailable');
    expect(state.db.getDailyQuotes).not.toHaveBeenCalled();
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

type FixtureQuote = { tradeDate: string; closePrice: number | string };
const historicalDates = [
  '11-09', '11-10', '11-11', '11-12', '11-13', '11-16', '11-17', '11-18', '11-19', '11-20',
  '11-23', '11-24', '11-25', '11-26', '11-27', '11-30', '12-01', '12-02', '12-03', '12-04',
  '12-07', '12-08', '12-09', '12-10', '12-11', '12-14', '12-15', '12-16', '12-17', '12-18',
  '12-21', '12-22', '12-23', '12-24', '12-25',
].map(day => '2026-' + day);
const historicalPrices = [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 25, 30, 35, 44, 47, 53, 54, 55, 57,
  60, 64, 54, 64, 54, 64, 59, 60, 60, 61, 64, 67, 70, 73, 76];
const cutoff = '2026-12-25';
const historicalSymbol = '000001.SZ';
const metrics = ['change5d', 'change20d', 'changeRange', 'ma20', 'maDeviation', 'rsi14', 'volatility20d'] as const;
const expected = historicalDates.slice(-31);
const actualFreshness = await vi.importActual<typeof freshnessApi>('../services/dataFreshness');

describe('POST /api/tech/batch：显式历史截止日', () => {
  let allQuotes: FixtureQuote[];
  let marketDays: string[];
  let missingForSecond: string | undefined;
  let injectedQuotes: FixtureQuote[];
  const mockCalendar = vi.mocked(freshnessApi.freshnessCalendar);
  const mockRaw = vi.mocked(freshnessApi.loadFreshnessRaw);
  const mockEvaluate = vi.mocked(freshnessApi.evaluateDataFreshness);
  const originalCalendar = mockCalendar.getMockImplementation();
  const originalRaw = mockRaw.getMockImplementation();
  const originalEvaluate = mockEvaluate.getMockImplementation();

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-29T11:05:00Z'));
    for (const mock of [mockCalendar, mockRaw, mockEvaluate]) mock.mockClear();
    mockCalendar.mockImplementation(actualFreshness.freshnessCalendar);
    mockRaw.mockImplementation(actualFreshness.loadFreshnessRaw);
    mockEvaluate.mockImplementation(actualFreshness.evaluateDataFreshness);
    allQuotes = historicalDates.map((tradeDate, i) => ({ tradeDate, closePrice: historicalPrices[i] }));
    allQuotes.push({ tradeDate: '2026-12-28', closePrice: 5000 }, { tradeDate: '2026-12-29', closePrice: 1 });
    marketDays = allQuotes.map(quote => quote.tradeDate);
    missingForSecond = undefined;
    injectedQuotes = [];
    state.db.getStockBySymbol.mockClear();
    state.db.connection.raw.mockReset().mockImplementation(async (sql, bindings = []) => {
      if (sql.startsWith('SELECT current_database')) return { rows: [{ name: 'clair', address: null }] };
      if (sql.includes('WITH actual AS')) {
        expect(bindings).toHaveLength(1);
        const latest = marketDays.at(-1);
        return { rows: marketDays.filter(day => day >= bindings[0]).map(day => ({ day, latest })) };
      }
      // 历史聚合必须有下界和截止日，不允许把全库最大交易日塞进历史新鲜度。
      expect(sql).toContain('FROM daily_quotes');
      expect(bindings).toHaveLength(2);
      const [start, end] = bindings;
      return { rows: marketDays.filter(day => day >= start && day <= end).map(day => ({ day })) };
    });
    state.db.getDailyQuotes.mockReset().mockImplementation(async (stockId: number, start?: Date, end?: Date, limit?: number) => {
      const first = actualFreshness.toTradeDateKey(start);
      const last = actualFreshness.toTradeDateKey(end);
      const filtered = allQuotes
        .filter(({ tradeDate }) => (!first || tradeDate >= first) && (!last || tradeDate <= last)
          && !(stockId === 1 && tradeDate === missingForSecond))
        .sort((a, b) => b.tradeDate.localeCompare(a.tradeDate));
      return [...filtered.slice(0, limit ?? filtered.length), ...injectedQuotes];
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    mockCalendar.mockImplementation(originalCalendar!);
    mockRaw.mockImplementation(originalRaw!);
    mockEvaluate.mockImplementation(originalEvaluate!);
    state.db.connection.raw.mockReset().mockResolvedValue({ rows: [{ name: 'clair', address: null }] });
  });

  function post(body: Record<string, unknown>, query = '', symbols = [historicalSymbol]) {
    return request(app).post('/api/tech/batch' + query).send({ symbols, days: 30, ...body }).expect(200);
  }

  it('裸码只供同市场使用，深市有价时同号沪市仍缺失', async () => {
    const stock = { id: 2, symbol: '000001', market: 'SZ' };
    state.db.getStockBySymbol.mockResolvedValueOnce(stock).mockResolvedValueOnce(stock);
    const res = await post({ asOf: cutoff }, '', ['000001.SZ', '000001.SH']);
    expect(res.body.dataSource).toBe('partial');
    expect(res.body.data.data['000001.SZ']).toMatchObject({ dataSource: 'real', changeRange: 442.86 });
    expect(res.body.data.data['000001.SH']).toMatchObject({
      dataSource: 'unavailable', unavailableReason: expect.stringContaining('市场'),
      change5d: null, change20d: null, changeRange: null, ma20: null, rsi14: null,
    });
    expect(state.db.getDailyQuotes).toHaveBeenCalledTimes(1);
    expect(state.db.getDailyQuotes.mock.calls[0][0]).toBe(2);
  });

  it.each([
    ['000001', '000001', 'sz'],
    ['sz.000001', '000001.SZ', 'SZ'],
    ['000001.SH', '000001', 'SH'],
    ['920001.BJ', '920001', 'BJ'],
  ])('同一标的保留请求键 %s，兼容库中 %s 和市场 %s', async (requested, symbol, market) => {
    const stock = { id: 2, symbol, market };
    state.db.getStockBySymbol.mockResolvedValueOnce(stock);
    const res = await post({ endDate: cutoff }, '', [requested]);
    expect(res.body.dataSource).toBe('real');
    expect(res.body.data.data[requested]).toMatchObject({ symbol: requested, changeRange: 442.86 });
  });

  it.each([
    ['000001', undefined], ['000001', ''], ['000001', 'XX'],
    ['000001.SH', 'SZ'], ['000001.SZ', 'SH'], ['000002.SZ', 'SZ'],
  ])('市场无法确认或标的不符时拒绝 %s / %s，不读取行情', async (symbol, market) => {
    const stock = { id: 2, symbol, market };
    state.db.getStockBySymbol.mockResolvedValueOnce(stock);
    const res = await post({ asOf: cutoff });
    expect(res.body.dataSource).toBe('unavailable');
    expect(res.body.data.data[historicalSymbol]).toMatchObject({
      dataSource: 'unavailable', changeRange: null, unavailableReason: expect.stringContaining('市场'),
    });
    expect(state.db.getDailyQuotes).not.toHaveBeenCalled();
  });

  it.each([
    ['请求体 asOf', { asOf: cutoff }, ''],
    ['请求体 endDate', { endDate: cutoff }, ''],
    ['查询串 asOf', {}, '?asOf=2026-12-25'],
    ['查询串 endDate', {}, '?endDate=2026-12-25'],
    ['两入口两别名同日重复', { asOf: cutoff, endDate: cutoff }, '?asOf=2026-12-25&asOf=2026-12-25&endDate=2026-12-25'],
  ] as const)('12/29 的 %s 固定查询 12/25，未来收盘不会加入', async (_name, body, query) => {
    const res = await post(body, query);
    const data = res.body.data;
    expect(data.asOf).toBe(cutoff);
    expect(data.expectedDays).toEqual(expected);
    expect(data.freshness).toMatchObject({
      expectedTradeDate: cutoff, latestTradeDate: cutoff, verdict: 'PASS', lagTradingDays: 0,
      missingTradingDays: [], unexpectedTradingDays: [], evaluatedAt: '2026-12-29T11:05:00.000Z',
    });
    expect(res.body.dataSource).toBe('real');
    expect(data.data[historicalSymbol]).toMatchObject({ change5d: 24.59, change20d: 72.73, changeRange: 442.86 });
    const [stockId, start, end] = state.db.getDailyQuotes.mock.calls[0];
    expect(stockId).toBe(2);
    expect(actualFreshness.toTradeDateKey(start)).toBe(expected[0]);
    expect(actualFreshness.toTradeDateKey(end)).toBe(cutoff);
    expect(state.db.connection.raw.mock.calls[1][1]).toEqual([expected[0], cutoff]);
    expect(mockRaw).not.toHaveBeenCalled();
  });

  it.each([
    ['别名冲突', { asOf: cutoff, endDate: '2026-12-24' }, '', /冲突/],
    ['同一查询参数重复且不同日', {}, '?asOf=2026-12-25&asOf=2026-12-24', /冲突/],
    ['跨入口冲突', { endDate: cutoff }, '?asOf=2026-12-24', /冲突/],
    ['日期数组', { asOf: [cutoff, cutoff] }, '', /日期.*格式/],
    ['null', { asOf: null }, '', /日期.*格式/],
    ['日期时间戳', { asOf: '2026-12-25T11:00:00Z' }, '', /日期.*格式/],
    ['不存在的日期', {}, '?asOf=2026-02-30', /日期.*格式/],
    ['空字符串', {}, '?endDate=', /日期.*格式/],
    ['日期尾部空白', {}, '?asOf=2026-12-25%20', /日期.*格式/],
    ['周末', { asOf: '2026-12-26' }, '', /非交易日/],
    ['交易所假期', { asOf: '2026-10-06' }, '', /非交易日/],
    ['未来交易日', { asOf: '2026-12-30' }, '', /未来/],
    ['暂定历', { asOf: '2027-01-05' }, '', /正式交易日历/],
    ['未覆盖历', { asOf: '2024-12-31' }, '', /正式交易日历/],
    ['窗口回溯缺正式日历', { asOf: '2025-01-06' }, '', /正式交易日历/],
    ['客户端窗口与确认窗口冲突', { asOf: cutoff, expectedDays: [] }, '', /窗口.*冲突/],
  ] as const)('%s 明确不可用且不读取数据库', async (_name, body, query, reason) => {
    const res = await post(body, query);
    expect(res.body.dataSource).toBe('unavailable');
    expect(res.body.unavailableReason).toMatch(reason);
    expect(res.body.data).toMatchObject({ expectedDays: null, freshness: null, data: {} });
    expect(state.db.connection.raw).not.toHaveBeenCalled();
    expect(state.db.getDailyQuotes).not.toHaveBeenCalled();
  });

  it.each([
    ['2026-12-25T10:59:59.999Z', false], ['2026-12-25T11:00:00.000Z', true],
  ] as const)('上海收盘边界 %s 只在 19:00 起接受同日截止', async (clock, closed) => {
    vi.setSystemTime(new Date(clock));
    const res = await post({ asOf: cutoff });
    if (closed) {
      expect(res.body.data.expectedDays.at(-1)).toBe(cutoff);
      expect(res.body.data.data[historicalSymbol].change5d).toBe(24.59);
    } else {
      expect(res.body.dataSource).toBe('unavailable');
      expect(res.body.unavailableReason).toMatch(/19:00/);
      expect(state.db.connection.raw).not.toHaveBeenCalled();
    }
  });

  it('跨 2025–26、前后相隔近一年时，先过滤日期再限量，横盘和真实零保留', async () => {
    const years = [
      '2025-12-10', '2025-12-11', '2025-12-12', '2025-12-15', '2025-12-16', '2025-12-17', '2025-12-18', '2025-12-19',
      '2025-12-22', '2025-12-23', '2025-12-24', '2025-12-25', '2025-12-26', '2025-12-29', '2025-12-30', '2025-12-31',
      '2026-01-05', '2026-01-06', '2026-01-07', '2026-01-08', '2026-01-09',
    ];
    const future = [];
    for (let time = Date.UTC(2026, 4, 1); time <= Date.UTC(2026, 6, 30); time += 86_400_000) {
      future.push({ tradeDate: new Date(time).toISOString().slice(0, 10), closePrice: 900 });
    }
    allQuotes = [...years.map(tradeDate => ({ tradeDate, closePrice: 12 })), ...future, ...allQuotes];
    marketDays = allQuotes.map(q => q.tradeDate);
    const res = await post({ days: 5, asOf: '2026-01-09' });
    expect(res.body.data.expectedDays).toEqual(years);
    expect(metrics.map(field => res.body.data.data[historicalSymbol][field])).toEqual([0, 0, 0, 12, 0, 50, 0]);
    expect(res.body.dataSource).toBe('real');
    expect(state.db.getDailyQuotes.mock.calls[0].slice(1, 3).map(actualFreshness.toTradeDateKey))
      .toEqual([years[0], years.at(-1)]);
    expect(future.length).toBeGreaterThan(Number(state.db.getDailyQuotes.mock.calls[0][3]));
  });

  it('历史全局缺日，保留正确的历史窗口和缺日原因，不取任何个股', async () => {
    marketDays = marketDays.filter(day => day !== '2026-12-16');
    const res = await post({ endDate: cutoff });
    expect(res.body.dataSource).toBe('unavailable');
    expect(res.body.data.expectedDays).toEqual(expected);
    expect(res.body.data.freshness.missingTradingDays).toEqual(['2026-12-16']);
    expect(res.body.unavailableReason).toContain('2026-12-16');
    expect(res.body.data.data).toEqual({});
    expect(state.db.getDailyQuotes).not.toHaveBeenCalled();
  });

  it('历史单股缺日不污染健康股，窗口外的晚到或重复行不参与计算', async () => {
    missingForSecond = '2026-12-16';
    injectedQuotes = [
      { tradeDate: '2026-12-28', closePrice: 8 }, { tradeDate: '2026-12-28', closePrice: 999 },
    ];
    const res = await post({ asOf: cutoff }, '', [historicalSymbol, '600519.SH']);
    expect(res.body.dataSource).toBe('partial');
    expect(res.body.data.expectedDays).toEqual(expected);
    expect(res.body.data.data[historicalSymbol]).toMatchObject({ change5d: 24.59, change20d: 72.73 });
    const bad = res.body.data.data['600519.SH'];
    expect(bad.unavailableReason).toContain('2026-12-16');
    expect(metrics.map(field => bad[field])).toEqual(Array(7).fill(null));
  });

  it('历史收盘接受十进制数值串，但不将 0x10 当成行情', async () => {
    const quote = allQuotes.find(q => q.tradeDate === '2026-12-18')!;
    quote.closePrice = '61.00';
    expect((await post({ asOf: cutoff })).body.dataSource).toBe('real');
    quote.closePrice = '0x10';
    const rejected = await post({ asOf: cutoff });
    expect(rejected.body.dataSource).toBe('unavailable');
    expect(rejected.body.data.data[historicalSymbol].unavailableReason).toContain('收盘价无效');
  });

  it('同一应到日重复或收盘价为零时，历史窗口拒算', async () => {
    for (const [extra, why] of [
      [{ tradeDate: '2026-12-18', closePrice: 61 }, '重复'],
      [{ tradeDate: '2026-12-18', closePrice: 0 }, '收盘价无效'],
    ] as const) {
      injectedQuotes = [extra];
      const res = await post({ asOf: cutoff });
      expect(res.body.dataSource).toBe('unavailable');
      const row = res.body.data.data[historicalSymbol];
      expect(row.unavailableReason).toContain(why);
      expect(metrics.map(field => row[field])).toEqual(Array(7).fill(null));
    }
  });

  it('最新窗口有缺口时，显式历史窗口仍用自身完整性判断', async () => {
    marketDays = marketDays.filter(day => day !== '2026-12-29');
    const current = await post({});
    expect(current.body.dataSource).toBe('unavailable');
    expect(current.body.data.freshness.missingTradingDays).toEqual(['2026-12-29']);
    const history = await post({ asOf: cutoff });
    expect(history.body.dataSource).toBe('real');
    expect(history.body.data.freshness.latestTradeDate).toBe(cutoff);
    expect(history.body.data.data[historicalSymbol].change20d).toBe(72.73);
  });

  it('历史窗口含该窗口内的休市数据时，整体不可用且不取个股', async () => {
    marketDays = [...marketDays, '2026-12-20'].sort();
    const res = await post({ endDate: cutoff });
    expect(res.body.dataSource).toBe('unavailable');
    expect(res.body.unavailableReason).toContain('2026-12-20');
    expect(res.body.data.freshness.unexpectedTradingDays).toEqual(['2026-12-20']);
    expect(state.db.getDailyQuotes).not.toHaveBeenCalled();
  });

  it('历史窗口完全无行时，提示该窗口缺失，不称全库无数据', async () => {
    marketDays = ['2026-12-28', '2026-12-29'];
    const res = await post({ endDate: cutoff });
    expect(res.body.dataSource).toBe('unavailable');
    expect(res.body.data.expectedDays).toEqual(expected);
    expect(res.body.data.freshness).toMatchObject({ latestTradeDate: null, missingTradingDays: expected });
    expect(res.body.unavailableReason).toContain('历史窗口');
    expect(res.body.unavailableReason).toContain('2026-12-25');
    expect(res.body.unavailableReason).not.toContain('空表');
    expect(state.db.getDailyQuotes).not.toHaveBeenCalled();
  });

  it('无法读取历史日期时保留所请求窗口，不回落到实时门控', async () => {
    state.db.connection.raw.mockResolvedValueOnce({ rows: [{ name: 'clair', address: null }] })
      .mockRejectedValueOnce(new Error('synthetic failure'));
    const res = await post({ asOf: cutoff });
    expect(res.body.dataSource).toBe('unavailable');
    expect(res.body.unavailableReason).toContain('历史窗口查询失败');
    expect(res.body.data.asOf).toBe(cutoff);
    expect(res.body.data.expectedDays).toEqual(expected);
    expect(res.body.data.freshness).toBeNull();
    expect(mockRaw).not.toHaveBeenCalled();
    expect(state.db.getDailyQuotes).not.toHaveBeenCalled();
  });

  it('无日期仍读实时门控及最新窗口，不能默认变为历史查询', async () => {
    const res = await post({});
    expect(res.body.data.asOf).toBeUndefined();
    expect(res.body.data.expectedDays.at(-1)).toBe('2026-12-29');
    expect(res.body.data.data[historicalSymbol]).toMatchObject({ change5d: -98.51, change20d: -98.11 });
    expect(mockRaw).toHaveBeenCalledOnce();
    expect(state.db.getDailyQuotes.mock.calls[0].slice(1, 3)).toEqual([undefined, undefined]);
  });
});
