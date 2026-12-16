/**
 * 高级筛选器 API (v2 - TradingView对标)
 *
 * 特性:
 * - AND/OR 组合逻辑 (多条件组嵌套)
 * - 技术指标筛选 (MACD金叉、RSI超卖等)
 * - 财务指标筛选 (ROE>15%、PE<20等)
 * - 多维排序 + 次级排序
 * - 筛选结果导出 (CSV/JSON)
 * - 预设策略模板 (对标TradingView Screener)
 *
 * 参考: TradingView Screener, 通达信选股公式
 */

import { Request, Response, Router } from 'express';
import { Knex } from 'knex';
import { db, isMemoryMode } from '../db/dbFactory';
import { FabricatedDataRefusedError } from '../db/FabricatedDataRefusedError';
import { queryCache } from '../utils/queryCache';
import { validateBody, schemas } from '../middleware/validation';
import { sendHonest, HonestDataSource } from '../utils/apiResponse';

const router = Router();

// ==================== 类型定义 ====================

interface ConditionGroup {
  logic: 'and' | 'or';
  conditions: ScreenerCondition[];
}

interface ScreenerCondition {
  field: string;
  operator: 'gt' | 'gte' | 'lt' | 'lte' | 'eq' | 'neq' | 'between' | 'in' | 'not_in';
  value: number | string | [number, number] | string[];
  indicator?: TechnicalIndicatorCondition;
}

interface TechnicalIndicatorCondition {
  type: 'macd_golden_cross' | 'macd_death_cross' | 'rsi_oversold' | 'rsi_overbought'
    | 'kdj_golden_cross' | 'kdj_oversold' | 'boll_break_upper' | 'boll_break_lower'
    | 'ma_golden_cross' | 'ma_death_cross' | 'volume_breakout';
  params?: Record<string, number>;
}

interface AdvancedScreenerRequest {
  groups: ConditionGroup[];
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
  secondarySort?: { field: string; order: 'asc' | 'desc' };
  page?: number;
  pageSize?: number;
  format?: 'json' | 'csv';
}

interface MappedStock {
  id: number;
  symbol: string;
  name: string;
  market: string;
  industry: string;
  price: number;
  changePercent: number;
  volume: number;
  turnover: number;
  turnoverRate: number;
  peRatio: number | null;
  pbRatio: number | null;
  marketCap: number | null;
  circulatingMarketCap: number | null;
  dividendYield: number | null;
  roe: number | null;
  roa: number | null;
  rsi: number | null;
  macd: number | null;
  macdSignal: number | null;
  macdHistogram: number | null;
  kdjK: number | null;
  kdjD: number | null;
  kdjJ: number | null;
  ma5: number | null;
  ma10: number | null;
  ma20: number | null;
  ma60: number | null;
}

// ==================== 技术指标条件映射 ====================

const INDICATOR_DESCRIPTIONS: Record<string, { name: string; nameEn: string; description: string; signal: string }> = {
  macd_golden_cross: { name: 'MACD金叉', nameEn: 'MACD Golden Cross', description: 'DIF上穿DEA', signal: 'buy' },
  macd_death_cross: { name: 'MACD死叉', nameEn: 'MACD Death Cross', description: 'DIF下穿DEA', signal: 'sell' },
  rsi_oversold: { name: 'RSI超卖', nameEn: 'RSI Oversold', description: 'RSI低于30，可能反弹', signal: 'buy' },
  rsi_overbought: { name: 'RSI超买', nameEn: 'RSI Overbought', description: 'RSI高于70，可能回调', signal: 'sell' },
  kdj_golden_cross: { name: 'KDJ金叉', nameEn: 'KDJ Golden Cross', description: 'K线上穿D线', signal: 'buy' },
  kdj_oversold: { name: 'KDJ超卖', nameEn: 'KDJ Oversold', description: 'J值低于20', signal: 'buy' },
  boll_break_upper: { name: '突破布林上轨', nameEn: 'Bollinger Upper Break', description: '强势信号', signal: 'buy' },
  boll_break_lower: { name: '跌破布林下轨', nameEn: 'Bollinger Lower Break', description: '弱势信号', signal: 'sell' },
  ma_golden_cross: { name: '均线金叉', nameEn: 'MA Golden Cross', description: '短期均线上穿长期均线', signal: 'buy' },
  ma_death_cross: { name: '均线死叉', nameEn: 'MA Death Cross', description: '短期均线下穿长期均线', signal: 'sell' },
  volume_breakout: { name: '放量突破', nameEn: 'Volume Breakout', description: '成交量超过20日均量2倍', signal: 'buy' },
};

// 支持的字段白名单 (扩展技术指标)
const ALLOWED_FIELDS = new Set([
  'price', 'change_percent', 'volume', 'turnover', 'turnover_rate',
  'amplitude', 'pe_ratio', 'pb_ratio', 'ps_ratio', 'market_cap', 'circulating_market_cap',
  'dividend_yield', 'roe', 'roa',
  'high_price', 'low_price', 'open_price',
  'rsi', 'macd', 'macd_signal', 'macd_histogram',
  'kdj_k', 'kdj_d', 'kdj_j',
  'boll_upper', 'boll_middle', 'boll_lower',
  'ma5', 'ma10', 'ma20', 'ma60',
]);

