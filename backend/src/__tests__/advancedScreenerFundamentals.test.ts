/**
 * 高级选股器（advanced-screener.ts）· stock_fundamentals 对齐 + 缺列诚实标注
 *
 * 背景（2026-12-16）：
 *   FIELD_MAP 里 ps_ratio / circulating_market_cap / dividend_yield / roe / roa
 *   仍映射 dq.*，但 daily_quotes 没有这 5 列 —— 这些条件被直接翻成 `1 = 0`，
 *   响应却永远 `dataSource: 'real'`（静默失败）；内置预设 value_quality（roe>10）
 *   与 high_dividend_value（dividend_yield>=3）因此恒空却自称 real。
 *   现对齐 screener.ts 的口径：5 个字段改映射 `f.*`（stock_fundamentals），
 *   查询 LEFT JOIN stock_fundamentals f ON f.stock_id = s.id；缺列时按
 *   real | partial | unavailable 三态诚实标注 + unsupportedFields。
 *
 * 本测试锁定：
 *   1. f 可用：roe > 10 → real；where 真的带 f.roe > 10；SQL LEFT JOIN 了 stock_fundamentals；
 *      sortBy=roe → ORDER BY 真的带 f.roe（NULLS LAST）；
 *   2. 预设 value_quality / high_dividend_value → real，条件落到 f.roe / f.dividend_yield；
 *   3. f 不可用：roe > 10 → unavailable + unsupportedFields 含 roe（绝不是 real）；
 *      AND 组 [roe, pe_ratio] → unavailable；OR 组 [roe, pe_ratio] → partial；
 *      全支持条件 → real（不误伤）；
 *   4. indicator-conditions 暴露的字段映射已指向 stock_fundamentals（f.*），不再有 dq.roe 假列。
 *
 * 只 mock 上游（DB / queryCache），路由模块 import 真身；每个用例 resetModules 后重新
 * import，保证模块级 schema 探测缓存被重置（同一用例内可切 f 表可用性）。
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from './helpers/localRequest';

const h = vi.hoisted(() => {
  /** daily_quotes 真实列集（不含 roe/roa/ps_ratio/dividend_yield/circulating_market_cap） */
  const DQ_COLUMNS = [
    'id', 'stock_id', 'trade_date',
    'open_price', 'high_price', 'low_price', 'close_price',
    'change_percent', 'volume', 'turnover', 'turnover_rate', 'amplitude',
    'pe_ratio', 'pb_ratio', 'market_cap',
  ];
  /** stock_fundamentals 列集（11 个基本面字段 + stock_id） */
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
    fundAvailable: true,
    selectCols: [] as string[],
  };
  return { DQ_COLUMNS, FUND_COLUMNS, state };
});

vi.mock('../db/dbFactory', () => {
  const makeGroup = () => {
    const g: Record<string, (...args: unknown[]) => unknown> = {};
    for (const m of ['where', 'orWhere']) {
      g[m] = (col: unknown, ...rest: unknown[]) => {
        if (typeof col === 'function') {
          (col as (this: unknown) => void).call(makeGroup());
        } else {
          h.state.whereCalls.push({ col: `${m}:${String(col)}`, rest });
        }
        return g;
      };
      g[`${m}In`] = (col: unknown, vals: unknown) => {
        h.state.whereCalls.push({ col: `${m}In:${String(col)}`, rest: [vals] });
        return g;
      };
      g[`${m}NotIn`] = (col: unknown, vals: unknown) => {
        h.state.whereCalls.push({ col: `${m}NotIn:${String(col)}`, rest: [vals] });
        return g;
      };
    }
    return g;
  };

  const makeQuery = (rows: Record<string, unknown>[]) => {
    const q: Record<string, any> = {
      joinRaw: (sql: string) => {
        h.state.joinSql.push(String(sql));
        return q;
      },
      where: (col: unknown, ...rest: unknown[]) => {
        if (typeof col === 'function') (col as (this: unknown) => void).call(makeGroup());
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
      select: (...cols: unknown[]) => {
        const flat = cols.length === 1 && Array.isArray(cols[0]) ? cols[0] : cols;
        h.state.selectCols = flat.map((c) => String(c));
        return q;
      },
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
        if (table === 'stock_fundamentals') {
          if (!h.state.fundAvailable) throw new Error('relation "stock_fundamentals" does not exist');
          return Object.fromEntries(h.FUND_COLUMNS.map(c => [c, {}]));
        }
        return Object.fromEntries(h.DQ_COLUMNS.map(c => [c, {}]));
      },
    }),
    {
      schema: { hasTable: async (t: string) => t !== 'technical_indicators' },
      from: (_t: string) => makeQuery(h.state.rows),
    },
  );

  return { db: { connection }, isMemoryMode: () => false };
});

