/**
 * 选股器/筛选器 API (v2 - TradingView对标)
 * 多条件组合筛选 + 预设模板 + 多维排序 + 游标分页
 * 参考通达信选股器 + TradingView Stock Screener
 */

import { Request, Response, Router } from 'express';
import { db, isMemoryMode } from '../db/dbFactory';
import { FabricatedDataRefusedError } from '../db/FabricatedDataRefusedError';
import { asEvidence, readEvidence, coverageFor, evidenceColumns, fundamentalJoin, withSnapshot } from '../utils/fundamentalEvidence';
import { fundamentalKeys, fundamentals } from '@shared/fundamentals';
import { filterBy, marketCapYuan, screeningEvidence } from '../utils/screenerValues';
import { catalogAuth, templateStore } from '../db/screenerTemplates';
import { authMiddleware } from '../middleware/auth';
import { validateBody, schemas } from '../middleware/validation';

import { sendHonest, type HonestDataSource } from '../utils/apiResponse';
import { readFundamentalFreshness, type FundamentalFreshness } from '../services/fundamentalFreshness';
/**
 * 诚实数据契约发送器（本文件统一出口）：顶层 dataSource 与 data 内同源。
 *
 * 用于本文件的**静态目录类端点**（/templates、/fields）——它们返回的是
 * 代码内置的筛选配置定义，不是行情数据，故标 'unavailable' 并在 message
 * 说明性质，避免前端把配置目录当成「真实选股产出」。
 * 与 backtest-routes.ts 的 /backtest/presets 同口径。
 */

const router = Router();

// ==================== 类型定义 ====================

interface ScreenerCondition {
  field: string;
  operator: 'gt' | 'gte' | 'lt' | 'lte' | 'eq' | 'neq' | 'between' | 'in' | 'not_in';
  value: number | string | [number, number] | string[];
}

interface ScreenerRequest {
  conditions: ScreenerCondition[];
  logic?: 'and' | 'or';
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
  secondarySort?: { field: string; order: 'asc' | 'desc' };
  page?: number;
  pageSize?: number;
  cursor?: string;
}

interface ScreenerTemplate {
  id: string;
  name: string;
  nameEn: string;
  description: string;
  icon: string;
  category: 'value' | 'growth' | 'momentum' | 'technical' | 'income' | 'custom';
  conditions: ScreenerCondition[];
  sortBy: string;
  sortOrder: 'asc' | 'desc';
  secondarySort?: { field: string; order: 'asc' | 'desc' };
}

// ==================== 预设筛选模板 (对标TradingView) ====================