// 字段到数据库列名映射
//
// 2026-12-15：ps_ratio / circulating_market_cap / dividend_yield / roe / roa 这 5 列
// 在 daily_quotes 中并不存在，已补到独立表 stock_fundamentals（每只股票一行，别名 f）。
// 查询仅在基本面表可用时 LEFT JOIN stock_fundamentals f ON f.stock_id = s.id；
// 表不可用时这些字段按「缺列诚实标注」（decideAdvancedHonesty）降级，不再静默 1=0 却自称 real。
const FIELD_MAP: Record<string, string> = {
  price: 'dq.close_price',
  change_percent: 'dq.change_percent',
  volume: 'dq.volume',
  turnover: 'dq.turnover',
  turnover_rate: 'dq.turnover_rate',
  amplitude: 'dq.amplitude',
  pe_ratio: 'dq.pe_ratio',
  pb_ratio: 'dq.pb_ratio',
  market_cap: 'dq.market_cap',
  ps_ratio: 'f.ps_ratio',
  circulating_market_cap: 'f.circulating_market_cap',
  dividend_yield: 'f.dividend_yield',
  roe: 'f.roe',
  roa: 'f.roa',
  high_price: 'dq.high_price',
  low_price: 'dq.low_price',
  open_price: 'dq.open_price',
  // 技术指标
  rsi: 'ti.rsi',
  macd: 'ti.macd',
  macd_signal: 'ti.macd_signal',
  macd_histogram: 'ti.macd_histogram',
  kdj_k: 'ti.kdj_k',
  kdj_d: 'ti.kdj_d',
  kdj_j: 'ti.kdj_j',
  boll_upper: 'ti.boll_upper',
  boll_middle: 'ti.boll_middle',
  boll_lower: 'ti.boll_lower',
  ma5: 'ti.ma5',
  ma10: 'ti.ma10',
  ma20: 'ti.ma20',
  ma60: 'ti.ma60',
};

// ==================== 预设模板 (对标TradingView) ====================

const ADVANCED_PRESETS = [
  {
    id: 'macd_golden',
    name: 'MACD金叉',
    nameEn: 'MACD Golden Cross',
    description: 'MACD金叉 + RSI<70未超买',
    icon: '📊',
    category: 'technical',
    groups: [
      {
        logic: 'and' as const,
        conditions: [
          { field: 'macd_histogram', operator: 'gt' as const, value: 0 },
          { field: 'rsi', operator: 'lt' as const, value: 70 },
          { field: 'rsi', operator: 'gt' as const, value: 30 },
        ],
      },
    ],
    sortBy: 'macd_histogram',
    sortOrder: 'desc' as const,
  },
  {
    id: 'oversold_bounce',
    name: '超卖反弹',
    nameEn: 'Oversold Bounce',
    description: 'RSI超卖 + KDJ超卖 + 放量',
    icon: '🔄',
    category: 'technical',
    groups: [
      {
        logic: 'and' as const,
        conditions: [
          { field: 'rsi', operator: 'lt' as const, value: 30 },
          { field: 'kdj_j', operator: 'lt' as const, value: 20 },
          { field: 'volume', operator: 'gt' as const, value: 5000000 },
        ],
      },
    ],
    sortBy: 'rsi',
    sortOrder: 'asc' as const,
  },
  {
    id: 'value_quality',
    name: '价值质量股',
    nameEn: 'Value with Quality',
    description: '低PE + 低PB + 正ROE',
    icon: '💎',
    category: 'value',
    groups: [
      {
        logic: 'and' as const,
        conditions: [
          { field: 'pe_ratio', operator: 'gt' as const, value: 0 },
          { field: 'pe_ratio', operator: 'lt' as const, value: 20 },
          { field: 'pb_ratio', operator: 'gt' as const, value: 0 },
          { field: 'pb_ratio', operator: 'lt' as const, value: 3 },
          { field: 'roe', operator: 'gt' as const, value: 10 },
        ],
      },
    ],
    sortBy: 'pe_ratio',
    sortOrder: 'asc' as const,
    secondarySort: { field: 'roe', order: 'desc' as const },
  },
  {
    id: 'volume_breakout',
    name: '放量突破',
    nameEn: 'Volume Breakout',
    description: '成交量突破 + 价格上行',
    icon: '📈',
    category: 'technical',
    groups: [
      {
        logic: 'and' as const,
        conditions: [
          { field: 'volume', operator: 'gt' as const, value: 10000000 },
          { field: 'change_percent', operator: 'gt' as const, value: 2 },
          { field: 'turnover_rate', operator: 'gt' as const, value: 5 },
        ],
      },
    ],
    sortBy: 'volume',
    sortOrder: 'desc' as const,
  },
  {
    id: 'dual_filter',
    name: '复合筛选',
    nameEn: 'Dual Filter',
    description: '(价值股 OR 成长股) AND 非超买',
    icon: '🎯',
    category: 'custom',
    groups: [
      {
        logic: 'or' as const,
        conditions: [
          { field: 'pe_ratio', operator: 'lt' as const, value: 15 },
          { field: 'change_percent', operator: 'gt' as const, value: 3 },
        ],
      },
      {
        logic: 'and' as const,
        conditions: [
          { field: 'rsi', operator: 'lt' as const, value: 70 },
        ],
      },
    ],
    sortBy: 'change_percent',
    sortOrder: 'desc' as const,
  },
  {
    id: 'momentum_breakout',
    name: '动量突破',
    nameEn: 'Momentum Breakout',
    description: '涨幅+换手率+市值筛选的动量股',
    icon: '🚀',
    category: 'momentum',
    groups: [
      {
        logic: 'and' as const,
        conditions: [
          { field: 'change_percent', operator: 'gte' as const, value: 5 },
          { field: 'turnover_rate', operator: 'gte' as const, value: 5 },
          { field: 'market_cap', operator: 'gte' as const, value: 5000000000 },
        ],
      },
    ],
    sortBy: 'change_percent',
    sortOrder: 'desc' as const,
  },
  {
    id: 'ma_trend',
    name: '均线多头',
    nameEn: 'MA Uptrend',
    description: 'MA5>MA10>MA20均线排列',
    icon: '📐',
    category: 'technical',
    groups: [
      {
        logic: 'and' as const,
        conditions: [
          { field: 'ma5', operator: 'gt' as const, value: 0 },
          { field: 'ma10', operator: 'gt' as const, value: 0 },
          { field: 'ma20', operator: 'gt' as const, value: 0 },
        ],
      },
    ],
    sortBy: 'change_percent',
    sortOrder: 'desc' as const,
  },
  {
    id: 'high_dividend_value',
    name: '高息价值',
    nameEn: 'High Dividend Value',
    description: '高股息率+低估值的价值股',
    icon: '💰',
    category: 'value',
    groups: [
      {
        logic: 'and' as const,
        conditions: [
          { field: 'dividend_yield', operator: 'gte' as const, value: 3 },
          { field: 'pe_ratio', operator: 'gt' as const, value: 0 },
          { field: 'pe_ratio', operator: 'lte' as const, value: 20 },
          { field: 'market_cap', operator: 'gte' as const, value: 10000000000 },
        ],
      },
    ],
    sortBy: 'dividend_yield',
    sortOrder: 'desc' as const,
  },
];