vi.mock('../utils/queryCache', () => ({
  queryCache: {
    query: async (_key: string, fn: () => unknown) => await fn(),
  },
}));

/** 每次 resetModules 后重新 import 路由真身，使模块级 schema 探测缓存随用例重置 */
async function makeApp() {
  vi.resetModules();
  const mod = await import('../api/advanced-screener');
  const app = express();
  app.use(express.json());
  app.use('/api', mod.default);
  return app;
}

function resetState(patch: Partial<typeof h.state> = {}) {
  h.state.rows = [];
  h.state.whereCalls = [];
  h.state.orderCalls = [];
  h.state.joinSql = [];
  h.state.forcedEmpty = false;
  h.state.fundAvailable = true;
  h.state.selectCols = [];
  Object.assign(h.state, patch);
}

beforeEach(() => {
  resetState();
});

describe('高级筛选器 · f 表可用时 5 个基本面字段真实生效', () => {
  it('roe > 10 → real；where 收到 f.roe > 10；SQL LEFT JOIN stock_fundamentals；选列含 f.roe/f.roa', async () => {
    const res = await request(await makeApp()).post('/api/screener/advanced-filter').send({
      groups: [{ logic: 'and', conditions: [{ field: 'roe', operator: 'gt', value: 10 }] }],
      page: 1,
      pageSize: 10,
    });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    // 顶层与 data 内双写同值
    expect(res.body.dataSource).toBe('real');
    expect(res.body.data.dataSource).toBe('real');
    expect(res.body.data.unsupportedFields).toEqual([]);
    expect(res.body.unavailableReason).toBeUndefined();

    // 条件真的被翻译成 f.roe > 10，而不是缺列 1=0
    expect(h.state.forcedEmpty).toBe(false);
    expect(
      h.state.whereCalls.some(c => c.col === 'f.roe' && c.rest[0] === '>' && c.rest[1] === 10),
    ).toBe(true);
    // 查询真的 LEFT JOIN 了基本面表
    expect(h.state.joinSql.join('\n')).toMatch(/LEFT\s+JOIN\s+stock_fundamentals\s+f\s+ON\s+f\.stock_id\s*=\s*s\.id/i);
    // 选列里 f.roe / f.roa 等存在，旧 dq.roe 假列不再被选
    expect(h.state.selectCols).toContain('f.roe');
    expect(h.state.selectCols).toContain('f.roa');
    expect(h.state.selectCols).toContain('f.dividend_yield');
    expect(h.state.selectCols).toContain('f.circulating_market_cap');
    expect(h.state.selectCols).not.toContain('dq.roe');
    expect(h.state.selectCols).not.toContain('dq.circulating_market_cap');
    expect(h.state.selectCols).not.toContain('dq.dividend_yield');
  });

  it('sortBy=roe（+ secondarySort roe）→ ORDER BY 真的带 f.roe 且 NULLS LAST', async () => {
    const res = await request(await makeApp()).post('/api/screener/advanced-filter').send({
      groups: [{ logic: 'and', conditions: [{ field: 'pe_ratio', operator: 'gt', value: 0 }] }],
      sortBy: 'roe',
      sortOrder: 'desc',
      secondarySort: { field: 'roa', order: 'asc' },
      page: 1,
      pageSize: 10,
    });

    expect(res.status).toBe(200);
    expect(res.body.data.dataSource).toBe('real');

    const roeOrder = h.state.orderCalls.find(
      o => (o.kind === 'orderBy' && o.col === 'f.roe') ||
           (o.kind === 'orderByRaw' && (o.col === 'f.roe' || /f\.roe/.test(o.raw ?? ''))),
    );
    expect(roeOrder, '主排序应带 f.roe').toBeTruthy();
    if (roeOrder?.kind === 'orderByRaw') {
      expect(roeOrder.raw).toMatch(/DESC/);
      expect(roeOrder.raw).toMatch(/NULLS\s+LAST/i);
    }

    const roaOrder = h.state.orderCalls.find(
      o => (o.kind === 'orderBy' && o.col === 'f.roa') ||
           (o.kind === 'orderByRaw' && (o.col === 'f.roa' || /f\.roa/.test(o.raw ?? ''))),
    );
    expect(roaOrder, '次级排序应带 f.roa').toBeTruthy();
    if (roaOrder?.kind === 'orderByRaw') {
      expect(roaOrder.raw).toMatch(/ASC/);
      expect(roaOrder.raw).toMatch(/NULLS\s+LAST/i);
    }
  });

  it('预设 value_quality（低PE低PB+ROE>10）→ real，条件真的落到 f.roe > 10', async () => {
    const app = await makeApp();
    const presetsRes = await request(app).get('/api/screener/advanced-presets').expect(200);
    const preset = presetsRes.body.data.presets.find((p: { id: string }) => p.id === 'value_quality');
    expect(preset, '应存在 value_quality 预设').toBeTruthy();

    const res = await request(app).post('/api/screener/advanced-filter').send({
      groups: preset.groups,
      sortBy: preset.sortBy,
      sortOrder: preset.sortOrder,
      secondarySort: preset.secondarySort,
      page: 1,
      pageSize: 10,
    });

    expect(res.status).toBe(200);
    expect(res.body.dataSource).toBe('real');
    expect(res.body.data.dataSource).toBe('real');
    expect(res.body.data.unsupportedFields).toEqual([]);
    expect(h.state.forcedEmpty).toBe(false);
    expect(
      h.state.whereCalls.some(c => c.col === 'f.roe' && c.rest[0] === '>' && c.rest[1] === 10),
    ).toBe(true);
  });

  it('预设 high_dividend_value（股息率>=3 + PE/MarketCap）→ real，条件真的落到 f.dividend_yield >= 3', async () => {
    const app = await makeApp();
    const presetsRes = await request(app).get('/api/screener/advanced-presets').expect(200);
    const preset = presetsRes.body.data.presets.find((p: { id: string }) => p.id === 'high_dividend_value');
    expect(preset, '应存在 high_dividend_value 预设').toBeTruthy();

    const res = await request(app).post('/api/screener/advanced-filter').send({
      groups: preset.groups,
      sortBy: preset.sortBy,
      sortOrder: preset.sortOrder,
      page: 1,
      pageSize: 10,
    });

    expect(res.status).toBe(200);
    expect(res.body.dataSource).toBe('real');
    expect(res.body.data.unsupportedFields).toEqual([]);
    expect(
      h.state.whereCalls.some(c => c.col === 'f.dividend_yield' && c.rest[0] === '>=' && c.rest[1] === 3),
    ).toBe(true);
    // 排序字段也应是 f.dividend_yield（不是不存在的 dq.dividend_yield）
    const divOrder = h.state.orderCalls.find(
      o => (o.kind === 'orderBy' && o.col === 'f.dividend_yield') ||
           (o.kind === 'orderByRaw' && o.col === 'f.dividend_yield'),
    );
    expect(divOrder, 'sortBy=dividend_yield 应带 f.dividend_yield').toBeTruthy();
  });
});

