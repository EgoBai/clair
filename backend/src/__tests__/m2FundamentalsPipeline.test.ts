import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { createRequire } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from './helpers/localRequest';

const require = createRequire(import.meta.url);
const bf = require('../../../scripts/data/backfill-fundamentals.cjs');

const h = vi.hoisted(() => ({
  quoteDay: '2026-12-26',
  snapshotDay: '2026-12-25',
  matched: '0',
  universe: '2',
  priorMatched: '2',
  priorUniverse: '2',
  forcedEmpty: false,
  tiColumns: null as string[] | null,
  tiValid:'2',
  sampleCounts: {} as Record<string,string>,
  tiCounts:[] as string[],
  orders:[] as string[],
  resultRows: [] as Array<Record<string, string | null>>,
  joinSql: [] as string[],
  whereCalls: [] as Array<{ col: string; rest: unknown[] }>,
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
      joinRaw: (sql: string) => {
        h.joinSql.push(String(sql));
        return query;
      },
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
      count: (counts?: Record<string,string>) => {
        if (counts?.rsi) h.tiCounts.push(counts.rsi);
        return query;
      },
      first: async () => ({
        universe: h.universe, roe: '1', rsi: h.tiValid, batch: 'm2-test', ...h.sampleCounts,
        total: h.forcedEmpty ? '0' : h.sampleCounts.total ?? '1',
      }),
      orderBy: () => query,
      orderByRaw: (sql:string,bindings?:string[])=>{h.orders.push([sql,...(bindings??[])].join(' '));return query;},
      select: () => query,
      limit: () => query,
      offset: () => query,
      then: (resolve: (value: unknown) => unknown, reject?: (error: unknown) => unknown) =>
        Promise.resolve(h.forcedEmpty ? [] : h.resultRows).then(resolve, reject),
    };
    return query;
  };
  const connection = Object.assign(
    (table: string) => ({
      columnInfo: async () =>
        Object.fromEntries((table === 'technical_indicators' ? h.tiColumns ?? [] : table === 'stock_fundamentals' ? FUND_COLUMNS : DQ_COLUMNS).map((c) => [c, {}])),
    }),
    {
      from: () => makeQuery(),
      schema: { hasTable: async (name:string) => name==='technical_indicators' && h.tiColumns!==null },
      raw: async (sql: string) => {
        if (sql.includes('prior_matched')) {
          h.joinSql.push(sql); // 旧日覆盖量查询与实际结果 JOIN 分别断言。
          return {
            rows: [{
              snapshot_day: h.snapshotDay,
              universe: h.priorUniverse,
              prior_matched: h.priorMatched,
            }],
          };
        }
        return {
          rows: [{
            quote_day: h.quoteDay,
            snapshot_day: h.snapshotDay,
            universe: h.universe,
            matched: h.matched,
          }],
        };
      },
    },
  );
  return { db: { connection }, isMemoryMode: () => false };
});

import screenerRouter from '../api/screener';
import advancedScreenerRouter from '../api/advanced-screener';
import * as freshnessMod from '../services/fundamentalFreshness';
import * as evidenceMod from '../utils/fundamentalEvidence';

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api', screenerRouter);
  app.use('/api', advancedScreenerRouter);
  return app;
}

