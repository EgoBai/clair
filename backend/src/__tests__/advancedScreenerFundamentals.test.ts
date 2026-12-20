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
 * 2026-12-16 追加（N1-1 对齐主选股器全部 11 个基本面字段）：
 *   eps / debt_to_equity / revenue_growth / profit_growth / float_shares / total_shares
 *   此前不在 FIELD_MAP / ALLOWED_FIELDS / SELECT_COLUMNS / mapStockRow（只有前 5 个）。
 *   现 6 字段全部映射 f.*，与 screener.ts 的 11 个基本面字段名与 dbColumn 逐项一致。
 *
 * 本测试锁定：
 *   1. f 可用：roe > 10 → real；where 真的带 f.roe > 10；SQL LEFT JOIN 了 stock_fundamentals；
 *      sortBy=roe → ORDER BY 真的带 f.roe（NULLS LAST）；
 *   2. 预设 value_quality / high_dividend_value → real，条件落到 f.roe / f.dividend_yield；
 *   3. f 不可用：roe > 10 → unavailable + unsupportedFields 含 roe（绝不是 real）；
 *      AND 组 [roe, pe_ratio] → unavailable；OR 组 [roe, pe_ratio] → partial；
 *      全支持条件 → real（不误伤）；
 *   4. indicator-conditions 暴露的字段映射已指向 stock_fundamentals（f.*），不再有 dq.roe 假列；
 *   5. N1-1 新增 6 字段：f 可用时各作条件 → real 且 where 带 f.<field>、无 unsupportedFields；
 *      选列含全部 11 个 f.* 列；mapStockRow 输出 6 个字段（NULL 保持 null 不用 0）；
 *      作 sortBy / secondarySort → ORDER BY 带 f.<field> 且 NULLS LAST；
 *      f 不可用时 → unavailable + unsupportedFields 含该字段（绝不 real）；
 *      indicator-conditions 同步暴露 6 字段（f.*）。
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

describe('高级筛选器 · f 表可用时基本面字段（11 个）真实生效', () => {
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
    expect(res.body.data.fields.find((field: any) => field.field === 'roe')).toMatchObject({ available: true });
  });
});

// ==================== N1-1 · 6 个基本面字段补齐（与主选股器 11 字段对齐） ====================
//
// 背景：advanced-screener 此前只对齐 roe/roa/ps_ratio/circulating_market_cap/dividend_yield
// 5 个基本面字段；eps / debt_to_equity / revenue_growth / profit_growth / float_shares /
// total_shares 不在 FIELD_MAP / ALLOWED_FIELDS / SELECT_COLUMNS / mapStockRow，
// 条件会落成 unsupportedFields（unavailable/partial），排序回退 change_percent，结果无这些字段。
// 现 6 字段补齐并映射 f.*，与 screener.ts FIELD_MAP 的 11 个基本面字段逐项一致。

const N1_FUNDAMENTALS: Array<{ field: string; operator: string; sqlOp: string; value: number; dbCol: string }> = [
  { field: 'eps', operator: 'gt', sqlOp: '>', value: 1, dbCol: 'f.eps' },
  { field: 'debt_to_equity', operator: 'lt', sqlOp: '<', value: 60, dbCol: 'f.debt_to_equity' },
  { field: 'revenue_growth', operator: 'gt', sqlOp: '>', value: 0, dbCol: 'f.revenue_growth' },
  { field: 'profit_growth', operator: 'gt', sqlOp: '>', value: 0, dbCol: 'f.profit_growth' },
  { field: 'float_shares', operator: 'gt', sqlOp: '>', value: 0, dbCol: 'f.float_shares' },
  { field: 'total_shares', operator: 'gt', sqlOp: '>', value: 0, dbCol: 'f.total_shares' },
];

/** 11 个基本面字段在查询里的 f.* 列（与 screener.ts STOCK_COLUMNS / 主选股器 FIELD_MAP 一致） */
const FUNDAMENTAL_DB_COLUMNS = [
  'f.roe', 'f.roa', 'f.eps', 'f.debt_to_equity', 'f.revenue_growth', 'f.profit_growth',
  'f.ps_ratio', 'f.dividend_yield', 'f.circulating_market_cap', 'f.float_shares', 'f.total_shares',
];