describe('高级筛选器 · f 表不可用时的缺列诚实标注（real | partial | unavailable）', () => {
  it('roe > 10 → unavailable（顶层与 data 同值）+ unsupportedFields 含 roe + 1=0；绝不是 real', async () => {
    resetState({ fundAvailable: false });
    const res = await request(await makeApp()).post('/api/screener/advanced-filter').send({
      groups: [{ logic: 'and', conditions: [{ field: 'roe', operator: 'gt', value: 10 }] }],
      page: 1,
      pageSize: 10,
    });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.dataSource).toBe('unavailable');
    expect(res.body.data.dataSource).toBe('unavailable');
    expect(res.body.data.dataSource).not.toBe('real');
    expect(res.body.data.unsupportedFields).toContain('roe');
    expect(res.body.unavailableReason).toMatch(/roe/);
    expect(res.body.unavailableReason).toMatch(/空结果不代表/);
    expect(res.body.data.unavailableReason).toBe(res.body.unavailableReason);
    // 缺列条件被翻成 1=0，且没有悬空的 f.roe 引用
    expect(h.state.forcedEmpty).toBe(true);
    expect(h.state.whereCalls.some(c => c.col === 'f.roe')).toBe(false);
    // 表不可用时不 JOIN、不选 f.* 列
    expect(h.state.joinSql.join('\n')).not.toMatch(/stock_fundamentals/i);
    expect(h.state.selectCols.some(c => c.startsWith('f.'))).toBe(false);
  });

  it('AND 组 [roe, pe_ratio] → 任一条件恒假即整体恒空 → unavailable（unsupportedFields 只含 roe）', async () => {
    resetState({ fundAvailable: false });
    const res = await request(await makeApp()).post('/api/screener/advanced-filter').send({
      groups: [{
        logic: 'and',
        conditions: [
          { field: 'roe', operator: 'gt', value: 10 },
          { field: 'pe_ratio', operator: 'gt', value: 0 },
        ],
      }],
      page: 1,
      pageSize: 10,
    });

    expect(res.status).toBe(200);
    expect(res.body.dataSource).toBe('unavailable');
    expect(res.body.data.dataSource).toBe('unavailable');
    expect(res.body.data.unsupportedFields).toEqual(['roe']);
  });

  it('整体 AND 串联：全支持 AND 组 + 含 roe 的 AND 组 → 仍 unavailable（任一组恒假即整体空）', async () => {
    resetState({ fundAvailable: false });
    const res = await request(await makeApp()).post('/api/screener/advanced-filter').send({
      groups: [
        { logic: 'and', conditions: [{ field: 'pe_ratio', operator: 'gt', value: 0 }] },
        { logic: 'and', conditions: [{ field: 'roe', operator: 'gt', value: 10 }] },
      ],
      page: 1,
      pageSize: 10,
    });

    expect(res.status).toBe(200);
    expect(res.body.dataSource).toBe('unavailable');
    expect(res.body.data.dataSource).toBe('unavailable');
    expect(res.body.data.unsupportedFields).toEqual(['roe']);
  });

  it('OR 组 [roe(不支持), pe_ratio(支持)] → partial，结果仅反映其余条件', async () => {
    resetState({ fundAvailable: false });
    const res = await request(await makeApp()).post('/api/screener/advanced-filter').send({
      groups: [{
        logic: 'or',
        conditions: [
          { field: 'roe', operator: 'gt', value: 10 },
          { field: 'pe_ratio', operator: 'gt', value: 0 },
        ],
      }],
      page: 1,
      pageSize: 10,
    });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.dataSource).toBe('partial');
    expect(res.body.data.dataSource).toBe('partial');
    expect(res.body.data.unsupportedFields).toEqual(['roe']);
    expect(res.body.unavailableReason).toMatch(/roe/);
    expect(res.body.unavailableReason).toMatch(/仅反映其余条件/);
    expect(h.state.forcedEmpty).toBe(false);
    // OR 组内只剩 pe_ratio 可支持条件（嵌套组内以 where 起头）
    expect(
      h.state.whereCalls.some(c => (c.col === 'dq.pe_ratio' || c.col === 'where:dq.pe_ratio') && c.rest[0] === '>' && c.rest[1] === 0),
    ).toBe(true);
  });

  it('全支持条件（pe_ratio > 0）→ real，不误伤', async () => {
    resetState({ fundAvailable: false });
    const res = await request(await makeApp()).post('/api/screener/advanced-filter').send({
      groups: [{ logic: 'and', conditions: [{ field: 'pe_ratio', operator: 'gt', value: 0 }] }],
      page: 1,
      pageSize: 10,
    });

    expect(res.status).toBe(200);
    expect(res.body.dataSource).toBe('real');
    expect(res.body.data.dataSource).toBe('real');
    expect(res.body.data.unsupportedFields).toEqual([]);
    expect(res.body.unavailableReason).toBeUndefined();
  });

  it('混用：全支持 AND 组 + OR 组 [roe, pe_ratio] → partial（非必空，只反映部分条件）', async () => {
    resetState({ fundAvailable: false });
    const res = await request(await makeApp()).post('/api/screener/advanced-filter').send({
      groups: [
        { logic: 'and', conditions: [{ field: 'turnover_rate', operator: 'gt', value: 1 }] },
        { logic: 'or', conditions: [
          { field: 'roe', operator: 'gt', value: 10 },
          { field: 'pe_ratio', operator: 'lt', value: 20 },
        ] },
      ],
      page: 1,
      pageSize: 10,
    });

    expect(res.status).toBe(200);
    expect(res.body.dataSource).toBe('partial');
    expect(res.body.data.dataSource).toBe('partial');
    expect(res.body.data.unsupportedFields).toEqual(['roe']);
  });

  it('OR 组全部不支持 [roe, roa] → 该组 1=0 → unavailable，unsupportedFields=[roe, roa]', async () => {
    resetState({ fundAvailable: false });
    const res = await request(await makeApp()).post('/api/screener/advanced-filter').send({
      groups: [{
        logic: 'or',
        conditions: [
          { field: 'roe', operator: 'gt', value: 10 },
          { field: 'roa', operator: 'gt', value: 5 },
        ],
      }],
      page: 1,
      pageSize: 10,
    });

    expect(res.status).toBe(200);
    expect(res.body.dataSource).toBe('unavailable');
    expect(res.body.data.dataSource).toBe('unavailable');
    expect(res.body.data.unsupportedFields).toEqual(['roe', 'roa']);
    expect(h.state.forcedEmpty).toBe(true);
  });
});

