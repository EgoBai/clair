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
import { applyFieldCoverage, screeningColumns, screeningQuote, screeningQuoteJoin, coverageFor, evidenceColumns, fundamentalJoin, withSnapshot } from '../utils/fundamentalEvidence';
import { fundamentalKeys, fundamentals } from '@shared/fundamentals';
import { quoteNumber } from '../utils/quoteNumber';
import { filterBy, marketCapYuan, screeningEvidence } from '../utils/screenerValues';
import { catalogAuth, templateStore } from '../db/screenerTemplates';
import { authMiddleware } from '../middleware/auth';
import { validateBody, schemas } from '../middleware/validation';
import { sendHonest, HonestDataSource } from '../utils/apiResponse';
import { readScreeningClock, describeScreeningClock } from '../services/fundamentalFreshness';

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
  allowPriorSnapshot?: boolean;
}

interface MappedStock extends ReturnType<typeof screeningEvidence> {
  screeningQuote?: ReturnType<typeof screeningQuote>;
  fundamentalsAsOf?: string | null;
  fundamentalsLagDays?: number | null;
  id: number;
  symbol: string;
  name: string;
  market: string;
  industry: string;
  price: number | null;
  changePercent: number | null;
  volume: number | null;
  turnover: number | null;
  turnoverRate: number | null;
  amplitude: number | null;
  peRatio: number | null;
  pbRatio: number | null;
  marketCap: number | null;
  circulatingMarketCap: number | null;
  dividendYield: number | null;
  roe: number | null;
  roa: number | null;
  eps: number | null;
  psRatio: number | null;
  debtToEquity: number | null;
  debtToAssetRatio: number | null;
  revenueGrowth: number | null;
  profitGrowth: number | null;
  floatShares: number | null;
  totalShares: number | null;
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
  ...fundamentalKeys,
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
  eps:'f.eps', debt_to_equity:'f.debt_to_equity', revenue_growth:'f.revenue_growth',
  profit_growth:'f.profit_growth', float_shares:'f.float_shares', total_shares:'f.total_shares',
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

function isFundamentalField(field: string): boolean {
  return FIELD_MAP[field]?.startsWith('f.') ?? false;
}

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
    description: '近一年税前现金股息率与同日估值，缺记录或涉及送转时不入选',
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

const customTemplates = templateStore<CustomTemplate>('advanced-filters');

// ==================== 真实 schema 探测 ====================
// live PostgreSQL 不一定存在 technical_indicators / stock_fundamentals 表，daily_quotes
// 列集也可能与代码假设不同。按真实库探测一次并缓存：不存在的表不 JOIN、不存在的列不 SELECT；
// 对无真实列支撑的条件按「不可满足」处理（AND → 空结果，OR 组内跳过），
// 并必须由 decideAdvancedHonesty() 在响应中诚实标注（real | partial | unavailable）。

interface AdvancedScreenerSchema {
  dq: Set<string>;       // daily_quotes 实际列
  ti: Set<string> | null; // 无法对齐证券及日期时不暴露指标列
  tiDate: 'trade_date' | 'calc_date' | null;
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
      const technical = hasTi ? await probeColumns('technical_indicators') : null;
      // 001 迁移按 calc_date 唯一，其他版本为 trade_date。缺键时仅停用指标。
      const tiDate: AdvancedScreenerSchema['tiDate'] = !technical?.has('stock_id') ? null
        : technical.has('trade_date') ? 'trade_date' : technical.has('calc_date') ? 'calc_date' : null;
      const ti = tiDate ? technical : null;
      // stock_fundamentals 是后建表（migrations/005_stock_fundamentals.sql）：不存在时
      // columnInfo 抛错 → f 为空集 → f.* 字段走「缺列诚实标注」，不静默忽略条件。
      const f = await probeColumns('stock_fundamentals');
      return { dq, ti, tiDate, f };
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
  return evidenceColumns.every((c) => schema.f.has(c));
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
function collectUnsupportedFields(
  groups: ConditionGroup[],
  schema: AdvancedScreenerSchema,
  blockedFields: Set<string> = new Set(),
  requestedFields: string[] = [],
): string[] {
  const out: string[] = [];
  for (const group of groups) {
    for (const cond of group.conditions ?? []) {
      if (!cond || typeof cond.field !== 'string') continue;
      const dbField = FIELD_MAP[cond.field];
      const unsupported = blockedFields.has(cond.field) || !dbField || !columnExists(dbField, schema);
      if (unsupported && !out.includes(cond.field)) out.push(cond.field);
    }
  }
  for (const field of requestedFields) {
    const col = FIELD_MAP[field];
    const missingIndicator = col?.startsWith('ti.') && !columnExists(col, schema);
    if ((blockedFields.has(field) || missingIndicator) && !out.includes(field)) out.push(field);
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
function decideAdvancedHonesty(
  groups: ConditionGroup[],
  schema: AdvancedScreenerSchema,
  blockedFields: Set<string> = new Set(),
  requestedFields: string[] = [],
): AdvancedHonesty {
  const unsupportedFields = collectUnsupportedFields(groups, schema, blockedFields, requestedFields);
  if (unsupportedFields.length === 0) return { dataSource: 'real', unsupportedFields: [] };

  const isSupported = (c: ScreenerCondition) => {
    const dbField = c && typeof c.field === 'string' ? FIELD_MAP[c.field] : undefined;
    return !blockedFields.has(c?.field ?? '') && !!dbField && columnExists(dbField, schema);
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

function applyCondition(
  query: Knex.QueryBuilder,
  cond: ScreenerCondition,
  schema: AdvancedScreenerSchema,
  blockedFields: Set<string> = new Set(),
): Knex.QueryBuilder {
  const dbField = FIELD_MAP[cond.field];
  if (!dbField) return query;
  // 缺列或双时钟错位时，条件不可满足。调用方已在响应中说明原因。
  if (blockedFields.has(cond.field) || !columnExists(dbField, schema)) return query.whereRaw('1 = 0');

  return filterBy(query, dbField, cond);
}

function buildAdvancedQuery(
  schema: AdvancedScreenerSchema,
  connection: typeof db.connection,
  priorDate: string | null = null,
) {
  let query = connection
    .from('stocks as s')
    .joinRaw(screeningQuoteJoin(priorDate));
  // stock_fundamentals 表存在才 JOIN（缺失时 f.* 条件全部走缺列诚实标注，不会产生悬空列引用）
  if (hasFundamentalsTable(schema)) {
    query = query.joinRaw(fundamentalJoin);
    if (priorDate) query = query.whereRaw('f.evidence_id IS NOT NULL');
  }
  // 两套建表使用不同日期列。固定 SQL，始终对齐筛选日 dq，不使用最新行情日。
  if (schema.tiDate === 'trade_date') {
    query = query.joinRaw('LEFT JOIN technical_indicators ti ON ti.stock_id = s.id AND ti.trade_date = dq.trade_date');
  } else if (schema.tiDate === 'calc_date') {
    query = query.joinRaw('LEFT JOIN technical_indicators ti ON ti.stock_id = s.id AND ti.calc_date = dq.trade_date');
  }
  return query.where('s.is_active', true);
}

function applyGroups(
  query: Knex.QueryBuilder,
  groups: ConditionGroup[],
  schema: AdvancedScreenerSchema,
  blockedFields: Set<string> = new Set(),
): Knex.QueryBuilder {
  for (const group of groups) {
    if (!group.conditions || group.conditions.length === 0) continue;

    if (group.logic === 'and') {
      for (const cond of group.conditions) {
        query = applyCondition(query, cond, schema, blockedFields);
      }
    } else {
      // OR 语义：无真实列支撑或跨双时钟的条件为假，直接跳过。
      const applicable = group.conditions.filter(c => {
        const dbField = FIELD_MAP[c.field];
        return !blockedFields.has(c.field) && dbField && columnExists(dbField, schema);
      });
      if (applicable.length === 0) {
        query = query.whereRaw('1 = 0');
        continue;
      }
      query = query.where(function (this: Knex.QueryBuilder) {
        for (let i = 0; i < applicable.length; i++) {
          const cond = applicable[i];
          const dbField = FIELD_MAP[cond.field];

          filterBy(this, dbField, cond, i > 0);
        }
      });
    }
  }
  return query;
}

/** 基本面和技术指标可能缺失，升序和降序都将缺失值排在有效值之后。 */
function applySortOrder(query: Knex.QueryBuilder, dbField: string, order: string): Knex.QueryBuilder {
  const direction = order === 'asc' ? 'asc' : 'desc';
  if (dbField.startsWith('f.') || dbField.startsWith('ti.') || dbField === 'dq.market_cap') {
    // 用常量 SQL 字面量 + 标识符绑定（不走模板插值，避免 SQL 拼接门禁/注入面）
    const raw = direction === 'asc' ? '?? ASC NULLS LAST' : '?? DESC NULLS LAST';
    return query.orderByRaw(raw, [dbField]);
  }
  return query.orderBy(dbField, direction as 'asc' | 'desc');
}

function applyAdvancedSorting(
  query: Knex.QueryBuilder,
  sortBy: string,
  sortOrder: string,
  secondarySort?: { field: string; order: string },
  schema?: AdvancedScreenerSchema,
  blockedFields: Set<string> = new Set(),
) {
  const sortField = FIELD_MAP[sortBy] || 'dq.change_percent';
  if (!blockedFields.has(sortBy) && (!schema || columnExists(sortField, schema))) {
    query = applySortOrder(query, sortField, sortOrder);
  }

  if (secondarySort && !blockedFields.has(secondarySort.field) && FIELD_MAP[secondarySort.field] && (!schema || columnExists(FIELD_MAP[secondarySort.field], schema))) {
    query = applySortOrder(query, FIELD_MAP[secondarySort.field], secondarySort.order);
  }

  query = query.orderBy('s.id', 'asc');
  return query;
}

const SELECT_COLUMNS = [
  's.id', 's.symbol', 's.name', 's.market', 's.industry',
  'dq.trade_date', 'dq.close_price as price', 'dq.change_percent', 'dq.volume',
  'f.report_date', 'f.balance_date', 'f.source', 'f.updated_at', 'f.evidence_id', 'f.evidence',
  'dq.turnover', 'dq.turnover_rate', 'dq.amplitude',
  'dq.pe_ratio', 'dq.pb_ratio', 'dq.market_cap',
  // 基本面列来自 stock_fundamentals（别名 f）；表不可用时被 selectColumns 过滤 → mapStockRow 置 null
  ...fundamentalKeys.map(k=>'f.'+k),
  'ti.rsi', 'ti.macd', 'ti.macd_signal', 'ti.macd_histogram',
  'ti.kdj_k', 'ti.kdj_d', 'ti.kdj_j',
  'ti.ma5', 'ti.ma10', 'ti.ma20', 'ti.ma60',
];

/** 只选取真实库中存在的列（ti 表不存在时全部不取；f 表不可用时 f.* 全部不取），响应字段缺列由 mapStockRow 置 null */
function selectColumns(schema: AdvancedScreenerSchema): string[] {
  return SELECT_COLUMNS.filter(c => columnExists(c, schema));
}

function mapStockRow(s: Record<string, string | null>): MappedStock {
  const pi = (v: string | null) => { const x = parseFloat(String(v)); return Number.isFinite(x) ? Math.floor(x) : 0; };
  return {
    id: pi(s.id),
    symbol: String(s.symbol || ''),
    name: String(s.name || ''),
    market: String(s.market || ''),
    industry: String(s.industry || ''),
    price: quoteNumber(s.price),
    changePercent: quoteNumber(s.change_percent),
    volume: quoteNumber(s.volume),
    turnover: quoteNumber(s.turnover),
    turnoverRate: quoteNumber(s.turnover_rate),
    amplitude: quoteNumber(s.amplitude),
    peRatio: quoteNumber(s.pe_ratio),
    pbRatio: quoteNumber(s.pb_ratio),
    ...screeningEvidence(s),
    marketCap: marketCapYuan(s.market_cap),
    circulatingMarketCap: quoteNumber(s.circulating_market_cap),
    dividendYield: quoteNumber(s.dividend_yield),
    roe: quoteNumber(s.roe),
    roa: quoteNumber(s.roa),
    debtToAssetRatio:quoteNumber(s.debt_to_equity),
    eps: quoteNumber(s.eps), psRatio: quoteNumber(s.ps_ratio), debtToEquity: quoteNumber(s.debt_to_equity),
    revenueGrowth: quoteNumber(s.revenue_growth),profitGrowth: quoteNumber(s.profit_growth),
    floatShares: quoteNumber(s.float_shares),totalShares: quoteNumber(s.total_shares),
    rsi: quoteNumber(s.rsi),
    macd: quoteNumber(s.macd),
    macdSignal: quoteNumber(s.macd_signal),
    macdHistogram: quoteNumber(s.macd_histogram),
    kdjK: quoteNumber(s.kdj_k),
    kdjD: quoteNumber(s.kdj_d),
    kdjJ: quoteNumber(s.kdj_j),
    ma5: quoteNumber(s.ma5),
    ma10: quoteNumber(s.ma10),
    ma20: quoteNumber(s.ma20),
    ma60: quoteNumber(s.ma60),
  };
}

function convertToCSV(data: MappedStock[], prior = false, fieldCoverage?: string): string {
  if (data.length === 0 && !prior && !fieldCoverage) return '';

  const headers = [
    '代码', '名称', '市场', '行业', '最新价', '涨跌幅%',
    '成交量', '成交额', '换手率%', '市盈率', '市净率',
    ...(prior ? ['基本面快照日', '滞后交易日', '筛选日收盘价', '筛选日市盈率', '筛选日市净率'] : []),
    '行情日', '总市值（元）', '报告期','披露日','资产负债表披露日','获取时间','证据版本',
    ...fundamentalKeys.map(k=>fundamentals[k][0]+'（'+fundamentals[k][1]+'）'),'缺失说明',
    'RSI', 'MACD', 'KDJ-J',
    'MA5', 'MA10', 'MA20', 'MA60',
    // 空结果只输出表头，离线打开也能识别样本不足，不插入虚构证券行。
    ...(fieldCoverage ? ['部分覆盖（有效样本 ' + fieldCoverage + '）'] : []),
  ];

  const rows = data.map((s) => [
    s.symbol, s.name, s.market, s.industry || '',
    s.price, s.changePercent,
    s.volume, s.turnover, s.turnoverRate,
    s.peRatio ?? '', s.pbRatio ?? '',
    ...(prior ? [s.fundamentalsAsOf, s.fundamentalsLagDays, s.screeningQuote?.price,
      s.screeningQuote?.peRatio, s.screeningQuote?.pbRatio] : []),
    s.tradeDate ?? '', s.marketCap ?? '', s.reportDate,s.fundamentalEvidence?.disclosedOn,
    s.fundamentalEvidence?.balanceDisclosedOn,s.fundamentalEvidence?.fetchedAt,s.fundamentalEvidence?.id,
    ...fundamentalKeys.map(k=>s.fundamentalEvidence?.values[k]),
    s.fundamentalEvidence ? Object.entries(s.fundamentalEvidence.missing).map(([k,v])=>k+' '+v).join('、') : '无同日证据',
    s.rsi ?? '', s.macdHistogram ?? '', s.kdjJ ?? '',
    s.ma5 ?? '', s.ma10 ?? '', s.ma20 ?? '', s.ma60 ?? '',
    ...(fieldCoverage ? ['partial'] : []),
  ]);

  return [headers.join(','), ...rows.map(r=>r.map(value=>{
    const str=String(value ?? '');
    const safe=typeof value==='string' && /^[=+@-]/.test(str) ? "'"+str : str;
    return /[",\r\n]/.test(safe) ? '"'+safe.replaceAll('"','""')+'"' : safe;
  }).join(','))].join('\n');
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
      allowPriorSnapshot = false,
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

    const result = await withSnapshot(db.connection, async (connection) => {
        const original = await getAdvancedSchema();
        const requestedFields = [
          ...groups.flatMap((group) => (group.conditions ?? []).map((condition) => condition.field)),
          sortBy,
          secondarySort?.field,
        ].filter((field): field is string => Boolean(field));
        const clock = await readScreeningClock(connection, requestedFields.filter(isFundamentalField), allowPriorSnapshot);
        const { blockedFields } = clock;
        let query = buildAdvancedQuery(original, connection, clock.priorDate);
        const indicatorSorts = [sortBy,secondarySort?.field]
          .filter((field):field is string=>!!field && FIELD_MAP[field]?.startsWith('ti.'))
          .map(field=>({field}));
        const countedFields = [...groups.flatMap(g=>g.conditions), ...indicatorSorts];
        const {available:schema,coverage,empty}=await coverageFor(query,original,FIELD_MAP,countedFields,clock.prior);
        const honesty = decideAdvancedHonesty(groups, schema, blockedFields, requestedFields);
        const missingOnlyTechnical = honesty.unsupportedFields.length > 0 &&
          honesty.unsupportedFields.every(field=>FIELD_MAP[field]?.startsWith('ti.'));
        const meta = describeScreeningClock(clock, honesty, empty, missingOnlyTechnical);
        const fieldCoverage = applyFieldCoverage(coverage, honesty);
        query = applyGroups(query, groups, schema, blockedFields);

        // 获取总数
        const countResult = await query.clone()
          .clearSelect()
          .clearOrder()
          .count('* as total')
          .first();
        const totalCount = parseInt(String(countResult?.total || '0'));

        // 排序
        query = applyAdvancedSorting(query, sortBy, sortOrder, secondarySort, schema, blockedFields);

        // 分页
        const offset = (safePage - 1) * safePageSize;
        const stocks = await query
          .select(...screeningColumns(selectColumns(schema), clock.prior, schema.dq))
          .limit(safePageSize)
          .offset(offset);

        return {
          coverage,
          fieldCoverage,
          ...meta,
          stocks: stocks.map((row: Record<string, string | null>) => {
            const stock = mapStockRow(row);
            if (!clock.prior) return stock;
            return {
              ...stock,
              price: quoteNumber(row.latest_price),
              tradeDate: meta.fundamentalFreshness?.quotesLatestDate ?? null,
              screeningQuote: screeningQuote(row),
              fundamentalsAsOf: meta.fundamentalsAsOf,
              fundamentalsLagDays: meta.fundamentalsLagDays,
            };
          }),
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
            totalConditions: groups.reduce((sum, g) => sum + g.conditions.length, 0),
          },
          unsupportedFields: honesty.unsupportedFields,
          dataSource: honesty.dataSource,
          unavailableReason: honesty.unavailableReason,
        };
    });

    // CSV 导出
    if (format === 'csv') {
      const prior = result.fundamentalsMode === 'prior_aligned_snapshot';
      const csv = convertToCSV(result.stocks, prior, result.fieldCoverage);
      if (result.fieldCoverage) res.setHeader('X-Field-Coverage', result.fieldCoverage);
      if (prior) {
        res.setHeader('X-Quotes-Latest-Date', String(result.fundamentalFreshness?.quotesLatestDate));
        res.setHeader('X-Fundamentals-As-Of', String(result.fundamentalsAsOf));
        res.setHeader('X-Fundamentals-Lag-Days', String(result.fundamentalsLagDays));
      }
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename=screener_result_${Date.now()}.csv`);
      // 非 real 时用响应头明示，部分覆盖另在表头保留分子、分母，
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
        coverage: result.coverage,
        fundamentalFreshness: result.fundamentalFreshness,
        fundamentalsMode: result.fundamentalsMode,
        fundamentalsAsOf: result.fundamentalsAsOf,
        fundamentalsLagDays: result.fundamentalsLagDays,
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

  // 只探测列定义，不读取股票行。字段目录因此能解释旧模板缺列，且不会因打开面板扫全库。
  try {
    const schema = await getAdvancedSchema();
    const fields = Object.entries(FIELD_MAP).map(([field, dbColumn]) => {
      const available = columnExists(dbColumn, schema);
      return {
        field,
        dbColumn,
        available,
        unavailableReason: available ? undefined : '字段对应的数据列在当前数据库中不存在，条件无法评估',
      };
    });
    const unsupportedFields = fields.filter((field) => !field.available).map((field) => field.field);
    const dataSource: HonestDataSource = unsupportedFields.length === 0 ? 'real' : 'partial';
    sendHonest(res, dataSource, { indicators, fields, unsupportedFields },
      unsupportedFields.length ? `当前数据库缺少 ${unsupportedFields.join('、')}，对应条件不可评估` : undefined);
  } catch {
    const fields = Object.entries(FIELD_MAP).map(([field, dbColumn]) => ({
      field,
      dbColumn,
      available: false,
      unavailableReason: '无法探测数据库列定义，字段可用性未知',
    }));
    sendHonest(res, 'unavailable', {
      indicators,
      fields,
      unsupportedFields: fields.map((field) => field.field),
    }, '数据库列定义不可用，指标条件目录无法确认可用性');
  }
});

/**
 * 获取高级预设模板
 * GET /api/screener/advanced-presets
 */
router.get('/screener/advanced-presets', catalogAuth, async (req: Request, res: Response) => {
  const customs = await customTemplates.list(req, res);
  if (!customs) return;
  const category = req.query.category as string | undefined;
  let presets = ADVANCED_PRESETS;

  if (category) {
    presets = ADVANCED_PRESETS.filter(p => p.category === category);
  }

  res.json({
    success: true,
    data: {
      presets,
      customs,
      categories: ['technical', 'value', 'momentum', 'custom'],
    },
  });
});

/**
 * 保存自定义高级模板
 * POST /api/screener/advanced-templates
 */
router.post('/screener/advanced-templates', authMiddleware, validateBody(schemas.advancedTemplateSave), async (req: Request, res: Response) => {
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
      name,
      description: description || '',
      icon: '🔧',
      category: 'custom',
      groups,
      sortBy: sortBy || 'change_percent',
      sortOrder: sortOrder || 'desc',
      secondarySort,
    };

    await customTemplates.create(req, res, template);
  } catch (error) {
    console.error('保存高级模板失败:', error);
    res.status(500).json({ success: false, error: '保存失败' });
  }
});

/**
 * 删除自定义高级模板
 * DELETE /api/screener/advanced-templates/:id
 */
router.delete('/screener/advanced-templates/:id', authMiddleware, customTemplates.remove);

export default router;