const PRESET_TEMPLATES: ScreenerTemplate[] = [
  // --- 价值投资 ---
  {
    id: 'value_stocks',
    name: '价值股',
    nameEn: 'Value Stocks',
    description: '低PE、低PB的价值投资标的',
    icon: '💎',
    category: 'value',
    conditions: [
      { field: 'pe_ratio', operator: 'gt', value: 0 },
      { field: 'pe_ratio', operator: 'lt', value: 20 },
      { field: 'pb_ratio', operator: 'gt', value: 0 },
      { field: 'pb_ratio', operator: 'lt', value: 3 },
      { field: 'turnover_rate', operator: 'gt', value: 0.5 },
    ],
    sortBy: 'pe_ratio',
    sortOrder: 'asc',
    secondarySort: { field: 'pb_ratio', order: 'asc' },
  },
  // 2026-12-16：加回 high_dividend —— 12-15 数据源已补齐（stock_fundamentals.dividend_yield），
  // 该模板依赖的 dividend_yield 现在经 f.* 真实可用（12-15 曾因缺列下架）。
  {
    id: 'high_dividend',
    name: '高股息',
    nameEn: 'High Dividend Yield',
    description: '按近一年已实施的税前现金分红与同日收盘价筛选，缺记录或涉及送转时不入选',
    icon: '💰',
    category: 'income',
    conditions: [
      { field: 'dividend_yield', operator: 'gte', value: 3 },
      { field: 'market_cap', operator: 'gte', value: 10000000000 },
      { field: 'pe_ratio', operator: 'gt', value: 0 },
      { field: 'pe_ratio', operator: 'lt', value: 25 },
    ],
    sortBy: 'dividend_yield',
    sortOrder: 'desc',
  },
  {
    id: 'low_pe_large_cap',
    name: '低估值大盘',
    nameEn: 'Undervalued Large Cap',
    description: '大盘蓝筹中估值较低的标的',
    icon: '🏛️',
    category: 'value',
    conditions: [
      { field: 'market_cap', operator: 'gte', value: 50000000000 },
      { field: 'pe_ratio', operator: 'gt', value: 0 },
      { field: 'pe_ratio', operator: 'lt', value: 15 },
      { field: 'pb_ratio', operator: 'gt', value: 0 },
    ],
    sortBy: 'pe_ratio',
    sortOrder: 'asc',
  },

  // --- 成长股 ---
  {
    id: 'growth_stocks',
    name: '成长股',
    nameEn: 'Growth Stocks',
    description: '涨幅靠前、成交量活跃的成长型标的',
    icon: '🚀',
    category: 'growth',
    conditions: [
      { field: 'change_percent', operator: 'gt', value: 2 },
      { field: 'turnover_rate', operator: 'gt', value: 3 },
      { field: 'turnover', operator: 'gte', value: 500000000 },
    ],
    sortBy: 'change_percent',
    sortOrder: 'desc',
  },
  // 2026-12-16：加回 small_cap_growth —— circulating_market_cap 已随 stock_fundamentals
  // 数据源补齐，该模板现在真实可用（12-15 曾因缺列下架）。
  {
    id: 'small_cap_growth',
    name: '小盘成长',
    nameEn: 'Small Cap Growth',
    description: '小市值高活跃度成长股',
    icon: '🌱',
    category: 'growth',
    conditions: [
      { field: 'circulating_market_cap', operator: 'gt', value: 2000000000 },
      { field: 'circulating_market_cap', operator: 'lt', value: 20000000000 },
      { field: 'turnover_rate', operator: 'gte', value: 5 },
      { field: 'change_percent', operator: 'gt', value: 0 },
    ],
    sortBy: 'change_percent',
    sortOrder: 'desc',
  },

  // --- 动量/趋势 ---
  {
    id: 'active_stocks',
    name: '活跃股',
    nameEn: 'Most Active',
    description: '高换手率、大成交额的活跃品种',
    icon: '🔥',
    category: 'momentum',
    conditions: [
      { field: 'turnover_rate', operator: 'gt', value: 5 },
      { field: 'turnover', operator: 'gt', value: 500000000 },
    ],
    sortBy: 'turnover',
    sortOrder: 'desc',
  },
  {
    id: 'top_gainers',
    name: '涨幅榜',
    nameEn: 'Top Gainers',
    description: '当日涨幅最大的股票',
    icon: '📈',
    category: 'momentum',
    conditions: [
      { field: 'change_percent', operator: 'gt', value: 3 },
      { field: 'volume', operator: 'gt', value: 1000000 },
    ],
    sortBy: 'change_percent',
    sortOrder: 'desc',
    secondarySort: { field: 'turnover', order: 'desc' },
  },
  {
    id: 'top_losers',
    name: '跌幅榜',
    nameEn: 'Top Losers',
    description: '当日跌幅最大的股票',
    icon: '📉',
    category: 'momentum',
    conditions: [
      { field: 'change_percent', operator: 'lt', value: -3 },
      { field: 'volume', operator: 'gt', value: 1000000 },
    ],
    sortBy: 'change_percent',
    sortOrder: 'asc',
  },

  // --- 技术形态 ---
  {
    id: 'limit_up',
    name: '涨停股',
    nameEn: 'Limit Up',
    description: '当日涨停的股票',
    icon: '🔴',
    category: 'technical',
    conditions: [
      { field: 'change_percent', operator: 'gte', value: 9.9 },
    ],
    sortBy: 'turnover',
    sortOrder: 'desc',
  },
  {
    id: 'limit_down',
    name: '跌停股',
    nameEn: 'Limit Down',
    description: '当日跌停的股票',
    icon: '🟢',
    category: 'technical',
    conditions: [
      { field: 'change_percent', operator: 'lte', value: -9.9 },
    ],
    sortBy: 'turnover',
    sortOrder: 'desc',
  },
  {
    id: 'high_volume',
    name: '放量股',
    nameEn: 'High Volume',
    description: '成交量明显放大的股票',
    icon: '📊',
    category: 'technical',
    conditions: [
      { field: 'volume', operator: 'gt', value: 10000000 },
    ],
    sortBy: 'volume',
    sortOrder: 'desc',
  },
  {
    id: 'high_amplitude',
    name: '高振幅',
    nameEn: 'High Volatility',
    description: '振幅较大的品种，适合短线交易',
    icon: '⚡',
    category: 'technical',
    conditions: [
      { field: 'amplitude', operator: 'gte', value: 8 },
      { field: 'turnover_rate', operator: 'gte', value: 3 },
    ],
    sortBy: 'amplitude',
    sortOrder: 'desc',
  },

  // --- 市值分类 ---
  {
    id: 'small_cap',
    name: '小盘股',
    nameEn: 'Small Cap',
    description: '流通市值小于50亿的小盘股',
    icon: '🎯',
    category: 'growth',
    conditions: [
      { field: 'circulating_market_cap', operator: 'gt', value: 0 },
      { field: 'circulating_market_cap', operator: 'lt', value: 5000000000 },
    ],
    sortBy: 'circulating_market_cap',
    sortOrder: 'asc',
  },
  {
    id: 'large_cap',
    name: '大盘蓝筹',
    nameEn: 'Large Cap Blue Chip',
    description: '流通市值大于500亿的大盘蓝筹',
    icon: '🏦',
    category: 'value',
    conditions: [
      { field: 'circulating_market_cap', operator: 'gt', value: 50000000000 },
    ],
    sortBy: 'market_cap',
    sortOrder: 'desc',
  },
  {
    id: 'mid_cap',
    name: '中盘股',
    nameEn: 'Mid Cap',
    description: '流通市值50-200亿的中盘股',
    icon: '📦',
    category: 'value',
    conditions: [
      { field: 'circulating_market_cap', operator: 'gte', value: 5000000000 },
      { field: 'circulating_market_cap', operator: 'lte', value: 20000000000 },
    ],
    sortBy: 'circulating_market_cap',
    sortOrder: 'asc',
  },
];

// 用户保存的自定义模板
const customTemplates = templateStore<ScreenerTemplate>('filters');

// 支持筛选的字段白名单
const ALLOWED_FIELDS = new Set([
  'price', 'change_percent', 'volume', 'turnover', 'turnover_rate',
  'amplitude', 'pe_ratio', 'pb_ratio', 'ps_ratio', 'roe', 'roa',
  'market_cap', 'circulating_market_cap', 'dividend_yield',
  'high_price', 'low_price', 'open_price',
  'debt_to_equity', 'revenue_growth', 'profit_growth',
  'float_shares', 'total_shares', 'eps',
]);

// 字段到数据库列名映射
//
// 2026-12-15：11 个 daily_quotes 没有列的基本面字段改映射到独立表 stock_fundamentals（别名 f），
// 选股查询 LEFT JOIN stock_fundamentals f ON f.stock_id = s.id（见 buildBaseQuery）。
// 其余字段仍映射 dq.*（daily_quotes 最新交易日一行）。
// ⚠️ f.* 列在真实库中是否存在仍由 getScreenerSchema() 探测：表/列缺失时这些字段
//    照旧走「缺列诚实标注」（unavailable + unsupportedFields），不会静默返回全集。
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
  high_price: 'dq.high_price',
  low_price: 'dq.low_price',
  open_price: 'dq.open_price',
  ps_ratio: 'f.ps_ratio',
  roe: 'f.roe',
  roa: 'f.roa',
  circulating_market_cap: 'f.circulating_market_cap',
  dividend_yield: 'f.dividend_yield',
  debt_to_equity: 'f.debt_to_equity',
  revenue_growth: 'f.revenue_growth',
  profit_growth: 'f.profit_growth',
  float_shares: 'f.float_shares',
  total_shares: 'f.total_shares',
  eps: 'f.eps',
};