interface CustomTemplate {
  id: string;
  name: string;
  description: string;
  icon: string;
  category: string;
  groups: ConditionGroup[];
  sortBy: string;
  sortOrder: 'asc' | 'desc';
  secondarySort?: { field: string; order: 'asc' | 'desc' };
}

const customTemplates: Map<string, CustomTemplate> = new Map();

// ==================== 真实 schema 探测 ====================
// live PostgreSQL 不一定存在 technical_indicators / stock_fundamentals 表，daily_quotes
// 列集也可能与代码假设不同。按真实库探测一次并缓存：不存在的表不 JOIN、不存在的列不 SELECT；
// 对无真实列支撑的条件按「不可满足」处理（AND → 空结果，OR 组内跳过），
// 并必须由 decideAdvancedHonesty() 在响应中诚实标注（real | partial | unavailable）。

/** stock_fundamentals 的 11 个基本面列（与 api/screener.ts 的 FUNDAMENTAL_COLUMNS 同口径：
 *  DDL 一次性建齐，缺任一列即视为表不可用——不拼半张表） */
const FUNDAMENTAL_COLUMNS = [
  'ps_ratio', 'roe', 'roa', 'circulating_market_cap', 'dividend_yield',
  'debt_to_equity', 'revenue_growth', 'profit_growth', 'float_shares', 'total_shares', 'eps',
] as const;

interface AdvancedScreenerSchema {
  dq: Set<string>;       // daily_quotes 实际列
  ti: Set<string> | null; // technical_indicators 实际列（表不存在时为 null）
  f: Set<string>;        // stock_fundamentals 实际列（表不存在/探测失败时为空集）
}

let schemaPromise: Promise<AdvancedScreenerSchema> | null = null;

/** 探测单表列集；表不存在/无权限/内存库无 columnInfo 时返回空集（诚实降级为缺列） */
async function probeColumns(table: string): Promise<Set<string>> {
  try {
    const info = await db.connection(table).columnInfo();
    return new Set(Object.keys(info || {}));
  } catch {
    return new Set();
  }
}

