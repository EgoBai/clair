/**
 * 台账 · 选股器 11 个基本面字段补数据源（stock_fundamentals）后的端到端契约
 *
 * 背景（2026-12-15）：
 *   此前 roe / roa / ps_ratio / eps / dividend_yield / circulating_market_cap /
 *   debt_to_equity / revenue_growth / profit_growth / float_shares / total_shares
 *   在 daily_quotes 中没有列，按这些字段筛选只会得到 unavailable。
 *   现新建 stock_fundamentals（每只股票一行），screener.ts 的 11 个字段改映射到
 *   `f.*`，选股查询 LEFT JOIN 该表。
 *
 * 本测试锁定：
 *   1. 用 roe 条件筛选 → dataSource 为 real，且 SQL 真的带上了 `f.roe > 15`；
 *      查询 SQL 真的 LEFT JOIN 了 stock_fundamentals；
 *   2. sortBy=roe 排序 → ORDER BY 真的带上 f.roe；
 *   3. 11 个字段全部能通过请求校验并作为筛选条件生效（不被 Joi 白名单 400 拦掉）；
 *   4. 该股 roe 为 NULL 时返回 null，不被误当成 0、不崩。
 *
 * 只 mock 上游（DB / queryCache），路由模块 import 真身（../api/screener）。
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from './helpers/localRequest';

const h = vi.hoisted(() => {
  /** daily_quotes 真实列集（12 个可筛选列的底层列） */
  const DQ_COLUMNS = [
    'id', 'stock_id', 'trade_date',
    'open_price', 'high_price', 'low_price', 'close_price',
    'change_percent', 'volume', 'turnover', 'turnover_rate', 'amplitude',
    'pe_ratio', 'pb_ratio', 'market_cap',
  ];
  /** stock_fundamentals 新表列集（11 个补上的基本面字段 + stock_id） */
  const FUND_COLUMNS = [
    'stock_id','report_date','balance_date','evidence','evidence_id','source','updated_at','roe', 'roa', 'ps_ratio', 'eps', 'dividend_yield',
    'circulating_market_cap', 'debt_to_equity', 'revenue_growth', 'profit_growth',
    'float_shares', 'total_shares',
  ];
  type WhereCall = { col: string; rest: unknown[] };
  type OrderCall = { kind: 'orderBy' | 'orderByRaw'; col: string; dir?: string; raw?: string };
  const state = {
    rows: [] as Record<string, unknown>[],
    whereCalls: [] as WhereCall[],
    orderCalls: [] as OrderCall[],
    joinSql: [] as string[],
    forcedEmpty: false,
  };
  return { DQ_COLUMNS, FUND_COLUMNS, state };
});

vi.mock('../db/dbFactory', () => {
  const makeOrGroup = () => {
    const g: Record<string, (...args: unknown[]) => unknown> = {};
    for (const m of ['where', 'orWhere']) {
      g[m] = () => g;
      g[`${m}In`] = () => g;
      g[`${m}NotIn`] = () => g;
    }
    return g;
  };

  const makeQuery = (rows: Record<string, unknown>[]) => {
    const q: Record<string, any> = {
      joinRaw: (sql: string) => {
        h.state.joinSql.push(String(sql));
        return q;
      },
      leftJoin: (table: string) => {
        h.state.joinSql.push(`LEFT JOIN ${table}`);
        return q;
      },
      where: (col: unknown, ...rest: unknown[]) => {
        if (typeof col === 'function') (col as (this: unknown) => void).call(makeOrGroup());
        else h.state.whereCalls.push({ col: String(col), rest });
        return q;
      },
      whereRaw: (sql: string) => {
        if (String(sql).replace(/\s/g, '') === '1=0') h.state.forcedEmpty = true;
        return q;
      },
      whereBetween: (col: unknown, range: unknown) => {
        h.state.whereCalls.push({ col: `BETWEEN:${String(col)}`, rest: [range] });
        return q;
      },
      whereIn: (col: unknown, vals: unknown) => {
        h.state.whereCalls.push({ col: `IN:${String(col)}`, rest: [vals] });
        return q;
      },
      whereNotIn: (col: unknown, vals: unknown) => {
        h.state.whereCalls.push({ col: `NOT_IN:${String(col)}`, rest: [vals] });
        return q;
      },
      clone: () => makeQuery(rows),
      clearSelect: () => q,
      clearOrder: () => q,
      count: () => q,
      first: async () => ({ total: String(rows.length) }),
      orderBy: (col: unknown, dir?: unknown) => {
        h.state.orderCalls.push({ kind: 'orderBy', col: String(col), dir: dir === undefined ? undefined : String(dir) });
        return q;
      },
      orderByRaw: (raw: string, bindings?: unknown[]) => {
        const col = Array.isArray(bindings) && bindings.length > 0 ? String(bindings[0]) : '';
        h.state.orderCalls.push({ kind: 'orderByRaw', col, raw: String(raw) });
        return q;
      },
      select: () => q,
      limit: () => q,
      offset: () => q,
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve(rows).then(resolve, reject),
    };
    return q;
  };

  const connection = Object.assign(
    (table: string) => ({
      columnInfo: async () => {
        const cols = table === 'stock_fundamentals' ? h.FUND_COLUMNS : h.DQ_COLUMNS;
        return Object.fromEntries(cols.map(c => [c, {}]));
      },
    }),
    { from: (_t: string) => makeQuery(h.state.rows) },
  );

  return { db: { connection }, isMemoryMode: () => false };
});