function isFundamentalField(field: string): boolean {
  return FIELD_MAP[field]?.startsWith('f.') ?? false;
}

function hasUsableFundamentalClock(clock: FundamentalFreshness | null): boolean {
  return Boolean(
    clock &&
    clock.quotesLatestDate &&
    clock.fundamentalsAsOf &&
    clock.quotesLatestDate === clock.fundamentalsAsOf &&
    (clock.fundamentalsStatus === 'aligned' || clock.fundamentalsStatus === 'partial'),
  );
}

function fundamentalClockReason(clock: FundamentalFreshness | null): string {
  if (!clock) return '无法读取基本面快照日与行情最新日，基本面字段暂不可评估';
  return `基本面快照日 ${clock.fundamentalsAsOf ?? '未知'} 与行情最新日 ${clock.quotesLatestDate ?? '未知'} 不一致或无法核验，相关字段已停用`;
}

function blockedFundamentalFields(
  conditions: ScreenerCondition[],
  clock: FundamentalFreshness | null,
  requestedFields: string[] = [],
): Set<string> {
  // 旧测试桩没有 raw 查询能力时不改变既有字段契约。真实连接查询失败会返回非 null 的 unavailable 结果。
  if (!clock || hasUsableFundamentalClock(clock)) return new Set();
  return new Set([
    ...(conditions ?? []).map((condition) => condition.field),
    ...requestedFields,
  ].filter(isFundamentalField));
}


// 字段目录中的来源和定义与 AI 和表单共用。
const FIELD_META: Array<{ field: string; name: string; nameEn: string; category: string; unit: string; type: string }> = [
  // 行情数据
  { field: 'price', name: '最新价', nameEn: 'Price', category: '行情', unit: '元', type: 'number' },
  { field: 'change_percent', name: '涨跌幅', nameEn: 'Change %', category: '行情', unit: '%', type: 'number' },
  { field: 'volume', name: '成交量', nameEn: 'Volume', category: '行情', unit: '手', type: 'number' },
  { field: 'turnover', name: '成交额', nameEn: 'Turnover', category: '行情', unit: '元', type: 'number' },
  { field: 'turnover_rate', name: '换手率', nameEn: 'Turnover Rate', category: '行情', unit: '%', type: 'number' },
  { field: 'amplitude', name: '振幅', nameEn: 'Amplitude', category: '行情', unit: '%', type: 'number' },
  { field: 'high_price', name: '最高价', nameEn: 'High', category: '行情', unit: '元', type: 'number' },
  { field: 'low_price', name: '最低价', nameEn: 'Low', category: '行情', unit: '元', type: 'number' },
  { field: 'open_price', name: '开盘价', nameEn: 'Open', category: '行情', unit: '元', type: 'number' },
  // 估值指标
  { field: 'pe_ratio', name: '市盈率', nameEn: 'P/E', category: '估值', unit: '倍', type: 'number' },
  { field: 'pb_ratio', name: '市净率', nameEn: 'P/B', category: '估值', unit: '倍', type: 'number' },
  { field:'market_cap', name:'总市值', nameEn:'Market cap', category:'市值', unit:'元', type:'number' },
  ...fundamentalKeys.map(field=>{
    const [name,unit,nameEn,category,source,definition]=fundamentals[field];
    return {field,name,nameEn,category,unit,source,definition,type:'number',history:false};
  }),
];

const OPERATORS = [
  { operator: 'gt', name: '大于', symbol: '>' },
  { operator: 'gte', name: '大于等于', symbol: '≥' },
  { operator: 'lt', name: '小于', symbol: '<' },
  { operator: 'lte', name: '小于等于', symbol: '≤' },
  { operator: 'eq', name: '等于', symbol: '=' },
  { operator: 'neq', name: '不等于', symbol: '≠' },
  { operator: 'between', name: '介于', symbol: '~' },
  { operator: 'in', name: '属于', symbol: '∈' },
  { operator: 'not_in', name: '不属于', symbol: '∉' },
];

// ==================== 真实 schema 探测 ====================
// live PostgreSQL 的 daily_quotes 列集与代码假设不完全一致（如缺 ps_ratio/roe/eps），
// 静态 SELECT 会因 "column does not exist" 整体失败。这里按真实库探测一次并缓存，
// 只选取真实存在的列；对不存在列的筛选条件按「不可满足」处理（AND → 空结果，
// OR 组内跳过该条件），绝不静默忽略后返回错误的全集。

interface ScreenerSchema {
  dq: Set<string>; // daily_quotes 实际列
  f: Set<string>; // stock_fundamentals 实际列（表不存在时为空集）
}

let schemaPromise: Promise<ScreenerSchema> | null = null;

/** 探测单表列集；表不存在/无权限/内存库无 columnInfo 时返回空集（诚实降级为缺列） */
async function probeColumns(table: string): Promise<Set<string>> {
  try {
    const info = await db.connection(table).columnInfo();
    return new Set(Object.keys(info || {}));
  } catch {
    return new Set();
  }
}