describe('M2-1 · PIT 未来披露自动隔离与断点续传', () => {
  it('quarantineFutureDisclosures 同时拦截未来 NOTICE_DATE 与 UPDATE_DATE，不整批中止并回退旧公开版', () => {
    expect(typeof bf.quarantineFutureDisclosures).toBe('function');

    const input = {
      date: '2026-12-25',
      start: '2026-12-25T11:00:00Z',
      fetchedAt: '2026-12-25T11:05:00Z',
      targets: [
        { id: 1, symbol: '000061.SZ', day: '2026-12-25', close: 5.34, cap: 1060000 },
        { id: 2, symbol: '600519.SH', day: '2026-12-25', close: 1500, cap: 188400000 },
      ],
      reports: [
        // 000061.SZ 仅 Q3 被污染了未来 UPDATE_DATE；Q2 已公开仍可安全回退
        { SECUCODE: '000061.SZ', REPORTDATE: '2026-09-30', NOTICE_DATE: '2026-10-31', UPDATE_DATE: '2026-12-26', WEIGHTAVG_ROE: 99, BASIC_EPS: 9, TOTAL_OPERATE_INCOME: 90, PARENT_NETPROFIT: 9 },
        { SECUCODE: '000061.SZ', REPORTDATE: '2026-06-30', NOTICE_DATE: '2026-08-25', UPDATE_DATE: '2026-08-26', WEIGHTAVG_ROE: 5.5, BASIC_EPS: 0.4, TOTAL_OPERATE_INCOME: 40, PARENT_NETPROFIT: 5 },
        // 600519.SH 正常公开披露
        { SECUCODE: '600519.SH', REPORTDATE: '2026-09-30', NOTICE_DATE: '2026-10-28', UPDATE_DATE: '2026-10-29', WEIGHTAVG_ROE: 24.5, BASIC_EPS: 48, TOTAL_OPERATE_INCOME: 1000, PARENT_NETPROFIT: 600 },
      ],
      balances: [
        { SECUCODE: '000061.SZ', REPORT_DATE: '2026-09-30', NOTICE_DATE: '2026-12-26', TOTAL_ASSETS: 200, TOTAL_LIABILITIES: 50 },
        { SECUCODE: '000061.SZ', REPORT_DATE: '2026-06-30', NOTICE_DATE: '2026-08-25', TOTAL_ASSETS: 190, TOTAL_LIABILITIES: 45 },
        { SECUCODE: '600519.SH', REPORT_DATE: '2026-09-30', NOTICE_DATE: '2026-10-28', TOTAL_ASSETS: 3000, TOTAL_LIABILITIES: 600 },
      ],
      dividends: [],
      quotes: {
        sz000061: { 3: '5.34', 30: '20261225161436', 44: '95.82', 45: '106.00', 72: '1794313488', 73: '1984961198', 82: 'CNY' },
        sh600519: { 3: '1500', 30: '20261225161436', 44: '18840.00', 45: '18840.00', 72: '1256000000', 73: '1256000000', 82: 'CNY' },
      },
    };

    const result = bf.quarantineFutureDisclosures(input);
    expect(result.quarantined).toHaveLength(2);
    expect(result.cleanInput.reports).toHaveLength(2);
    expect(result.cleanInput.balances).toHaveLength(2);

    const rows = bf.prepare(input, { quarantineFuture: true });
    const stock1 = rows.find((r: any) => r.evidence.symbol === '000061.SZ');
    const stock2 = rows.find((r: any) => r.evidence.symbol === '600519.SH');
    expect(stock1.report_date).toBe('2026-06-30');
    expect(stock1.roe).toBe(5.5);
    expect(stock1.evidence.pitQuarantined).toHaveLength(2);
    expect(stock2.report_date).toBe('2026-09-30');
    expect(stock2.roe).toBe(24.5);
  });

  it('fetchAllPages 仅在逐页返回同一不可变源版本时补抓失败页', async () => {
    expect(typeof bf.fetchAllPages).toBe('function');
    const dir = mkdtempSync(join(tmpdir(), 'clair-m2-ckpt-'));
    try {
      let page2Calls = 0;
      let page1Calls = 0;
      const fetcher = async (_rn: string, _cols: string, _f: string, _sc: string, _st: string, _ps: number, p: number) => {
        if (p === 1) {
          page1Calls++;
          return { rows: [{ SECUCODE: '000001.SZ', REPORTDATE: '2026-09-30' }], pages: 2, count: 2, sourceVersion: 'immutable-fixture-v1' };
        }
        page2Calls++;
        if (page2Calls === 1) throw new Error('simulated page 2 timeout');
        return { rows: [{ SECUCODE: '000002.SZ', REPORTDATE: '2026-09-30' }], pages: 2, count: 2, sourceVersion: 'immutable-fixture-v1' };
      };

      await expect(
        bf.fetchAllPages('ind', 'RPT_TEST', 'SECUCODE,REPORTDATE', '()', 'REPORTDATE', '-1', {
          checkpointDir: dir,
          sourceVersion: 'immutable-fixture-v1', pageFetcher: fetcher,
        }),
      ).rejects.toThrow(/分页不完整/);
      expect(page1Calls).toBe(1);
      expect(page2Calls).toBe(1);

      // 第二次续传：page 1 命中缓存不再重拉，仅补抓 page 2
      const rows = await bf.fetchAllPages('ind', 'RPT_TEST', 'SECUCODE,REPORTDATE', '()', 'REPORTDATE', '-1', {
        checkpointDir: dir,
        sourceVersion: 'immutable-fixture-v1', pageFetcher: fetcher,
      });
      expect(page1Calls).toBe(1);
      expect(page2Calls).toBe(2);
      expect(rows).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('M2-2 · <=3 交易日安全错期降级窗口（严格模式默认不变）', () => {
  beforeEach(() => {
    h.quoteDay = '2026-12-26';
    h.snapshotDay = '2026-12-25';
    h.matched = '0';
    h.universe = '2';
    h.priorMatched = '2';
    h.priorUniverse = '2';
    h.forcedEmpty = false;
    h.joinSql = [];
    h.whereCalls = [];
  });

  it('resolveFundamentalClockMode：同日 same_day、滞后 1-3 交易日可降级、>3 或未来日期硬禁用', () => {
    const fn = (freshnessMod as any).resolveFundamentalClockMode;
    expect(typeof fn).toBe('function');
    expect(typeof (evidenceMod as any).buildPriorAlignedFundamentalJoin).toBe('function');

    expect(fn({
      quotesLatestDate: '2026-12-25', fundamentalsAsOf: '2026-12-25', clockSkewDays: 0,
      fundamentalsStatus: 'aligned', fundamentalsUniverse: 2, fundamentalsMatched: 2,
    })).toMatchObject({ mode: 'same_day', allowed: true });

    expect(fn({
      quotesLatestDate: '2026-12-25', fundamentalsAsOf: '2026-12-24', clockSkewDays: 1,
      fundamentalsStatus: 'mismatch', fundamentalsUniverse: 2, fundamentalsMatched: 0,
    })).toMatchObject({ mode: 'prior_aligned_snapshot', allowed: true, snapshotDate: '2026-12-24', lagTradingDays: 1 });

    expect(fn({
      quotesLatestDate: '2026-12-25', fundamentalsAsOf: '2026-12-22', clockSkewDays: 3,
      fundamentalsStatus: 'mismatch', fundamentalsUniverse: 2, fundamentalsMatched: 0,
    })).toMatchObject({ mode: 'prior_aligned_snapshot', allowed: true, lagTradingDays: 3 });

    // >3 交易日硬禁用
    expect(fn({
      quotesLatestDate: '2026-12-25', fundamentalsAsOf: '2026-12-19', clockSkewDays: 4,
      fundamentalsStatus: 'mismatch', fundamentalsUniverse: 2, fundamentalsMatched: 0,
    })).toMatchObject({ mode: 'blocked', allowed: false });

    // 未来日期（clockSkewDays < 0）硬禁用
    expect(fn({
      quotesLatestDate: '2026-12-25', fundamentalsAsOf: '2026-12-28', clockSkewDays: -1,
      fundamentalsStatus: 'mismatch', fundamentalsUniverse: 2, fundamentalsMatched: 0,
    })).toMatchObject({ mode: 'blocked', allowed: false });
  });

  it('POST /api/screener/filter 默认严格禁用错期；allowPriorSnapshot=true 且 ≤3 交易日时使用 T_prev 对齐 JOIN 并标 partial', async () => {
    h.quoteDay = '2026-12-25';
    h.snapshotDay = '2026-12-24';

    // 默认严格模式：依然返回 unavailable
    const strictRes = await request(makeApp()).post('/api/screener/filter').send({
      conditions: [{ field: 'roe', operator: 'gt', value: 10 }],
    });
    expect(strictRes.body.dataSource).toBe('unavailable');
    expect(h.forcedEmpty).toBe(true);

    // 显式开启 allowPriorSnapshot：使用 dq_f (2026-12-24) 互证，绝不用 dq (2026-12-25) 重算
    h.forcedEmpty = false;
    h.joinSql = [];
    const optInRes = await request(makeApp()).post('/api/screener/filter').send({
      conditions: [{ field: 'roe', operator: 'gt', value: 10 }],
      allowPriorSnapshot: true,
    });
    expect(optInRes.body.dataSource).toBe('partial');
    expect(optInRes.body.data.fundamentalsMode).toBe('prior_aligned_snapshot');
    expect(optInRes.body.data.fundamentalsAsOf).toBe('2026-12-24');
    expect(optInRes.body.unavailableReason).toContain('2026-12-24');
    expect(optInRes.body.unavailableReason).toContain('2026-12-25');
    expect(h.joinSql.join('\n')).toContain('daily_quotes dq_f');
    expect(h.joinSql.join('\n')).toContain('2026-12-24');
    expect(h.forcedEmpty).toBe(false);
  });

  it('POST /api/screener/filter 滞后 >3 交易日即使开启 allowPriorSnapshot 也必须硬禁用', async () => {
    h.quoteDay = '2026-12-25';
    h.snapshotDay = '2026-12-18'; // 5 个交易日滞后

    const res = await request(makeApp()).post('/api/screener/filter').send({
      conditions: [{ field: 'roe', operator: 'gt', value: 10 }],
      allowPriorSnapshot: true,
    });
    expect(res.body.dataSource).toBe('unavailable');
    expect(res.body.data.fundamentalsMode).toBe('blocked');
    expect(h.forcedEmpty).toBe(true);
  });

  it('POST /api/screener/advanced-filter 开启 allowPriorSnapshot 且 ≤3 交易日时同样使用 T_prev 对齐 JOIN', async () => {
    h.quoteDay = '2026-12-25';
    h.snapshotDay = '2026-12-24';

    const res = await request(makeApp()).post('/api/screener/advanced-filter').send({
      groups: [{ logic: 'and', conditions: [{ field: 'roe', operator: 'gt', value: 10 }] }],
      allowPriorSnapshot: true,
    });
    expect(res.body.dataSource).toBe('partial');
    expect(res.body.data.fundamentalsMode).toBe('prior_aligned_snapshot');
    expect(res.body.data.fundamentalsAsOf).toBe('2026-12-24');
    expect(h.joinSql.join('\n')).toContain('daily_quotes dq_f');
  });
});

// 保持未使用导入不报警
void writeFileSync;

describe.each([
  ['/filter', {conditions:[{field:'dividend_yield',operator:'gte',value:3}]}],
  ['/advanced-filter', {groups:[{logic:'and',conditions:[{field:'dividend_yield',operator:'gte',value:3}]}]}],
  ['/templates/high_dividend/run', {}],
] as const)('M2 实际启用模式 %s', (path, payload) => {
  const post=(flag?:unknown) => request(makeApp()).post('/api/screener'+path)
    .send({...payload,...(flag===undefined ? {} : {allowPriorSnapshot:flag})});
  beforeEach(()=>{
    Object.assign(h,{quoteDay:'2026-12-25',snapshotDay:'2026-12-24',universe:'2',matched:'0',
      priorUniverse:'2',priorMatched:'1',forcedEmpty:false,joinSql:[],whereCalls:[]});
  });
  it.each([undefined,false])('未明确选择时禁用旧快照，实际模式为 blocked (%s)',async flag=>{
    const res=await post(flag);
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({dataSource:'unavailable',fundamentalsMode:'blocked',
      fundamentalsAsOf:null,fundamentalsLagDays:null,stocks:[]});
    expect(res.body.data.fundamentalFreshness.fundamentalsAsOf).toBe('2026-12-24');
    expect(h.joinSql.join(' ')).not.toContain('daily_quotes dq_f');
    expect(h.forcedEmpty).toBe(true);
  });
  it.each([1,2,3])('明确选择且滞后 %d 个交易日才接受旧证据',async days=>{
    h.snapshotDay='2026-12-'+(25-days);
    const res=await post(true);
    expect(res.status).toBe(200);
    expect(res.body.dataSource).toBe('partial');
    expect(res.body.data).toMatchObject({dataSource:'partial',fundamentalsMode:'prior_aligned_snapshot',
      fundamentalsAsOf:h.snapshotDay,fundamentalsLagDays:days});
    expect(res.body.unavailableReason).toContain(h.quoteDay);
    expect(res.body.unavailableReason).toContain(h.snapshotDay);
    const sql=h.joinSql.join(' ');
    expect(sql).toContain('daily_quotes dq_f');
    expect(sql).toContain(`dq.trade_date = '${h.snapshotDay}'::date`);
    expect(sql).toContain('daily_quotes dq_latest');
    expect(sql).toContain('=dq.close_price');
    expect(sql).toContain('=dq_f.close_price');
    expect(sql).toContain('IS NOT DISTINCT FROM dq_f.market_cap');
    expect(h.forcedEmpty).toBe(false);
  });
  it.each([['2026-12-21','1'],['2026-12-28','1'],['2026-12-24','0']])(
    '超过三天、未来或无匹配证据必须禁用 (%s, %s)',async(day,matched)=>{
      h.snapshotDay=day; h.priorMatched=matched;
      const res=await post(true);
      expect(res.body.dataSource).toBe('unavailable');
      expect(res.body.data.fundamentalsMode).toBe('blocked');
      expect(h.forcedEmpty).toBe(true);
    });
  it('即使旧日证据在窗口内，未来行情也不得启用',async()=>{
    h.quoteDay='2026-12-28'; h.snapshotDay='2026-12-25';
    vi.useFakeTimers({toFake:['Date']});
    try {
      vi.setSystemTime(new Date('2026-12-26T08:00:00Z'));
      const res=await post(true);
      expect(res.body.data).toMatchObject({dataSource:'unavailable',fundamentalsMode:'blocked'});
      expect(h.forcedEmpty).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
  it('区分缺失与零，保留最新价、筛选日价和 CSV 中的空单元格', async()=>{
    h.resultRows = [null,'0'].map((value,index)=>({
      symbol:'00000'+(index+1)+'.SZ',name:'合成'+index,trade_date:h.snapshotDay,price:'10',latest_price:'91',
      change_percent:'0',turnover_rate:value,amplitude:value,pe_ratio:'35',volume:'20',turnover:'150',
    }));
    try {
      const res=await post(true);
      expect(res.status).toBe(200);
      expect(res.body.data.stocks).toHaveLength(2);
      for (const [index, value] of [null,0].entries()) {
        const fields={turnoverRate:value,amplitude:value,changePercent:0};
        expect(res.body.data.stocks[index]).toMatchObject({...fields,price:91,screeningQuote:{...fields,price:10,peRatio:35}});
      }
      if (path==='/advanced-filter') {
        const csv=await request(makeApp()).post('/api/screener'+path)
          .send({...payload,format:'csv',allowPriorSnapshot:true});
        const [header,missing,zero]=csv.text.trim().split('\n').map((line:string)=>line.split(','));
        const rate=header.indexOf('换手率%'),change=header.indexOf('涨跌幅%');
        expect([missing[rate],missing[change],zero[rate],zero[change]]).toEqual(['','0','0','0']);
      }
      h.snapshotDay=h.quoteDay; h.matched=h.universe;
      const same=await post(false);
      expect(same.body.data.stocks[0]).toMatchObject({changePercent:0,turnoverRate:null,amplitude:null});
      expect(same.body.data.stocks[1]).toMatchObject({changePercent:0,turnoverRate:0,amplitude:0});
    } finally {
      h.resultRows=[];
    }
  });
  it('同日优先，不降级',async()=>{
    h.snapshotDay=h.quoteDay; h.matched=h.universe;
    const res=await post(true);
    expect(res.body.data).toMatchObject({dataSource:'real',fundamentalsMode:'same_day',fundamentalsLagDays:0});
    expect(h.joinSql.join(' ')).not.toContain('daily_quotes dq_f');
  });
  it('拒绝把字符串当作用户明确选择', async()=>{
    expect((await post('true')).status).toBe(400);
  });
});

it('CSV 的响应头和文件列都标明旧快照及滞后，空结果仍保留表头',async()=>{
  Object.assign(h,{quoteDay:'2026-12-25',snapshotDay:'2026-12-24',universe:'2',matched:'0',
    priorUniverse:'2',priorMatched:'1',forcedEmpty:false,joinSql:[],whereCalls:[]});
  const res=await request(makeApp()).post('/api/screener/advanced-filter').send({
    groups:[{logic:'and',conditions:[{field:'roe',operator:'gt',value:0}]}],format:'csv',allowPriorSnapshot:true,
  });
  expect(res.status).toBe(200);
  expect(res.headers['x-datasource']).toBe('partial');
  expect(res.headers['x-fundamentals-as-of']).toBe(h.snapshotDay);
  expect(res.headers['x-fundamentals-lag-days']).toBe('1');
  expect(res.text).toContain('基本面快照日,滞后交易日,筛选日收盘价');
});

it.each([
  {cols:['stock_id','rsi','trade_date'],date:'trade_date'},
  {cols:['stock_id','rsi','calc_date'],date:'calc_date'},
  {cols:['stock_id','rsi','calc_date','trade_date'],date:'trade_date'},
  {cols:['stock_id','rsi'],date:null},
  {cols:['trade_date','rsi'],date:null},
  {cols:null,date:null},
])('高级筛选只关联可按证券和交易日对齐的技术指标 $cols',async({cols,date})=>{
  vi.resetModules();
  Object.assign(h,{tiColumns:cols,quoteDay:'2026-12-25',snapshotDay:'2026-12-24',universe:'2',matched:'0',
    priorUniverse:'2',priorMatched:'1',forcedEmpty:false,joinSql:[],whereCalls:[],resultRows:[]});
  try {
    const router=(await import('../api/advanced-screener')).default;
    const app=express().use(express.json()).use('/api',router);
    const post=(field:string)=>request(app).post('/api/screener/advanced-filter').send({
      groups:[{logic:'and',conditions:[{field,operator:'gt',value:1}]}],allowPriorSnapshot:true,
    });
    const res=await post('roe');
    expect(res.status).toBe(200);
    expect(res.body.data.fundamentalsMode).toBe('prior_aligned_snapshot');
    const joins = h.joinSql.filter(sql => sql.includes('JOIN technical_indicators'));
    expect(joins).toHaveLength(date ? 1 : 0);
    if (date) {
      expect(joins[0]).toContain('ti.stock_id = s.id');
      expect(joins[0]).toContain('ti.' + date + ' = dq.trade_date');
    }
    const ti=await post('rsi');
    expect(ti.status).toBe(200);
    if(!date) expect(ti.body.data).toMatchObject({dataSource:'unavailable',unsupportedFields:['rsi']});
  } finally {
    h.tiColumns=null;
  }
});

it.each(['trade_date','calc_date'])('按 %s 筛选时 RSI 全空与真实未命中、零、空总体分开处理',async date=>{
  vi.resetModules();
  Object.assign(h,{tiColumns:['stock_id','rsi',date],tiValid:'0',tiCounts:[],quoteDay:'2026-12-25',
    snapshotDay:'2026-12-24',universe:'2',matched:'0',priorUniverse:'2',priorMatched:'1',
    forcedEmpty:false,joinSql:[],whereCalls:[],resultRows:[]});
  try {
    const router=(await import('../api/advanced-screener')).default;
    const app=express().use(express.json()).use('/api',router);
    const post=(logic='and',prior=false,format='json')=>{
      h.forcedEmpty=false;
      const conditions=[{field:'rsi',operator:'lt',value:30}];
      if(prior)conditions.push({field:'roe',operator:'gt',value:0});
      return request(app).post('/api/screener/advanced-filter').send({
        groups:[{logic,conditions}],allowPriorSnapshot:prior,format,
      });
    };
    const missing=await post();
    expect(h.tiCounts).toContain('ti.rsi');
    expect(missing.body.data).toMatchObject({dataSource:'unavailable',unsupportedFields:['rsi'],
      coverage:{universe:2,valid:{rsi:0}},stocks:[]});
    expect(missing.body.unavailableReason).toContain('无可核验值');
    expect(h.forcedEmpty).toBe(true);
    const csvMissing=await post('and',false,'csv');
    expect(csvMissing.headers['x-datasource']).toBe('unavailable');
    expect(csvMissing.headers['x-unsupported-fields']).toBe('rsi');
    h.resultRows=[{symbol:'000001.SZ',trade_date:h.snapshotDay,price:'10',latest_price:'91',roe:'5',rsi:null}];
    for(const logic of ['and','or']){
      const partial=logic==='or';
      const res=await post(logic,true);
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({dataSource:partial?'partial':'unavailable',unsupportedFields:['rsi'],
        coverage:{valid:{roe:1,rsi:0}}});
      expect(res.body.data.stocks).toHaveLength(partial?1:0);
      expect(res.body.unavailableReason).toContain(h.snapshotDay);
      expect(res.body.unavailableReason).toContain(h.quoteDay);
      expect(res.body.unavailableReason).toMatch(/无可核验值.*rsi/);
      const csv=await post(logic,true,'csv');
      expect(csv.headers['x-datasource']).toBe(partial?'partial':'unavailable');
      expect(csv.headers['x-unsupported-fields']).toBe('rsi');
      expect(csv.headers['x-fundamentals-as-of']).toBe(h.snapshotDay);
      expect(csv.headers['x-quotes-latest-date']).toBe(h.quoteDay);
      expect(csv.headers['x-fundamentals-lag-days']).toBe('1');
    }
    const sort=()=>request(app).post('/api/screener/advanced-filter').send({
      groups:[{logic:'and',conditions:[{field:'roe',operator:'gt',value:0}]}],
      sortBy:'rsi',sortOrder:'desc',allowPriorSnapshot:true,
    });
    const unavailableSort=await sort();
    expect(unavailableSort.body.data).toMatchObject({dataSource:'partial',unsupportedFields:['rsi'],
      coverage:{universe:2,valid:{rsi:0}}});
    expect(unavailableSort.body.data.stocks).toHaveLength(1);
    h.tiValid='1';h.orders=[];
    const sorted=await sort();
    expect(sorted.body.data).toMatchObject({unsupportedFields:[],coverage:{universe:2,valid:{rsi:1}}});
    expect(h.orders).toContain('?? DESC NULLS LAST ti.rsi');
    h.universe='0';h.tiValid='0';h.resultRows=[];
    expect((await post()).body.data).toMatchObject({dataSource:'real',unsupportedFields:[],
      coverage:{universe:0,valid:{rsi:0}},stocks:[]});
    h.universe='2';h.tiValid='2';
    expect((await post()).body.data).toMatchObject({dataSource:'real',unsupportedFields:[],
      coverage:{universe:2,valid:{rsi:2}},stocks:[]});
    h.resultRows=[{rsi:'0',symbol:'000001.SZ'},{rsi:'0',symbol:'000002.SZ'}];
    expect((await post()).body.data.stocks.map((s:{rsi:number})=>s.rsi)).toEqual([0,0]);
  } finally {
    Object.assign(h,{tiColumns:null,tiValid:'2',universe:'2',resultRows:[],forcedEmpty:false});
  }
});

describe('筛选样本不足和真实零命中', () => {
  const conditions = [{ field: 'roe', operator: 'eq', value: 11 }];
  const advanced = { groups: [{ logic: 'and', conditions }] };
  const post = (path: string, body: object) => request(makeApp()).post('/api/screener/' + path).send(body);

  afterEach(() => {
    h.sampleCounts = {};
    h.resultRows = [];
    h.forcedEmpty = false;
  });

  beforeEach(() => {
    Object.assign(h, {
      quoteDay: '2026-12-15', snapshotDay: '2026-12-15', universe: '3', matched: '1',
      sampleCounts: { total: '0', roe: '1', circulating_market_cap: '1', turnover_rate: '3', change_percent: '3' },
      forcedEmpty: false, resultRows: [], tiColumns: null, joinSql: [], whereCalls: [],
    });
  });

  it.each([
    ['filter', { conditions }, 'roe'],
    ['advanced-filter', advanced, 'roe'],
    ['templates/small_cap_growth/run', {}, 'circulating_market_cap'],
  ] as const)('%s 保留能评估的条件，不能将 1/3 的空结果扩大到 3/3', async (path, body, field) => {
    const { body: result } = await post(path, body);
    expect(result.dataSource).toBe('partial');
    expect(result.data).toMatchObject({
      dataSource: 'partial', unsupportedFields: [], stocks: [], pagination: { totalCount: 0 },
      coverage: { universe: 3, valid: { [field]: 1 } }, fundamentalsMode: 'same_day',
    });
    expect(result.unavailableReason).toContain('1/3');
    expect(result.data.unavailableReason).toBe(result.unavailableReason);
    expect(h.forcedEmpty).toBe(false);

    h.matched = '3';
    h.sampleCounts[field] = '3';
    const full = await post(path, body);
    expect(full.body.data).toMatchObject({ dataSource: 'real', stocks: [] });
    expect(full.body.unavailableReason).toBeUndefined();
  });

  it('同日证据齐全但字段仅 1/3 有值时保留真实的零，CSV 写明覆盖范围，不伪造证券行', async () => {
    h.matched = '3';
    const csv = () => post('advanced-filter', { ...advanced, format: 'csv' });
    const empty = await csv();
    expect(empty.headers['x-datasource']).toBe('partial');
    expect(empty.headers['x-field-coverage']).toBe('roe=1/3');
    expect(empty.headers['x-unsupported-fields']).toBeUndefined();
    expect(empty.text.trim().split('\n')).toHaveLength(1);
    expect(empty.text).toContain('1/3');
    h.sampleCounts.total = '1';
    h.resultRows = [{symbol:'000002.SZ', trade_date:h.quoteDay, price:'15', roe:'0'}];
    const groups = [{logic:'and', conditions:[{field:'roe',operator:'eq',value:0}]}];
    const found = await post('advanced-filter', {groups});
    expect(found.body.data).toMatchObject({dataSource:'partial',stocks:[{roe:0}],unsupportedFields:[]});
    const rows = await post('advanced-filter', {groups, format:'csv'});
    expect(rows.headers['x-field-coverage']).toBe('roe=1/3');
    expect(rows.text.trim().split('\n')).toHaveLength(2);
    expect(rows.text).toContain('000002.SZ');
  });

  const rsi = { field: 'rsi', operator: 'lt', value: 30 };
  const price = { field: 'price', operator: 'lt', value: 11 };
  it.each([
    { name: '只有 RSI', logic: 'and', filters: [rsi], source: 'unavailable' },
    { name: '价格 AND RSI', logic: 'and', filters: [price, rsi], source: 'unavailable' },
    { name: 'RSI OR 价格', logic: 'or', filters: [rsi, price], source: 'partial' },
    { name: 'OR 全部不支持', logic: 'or', filters: [rsi], source: 'unavailable' },
  ])('普通筛选 $name 的未映射条件不能扩大命中范围', async ({ logic, filters, source }) => {
    h.sampleCounts = { price: '3', total: '1' };
    h.resultRows = [{ symbol: '000001.SZ', price: '10', trade_date: h.quoteDay }];
    const res = await post('filter', { logic, conditions: filters });
    const partial = source === 'partial';
    expect(res.status).toBe(200);
    expect(res.body.dataSource).toBe(source);
    expect(res.body.unavailableReason).toContain('rsi');
    expect(res.body.data).toMatchObject({
      dataSource: source, unsupportedFields: ['rsi'],
      stocks: partial ? [{ symbol: '000001.SZ', price: 10 }] : [],
      pagination: { totalCount: partial ? 1 : 0, totalPages: partial ? 1 : 0 },
      coverage: { universe: 3 },
    });
    expect(res.body.data.coverage.valid).toEqual(filters.includes(price) ? { price: 3 } : {});
    expect(h.forcedEmpty).toBe(!partial);
  });

  it('普通筛选保留合法零命中，无条件和仅排序不会被误作缺列条件', async () => {
    h.sampleCounts.price = '3';
    const empty = await post('filter', { conditions: [{ ...price, value: 0 }] });
    expect(empty.body.data).toMatchObject({
      dataSource: 'real', unsupportedFields: [], stocks: [], pagination: { totalCount: 0, totalPages: 0 },
      coverage: { universe: 3, valid: { price: 3 } },
    });
    expect(h.forcedEmpty).toBe(false);

    h.sampleCounts.total = '1';
    h.resultRows = [{ symbol: '000001.SZ', price: '10', trade_date: h.quoteDay }];
    for (const params of [{}, { sortBy: 'rsi' }]) {
      const res = await post('filter', params);
      expect(res.body.data).toMatchObject({
        dataSource: 'real', unsupportedFields: [], stocks: [{ symbol: '000001.SZ' }],
      });
      expect(h.forcedEmpty).toBe(false);
    }
  });

  it('全部不可核时仍不可用，不使用 ROE 的条件不受影响', async () => {
    h.sampleCounts.roe = '0';
    expect((await post('filter', {conditions})).body.data).toMatchObject({dataSource:'unavailable',unsupportedFields:['roe']});
    h.forcedEmpty = false;
    const priceOnly = await post('filter', {conditions:[{field:'change_percent',operator:'gt',value:9}]});
    expect(priceOnly.body.data).toMatchObject({dataSource:'real',stocks:[],coverage:{valid:{change_percent:3}}});
  });
});

describe('M2 收盘子进程必须沿用已核验的本机库',()=>{
  async function invoke({host='/private/tmp/m2-u',address=null,enabled=true,verified=true,fail=false,conflict='',invalid=false}:{
    host?:string;address?:string|null;enabled?:boolean;verified?:boolean;fail?:boolean;conflict?:string;invalid?:boolean;
  }={}){
    const stub=vi.fn(()=>{
      if(fail) throw Error('do not echo m2-pass-marker postgresql://lead:m2-pass-marker@localhost/fixture');
      return '[m2-publish] saved=1 retained=1 quarantined=1\n';
    });
    const creds={host,database:'fixture',user:'lead',port:57469,password:'m2-pass-marker'};
    const observed={name:'fixture',address,login:'lead',port:57469,pin:invalid?null:'a'.repeat(32)};
    const connection={client:{connectionSettings:creds},raw:vi.fn().mockResolvedValue({rows:[observed]})};
    const db={connection,close:vi.fn()};
    const verify=vi.fn().mockResolvedValue({verified,inserted:7});
    const argv=process.argv;
    vi.resetModules();
    vi.doMock('node:child_process',()=>({execFileSync:stub}));
    vi.doMock('../db/dbFactory',()=>({initDatabase:async()=>({db,type:'postgres'})}));
    vi.doMock('../data-sync/ensureClose',()=>({ensureClose:verify}));
    vi.doMock('dotenv/config',()=>({}));
    const log=vi.spyOn(console,'log').mockImplementation(()=>{});
    const error=vi.spyOn(console,'error').mockImplementation(()=>{});
    const exit=vi.spyOn(process,'exit').mockImplementation((()=>undefined) as never);
    try {
      for(const key of ['PGHOST','PGHOSTADDR','PGPORT','PGUSER','PGDATABASE','DB_NAME','PGPASSWORD',
        'PGSERVICE','PGSERVICEFILE','PGSSLMODE','PGOPTIONS','CLAIR_CATCHUP_FUNDAMENTALS']) vi.stubEnv(key,'');
      vi.stubEnv('CLAIR_SYNC_MODE','full');
      vi.stubEnv('CLAIR_ALLOW_REMOTE_PG','1');
      vi.stubEnv('TEST_UNRELATED','private');
      const endpoint=host.startsWith('/')?'@/fixture?host='+host+'&port=57469':'@'+host+':57469/fixture';
      vi.stubEnv('DATABASE_URL','postgresql://lead:m2-pass-marker'+endpoint);
      if(conflict)vi.stubEnv(conflict,'different');
      process.argv=['node','catchup','--database','fixture',...enabled?['--with-fundamentals']:[]];
      await import('../cli/catchup');
      await vi.waitFor(()=>expect(exit).toHaveBeenCalledOnce());
      const output=[...log.mock.calls,...error.mock.calls].flat().join('\n');
      expect(output).not.toMatch(/m2-pass-marker|postgresql:|do not echo/);
      expect(db.close).toHaveBeenCalledOnce();
      const call=stub.mock.calls[0] as unknown as [string,string[],{env:NodeJS.ProcessEnv}]|undefined;
      return {receipt:JSON.parse(output.split('\n').at(-1)!),status:exit.mock.calls[0][0],call,verify};
    } finally {
      process.argv=argv;vi.unstubAllEnvs();log.mockRestore();error.mockRestore();exit.mockRestore();
      for(const mod of ['node:child_process','../db/dbFactory','../data-sync/ensureClose','dotenv/config'])vi.doUnmock(mod);
    }
  }
  it.each([['/private/tmp/m2-u',null],['127.0.0.1','127.0.0.1'],['[::1]','::1'],['localhost','127.0.0.1']] as const)(
    '限定到 %s 非默认端口，凭据不入参数、日志及远端开关',async(host,address)=>{
      const {receipt,status,call}=await invoke({host,address});
      expect(receipt).toMatchObject({verified:true,inserted:7,fundamentals:{attempted:true,ok:true,saved:1,retained:1,quarantined:1}});
      expect(status).toBe(0);
      expect(call?.[1].join(' ')).not.toMatch(/postgres|m2-pass-marker|fixture/);
      expect(call?.[2].env).toMatchObject({PGHOST:address??host,PGPORT:'57469',PGUSER:'lead',DB_NAME:'fixture',
        PGPASSWORD:'m2-pass-marker',CLAIR_LOCAL_PG_PIN:'a'.repeat(32)});
      for(const key of ['DATABASE_URL','TEST_UNRELATED','CLAIR_ALLOW_REMOTE_PG']) expect(call?.[2].env[key]).toBeUndefined();
    });
  it.each(['PGHOST','PGHOSTADDR','PGUSER','PGPORT','PGDATABASE','PGSERVICE','PGPASSWORD','DB_NAME'])('拒绝冲突 %s',async conflict=>{
    const {call,receipt}=await invoke({conflict});
    expect(call).toBeUndefined();
    expect(receipt).toMatchObject({verified:true,inserted:7,fundamentals:{attempted:false,ok:false}});
  });
  it('功能关闭或收盘未核准均不启动，外部地址、无法证实的实例与不同端点拒绝',async()=>{
    expect((await invoke({enabled:false})).call).toBeUndefined();
    expect((await invoke({verified:false})).call).toBeUndefined();
    const remote=await invoke({host:'192.0.2.1',address:'192.0.2.1'});
    expect(remote.call).toBeUndefined();expect(remote.verify).not.toHaveBeenCalled();
    expect((await invoke({host:'192.0.2.1',address:'127.0.0.1'})).call).toBeUndefined();
    expect((await invoke({invalid:true})).call).toBeUndefined();
  });
  it('失败保留收盘结果，拒绝传播子进程错误',async()=>{
    const {receipt,status}=await invoke({fail:true});
    expect(status).toBe(0);
    expect(receipt).toMatchObject({verified:true,inserted:7,fundamentals:{attempted:true,ok:false}});
  });
});