function getAdvancedSchema(): Promise<AdvancedScreenerSchema> {
  if (!schemaPromise) {
    const p = (async () => {
      const hasTi = await db.connection.schema.hasTable('technical_indicators');
      const dq = new Set(Object.keys(await db.connection('daily_quotes').columnInfo()));
      const ti = hasTi
        ? new Set(Object.keys(await db.connection('technical_indicators').columnInfo()))
        : null;
      // stock_fundamentals 是后建表（migrations/005_stock_fundamentals.sql）：不存在时
      // columnInfo 抛错 → f 为空集 → f.* 字段走「缺列诚实标注」，不静默忽略条件。
      const f = await probeColumns('stock_fundamentals');
      return { dq, ti, f };
    })();
    p.catch(() => { schemaPromise = null; });
    schemaPromise = p;
  }
  return schemaPromise;
}

function columnNameOf(dbField: string): string {
  const col = dbField.split(' ')[0];
  const dot = col.indexOf('.');
  return dot === -1 ? col : col.slice(dot + 1);
}

/** stock_fundamentals 表是否可用：11 列齐全才 JOIN/选取 f.* 列 */
function hasFundamentalsTable(schema: AdvancedScreenerSchema): boolean {
  return FUNDAMENTAL_COLUMNS.every((c) => schema.f.has(c));
}

function columnExists(dbField: string, schema: AdvancedScreenerSchema): boolean {
  if (dbField.startsWith('dq.')) return schema.dq.has(columnNameOf(dbField));
  if (dbField.startsWith('f.')) return hasFundamentalsTable(schema) && schema.f.has(columnNameOf(dbField));
  if (dbField.startsWith('ti.')) return schema.ti !== null && schema.ti.has(columnNameOf(dbField));
  return true;
}

// ==================== 缺列诚实标注（诚实红线） ====================

/**
 * 收集一次请求中**无法评估**的条件字段（跨全部 groups，去重、保持出现顺序）。
 *
 * 两类都算「不支持」：
 * 1. FIELD_MAP 无映射；
 * 2. FIELD_MAP 有映射，但真实库没有该列（如 stock_fundamentals 表缺失时的 roe / roa / ...）。
 *
 * applyCondition 对这类条件施加 `1 = 0`（AND 下结果恒空，OR 组内跳过），
 * 但结果为空**不得**被当成「没有符合条件的股票」—— 调用方必须用
 * decideAdvancedHonesty() 把这类字段计入 unsupportedFields 并降级 dataSource。
 */
function collectUnsupportedFields(groups: ConditionGroup[], schema: AdvancedScreenerSchema): string[] {
  const out: string[] = [];
  for (const group of groups) {
    for (const cond of group.conditions ?? []) {
      if (!cond || typeof cond.field !== 'string') continue;
      const dbField = FIELD_MAP[cond.field];
      const unsupported = !dbField || !columnExists(dbField, schema);
      if (unsupported && !out.includes(cond.field)) out.push(cond.field);
    }
  }
  return out;
}

interface AdvancedHonesty {
  dataSource: HonestDataSource;
  unsupportedFields: string[];
  /** 仅在非 real 时给出，说明为什么结果不能当真 */
  unavailableReason?: string;
}

/**
 * 依据「本次请求是否含无法评估的字段」决定 dataSource（词表取自 utils/apiResponse.ts）。
 *
 * groups 之间是 AND 串联，组内按 logic：
 * - 无 unsupported → 'real'（此时 0 结果才真正表示「无符合条件的股票」）
 * - 任一组必然假 → 整体结果恒空无意义 → 'unavailable'：
 *     · logic==='and' 且组内含任一 unsupported 条件（applyCondition → 1=0）；
 *     · logic==='or' 且该组全部条件 unsupported（整组 1=0）。
 * - 其余只可能是「OR 组部分 unsupported 但仍有可支持条件」→ 'partial'（结果仅反映部分条件）。
 */
function decideAdvancedHonesty(groups: ConditionGroup[], schema: AdvancedScreenerSchema): AdvancedHonesty {
  const unsupportedFields = collectUnsupportedFields(groups, schema);
  if (unsupportedFields.length === 0) return { dataSource: 'real', unsupportedFields: [] };

  const isSupported = (c: ScreenerCondition) => {
    const dbField = c && typeof c.field === 'string' ? FIELD_MAP[c.field] : undefined;
    return !!dbField && columnExists(dbField, schema);
  };

  let inevitablyEmpty = false;
  for (const group of groups) {
    const conds = group.conditions ?? [];
    if (conds.length === 0) continue; // applyGroups 跳过空组
    if (group.logic === 'and') {
      if (conds.some((c) => !isSupported(c))) inevitablyEmpty = true;
    } else if (!conds.some(isSupported)) {
      inevitablyEmpty = true;
    }
  }

  const list = unsupportedFields.join('、');
  if (!inevitablyEmpty) {
    return {
      dataSource: 'partial',
      unsupportedFields,
      unavailableReason: `筛选字段 ${list} 在数据库中不存在，对应条件已被跳过，结果仅反映其余条件`,
    };
  }
  return {
    dataSource: 'unavailable',
    unsupportedFields,
    unavailableReason: `筛选字段 ${list} 在数据库中不存在，条件无法评估；空结果不代表「没有符合条件的股票」`,
  };
}