function getScreenerSchema(): Promise<ScreenerSchema> {
  if (!schemaPromise) {
    const p = (async () => {
      // daily_quotes 探测失败仍抛出（保持原有语义：允许下次重试，不缓存坏结果）
      const info = await db.connection('daily_quotes').columnInfo();
      // stock_fundamentals 是后建表：不存在时 columnInfo 会抛错，此时 f 为空集 →
      // 11 个基本面字段照旧按「缺列诚实标注」降级，不静默忽略条件。
      const f = await probeColumns('stock_fundamentals');
      return { dq: new Set(Object.keys(info || {})), f };
    })();
    // 探测失败（如内存库无 columnInfo）时允许下次重试
    p.catch(() => { schemaPromise = null; });
    schemaPromise = p;
  }
  return schemaPromise;
}

/** 从 'f.roe' / 'dq.close_price as price' 取列名 */
function columnNameOf(dbField: string): string {
  const col = dbField.split(' ')[0];
  const dot = col.indexOf('.');
  return dot === -1 ? col : col.slice(dot + 1);
}

/** stock_fundamentals 表是否可用：证据列是硬依赖，数值列逐项核对 */
function hasFundamentalsTable(schema: ScreenerSchema): boolean {
  return evidenceColumns.every((c) => schema.f.has(c));
}

/** 该字段映射的列在真实库中是否存在 */
function columnExists(dbField: string, schema: ScreenerSchema): boolean {
  if (dbField.startsWith('dq.')) return schema.dq.has(columnNameOf(dbField));
  if (dbField.startsWith('f.')) return hasFundamentalsTable(schema) && schema.f.has(columnNameOf(dbField));
  return true;
}

// ==================== 缺列诚实标注（诚实红线） ====================

/**
 * 收集一次请求中**无法评估**的条件字段（去重，保持出现顺序）。
 *
 * 两类都算「不支持」：
 * 1. FIELD_MAP 有映射，但真实库 daily_quotes 没有该列（如 roe / ps_ratio / eps）；
 * 2. FIELD_MAP 根本没有映射（如 Joi 白名单放行的 rsi / macd / ma5）——这类条件
 *    此前被**静默丢弃**，用户以为筛选生效了，同样是静默失败。
 *
 * 背景（2026-12-13 实测）：applyConditionToQuery 对缺列条件施加 `1 = 0`，
 * AND 语义下整个结果恒空，但响应仍标 dataSource:'real'，
 * 用户无法区分「没有符合条件的股票」与「这个字段根本不存在」。
 */
function collectUnsupportedFields(
  conditions: ScreenerCondition[],
  schema: ScreenerSchema,
  blockedFields: Set<string> = new Set(),
  requestedFields: string[] = [],
): string[] {
  const out: string[] = [];
  for (const cond of conditions ?? []) {
    if (!cond || typeof cond.field !== 'string') continue;
    const dbField = FIELD_MAP[cond.field];
    const unsupported = blockedFields.has(cond.field) || !dbField || !columnExists(dbField, schema);
    if (unsupported && !out.includes(cond.field)) out.push(cond.field);
  }
  for (const field of requestedFields) {
    if (blockedFields.has(field) && !out.includes(field)) out.push(field);
  }
  return out;
}

interface ScreenerHonesty {
  dataSource: HonestDataSource;
  unsupportedFields: string[];
  /** 仅在非 real 时给出，说明为什么结果不能当真 */
  unavailableReason?: string;
}

/**
 * 依据「本次请求是否含无法评估的字段」决定 dataSource。
 *
 * - 无不支持字段 → 'real'（「0 结果」此时才真正表示「无符合条件的股票」）
 * - AND 语义含不支持字段 → 整个结果恒空且无意义 → 'unavailable'
 * - OR 语义含不支持字段但仍有可支持条件 → 结果只反映部分条件 → 'partial'
 * - OR 语义全部不支持 → 'unavailable'
 *
 * 词表取自 utils/apiResponse.ts 的 HonestDataSource，不自创新词。
 */
