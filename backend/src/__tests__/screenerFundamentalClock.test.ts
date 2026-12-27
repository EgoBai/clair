import { describe, expect, it, beforeEach, vi } from 'vitest';
import express from 'express';
import request from './helpers/localRequest';

const h = vi.hoisted(() => ({
  snapshotDay: '2026-12-16',
  quoteDay: '2026-12-18',
  matched: '2',
  universe: '2',
  roeCount: '1',
  forcedEmpty: false,
  whereCalls: [] as Array<{ col: string; rest: unknown[] }>,
  orderCalls: [] as string[],
}));

const DQ_COLUMNS = [
  'id', 'stock_id', 'trade_date', 'open_price', 'high_price', 'low_price', 'close_price',
  'change_percent', 'volume', 'turnover', 'turnover_rate', 'amplitude', 'pe_ratio', 'pb_ratio', 'market_cap',
];
const FUND_COLUMNS = [
  'stock_id', 'report_date', 'balance_date', 'evidence', 'evidence_id', 'source', 'updated_at',
  'roe', 'roa', 'ps_ratio', 'eps', 'dividend_yield', 'circulating_market_cap', 'debt_to_equity',
  'revenue_growth', 'profit_growth', 'float_shares', 'total_shares',
];

vi.mock('../db/dbFactory', () => {
  const makeGroup = () => {
    const group: Record<string, (...args: unknown[]) => unknown> = {};
    for (const name of ['where', 'orWhere']) {
      group[name] = () => group;
      group[`${name}In`] = () => group;
      group[`${name}NotIn`] = () => group;
    }
    return group;
  };

  const makeQuery = () => {
    const query: Record<string, any> = {
      joinRaw: () => query,
      where: (column: unknown, ...rest: unknown[]) => {
        if (typeof column === 'function') (column as (this: unknown) => void).call(makeGroup());
        else h.whereCalls.push({ col: String(column), rest });
        return query;
      },
      whereRaw: (sql: string) => {
        if (String(sql).replace(/\s/g, '') === '1=0') h.forcedEmpty = true;
        return query;
      },
      whereBetween: () => query,
      whereIn: () => query,
      whereNotIn: () => query,
      clone: () => makeQuery(),
      clearSelect: () => query,
      clearOrder: () => query,
      count: () => query,
      first: async () => ({ total: '1', universe: h.universe, roe: h.roeCount, batch: 'test' }),
      orderBy: (column: unknown) => {
        h.orderCalls.push(String(column));
        return query;
      },
      orderByRaw: (sql: unknown, bindings?: unknown[]) => {
        h.orderCalls.push(String(bindings?.[0] ?? sql));
        return query;
      },
      select: () => query,
      limit: () => query,
      offset: () => query,
      then: (resolve: (value: unknown) => unknown, reject?: (error: unknown) => unknown) =>
        Promise.resolve([]).then(resolve, reject),
    };
    return query;
  };

  const connection = Object.assign(
    (table: string) => ({
      columnInfo: async () => Object.fromEntries((table === 'stock_fundamentals' ? FUND_COLUMNS : DQ_COLUMNS).map((column) => [column, {}])),
    }),
    {
      from: () => makeQuery(),
      schema: { hasTable: async () => false },
      raw: async () => ({
        rows: [{
          quote_day: h.quoteDay,
          snapshot_day: h.snapshotDay,
          universe: h.universe,
          matched: h.matched,
        }],
      }),
    },
  );

  return { db: { connection }, isMemoryMode: () => false };
});

import screenerRouter from '../api/screener';
import advancedScreenerRouter from '../api/advanced-screener';

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api', screenerRouter);
  app.use('/api', advancedScreenerRouter);
  return app;
}

beforeEach(() => {
  h.snapshotDay = '2026-12-16';
  h.quoteDay = '2026-12-18';
  h.matched = '2';
  h.universe = '2';
  h.roeCount = '1';
  h.forcedEmpty = false;
  h.whereCalls = [];
  h.orderCalls = [];
});