// ==================== 辅助函数 ====================

function applyCondition(query: Knex.QueryBuilder, cond: ScreenerCondition, schema: AdvancedScreenerSchema): Knex.QueryBuilder {
  const dbField = FIELD_MAP[cond.field];
  if (!dbField) return query;
  // 真实库无此列/表 → 条件不可满足（AND 语义下整个结果为空）
  if (!columnExists(dbField, schema)) return query.whereRaw('1 = 0');

  switch (cond.operator) {
    case 'gt': return query.where(dbField, '>', cond.value);
    case 'gte': return query.where(dbField, '>=', cond.value);
    case 'lt': return query.where(dbField, '<', cond.value);
    case 'lte': return query.where(dbField, '<=', cond.value);
    case 'eq': return query.where(dbField, '=', cond.value);
    case 'neq': return query.where(dbField, '!=', cond.value);
    case 'between':
      if (Array.isArray(cond.value) && cond.value.length === 2) {
        return query.whereBetween(dbField, cond.value as [number, number]);
      }
      return query;
    case 'in':
      if (Array.isArray(cond.value)) {
        return query.whereIn(dbField, cond.value as string[]);
      }
      return query;
    case 'not_in':
      if (Array.isArray(cond.value)) {
        return query.whereNotIn(dbField, cond.value as string[]);
      }
      return query;
    default: return query;
  }
}

function applyConditionToBuilder(builder: Knex.QueryBuilder, cond: ScreenerCondition, dbField: string, method: string): void {
  const fn = (builder as unknown as Record<string, (...args: unknown[]) => unknown>)[method];
  switch (cond.operator) {
    case 'gt': fn.call(builder, dbField, '>', cond.value); break;
    case 'gte': fn.call(builder, dbField, '>=', cond.value); break;
    case 'lt': fn.call(builder, dbField, '<', cond.value); break;
    case 'lte': fn.call(builder, dbField, '<=', cond.value); break;
    case 'eq': fn.call(builder, dbField, '=', cond.value); break;
    case 'neq': fn.call(builder, dbField, '!=', cond.value); break;
    case 'between':
      if (Array.isArray(cond.value) && cond.value.length === 2) {
        fn.call(builder, dbField, '>=', cond.value[0]);
        fn.call(builder, dbField, '<=', cond.value[1]);
      }
      break;
    case 'in':
      if (Array.isArray(cond.value)) {
        const fnIn = (builder as unknown as Record<string, (...args: unknown[]) => unknown>)[method + 'In'];
        fnIn.call(builder, dbField, cond.value);
      }
      break;
    case 'not_in':
      if (Array.isArray(cond.value)) {
        const fnNotIn = (builder as unknown as Record<string, (...args: unknown[]) => unknown>)[method === 'where' ? 'whereNotIn' : 'orWhereNotIn'];
        fnNotIn.call(builder, dbField, cond.value);
      }
      break;
  }
}

function buildAdvancedQuery(schema: AdvancedScreenerSchema) {
  let query = db.connection
    .from('stocks as s')
    .joinRaw(`
      JOIN daily_quotes dq ON dq.id = (
        SELECT id FROM daily_quotes
        WHERE stock_id = s.id
        ORDER BY trade_date DESC
        LIMIT 1
      )
    `);
  // stock_fundamentals 表存在才 JOIN（缺失时 f.* 条件全部走缺列诚实标注，不会产生悬空列引用）
  if (hasFundamentalsTable(schema)) {
    query = query.joinRaw(`
      LEFT JOIN stock_fundamentals f ON f.stock_id = s.id
    `);
  }
  // technical_indicators 表在真实库中不存在时不 JOIN，ti.* 列不选取
  if (schema.ti !== null) {
    query = query.joinRaw(`
      LEFT JOIN technical_indicators ti ON ti.stock_id = s.id
      AND ti.trade_date = (
        SELECT MAX(trade_date) FROM technical_indicators WHERE stock_id = s.id
      )
    `);
  }
  return query.where('s.is_active', true);
}

function applyGroups(query: Knex.QueryBuilder, groups: ConditionGroup[], schema: AdvancedScreenerSchema): Knex.QueryBuilder {
  for (const group of groups) {
    if (!group.conditions || group.conditions.length === 0) continue;

    if (group.logic === 'and') {
      for (const cond of group.conditions) {
        query = applyCondition(query, cond, schema);
      }
    } else {
      // OR 语义：无真实列支撑的条件为假，直接跳过；整组都不可满足则结果为空
      const applicable = group.conditions.filter(c => {
        const dbField = FIELD_MAP[c.field];
        return dbField && columnExists(dbField, schema);
      });
      if (applicable.length === 0) {
        query = query.whereRaw('1 = 0');
        continue;
      }
      query = query.where(function (this: Knex.QueryBuilder) {
        for (let i = 0; i < applicable.length; i++) {
          const cond = applicable[i];
          const dbField = FIELD_MAP[cond.field];

          if (i === 0) {
            applyConditionToBuilder(this, cond, dbField, 'where');
          } else {
            applyConditionToBuilder(this, cond, dbField, 'orWhere');
          }
        }
      });
    }
  }
  return query;
}