vi.mock('../utils/queryCache', () => ({
  queryCache: {
    query: async (_key: string, fn: () => unknown) => await fn(),
  },
}));

import screenerRouter from '../api/screener';

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api', screenerRouter);
  return app;
}

const FUND_FIELDS = [
  'roe', 'roa', 'ps_ratio', 'eps', 'dividend_yield', 'circulating_market_cap',
  'debt_to_equity', 'revenue_growth', 'profit_growth', 'float_shares', 'total_shares',
];

beforeEach(() => {
  h.state.rows = [];
  h.state.whereCalls = [];
  h.state.orderCalls = [];
  h.state.joinSql = [];
  h.state.forcedEmpty = false;
});

describe('POST /api/screener/filter —— 基本面字段补上 stock_fundamentals 后真实生效', () => {
  it('roe > 15：dataSource=real，SQL 真的带上 f.roe 条件，且 LEFT JOIN 了 stock_fundamentals', async () => {
    const res = await request(makeApp()).post('/api/screener/filter').send({
      conditions: [{ field: 'roe', operator: 'gt', value: 15 }],
      page: 1,
      pageSize: 10,
    });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.dataSource).toBe('real');
    expect(res.body.data.unsupportedFields ?? []).toEqual([]);
    // 条件真的被翻译成 SQL，而不是被当成缺列 1=0 或静默跳过
    expect(h.state.forcedEmpty).toBe(false);
    expect(
      h.state.whereCalls.some(c => c.col === 'f.roe' && c.rest[0] === '>' && c.rest[1] === 15),
    ).toBe(true);
    // 查询真的关联了基本面表（否则 f.roe 在 live PG 会直接报错）
    expect(h.state.joinSql.join('\n')).toMatch(/JOIN\s+stock_fundamentals/i);
  });

  it('sortBy=roe 排序生效：ORDER BY 真的带上 f.roe', async () => {
    const res = await request(makeApp()).post('/api/screener/filter').send({
      conditions: [{ field: 'pe_ratio', operator: 'gt', value: 0 }],
      sortBy: 'roe',
      sortOrder: 'desc',
      page: 1,
      pageSize: 10,
    });

    expect(res.status).toBe(200);
    expect(res.body.data.dataSource).toBe('real');
    // 实现用 orderByRaw('?? DESC NULLS LAST', ['f.roe'])（标识符走 knex 绑定，mock 把首绑定记在 col）；
    // 也接受直接 orderBy('f.roe')。
    const sortedByRoe = h.state.orderCalls.some(
      o => (o.kind === 'orderBy' && o.col === 'f.roe') ||
           (o.kind === 'orderByRaw' && (o.col === 'f.roe' || /f\.roe/.test(o.raw ?? ''))),
    );
    expect(sortedByRoe).toBe(true);
  });

  it('11 个基本面字段全部通过校验并作为真实条件生效（不被白名单 400 拦掉）', async () => {
    for (const field of FUND_FIELDS) {
      h.state.whereCalls = [];
      h.state.forcedEmpty = false;
      const res = await request(makeApp()).post('/api/screener/filter').send({
        conditions: [{ field, operator: 'gt', value: 1 }],
        page: 1,
        pageSize: 10,
      });
      expect(res.status, `field=${field} 应被接受`).toBe(200);
      expect(res.body.data.dataSource, `field=${field} 应为 real`).toBe('real');
      expect(res.body.data.unsupportedFields ?? [], `field=${field} 不应列入 unsupported`).toEqual([]);
      expect(h.state.forcedEmpty, `field=${field} 不应被 1=0`).toBe(false);
      expect(
        h.state.whereCalls.some(c => c.col === `f.${field}` && c.rest[0] === '>' && c.rest[1] === 1),
        `field=${field} 条件应带 f.${field}`,
      ).toBe(true);
    }
  });

  it('该股 roe 为 NULL 时返回 null（不被当成 0），整行不崩', async () => {
    h.state.rows = [{
      id: 1, symbol: '000001.SZ', name: '平安银行', market: 'SZ', industry: '银行',
      price: '11.96', change_percent: '-1.16', volume: '1946069', turnover: '2329700000',
      turnover_rate: '1.00', amplitude: '1.82', pe_ratio: '5.34', pb_ratio: '0.49',
      ps_ratio: null, market_cap: '23209500', circulating_market_cap: '23209200',
      dividend_yield: null, roe: null, roa: null, eps: null,
      debt_to_equity: '90.65', revenue_growth: null, profit_growth: null,
      float_shares: null, total_shares: null,
    }];
    const res = await request(makeApp()).post('/api/screener/filter').send({
      conditions: [{ field: 'roe', operator: 'gte', value: 0 }],
      sortBy: 'roe',
      sortOrder: 'desc',
      page: 1,
      pageSize: 10,
    });

    expect(res.status).toBe(200);
    expect(res.body.data.stocks.length).toBe(1);
    const row = res.body.data.stocks[0];
    expect(row.marketCap).toBe(232095000000);
    expect(row.circulatingMarketCap).toBe(23209200);
    expect(row.roe).toBeNull();
    expect(row.roe).not.toBe(0);
    expect(row.eps).toBeNull();
    expect(row.debtToEquity).toBeCloseTo(90.65, 2);
  });
});