describe('高级筛选器 · indicator-conditions 字段映射指向 stock_fundamentals，不暴露 dq 假列', () => {
  it('roe/roa/ps_ratio/circulating_market_cap/dividend_yield 映射为 f.*，其余 dq/ti 字段不变', async () => {
    const res = await request(await makeApp()).get('/api/screener/indicator-conditions').expect(200);
    const fields: Array<{ field: string; dbColumn: string }> = res.body.data.fields;
    const map = Object.fromEntries(fields.map(f => [f.field, f.dbColumn]));

    expect(map.roe).toBe('f.roe');
    expect(map.roa).toBe('f.roa');
    expect(map.ps_ratio).toBe('f.ps_ratio');
    expect(map.circulating_market_cap).toBe('f.circulating_market_cap');
    expect(map.dividend_yield).toBe('f.dividend_yield');

    // 不再暴露不存在的 dq 列
    for (const fake of ['dq.roe', 'dq.roa', 'dq.ps_ratio', 'dq.dividend_yield', 'dq.circulating_market_cap']) {
      expect(fields.some(f => f.dbColumn === fake), `不应再暴露假列 ${fake}`).toBe(false);
    }
    // 行情列保持 dq.*
    expect(map.pe_ratio).toBe('dq.pe_ratio');
    expect(map.price).toBe('dq.close_price');
  });
});