describe('N1-1 · 高级筛选器补齐 6 个基本面字段（f 表可用时）', () => {
  it.each(N1_FUNDAMENTALS)(
    '$field 作条件（$operator $value）→ real；where 收到 $dbCol，无 unsupportedFields',
    async ({ field, operator, sqlOp, value, dbCol }) => {
      const res = await request(await makeApp()).post('/api/screener/advanced-filter').send({
        groups: [{ logic: 'and', conditions: [{ field, operator, value }] }],
        page: 1,
        pageSize: 10,
      });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.dataSource).toBe('real');
      expect(res.body.data.dataSource).toBe('real');
      expect(res.body.data.unsupportedFields).toEqual([]);
      expect(res.body.unavailableReason).toBeUndefined();
      expect(h.state.forcedEmpty).toBe(false);
      expect(
        h.state.whereCalls.some(c => c.col === dbCol && c.rest[0] === sqlOp && c.rest[1] === value),
        `应生成 ${dbCol} ${sqlOp} ${value} 条件`,
      ).toBe(true);
    },
  );

  it('6 个字段同组 AND → real；6 个 f.* 条件全部落到 where；选列含全部 11 个 f.* 基本面列', async () => {
    const res = await request(await makeApp()).post('/api/screener/advanced-filter').send({
      groups: [{
        logic: 'and',
        conditions: N1_FUNDAMENTALS.map(({ field, operator, value }) => ({ field, operator, value })),
      }],
      sortBy: 'eps',
      sortOrder: 'desc',
      page: 1,
      pageSize: 10,
    });

    expect(res.status).toBe(200);
    expect(res.body.dataSource).toBe('real');
    expect(res.body.data.unsupportedFields).toEqual([]);
    expect(h.state.forcedEmpty).toBe(false);
    for (const { dbCol, sqlOp, value } of N1_FUNDAMENTALS) {
      expect(
        h.state.whereCalls.some(c => c.col === dbCol && c.rest[0] === sqlOp && c.rest[1] === value),
        `where 应收到 ${dbCol}`,
      ).toBe(true);
    }
    for (const col of FUNDAMENTAL_DB_COLUMNS) {
      expect(h.state.selectCols, `select 应包含 ${col}`).toContain(col);
      expect(h.state.selectCols, `不应再选假列 ${col.replace(/^f\./, 'dq.')}`).not.toContain(col.replace(/^f\./, 'dq.'));
    }
    expect(h.state.joinSql.join('\n')).toMatch(/LEFT\s+JOIN\s+stock_fundamentals\s+f/i);
  });

  it('结果行映射：输出 eps/debtToEquity/revenueGrowth/profitGrowth/floatShares/totalShares；NULL 或缺失保持 null 不用 0', async () => {
    resetState({
      rows: [
        {
          id: '7', symbol: '600519', name: '贵州茅台', market: 'SH', industry: '白酒',
          trade_date: '2026-12-18', price: '1500', change_percent: '1.5', volume: '1000',
          turnover: '1500000', turnover_rate: '0.5', amplitude: '2.1',
          pe_ratio: '22.5', pb_ratio: '7.8', market_cap: '188000000',
          eps: '61.2', roe: '31.5', roa: '22.4', ps_ratio: '10.2',
          dividend_yield: '3.1', circulating_market_cap: '1880000000000',
          debt_to_equity: '18.6', revenue_growth: '12.3', profit_growth: '15.4',
          float_shares: '1256197800', total_shares: '1256197800',
        },
        {
          id: '8', symbol: '000001', name: '平安银行', market: 'SZ', industry: '银行',
          eps: null, debt_to_equity: null, revenue_growth: null,
          profit_growth: null, float_shares: null, total_shares: null,
        },
        { id: '9', symbol: '600000', name: '浦发银行', market: 'SH', industry: '银行' },
      ],
    });
    const res = await request(await makeApp()).post('/api/screener/advanced-filter').send({
      groups: [{ logic: 'and', conditions: [{ field: 'pe_ratio', operator: 'gt', value: 0 }] }],
      page: 1,
      pageSize: 10,
    });

    expect(res.status).toBe(200);
    expect(res.body.dataSource).toBe('real');
    expect(res.body.data.stocks).toHaveLength(3);

    const [withValues, withNulls, missingKeys] = res.body.data.stocks;
    expect(withValues.eps).toBe(61.2);
    expect(withValues.debtToEquity).toBe(18.6);
    expect(withValues.revenueGrowth).toBe(12.3);
    expect(withValues.profitGrowth).toBe(15.4);
    expect(withValues.floatShares).toBe(1256197800);
    expect(withValues.totalShares).toBe(1256197800);
    // 既有字段保持原语义，不被新字段覆盖
    expect(withValues.roe).toBe(31.5);
    expect(withValues.psRatio).toBe(10.2);
    expect(withValues.dividendYield).toBe(3.1);
    expect(withValues.circulatingMarketCap).toBe(1880000000000);

    for (const key of ['eps', 'debtToEquity', 'revenueGrowth', 'profitGrowth', 'floatShares', 'totalShares']) {
      expect(withNulls[key], `NULL 应保持 null: ${key}`).toBeNull();
      expect(missingKeys[key], `缺失列应保持 null: ${key}`).toBeNull();
    }
  });

  it.each(N1_FUNDAMENTALS)(
    'sortBy=$field → ORDER BY 绑定 $dbCol 且 DESC NULLS LAST；secondarySort=roe → f.roe ASC NULLS LAST',
    async ({ field, dbCol }) => {
      const res = await request(await makeApp()).post('/api/screener/advanced-filter').send({
        groups: [{ logic: 'and', conditions: [{ field: 'pe_ratio', operator: 'gt', value: 0 }] }],
        sortBy: field,
        sortOrder: 'desc',
        secondarySort: { field: 'roe', order: 'asc' },
        page: 1,
        pageSize: 10,
      });

      expect(res.status).toBe(200);
      expect(res.body.dataSource).toBe('real');

      const primary = h.state.orderCalls.find(o => o.kind === 'orderByRaw' && o.col === dbCol);
      expect(primary, `主排序应绑定 ${dbCol}`).toBeTruthy();
      expect(primary?.kind === 'orderByRaw' ? primary.raw : '').toMatch(/DESC\s+NULLS\s+LAST/i);

      const secondary = h.state.orderCalls.find(o => o.kind === 'orderByRaw' && o.col === 'f.roe');
      expect(secondary, '次级排序应绑定 f.roe').toBeTruthy();
      expect(secondary?.kind === 'orderByRaw' ? secondary.raw : '').toMatch(/ASC\s+NULLS\s+LAST/i);
    },
  );

  it.each(N1_FUNDAMENTALS)(
    '$field 作 secondarySort → ORDER BY 绑定 $dbCol 且 ASC NULLS LAST',
    async ({ field, dbCol }) => {
      const res = await request(await makeApp()).post('/api/screener/advanced-filter').send({
        groups: [{ logic: 'and', conditions: [{ field: 'pe_ratio', operator: 'gt', value: 0 }] }],
        sortBy: 'pe_ratio',
        sortOrder: 'asc',
        secondarySort: { field, order: 'asc' },
        page: 1,
        pageSize: 10,
      });

      expect(res.status).toBe(200);
      expect(res.body.dataSource).toBe('real');
      const order = h.state.orderCalls.find(o => o.kind === 'orderByRaw' && o.col === dbCol);
      expect(order, `次级排序应绑定 ${dbCol}`).toBeTruthy();
      expect(order?.kind === 'orderByRaw' ? order.raw : '').toMatch(/ASC\s+NULLS\s+LAST/i);
    },
  );

  it('format=csv 导出表头包含 6 个新增基本面列', async () => {
    resetState({
      rows: [
        {
          id: '7', symbol: '600519', name: '贵州茅台', market: 'SH', industry: '白酒',
          eps: '61.2', debt_to_equity: '18.6', revenue_growth: '12.3',
          profit_growth: '15.4', float_shares: '1256197800', total_shares: '1256197800',
        },
      ],
    });
    const res = await request(await makeApp()).post('/api/screener/advanced-filter').send({
      groups: [{ logic: 'and', conditions: [{ field: 'eps', operator: 'gt', value: 1 }] }],
      format: 'csv',
      page: 1,
      pageSize: 10,
    });

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toMatch(/text\/csv/);
    const header = String(res.text).replace(/^\uFEFF/, '').split('\n')[0];
    for (const name of ['基本每股收益', '资产负债率', '营业总收入同比', '归母净利润同比', '流通股本', '总股本']) {
      expect(header, `CSV 表头应含 ${name}`).toContain(name);
    }
  });
});