describe('选股器基本面双时钟门控', () => {
  it('普通选股在基本面落后行情时返回 unavailable，并说明两张表日期', async () => {
    const response = await request(makeApp()).post('/api/screener/filter').send({
      conditions: [{ field: 'roe', operator: 'gt', value: 10 }],
    });

    expect(response.status).toBe(200);
    expect(response.body.dataSource).toBe('unavailable');
    expect(response.body.data.dataSource).toBe('unavailable');
    expect(response.body.data.unsupportedFields).toContain('roe');
    expect(response.body.data.fundamentalFreshness).toMatchObject({
      quotesLatestDate: '2026-12-18',
      fundamentalsAsOf: '2026-12-16',
      fundamentalsStatus: 'unavailable',
    });
    expect(response.body.unavailableReason).toContain('2026-12-18');
    expect(response.body.unavailableReason).toContain('2026-12-16');
    expect(h.forcedEmpty).toBe(true);
  });

  it('高级选股在基本面落后行情时返回 unavailable，并说明两张表日期', async () => {
    const response = await request(makeApp()).post('/api/screener/advanced-filter').send({
      groups: [{ logic: 'and', conditions: [{ field: 'roe', operator: 'gt', value: 10 }] }],
    });

    expect(response.status).toBe(200);
    expect(response.body.dataSource).toBe('unavailable');
    expect(response.body.data.dataSource).toBe('unavailable');
    expect(response.body.data.unsupportedFields).toContain('roe');
    expect(response.body.data.fundamentalFreshness).toMatchObject({
      quotesLatestDate: '2026-12-18',
      fundamentalsAsOf: '2026-12-16',
    });
    expect(response.body.unavailableReason).toContain('2026-12-18');
    expect(response.body.unavailableReason).toContain('2026-12-16');
  });

  it.each([['1', 'partial'], ['2', 'real']])('同日证据 2/2，ROE 有效值 %s/2，应返回 %s 并执行筛选', async (count, source) => {
    h.snapshotDay = '2026-12-18';
    h.roeCount = count;

    const response = await request(makeApp()).post('/api/screener/filter').send({
      conditions: [{ field: 'roe', operator: 'gt', value: 10 }],
    });

    expect(response.status).toBe(200);
    expect(response.body.dataSource).toBe(source);
    expect(response.body.data.dataSource).toBe(source);
    expect(response.body.data.coverage).toMatchObject({ universe: 2, valid: { roe: Number(count) } });
    expect(response.body.data.fundamentalFreshness.fundamentalsStatus).toBe('aligned');
    expect(response.body.data.unsupportedFields).toEqual([]);
    expect(h.forcedEmpty).toBe(false);
    expect(h.whereCalls.some((call) => call.col === 'f.roe')).toBe(true);
  });

  it('基本面错期时不使用基本面排序字段，即使筛选条件为空', async () => {
    const response = await request(makeApp()).post('/api/screener/filter').send({
      conditions: [],
      sortBy: 'roe',
    });

    expect(response.status).toBe(200);
    expect(response.body.dataSource).toBe('unavailable');
    expect(response.body.data.unsupportedFields).toContain('roe');
    expect(response.body.unavailableReason).toContain('2026-12-16');
    expect(response.body.unavailableReason).toContain('2026-12-18');
    expect(h.orderCalls).not.toContain('f.roe');
  });

  it('高级筛选在基本面错期时跳过基本面排序并标记 partial', async () => {
    const response = await request(makeApp()).post('/api/screener/advanced-filter').send({
      groups: [{ logic: 'and', conditions: [{ field: 'price', operator: 'gt', value: 0 }] }],
      sortBy: 'roe',
    });

    expect(response.status).toBe(200);
    expect(response.body.dataSource).toBe('partial');
    expect(response.body.data.unsupportedFields).toContain('roe');
    expect(response.body.unavailableReason).toContain('2026-12-16');
    expect(response.body.unavailableReason).toContain('2026-12-18');
    expect(h.orderCalls).not.toContain('f.roe');
  });
});