function decideScreenerHonesty(
  conditions: ScreenerCondition[],
  logic: 'and' | 'or',
  schema: ScreenerSchema,
  blockedFields: Set<string> = new Set(),
  requestedFields: string[] = [],
): ScreenerHonesty {
  const unsupportedFields = collectUnsupportedFields(conditions, schema, blockedFields, requestedFields);
  if (unsupportedFields.length === 0) return { dataSource: 'real', unsupportedFields: [] };

  const hasSupported = (conditions ?? []).some((c) => {
    const dbField = c && typeof c.field === 'string' ? FIELD_MAP[c.field] : undefined;
    return !blockedFields.has(c?.field ?? '') && !!dbField && columnExists(dbField, schema);
  });
  const list = unsupportedFields.join('、');

  if (logic === 'or' && hasSupported) {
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

function applyConditionToQuery(
  query: any,
  cond: ScreenerCondition,
  schema: ScreenerSchema,
  blockedFields: Set<string> = new Set(),
): any {
  const dbField = FIELD_MAP[cond.field];
  if (!dbField) return query;
  // 缺列或双时钟错位时，条件不可满足。调用方已在响应中说明原因。
  if (blockedFields.has(cond.field) || !columnExists(dbField, schema)) return query.whereRaw('1 = 0');

  return filterBy(query, dbField, cond);
}

function buildBaseQuery(schema: ScreenerSchema, connection: typeof db.connection) {
  let query = connection
    .from('stocks as s')
    .joinRaw(`
      JOIN daily_quotes dq ON dq.stock_id = s.id
       AND dq.trade_date = (SELECT MAX(trade_date) FROM daily_quotes)
    `);
  // 基本面表存在才 JOIN；缺失时 f.* 条件都走「缺列诚实标注」，不会生成悬空列引用
  if (schema && hasFundamentalsTable(schema)) {
    query = query.joinRaw(fundamentalJoin);
  }
  return query.where('s.is_active', true);
}

function applyConditions(
  query: any,
  conditions: ScreenerCondition[],
  logic: 'and' | 'or',
  schema: ScreenerSchema,
  blockedFields: Set<string> = new Set(),
): any {
  if (conditions.length === 0) return query;

  if (logic === 'and') {
    for (const cond of conditions) {
      query = applyConditionToQuery(query, cond, schema, blockedFields);
    }
  } else {
    // OR 语义：无真实列支撑或跨双时钟的条件为假，直接跳过。
    const applicable = conditions.filter(c => {
      const dbField = FIELD_MAP[c.field];
      return !blockedFields.has(c.field) && dbField && columnExists(dbField, schema);
    });
    if (applicable.length === 0) return query.whereRaw('1 = 0');
    query = query.where(function (this: any) {
      for (let i = 0; i < applicable.length; i++) {
        const cond = applicable[i];
        const dbField = FIELD_MAP[cond.field];
        filterBy(this, dbField, cond, i > 0);
      }
    });
  }

  return query;
}

/**
 * 排序：f.* 基本面列可能为 NULL（未回填/无披露），PostgreSQL 的 DESC 默认 NULLS FIRST
 * 会把「未知」排到最前、ASC 放最后，等于让 NULL 冒充极值。统一对 f.* 指定 NULLS LAST：
 * 有真实值的股票先按大小排，未知的沉底。
 */
function applySorting(
  query: any,
  sortBy: string,
  sortOrder: string,
  secondarySort?: { field: string; order: string },
  schema?: ScreenerSchema,
  blockedFields: Set<string> = new Set(),
) {
  const sortField = FIELD_MAP[sortBy] || 'dq.change_percent';
  // 方向只由白名单字面量拼出（ASC/DESC），列名走 knex `??` 绑定
  const nullsLastSql = (o: string): string =>
    '?? ' + (String(o).toLowerCase() === 'asc' ? 'ASC' : 'DESC') + ' NULLS LAST';
  // 排序列在真实库中不存在时跳过该排序键，避免 "column does not exist"
  if (!blockedFields.has(sortBy) && (!schema || columnExists(sortField, schema))) {
    if (sortField.startsWith('f.') || sortField === 'dq.market_cap') {
      query = query.orderByRaw(nullsLastSql(sortOrder), [sortField]);
    } else {
      query = query.orderBy(sortField, sortOrder as 'asc' | 'desc');
    }
  }

  if (secondarySort && !blockedFields.has(secondarySort.field) && FIELD_MAP[secondarySort.field] && (!schema || columnExists(FIELD_MAP[secondarySort.field], schema))) {
    const secField = FIELD_MAP[secondarySort.field];
    if (secField.startsWith('f.') || secField === 'dq.market_cap') {
      query = query.orderByRaw(nullsLastSql(secondarySort.order), [secField]);
    } else {
      query = query.orderBy(secField, secondarySort.order as 'asc' | 'desc');
    }
  }

  // Tiebreaker: always sort by id for deterministic results
  query = query.orderBy('s.id', 'asc');
  return query;
}

const STOCK_COLUMNS = [
  's.id', 's.symbol', 's.name', 's.market', 's.industry',
  'dq.trade_date', 'dq.close_price as price', 'dq.change_percent', 'dq.volume',
  'f.report_date', 'f.balance_date', 'f.source', 'f.updated_at', 'f.evidence_id', 'f.evidence',
  'dq.turnover', 'dq.turnover_rate', 'dq.amplitude',
  'dq.pe_ratio', 'dq.pb_ratio',
  'dq.market_cap',
  // 以下 11 个基本面字段来自 stock_fundamentals（别名 f），不再从 daily_quotes 取
  'f.ps_ratio', 'f.circulating_market_cap', 'f.dividend_yield',
  'f.roe', 'f.roa', 'f.eps',
  'f.debt_to_equity', 'f.revenue_growth', 'f.profit_growth',
  'f.float_shares', 'f.total_shares',
];

/** 只选取真实库中存在的列，响应字段缺列由 mapStockRow 置 null */
function stockColumns(schema: ScreenerSchema): string[] {
  return STOCK_COLUMNS.filter(c => {
    if (c.startsWith('dq.')) return schema.dq.has(columnNameOf(c));
    if (c.startsWith('f.')) return hasFundamentalsTable(schema) && schema.f.has(columnNameOf(c));
    return true;
  });
}

function mapStockRow(s: Record<string, string | null>) {
  const pf = (x: string | null | undefined): number => {
    if (x === null || x === undefined) return 0;
    const v = parseFloat(String(x));
    return Number.isFinite(v) ? v : 0;
  };
  const pn = (x: string | null | undefined): number | null => {
    if (x === null || x === undefined) return null;
    const v = parseFloat(String(x));
    return Number.isFinite(v) ? v : null;
  };
  const pi = (x: string | null | undefined): number => {
    if (x === null || x === undefined) return 0;
    const v = parseInt(String(x), 10);
    return Number.isFinite(v) ? v : 0;
  };
  return {
    id: s.id,
    symbol: s.symbol,
    name: s.name,
    market: s.market,
    industry: s.industry,
    price: pf(s.price),
    changePercent: pf(s.change_percent),
    volume: pi(s.volume),
    turnover: pf(s.turnover),
    turnoverRate: pf(s.turnover_rate),
    amplitude: pf(s.amplitude),
    peRatio: pn(s.pe_ratio),
    pbRatio: pn(s.pb_ratio),
    psRatio: pn(s.ps_ratio),
    ...screeningEvidence(s),
    marketCap: marketCapYuan(s.market_cap),
    circulatingMarketCap: pn(s.circulating_market_cap),
    dividendYield: pn(s.dividend_yield),
    roe: pn(s.roe),
    roa: pn(s.roa),
    eps: pn(s.eps),
    // 以下为 stock_fundamentals 补充返回的字段：NULL 保持 null（不用 0 冒充「未知」）
    debtToAssetRatio:pn(s.debt_to_equity),
    debtToEquity: pn(s.debt_to_equity), // 旧客户端兼容键
    revenueGrowth: pn(s.revenue_growth),
    profitGrowth: pn(s.profit_growth),
    floatShares: pn(s.float_shares),
    totalShares: pn(s.total_shares),
  };
}

// 引用可以按版本取回。指定旧版时永远不回退到最新版。
router.get('/screener/evidence/:symbol',async(req,res)=>{
  const symbol=req.params.symbol;
  const version=req.query.version;
  if (!/^\d{6}(?:\.(SH|SZ|BJ))?$/i.test(symbol) ||
      (version!==undefined && (typeof version!=='string' || !/^[a-f0-9]{64}$/.test(version))))
    return res.status(400).json({success:false,error:'证券或版本无效'});
  try {
    const stock=await db.getStockBySymbol(symbol);
    if (!stock) return sendHonest(res,'unavailable',{evidence:null},'无匹配证券');
    let evidence;
    if (version) {
      const record=await db.connection('stock_fundamental_history')
        .where({stock_id:stock.id,evidence_id:version}).first('snapshot');
      const raw=record?.snapshot;
      evidence=raw && raw.evidence?.symbol===stock.symbol ? asEvidence(raw,raw.report_date,raw.balance_date) : null;
    } else evidence=await readEvidence(db.connection,stock.id);
    if (!evidence) return sendHonest(res,'unavailable',{evidence:null},'无对应快照或与行情日不符');
    const missing=Object.keys(evidence.missing).length;
    sendHonest(res,missing?'partial':'real',{symbol:stock.symbol,evidence},missing?'部分字段缺失，详见各字段说明':undefined);
  } catch { sendHonest(res,'unavailable',{evidence:null},'证据读取失败'); }
});

// ==================== 路由 ====================

/**
 * 多条件组合筛选
 * POST /api/screener/filter
 */
router.post('/screener/filter', validateBody(schemas.screenerFilter), async (req: Request, res: Response) => {
  try {
    const {
      conditions,
      logic = 'and',
      sortBy = 'change_percent',
      sortOrder = 'desc',
      secondarySort,
      page = 1,
      pageSize = 50,
    }: ScreenerRequest = req.body;

    const safePageSize = Math.min(Math.max(pageSize, 1), 200);
    const safePage = Math.max(page, 1);

    const result = await withSnapshot(db.connection, async (connection) => {
        const original = await getScreenerSchema();
        const requestedFields = [
          ...(conditions || []).map((condition) => condition.field),
          sortBy,
          secondarySort?.field,
        ].filter((field): field is string => Boolean(field));
        const needsFundamentalClock = requestedFields.some(isFundamentalField);
        const fundamentalFreshness = needsFundamentalClock ? await readFundamentalFreshness(connection) : null;
        const blockedFields = blockedFundamentalFields(conditions || [], fundamentalFreshness, requestedFields);
        let query = buildBaseQuery(original,connection);
        const {available:schema,coverage,empty}=await coverageFor(query,original,FIELD_MAP,conditions || []);
        const honesty = decideScreenerHonesty(conditions || [], logic, schema, blockedFields, requestedFields);
        if (blockedFields.size) {
          honesty.unavailableReason = `${fundamentalClockReason(fundamentalFreshness)}；空结果不代表「没有符合条件的股票」`;
        } else if (empty.length) honesty.unavailableReason=`当日无可核验值的条件为 ${empty.join('、')}。`+
          (honesty.dataSource==='partial'?'结果仅反映可用条件。':'条件无法评估，空结果不代表无人命中。');
        query = applyConditions(query, conditions || [], logic, schema, blockedFields);

        // 获取总数 (使用 COUNT(*) 窗口函数优化)
        const countResult = await query.clone()
          .clearSelect()
          .clearOrder()
          .count('* as total')
          .first();
        const totalCount = parseInt(String(countResult?.total || '0'));

        // 排序
        query = applySorting(query, sortBy, sortOrder, secondarySort, schema, blockedFields);

        // 分页
        const offset = (safePage - 1) * safePageSize;
        const stocks = await query
          .select(...stockColumns(schema))
          .limit(safePageSize)
          .offset(offset);

        return {
          coverage,
          fundamentalFreshness,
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
          honesty,
        };
    });

    // 诚实契约：请求含「库内不存在 / 无映射」的字段时，结果不得以 'real' 背书。
    // AND → 'unavailable'（整体不可评估）；OR 且仍有可支持条件 → 'partial'。
    // dataSource 顶层与 data 内双写同值（sendHonest 不变式）。
    const { honesty, ...rest } = result;
    sendHonest(
      res,
      honesty.dataSource,
      { ...rest, unsupportedFields: honesty.unsupportedFields },
      honesty.unavailableReason,
    );
  } catch (error) {
    console.error('选股筛选失败:', error);
    // 内存库降级态（R0′-9 后无行情/估值来源）：筛选字段全部依赖行情数据，
    // 无法真实评估 → 诚实标注 unavailable。PostgreSQL 模式下查询真实执行，
    // 此时「空结果」只有在**所有条件字段都真实存在**时才表示「无符合条件股票」
    // （见 decideScreenerHonesty：含缺列字段时改标 unavailable/partial）。
    if (error instanceof FabricatedDataRefusedError || isMemoryMode()) {
      const body = req.body as ScreenerRequest;
      const fallbackPageSize = Math.min(Math.max(body.pageSize ?? 50, 1), 200);
      const fallbackPage = Math.max(body.page ?? 1, 1);
      return res.json({
        success: true,
        data: {
          stocks: [],
          dataSource: 'unavailable',
          notes: '数据库处于内存降级态，无真实行情/估值数据源，筛选条件无法评估',
          pagination: { page: fallbackPage, pageSize: fallbackPageSize, totalCount: 0, totalPages: 0, hasNextPage: false, hasPrevPage: false },
          sortConfig: { sortBy: body.sortBy ?? 'change_percent', sortOrder: body.sortOrder ?? 'desc', secondarySort: body.secondarySort },
        },
      });
    }
    res.status(500).json({
      success: false,
      error: '选股筛选失败',
      details: process.env.NODE_ENV === 'development'
        ? (error instanceof Error ? error.message : '未知错误')
        : undefined,
    });
  }
});

/**
 * 获取预设模板列表
 * GET /api/screener/templates
 */
router.get('/screener/templates', catalogAuth, async (req: Request, res: Response) => {
  const customs = await customTemplates.list(req, res);
  if (!customs) return;
  const category = req.query.category as string | undefined;
  let presets = PRESET_TEMPLATES;

  if (category && ['value', 'growth', 'momentum', 'technical', 'income'].includes(category)) {
    presets = PRESET_TEMPLATES.filter(t => t.category === category);
  }

  const allTemplates = [
    ...presets,
    ...customs,
  ];

  // 目录本身仍是静态定义，不含行情结果。但为旧模板附上列探测结果，
  // 用户在点击运行前即可知道哪些条件会因缺列而不可评估。
  let templatesWithAvailability = allTemplates;
  try {
    const schema = await getScreenerSchema();
    templatesWithAvailability = allTemplates.map((template) => {
      const unsupportedFields = template.conditions
        .filter((condition) => !FIELD_MAP[condition.field] || !columnExists(FIELD_MAP[condition.field], schema))
        .map((condition) => condition.field)
        .filter((field, index, fields) => fields.indexOf(field) === index);
      return {
        ...template,
        availability: unsupportedFields.length === 0 ? 'available' : 'unavailable',
        unsupportedFields,
        unavailableReason: unsupportedFields.length
          ? `筛选字段 ${unsupportedFields.join('、')} 在数据库中不存在，运行时不会伪装成正常无命中`
          : undefined,
      };
    });
  } catch {
    templatesWithAvailability = allTemplates.map((template) => ({
      ...template,
      availability: 'unknown',
      unsupportedFields: template.conditions.map((condition) => condition.field),
      unavailableReason: '无法探测数据库列定义，运行时会明示字段可用性',
    }));
  }
  sendHonest(res, 'unavailable', {
    presets: templatesWithAvailability.filter((template) => presets.some((preset) => preset.id === template.id)),
    customs: templatesWithAvailability.filter((template) => customs.some((custom) => custom.id === template.id)),
    categories: ['value', 'growth', 'momentum', 'technical', 'income'],
    total: allTemplates.length,
    message: '静态策略模板目录附带字段列探测结果，不含行情数据或选股结果；运行结果以模板接口的 dataSource 为准',
  });
});

/**
 * 使用预设模板筛选
 * POST /api/screener/templates/:id/run
 */
router.post('/screener/templates/:id/run', catalogAuth, validateBody(schemas.screenerTemplateRun), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const preset = PRESET_TEMPLATES.find(t => t.id === id);
    const customs = preset ? [] : await customTemplates.list(req, res);
    if (!customs) return;
    const template = preset || customs.find(t => t.id === id);

    if (!template) {
      return res.status(404).json({
        success: false,
        error: '模板不存在',
      });
    }

    const page = parseInt(req.body.page as string) || 1;
    const pageSize = Math.min(parseInt(req.body.pageSize as string) || 50, 200);

    const result = await withSnapshot(db.connection, async (connection) => {
        const original = await getScreenerSchema();
        let query = buildBaseQuery(original,connection);
        const {available:schema,coverage,empty}=await coverageFor(query,original,FIELD_MAP,template.conditions);
        const honesty = decideScreenerHonesty(template.conditions, 'and', schema);
        if (empty.length) honesty.unavailableReason=`当日无可核验值的条件为 ${empty.join('、')}。`+
          (honesty.dataSource==='partial'?'结果仅反映可用条件。':'条件无法评估，空结果不代表无人命中。');
        query = applyConditions(query, template.conditions, 'and', schema);

        const countResult = await query.clone()
          .clearSelect()
          .clearOrder()
          .count('* as total')
          .first();
        const totalCount = parseInt(String(countResult?.total || '0'));

        query = applySorting(query, template.sortBy, template.sortOrder, template.secondarySort, schema);

        const offset = (page - 1) * pageSize;
        const stocks = await query
          .select(...stockColumns(schema))
          .limit(pageSize)
          .offset(offset);

        return {
          coverage,
          stocks: stocks.map(mapStockRow),
          pagination: {
            page,
            pageSize,
            totalCount,
            totalPages: Math.ceil(totalCount / pageSize),
          },
          honesty,
        };
    });

    // 模板条件里含「库内不存在 / 无映射」的字段时同样不得标 'real'（与 /screener/filter 同口径）
    const { honesty, ...rest } = result;
    sendHonest(
      res,
      honesty.dataSource,
      {
        template: {
          id: template.id,
          conditions: template.conditions,
          name: template.name,
          nameEn: template.nameEn,
          description: template.description,
          category: template.category,
          icon: template.icon,
        },
        ...rest,
        unsupportedFields: honesty.unsupportedFields,
      },
      honesty.unavailableReason,
    );
  } catch (error) {
    console.error('模板筛选失败:', error);
    res.status(500).json({
      success: false,
      error: '模板筛选失败',
    });
  }
});