describe('加回的 high_dividend / small_cap_growth 模板在数据源到位后真实可跑', () => {
  it('high_dividend 模板 → real，条件真的落到 f.dividend_yield', async () => {
    const res = await request(makeApp()).post('/api/screener/templates/high_dividend/run').send({ page: 1, pageSize: 10 });
    expect(res.status).toBe(200);
    expect(res.body.data.dataSource).toBe('real');
    expect(res.body.data.unsupportedFields ?? []).toEqual([]);
    expect(h.state.whereCalls.some(c => c.col === 'dq.market_cap' && c.rest[1] === 1000000)).toBe(true);
    expect(h.state.whereCalls.some(c => c.col === 'f.dividend_yield' && c.rest[0] === '>=' && c.rest[1] === 3)).toBe(true);
    expect(h.state.joinSql.join('\n')).toMatch(/JOIN\s+stock_fundamentals/i);
  });

  it('small_cap_growth 模板 → real，条件真的落到 f.circulating_market_cap', async () => {
    const res = await request(makeApp()).post('/api/screener/templates/small_cap_growth/run').send({ page: 1, pageSize: 10 });
    expect(res.status).toBe(200);
    expect(res.body.data.dataSource).toBe('real');
    expect(res.body.data.unsupportedFields ?? []).toEqual([]);
    expect(
      h.state.whereCalls.some(c => c.col === 'f.circulating_market_cap' && c.rest[0] === '>' && c.rest[1] === 2000000000),
    ).toBe(true);
  });
});