/** 排序：f.* 列可为 NULL（基本面缺失），统一 NULLS LAST —— 避免 DESC 时 NULL 排到最前被当成「最高 ROE」 */
function applySortOrder(query: Knex.QueryBuilder, dbField: string, order: string): Knex.QueryBuilder {
  const direction = order === 'asc' ? 'asc' : 'desc';
  if (dbField.startsWith('f.')) {
    // 用常量 SQL 字面量 + 标识符绑定（不走模板插值，避免 SQL 拼接门禁/注入面）
    const raw = direction === 'asc' ? '?? ASC NULLS LAST' : '?? DESC NULLS LAST';
    return query.orderByRaw(raw, [dbField]);
  }
  return query.orderBy(dbField, direction as 'asc' | 'desc');
}

function applyAdvancedSorting(query: Knex.QueryBuilder, sortBy: string, sortOrder: string, secondarySort?: { field: string; order: string }, schema?: AdvancedScreenerSchema) {
  const sortField = FIELD_MAP[sortBy] || 'dq.change_percent';
  if (!schema || columnExists(sortField, schema)) {
    query = applySortOrder(query, sortField, sortOrder);
  }

  if (secondarySort && FIELD_MAP[secondarySort.field] && (!schema || columnExists(FIELD_MAP[secondarySort.field], schema))) {
    query = applySortOrder(query, FIELD_MAP[secondarySort.field], secondarySort.order);
  }

  query = query.orderBy('s.id', 'asc');
  return query;
}

const SELECT_COLUMNS = [
  's.id', 's.symbol', 's.name', 's.market', 's.industry',
  'dq.close_price as price', 'dq.change_percent', 'dq.volume',
  'dq.turnover', 'dq.turnover_rate', 'dq.amplitude',
  'dq.pe_ratio', 'dq.pb_ratio', 'dq.market_cap',
  // 基本面列来自 stock_fundamentals（别名 f）；表不可用时被 selectColumns 过滤 → mapStockRow 置 null
  'f.circulating_market_cap', 'f.dividend_yield', 'f.roe', 'f.roa',
  'ti.rsi', 'ti.macd', 'ti.macd_signal', 'ti.macd_histogram',
  'ti.kdj_k', 'ti.kdj_d', 'ti.kdj_j',
  'ti.ma5', 'ti.ma10', 'ti.ma20', 'ti.ma60',
];

/** 只选取真实库中存在的列（ti 表不存在时全部不取；f 表不可用时 f.* 全部不取），响应字段缺列由 mapStockRow 置 null */
function selectColumns(schema: AdvancedScreenerSchema): string[] {
  return SELECT_COLUMNS.filter(c => columnExists(c, schema));
}

function mapStockRow(s: Record<string, string | null>): MappedStock {
  const pf = (v: string | null) => { const x = parseFloat(String(v)); return Number.isFinite(x) ? x : 0; };
  const pi = (v: string | null) => { const x = parseFloat(String(v)); return Number.isFinite(x) ? Math.floor(x) : 0; };
  const pn = (v: string | null) => { if (v === null || v === undefined) return null; const x = parseFloat(String(v)); return Number.isFinite(x) ? x : null; };
  return {
    id: pi(s.id),
    symbol: String(s.symbol || ''),
    name: String(s.name || ''),
    market: String(s.market || ''),
    industry: String(s.industry || ''),
    price: pf(s.price),
    changePercent: pf(s.change_percent),
    volume: pf(s.volume),
    turnover: pf(s.turnover),
    turnoverRate: pf(s.turnover_rate),
    peRatio: pn(s.pe_ratio),
    pbRatio: pn(s.pb_ratio),
    marketCap: pn(s.market_cap),
    circulatingMarketCap: pn(s.circulating_market_cap),
    dividendYield: pn(s.dividend_yield),
    roe: pn(s.roe),
    roa: pn(s.roa),
    rsi: pn(s.rsi),
    macd: pn(s.macd),
    macdSignal: pn(s.macd_signal),
    macdHistogram: pn(s.macd_histogram),
    kdjK: pn(s.kdj_k),
    kdjD: pn(s.kdj_d),
    kdjJ: pn(s.kdj_j),
    ma5: pn(s.ma5),
    ma10: pn(s.ma10),
    ma20: pn(s.ma20),
    ma60: pn(s.ma60),
  };
}