/**
 * 保存自定义筛选条件
 * POST /api/screener/templates
 */
router.post('/screener/templates', authMiddleware, validateBody(schemas.screenerTemplateSave), async (req: Request, res: Response) => {
  try {
    const { name, description, conditions, sortBy, sortOrder, secondarySort } = req.body;

    for (const cond of conditions) {
      if (!ALLOWED_FIELDS.has(cond.field)) {
        return res.status(400).json({
          success: false,
          error: `不支持的筛选字段: ${cond.field}`,
        });
      }
    }

    const template: Omit<ScreenerTemplate, 'id'> = {
      name,
      nameEn: '',
      description: description || '',
      icon: '📋',
      category: 'custom',
      conditions,
      sortBy: sortBy || 'change_percent',
      sortOrder: sortOrder || 'desc',
      secondarySort,
    };

    await customTemplates.create(req, res, template);
  } catch (error) {
    console.error('保存模板失败:', error);
    res.status(500).json({
      success: false,
      error: '保存模板失败',
    });
  }
});

/**
 * 删除自定义模板
 * DELETE /api/screener/templates/:id
 */
router.delete('/screener/templates/:id', authMiddleware, customTemplates.remove);

/**
 * 获取可筛选字段列表 (含元信息)
 * GET /api/screener/fields
 */
