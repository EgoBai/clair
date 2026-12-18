/**
 * 台账 · 选股器「缺列静默失败」诚实红线
 *
 * 缺陷（2026-12-13 实测确认）：
 *   screener.ts 的 applyConditionToQuery() 对「真实库没有该列」的条件
 *   直接 `whereRaw('1 = 0')`（AND 语义下整个结果恒空），但 /screener/filter
 *   仍然返回 `success: true` + `dataSource: 'real'` + 0 条结果。
 *   用户无法区分「没有符合条件的股票」与「这个字段在库里根本不存在」——
 *   静默失败被伪装成正常空结果（诚实红线违反）。
 *
 *   ALLOWED_FIELDS 里的 roe / roa / ps_ratio / eps / dividend_yield 等列
 *   在 live daily_quotes 中一列都没有，故该缺陷对真实请求可稳定复现。
 *
 * 本测试锁定：
 *   - 只要请求里出现「库内无此列」的条件字段，dataSource 不得为 'real'；
 *   - 响应必须给出 unsupportedFields（列出具体字段名）与明确 reason；
 *   - AND 语义（整体不可满足）→ 'unavailable'；OR 语义且仍有可支持条件 → 'partial'；
 *   - 全部条件可支持 → 仍为 'real'（不误伤正常请求）。
 *
 * 只 mock 上游（DB / queryCache），路由模块 import 真身（../api/screener）。
 * 词表取自 utils/apiResponse.ts 的 HonestDataSource：real|partial|stale|demo|unavailable。
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from './helpers/localRequest';

const h = vi.hoisted(() => {
  /** 真实 daily_quotes 的列集（实测：没有 roe/roa/ps_ratio/eps/dividend_yield 等） */
  const REAL_DQ_COLUMNS = [
    'id', 'stock_id', 'trade_date',
    'open_price', 'high_price', 'low_price', 'close_price',
    'change_percent', 'volume', 'turnover', 'turnover_rate', 'amplitude',
    'pe_ratio', 'pb_ratio', 'market_cap', 'circulating_market_cap',
  ];
  /** 记录 whereRaw('1 = 0') 是否被施加，用于证明「空结果来自不可满足条件」 */
  const state = { rows: [] as Record<string, unknown>[], forcedEmpty: false };
  return { REAL_DQ_COLUMNS, state };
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
      joinRaw: () => q,
      where: (col: unknown, ...rest: unknown[]) => {
        if (typeof col === 'function') (col as (this: unknown) => void).call(makeOrGroup());
        void rest;
        return q;
      },
      whereRaw: (sql: string) => {
        if (String(sql).replace(/\s/g, '') === '1=0') h.state.forcedEmpty = true;
        return q;
      },
      whereBetween: () => q,
      whereIn: () => q,
      whereNotIn: () => q,
      clone: () => makeQuery(rows),
      clearSelect: () => q,
      clearOrder: () => q,
      count: () => q,
      first: async () => ({ total: String(rows.length) }),
      orderBy: () => q,
      select: () => q,
      limit: () => q,
      offset: () => q,
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        Promise.resolve(rows).then(resolve, reject),
    };
    return q;
  };

  const connection = Object.assign(
    (_table: string) => ({
      columnInfo: async () => Object.fromEntries(h.REAL_DQ_COLUMNS.map(c => [c, {}])),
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

const HONEST_WORDS = ['real', 'partial', 'stale', 'demo', 'unavailable'];

beforeEach(() => {
  h.state.rows = [];
  h.state.forcedEmpty = false;
});

describe('POST /api/screener/filter —— 库内缺列时必须诚实标注', () => {
  let app: express.Express;
  beforeEach(() => { app = makeApp(); });

  it('含不存在列（roe）→ 不得出现「0 结果 + dataSource real」', async () => {
    const res = await request(app).post('/api/screener/filter').send({
      conditions: [{ field: 'roe', operator: 'gt', value: 15 }],
      page: 1,
      pageSize: 10,
    });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.stocks).toEqual([]);
    // 核心断言：空结果不得被 'real' 背书
    expect(res.body.data.dataSource).not.toBe('real');
    expect(res.body.dataSource).not.toBe('real');
    expect(HONEST_WORDS).toContain(res.body.data.dataSource);
    expect(res.body.data.dataSource).toBe('unavailable');
  });

  it('必须列出具体不支持字段（unsupportedFields）并给出明确 reason', async () => {
    const res = await request(app).post('/api/screener/filter').send({
      conditions: [
        { field: 'roe', operator: 'gt', value: 15 },
        { field: 'ps_ratio', operator: 'lt', value: 3 },
        { field: 'pe_ratio', operator: 'gt', value: 0 },
      ],
      page: 1,
      pageSize: 10,
    });

    expect(res.status).toBe(200);
    const unsupported = res.body.data.unsupportedFields;
    expect(Array.isArray(unsupported)).toBe(true);
    expect(unsupported).toContain('roe');
    expect(unsupported).toContain('ps_ratio');
    // 可支持的字段不得被误列
    expect(unsupported).not.toContain('pe_ratio');
    // reason 必须明确指向「字段在库中不存在」，而不是笼统的「无结果」
    const reason = String(res.body.data.unavailableReason ?? res.body.data.reason ?? '');
    expect(reason).toContain('roe');
    expect(reason).toContain('不存在');
  });

  it('OR 语义下仍有可支持条件 → partial（不得 real），且仍列出不支持字段', async () => {
    const res = await request(app).post('/api/screener/filter').send({
      logic: 'or',
      conditions: [
        { field: 'roe', operator: 'gt', value: 15 },
        { field: 'pe_ratio', operator: 'gt', value: 0 },
      ],
      page: 1,
      pageSize: 10,
    });

    expect(res.status).toBe(200);
    expect(res.body.data.dataSource).toBe('partial');
    expect(res.body.data.unsupportedFields).toContain('roe');
    const reason = String(res.body.data.unavailableReason ?? res.body.data.reason ?? '');
    expect(reason.length).toBeGreaterThan(0);
  });

  it('全部条件可支持 → 仍为 real，且不出现 unsupportedFields（不误伤）', async () => {
    h.state.rows = [];
    const res = await request(app).post('/api/screener/filter').send({
      conditions: [{ field: 'pe_ratio', operator: 'gt', value: 0 }],
      page: 1,
      pageSize: 10,
    });

    expect(res.status).toBe(200);
    expect(res.body.data.dataSource).toBe('real');
    expect(res.body.data.unsupportedFields ?? []).toEqual([]);
    // 真正的「无符合条件股票」不得被本次修复误标
    expect(res.body.data.stocks).toEqual([]);
  });
});

describe('POST /api/screener/templates/:id/run —— 模板同样必须诚实', () => {
  it('模板含库内无列字段（high_dividend 用 dividend_yield）→ 无基本面表时仍标 unavailable 并列字段', async () => {
    // 场景：本测试桩的 daily_quotes 列集无基本面表（stock_fundamentals 探测为空集），
    // high_dividend/small_cap_growth 虽已按数据源补回（2026-12-16 加回模板），
    // 但在「表不存在」的库上仍必须按缺列诚实标注，不得假装 real。
    const app = makeApp();
    for (const id of ['high_dividend', 'small_cap_growth']) {
      const res = await request(app).post(`/api/screener/templates/${id}/run`).send({ page: 1, pageSize: 10 });
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.dataSource).toBe('unavailable');
      expect(res.body.data.dataSource).not.toBe('real');
    }
    const res = await request(app).post('/api/screener/templates/high_dividend/run').send({ page: 1, pageSize: 10 });
    expect(res.body.data.unsupportedFields).toContain('dividend_yield');
  });

  it('直接传缺列字段 dividend_yield → 仍按缺列诚实标注 unavailable + unsupportedFields', async () => {
    const app = makeApp();
    const res = await request(app).post('/api/screener/filter').send({
      conditions: [{ field: 'dividend_yield', operator: 'gte', value: 3 }],
      page: 1,
      pageSize: 10,
    });
    expect(res.status).toBe(200);
    expect(res.body.data.dataSource).toBe('unavailable');
    expect(res.body.data.unsupportedFields).toContain('dividend_yield');
  });

  it('模板条件全部可支持（limit_up）→ real', async () => {
    const app = makeApp();
    const res = await request(app).post('/api/screener/templates/limit_up/run').send({ page: 1, pageSize: 10 });

    expect(res.status).toBe(200);
    expect(res.body.data.dataSource).toBe('real');
    expect(res.body.data.unsupportedFields ?? []).toEqual([]);
  });
});

describe('POST /api/screener/quick —— 快捷筛选同样必须诚实', () => {
  it('quick 预设条件全部可支持 → real；不出现 unsupportedFields', async () => {
    const app = makeApp();
    const res = await request(app).post('/api/screener/quick').send({ preset: 'low_pe', page: 1, pageSize: 10 });

    expect(res.status).toBe(200);
    expect(res.body.data.dataSource).toBe('real');
    expect(res.body.data.unsupportedFields ?? []).toEqual([]);
  });
});