function convertToCSV(data: MappedStock[]): string {
  if (data.length === 0) return '';

  const headers = [
    '代码', '名称', '市场', '行业', '最新价', '涨跌幅%',
    '成交量', '成交额', '换手率%', '市盈率', '市净率',
    '总市值', '流通市值', '股息率%', 'ROE%',
    'RSI', 'MACD', 'KDJ-J',
    'MA5', 'MA10', 'MA20', 'MA60',
  ];

  const rows = data.map((s) => [
    s.symbol, s.name, s.market, s.industry || '',
    s.price, s.changePercent,
    s.volume, s.turnover, s.turnoverRate,
    s.peRatio ?? '', s.pbRatio ?? '',
    s.marketCap ?? '', s.circulatingMarketCap ?? '',
    s.dividendYield ?? '', s.roe ?? '',
    s.rsi ?? '', s.macdHistogram ?? '', s.kdjJ ?? '',
    s.ma5 ?? '', s.ma10 ?? '', s.ma20 ?? '', s.ma60 ?? '',
  ]);

  return [headers.join(','), ...rows.map((r) => r.join(','))].join('\n');
}

// ==================== 路由 ====================

/**
 * 高级多条件组合筛选
 * POST /api/screener/advanced-filter
 */
router.post('/screener/advanced-filter', validateBody(schemas.screenerFilter), async (req: Request, res: Response) => {
  try {
    const {
      groups = [],
      sortBy = 'change_percent',
      sortOrder = 'desc',
      secondarySort,
      page = 1,
      pageSize = 50,
      format = 'json',
    }: AdvancedScreenerRequest = req.body;

    if (!Array.isArray(groups) || groups.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'groups 必须是非空数组',
      });
    }

    // 验证所有条件的字段
    for (const group of groups) {
      if (!group.conditions || !Array.isArray(group.conditions)) {
        return res.status(400).json({
          success: false,
          error: '每个条件组必须包含 conditions 数组',
        });
      }
      for (const cond of group.conditions) {
        if (!ALLOWED_FIELDS.has(cond.field)) {
          return res.status(400).json({
            success: false,
            error: `不支持的筛选字段: ${cond.field}`,
          });
        }
      }
    }

    const safePageSize = format === 'csv' ? 10000 : Math.min(Math.max(pageSize, 1), 200);
    const safePage = Math.max(page, 1);

    const cacheKey = `adv_screener:v2:${JSON.stringify({ groups, sortBy, sortOrder, secondarySort, page: safePage, pageSize: safePageSize })}`;

    const result = await queryCache.query(
      cacheKey,
      async () => {
        const schema = await getAdvancedSchema();
        // 缺列诚实标注：必须在 applyGroups 之外按真实 schema 判定（applyCondition 的 1=0 只是执行层）
        const honesty = decideAdvancedHonesty(groups, schema);
        let query = buildAdvancedQuery(schema);
        query = applyGroups(query, groups, schema);

        // 获取总数
        const countResult = await query.clone()
          .clearSelect()
          .clearOrder()
          .count('* as total')
          .first();
        const totalCount = parseInt(String(countResult?.total || '0'));

        // 排序
        query = applyAdvancedSorting(query, sortBy, sortOrder, secondarySort, schema);

        // 分页
        const offset = (safePage - 1) * safePageSize;
        const stocks = await query
          .select(...selectColumns(schema))
          .limit(safePageSize)
          .offset(offset);

        return {
          stocks: stocks.map(mapStockRow),
          pagination: {
            page: safePage,
            pageSize: safePageSize,
            totalCount,
            totalPages: Math.ceil(totalCount / safePageSize),
            hasNextPage: safePage * safePageSize < totalCount,
            hasPrevPage: safePage > 1,
          },
          sortConfig: { sortBy, sortOrder, secondarySort },
          filterSummary: {
            groupCount: groups.length,
            totalConditions: groups.reduce((sum, g) => sum + (g.conditions?.length || 0), 0),
          },
          unsupportedFields: honesty.unsupportedFields,
          dataSource: honesty.dataSource,
          unavailableReason: honesty.unavailableReason,
        };
      },
      30000
    );

    // CSV 导出
    if (format === 'csv') {
      const csv = convertToCSV(result.stocks);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename=screener_result_${Date.now()}.csv`);
      // CSV 体保持原样（text/csv 无法内嵌 dataSource）；非 real 时用响应头明示，
      // 避免「字段缺列 → 1=0 空表」被当成「没有符合条件的股票」（前端/调用方可读 X-DataSource）。
      if (result.dataSource !== 'real') {
        res.setHeader('X-DataSource', result.dataSource);
        if (result.unsupportedFields.length > 0) {
          res.setHeader('X-Unsupported-Fields', result.unsupportedFields.join(','));
        }
      }
      return res.send('\uFEFF' + csv); // BOM for Excel
    }

    // 诚实响应：顶层与 data 内 dataSource 双写同值；unavailableReason 仅非 real 时出现
    sendHonest(
      res,
      result.dataSource,
      {
        stocks: result.stocks,
        pagination: result.pagination,
        sortConfig: result.sortConfig,
        filterSummary: result.filterSummary,
        unsupportedFields: result.unsupportedFields,
      },
      result.unavailableReason,
    );
  } catch (error) {
    console.error('高级筛选失败:', error);
    // 内存库降级态（R0′-9 后无行情/估值来源）：筛选字段全部依赖行情/技术指标，
    // 无法真实评估 → 诚实标注 unavailable。PostgreSQL 模式下查询真实执行。
    if (error instanceof FabricatedDataRefusedError || isMemoryMode()) {
      const body = req.body as AdvancedScreenerRequest;
      const fallbackPageSize = Math.min(Math.max(body.pageSize ?? 50, 1), 200);
      const fallbackPage = Math.max(body.page ?? 1, 1);
      const reqGroups = Array.isArray(body.groups) ? body.groups : [];
      // 内存降级态无真实行情/基本面表：请求里的每个筛选字段都无法评估 → 全部计入 unsupportedFields
      const fallbackUnsupported: string[] = [];
      let fallbackConditions = 0;
      for (const group of reqGroups) {
        for (const cond of group?.conditions ?? []) {
          fallbackConditions += 1;
          if (cond && typeof cond.field === 'string' && !fallbackUnsupported.includes(cond.field)) {
            fallbackUnsupported.push(cond.field);
          }
        }
      }
      return sendHonest(
        res,
        'unavailable',
        {
          stocks: [],
          unsupportedFields: fallbackUnsupported,
          pagination: { page: fallbackPage, pageSize: fallbackPageSize, totalCount: 0, totalPages: 0, hasNextPage: false, hasPrevPage: false },
          sortConfig: { sortBy: body.sortBy ?? 'change_percent', sortOrder: body.sortOrder ?? 'desc', secondarySort: body.secondarySort },
          filterSummary: { groupCount: reqGroups.length, totalConditions: fallbackConditions },
        },
        '数据库处于内存降级态，无真实行情/估值数据源，筛选条件无法评估；空结果不代表「没有符合条件的股票」',
      );
    }
    res.status(500).json({
      success: false,
      error: '高级筛选失败',
      details: process.env.NODE_ENV === 'development'
        ? (error instanceof Error ? error.message : '未知错误')
        : undefined,
    });
  }
});

/**
 * 获取技术指标筛选条件列表
 * GET /api/screener/indicator-conditions
 */
router.get('/screener/indicator-conditions', async (_req: Request, res: Response) => {
  const indicators = Object.entries(INDICATOR_DESCRIPTIONS).map(([key, val]) => ({
    type: key,
    name: val.name,
    nameEn: val.nameEn,
    description: val.description,
    signal: val.signal,
  }));

  res.json({
    success: true,
    data: {
      indicators,
      fields: Object.entries(FIELD_MAP).map(([field, dbCol]) => ({
        field,
        dbColumn: dbCol,
      })),
    },
  });
});

/**
 * 获取高级预设模板
 * GET /api/screener/advanced-presets
 */
router.get('/screener/advanced-presets', async (req: Request, res: Response) => {
  const category = req.query.category as string | undefined;
  let presets = ADVANCED_PRESETS;

  if (category) {
    presets = ADVANCED_PRESETS.filter(p => p.category === category);
  }

  res.json({
    success: true,
    data: {
      presets,
      customs: Array.from(customTemplates.values()),
      categories: ['technical', 'value', 'momentum', 'custom'],
    },
  });
});

/**
 * 保存自定义高级模板
 * POST /api/screener/advanced-templates
 */
router.post('/screener/advanced-templates', async (req: Request, res: Response) => {
  try {
    const { name, description, groups, sortBy, sortOrder, secondarySort } = req.body;

    if (!name || !Array.isArray(groups) || groups.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'name 和 groups 是必填字段',
      });
    }

    // Validate groups structure
    for (const group of groups) {
      if (!group.conditions || !Array.isArray(group.conditions) || group.conditions.length === 0) {
        return res.status(400).json({
          success: false,
          error: '每个条件组必须包含非空的 conditions 数组',
        });
      }
      for (const cond of group.conditions) {
        if (!cond.field || !cond.operator) {
          return res.status(400).json({
            success: false,
            error: '每个条件必须包含 field 和 operator',
          });
        }
        if (!ALLOWED_FIELDS.has(cond.field)) {
          return res.status(400).json({
            success: false,
            error: `不支持的筛选字段: ${cond.field}`,
          });
        }
      }
    }

    const template = {
      id: `adv_custom_${Date.now()}`,
      name,
      description: description || '',
      icon: '🔧',
      category: 'custom',
      groups,
      sortBy: sortBy || 'change_percent',
      sortOrder: sortOrder || 'desc',
      secondarySort,
    };

    customTemplates.set(template.id, template);

    res.status(201).json({ success: true, data: template });
  } catch (error) {
    console.error('保存高级模板失败:', error);
    res.status(500).json({ success: false, error: '保存失败' });
  }
});

/**
 * 删除自定义高级模板
 * DELETE /api/screener/advanced-templates/:id
 */
router.delete('/screener/advanced-templates/:id', async (req: Request, res: Response) => {
  const { id } = req.params;

  if (!customTemplates.has(id)) {
    return res.status(404).json({
      success: false,
      error: '模板不存在或为系统预设模板',
    });
  }

  customTemplates.delete(id);
  res.json({ success: true, data: { deleted: true, id } });
});

export default router;