describe('N1-1 · f 表不可用时 6 个字段缺列诚实标注（unavailable + unsupportedFields）', () => {
  it.each(N1_FUNDAMENTALS)(
    '$field 作条件 → unavailable + unsupportedFields 含 $field + 1=0；不 JOIN/不选/不排 f.*',
    async ({ field, operator, value, dbCol }) => {
      resetState({ fundAvailable: false });
      const res = await request(await makeApp()).post('/api/screener/advanced-filter').send({
        groups: [{ logic: 'and', conditions: [{ field, operator, value }] }],
        sortBy: field,
        sortOrder: 'desc',
        page: 1,
        pageSize: 10,
      });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.dataSource).toBe('unavailable');
      expect(res.body.data.dataSource).toBe('unavailable');
      expect(res.body.dataSource).not.toBe('real');
      expect(res.body.data.unsupportedFields).toEqual([field]);
      expect(res.body.unavailableReason).toMatch(new RegExp(field));
      expect(res.body.unavailableReason).toMatch(/空结果不代表/);
      // 缺列条件被翻成 1=0，且没有悬空的 f.* 引用
      expect(h.state.forcedEmpty).toBe(true);
      expect(h.state.whereCalls.some(c => c.col === dbCol)).toBe(false);
      // 表不可用时不 JOIN、不选 f.* 列；不可用的排序列也跳过，避免悬空列
      expect(h.state.joinSql.join('\n')).not.toMatch(/stock_fundamentals/i);
      expect(h.state.selectCols.some(c => c.startsWith('f.'))).toBe(false);
      expect(h.state.orderCalls.some(o => o.col === dbCol || /f\./.test(o.raw ?? ''))).toBe(false);
    },
  );
});