router.get('/screener/fields', async (_req: Request, res: Response) => {
  // 目录只探测列定义，不读取行情行，避免每次打开字段选择器扫描全库。
  // available 表示字段可被查询，valueCoverage 留给实际筛选响应的 coverage。
  try {
    const schema = await getScreenerSchema();
    const fields = FIELD_META.map((meta) => {
      const mapped = FIELD_MAP[meta.field];
      const available = Boolean(mapped && columnExists(mapped, schema));
      return {
        ...meta,
        available,
        unavailableReason: available ? undefined : '字段对应的数据列在当前数据库中不存在，筛选时不会伪装成正常无命中',
      };
    });
    const unavailable = fields.filter((field) => !field.available);
    const dataSource: HonestDataSource = unavailable.length === 0 ? 'real' : 'partial';
    sendHonest(res, dataSource, {
      fields,
      operators: OPERATORS,
      categories: [...new Set(FIELD_META.map(f => f.category))],
      message: '可筛选字段目录仅探测数据库列定义，不含行情数据；字段值覆盖率以筛选响应为准',
      unsupportedFields: unavailable.map((field) => field.field),
    }, unavailable.length ? `当前数据库缺少 ${unavailable.map((field) => field.field).join('、')}，对应条件不可评估` : undefined);
  } catch {
    const fields = FIELD_META.map((meta) => ({
      ...meta,
      available: false,
      unavailableReason: '无法探测数据库列定义，字段可用性未知，筛选时会明示原因',
    }));
    sendHonest(res, 'unavailable', {
      fields,
      operators: OPERATORS,
      categories: [...new Set(FIELD_META.map(f => f.category))],
      message: '无法探测数据库列定义，未将字段缺失伪装成正常无命中',
      unsupportedFields: FIELD_META.map((field) => field.field),
    }, '数据库列定义不可用，字段目录无法确认可用性');
  }
});

/**
 * 快速筛选 (预设快捷条件)
 * POST /api/screener/quick
 */
router.post('/screener/quick', async (req: Request, res: Response) => {
  try {
    const { preset, page = 1, pageSize = 50 } = req.body;

    const QUICK_FILTERS: Record<string, { conditions: ScreenerCondition[]; sortBy: string; sortOrder: string }> = {
      limit_up: {
        conditions: [{ field: 'change_percent', operator: 'gte', value: 9.9 }],
        sortBy: 'turnover', sortOrder: 'desc',
      },
      limit_down: {
        conditions: [{ field: 'change_percent', operator: 'lte', value: -9.9 }],
        sortBy: 'turnover', sortOrder: 'desc',
      },
      high_turnover: {
        conditions: [{ field: 'turnover_rate', operator: 'gte', value: 10 }],
        sortBy: 'turnover_rate', sortOrder: 'desc',
      },
      low_pe: {
        conditions: [
          { field: 'pe_ratio', operator: 'gt', value: 0 },
          { field: 'pe_ratio', operator: 'lt', value: 15 },
        ],
        sortBy: 'pe_ratio', sortOrder: 'asc',
      },
      new_high: {
        conditions: [
          { field: 'change_percent', operator: 'gt', value: 0 },
          { field: 'turnover_rate', operator: 'gte', value: 3 },
        ],
        sortBy: 'change_percent', sortOrder: 'desc',
      },
    };

    const filter = QUICK_FILTERS[preset];
    if (!filter) {
      return res.status(400).json({
        success: false,
        error: `未知的快速筛选: ${preset}`,
      });
    }

    const safePageSize = Math.min(Math.max(pageSize, 1), 200);
    const safePage = Math.max(page, 1);

    const result = await withSnapshot(db.connection, async (connection) => {
        const original = await getScreenerSchema();
        let query = buildBaseQuery(original,connection);
        const {available:schema,coverage,empty}=await coverageFor(query,original,FIELD_MAP,filter.conditions);
        const honesty = decideScreenerHonesty(filter.conditions, 'and', schema);
        if (empty.length) honesty.unavailableReason=`当日无可核验值的条件为 ${empty.join('、')}。`+
          (honesty.dataSource==='partial'?'结果仅反映可用条件。':'条件无法评估，空结果不代表无人命中。');
        query = applyConditions(query, filter.conditions, 'and', schema);

        const countResult = await query.clone()
          .clearSelect()
          .clearOrder()
          .count('* as total')
          .first();
        const totalCount = parseInt(String(countResult?.total || '0'));

        query = applySorting(query, filter.sortBy, filter.sortOrder, undefined, schema);

        const offset = (safePage - 1) * safePageSize;
        const stocks = await query
          .select(...stockColumns(schema))
          .limit(safePageSize)
          .offset(offset);

        return {
          coverage,
          stocks: stocks.map(mapStockRow),
          pagination: {
            page: safePage,
            pageSize: safePageSize,
            totalCount,
            totalPages: Math.ceil(totalCount / safePageSize),
          },
          honesty,
        };
    });

    // 与 /screener/filter 同口径：含无法评估字段时不得标 'real'
    const { honesty, ...rest } = result;
    sendHonest(
      res,
      honesty.dataSource,
      { preset, ...rest, unsupportedFields: honesty.unsupportedFields },
      honesty.unavailableReason,
    );
  } catch (error) {
    console.error('快速筛选失败:', error);
    res.status(500).json({ success: false, error: '快速筛选失败' });
  }
});

export default router;