describe('N1-1 · indicator-conditions 同步暴露 6 个新增字段（11 个基本面字段全为 f.*）', () => {
  it('eps/debt_to_equity/revenue_growth/profit_growth/float_shares/total_shares 映射为 f.*；不暴露 dq 假列', async () => {
    const res = await request(await makeApp()).get('/api/screener/indicator-conditions').expect(200);
    const fields: Array<{ field: string; dbColumn: string }> = res.body.data.fields;
    const map = Object.fromEntries(fields.map(f => [f.field, f.dbColumn]));

    for (const { field, dbCol } of N1_FUNDAMENTALS) {
      expect(map[field], `${field} 应映射 ${dbCol}`).toBe(dbCol);
    }
    // 11 个基本面字段全部以 f.* 暴露
    for (const col of FUNDAMENTAL_DB_COLUMNS) {
      expect(map[col.slice(2)], `应暴露 ${col.slice(2)} → ${col}`).toBe(col);
    }
    const dbColumns = new Set(fields.map(f => f.dbColumn));
    for (const col of FUNDAMENTAL_DB_COLUMNS) {
      expect(dbColumns.has(col.replace(/^f\./, 'dq.')), `不应暴露假列 ${col.replace(/^f\./, 'dq.')}`).toBe(false);
    }
  });
});
