import { watchlistKey } from '../hooks/useWatchlistGroups';
/**
 * 股票筛选器 v5 — 8大策略模板 + 多维度核心指标 + 筛选说明
 * 
 * 对标：芝士财富/同花顺选股功能
 * 策略：价值投资、动量策略、小而美、防御收益、超跌反弹、热门追击、
 *       低估值修复、高股息策略
 * 指标：行情/估值/财务/技术/行业 5维度
 */

import React, { useState, useMemo, useEffect, useCallback, useRef } from 'react';
import { useLocation, useNavigate, useNavigationType, useSearchParams } from 'react-router-dom';
import { alignScreenEntry, rememberScreen, restoreScreenFocus, screenPosition, screenTable, type ScreenPosition } from './screenerReturn';
import { ScreenEvidence, ScreenCoverage, type ScreenInfo } from '../components/Stock/ScreenEvidence';
import type { FundamentalEvidence } from '@shared/fundamentals';
import { apiFetch } from '../utils/api';
import { useSyncPageDataSource } from '../utils/pageDataSource';
import { classifyAiResponse } from '../utils/aiResponse';
import { Card, Button, Tag, Table, Empty, Skeleton, Typography, message, Space, Tooltip } from 'antd';
import {
  RiseOutlined, FireOutlined, ThunderboltOutlined,
  ReloadOutlined, FilterOutlined,
  FundOutlined,
  StarOutlined, StarFilled,
  RobotOutlined,
  FallOutlined, RocketOutlined, SafetyOutlined,
  DollarOutlined, TrophyOutlined, PercentageOutlined,
  InfoCircleOutlined, AudioOutlined,
} from '@ant-design/icons';

const { Title, Text } = Typography;

import { THEME, GOLD } from '../styles/theme-constants';
import { useWatchlistStore } from '../hooks/useWatchlistStore';
import { useGamificationStore } from '../store/useGamificationStore';
import { parseStockList } from '@shared/types';
import StrategyPrincipleCard, { type StrategyCondition } from '../components/Screener/StrategyPrincipleCard';
import controls from './ScreenerControls.module.css';
const BG = THEME.bg;
const CARD_BG = THEME.cardBg;
const BORDER = THEME.border;
const TEXT = THEME.text;
const TEXT_SEC = THEME.textSec;
const COLOR_UP = THEME.up;
const COLOR_DOWN = THEME.down;
const ACCENT = THEME.accent;

function finiteOrNull(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

interface StockData {
  raw:Record<string,unknown>;
  proof?:FundamentalEvidence|null;
  symbol: string;
  name: string;
  price: number | null;
  changePercent: number | null;
  change: number | null;
  volume: string;
  marketCap: string;
  marketCapNum: number | null;
  tradeDate?: string;
  industry?: string;
  pe?: number;
  pb?: number;
  roe?: number;
  turnoverRate?: number | null;
  amplitude?: number;
  high?: number;
  low?: number;
  open?: number;
  prevClose?: number;
}

/**
 * 服务端筛选（/api/screener/*）的诚实契约词表。
 *
 * 后端对「筛选字段在数据库中不存在」的请求**恒回 HTTP 200 + success:true**，
 * 前端不能靠状态码判断，只能读 dataSource：
 *   'real'        → 0 结果才真正表示「没有符合条件的股票」
 *   'partial'     → OR 语义下仍有可支持条件，结果只反映部分条件
 *   'unavailable' → 条件无法评估，结果恒空且无意义
 */
type ScreenerDataSource = 'real' | 'partial' | 'unavailable';

interface ScreenerHonesty {
  dataSource: ScreenerDataSource;
  limitedSample?: boolean;
  /** 恒存在；全部字段可支持时为 [] */
  unsupportedFields: string[];
  /** 仅在非 real 时出现 */
  unavailableReason?: string;
  /** M2：安全错期降级标识（<=3 交易日沿用上一对齐快照） */
  fundamentalsMode?: 'same_day' | 'prior_aligned_snapshot' | 'blocked' | null;
  fundamentalsAsOf?: string | null;
  fundamentalsLagDays?: number | null;
  quotesLatestDate?: string | null;
}

/** 本地（前端谓词）筛选路径的默认值：无服务端响应即视为可评估 */
const REAL_HONESTY: ScreenerHonesty = { dataSource: 'real', unsupportedFields: [] };

/**
 * dataSource → Tag（沿用 FundFlowPage 的 dsTag 口径，不自创配色体系）：
 * unavailable / partial 一律 default（灰），不得染成真实源的蓝色，
 * 否则「条件无法评估」会被读成「已有真实结果」。
 */
function screenerDsTag(ds: ScreenerDataSource) {
  if (ds === 'unavailable') return <Tag color="default">不可得</Tag>;
  if (ds === 'partial') return <Tag color="default">部分缺失</Tag>;
  return <Tag color="blue">真实数据</Tag>;
}

/**
 * 指标筛选方向 —— 描述"该条件取数值的哪一端"，是对 filter 代码的客观陈述，
 * 不含"哪种更好"的主观判断。
 */
type MetricDirection = 'high' | 'low' | 'set';

const DIRECTION_TEXT: Record<MetricDirection, string> = {
  high: '取高端 · 数值越大越容易命中本条件',
  low: '取低端 · 数值越小越容易命中本条件',
  set: '集合匹配 · 行业名称命中清单即算命中',
};

interface FilterMetric {
  id: string;
  name: string;
  icon: React.ReactNode;
  color: string;
  category: string;
  description: string;
  tooltip: string;
  /** 依赖的 StockData 字段 */
  field: string;
  /** 与 filter 同源的判定表达式（展示用，须与 filter 一致） */
  expr: string;
  /** 数值口径说明（单位/来源），无特殊口径可省略 */
  unit?: string;
  direction: MetricDirection;
  filter: (s: StockData) => boolean;
}

/** 运行时条件：展示契约 + 真实谓词 */
interface RuntimeCondition extends StrategyCondition {
  test: (s: StockData) => boolean;
}

interface StrategyTemplate {
  id: string;
  name: string;
  description: string;
  icon: React.ReactNode;
  color: string;
  metrics: string[];
  /** 真实筛选条件（AND）。filter 由此组合而来，避免展示与执行脱节 */
  conditions: RuntimeCondition[];
  filter: (s: StockData) => boolean;
  explanation: string;
  fetchFromApi?: boolean;
  apiEndpoint?: string;
}

/** 由条件列表组合出 filter：全部条件满足才命中（与原 && 语义一致） */
const buildFilter =
  (conditions: RuntimeCondition[]) =>
  (s: StockData): boolean =>
    conditions.every((c) => c.test(s));

// 行业清单 —— 原先在 4 处内联重复，抽出后指标与策略共用同一份，
// 保证「策略原理卡」展示的行业与实际匹配的行业完全一致。
const HOT_INDUSTRIES = ['电子', '计算机', '电力设备', '国防军工', '通信', '汽车', '医药生物'];
const DEFENSIVE_INDUSTRIES = ['公用事业', '银行', '食品饮料', '医药生物', '交通运输', '煤炭'];

const inIndustry = (list: string[]) => (s: StockData) =>
  list.some((ind) => s.industry?.includes(ind));

// ===== 核心筛选指标 — 10个多维度 =====
const FILTER_METRICS: FilterMetric[] = [
  {
    id: 'strong_momentum', name: '强势动量', icon: <RiseOutlined />, color: '#f59e0b',
    category: '行情', description: '涨幅 > 3%', tooltip: '当日涨幅超过3%的强势股，反映短期资金追捧程度',
    field: 'changePercent', expr: 'changePercent > 3', unit: '%，当日行情快照',
    direction: 'high',
    filter: (s) => Number(s.changePercent) > 3,
  },
  {
    id: 'high_turnover', name: '高换手率', icon: <FireOutlined />, color: 'var(--color-up)',
    category: '行情', description: '换手率 > 5%', tooltip: '换手率超过5%，说明市场交投活跃，流动性好',
    field: 'turnoverRate', expr: 'turnoverRate > 5', unit: '%，当日行情快照',
    direction: 'high',
    filter: (s) => Number(s.turnoverRate) > 5,
  },
  {
    id: 'high_amplitude', name: '高振幅', icon: <ThunderboltOutlined />, color: '#f97316',
    category: '行情', description: '振幅 > 7%', tooltip: '日内振幅超过7%，波动剧烈，适合短线操作',
    field: 'amplitude', expr: 'amplitude > 7', unit: '%，当日行情快照',
    direction: 'high',
    filter: (s) => Number(s.amplitude) > 7,
  },
  {
    id: 'low_pe', name: '低市盈率', icon: <PercentageOutlined />, color: 'var(--color-down)',
    category: '估值', description: 'PE < 15', tooltip: '市盈率低于15倍，估值处于偏低水平，安全边际较高',
    field: 'pe', expr: 'pe > 0 && pe < 15', unit: '倍，取自行情接口 peRatio',
    direction: 'low',
    filter: (s) => Number(s.pe) > 0 && Number(s.pe) < 15,
  },
  {
    id: 'low_pb', name: '低市净率', icon: <DollarOutlined />, color: '#14b8a6',
    category: '估值', description: 'PB < 1.5', tooltip: '市净率低于1.5倍，接近净资产价值，防御性强',
    field: 'pb', expr: 'pb > 0 && pb < 1.5', unit: '倍，取自行情接口 pbRatio',
    direction: 'low',
    filter: (s) => Number(s.pb) > 0 && Number(s.pb) < 1.5,
  },
  {
    id: 'large_cap', name: '大盘蓝筹', icon: <FundOutlined />, color: '#3b82f6',
    category: '财务', description: '市值 > 200亿', tooltip: '市值超过200亿，流动性好，机构关注度高',
    field: 'marketCapNum', expr: 'marketCapNum > 2000000', unit: '万元（2000000 万 = 200 亿）',
    direction: 'high',
    filter: (s) => Number(s.marketCapNum) > 2000000,
  },
  {
    id: 'small_cap', name: '小盘成长', icon: <RocketOutlined />, color: '#ec4899',
    category: '财务', description: '市值 < 50亿', tooltip: '市值小于50亿，弹性大，适合小资金博弈',
    field: 'marketCapNum', expr: 'marketCapNum > 0 && marketCapNum < 500000', unit: '万元（500000 万 = 50 亿）',
    direction: 'low',
    filter: (s) => Number(s.marketCapNum) > 0 && Number(s.marketCapNum) < 500000,
  },
  {
    id: 'oversold', name: '超跌反弹', icon: <FallOutlined />, color: '#8b5cf6',
    category: '技术', description: '跌幅 > 5%', tooltip: '当日跌幅超过5%，短期超卖，存在技术性反弹机会',
    field: 'changePercent', expr: 'changePercent < -5', unit: '%，当日行情快照',
    direction: 'low',
    filter: (s) => Number(s.changePercent) < -5,
  },
  {
    id: 'hot_industry', name: '热门行业', icon: <FireOutlined />, color: '#f59e0b',
    category: '行业', description: '科技/新能源/军工', tooltip: '电子、计算机、电力设备、国防军工、通信、汽车等热门赛道',
    field: 'industry', expr: `industry 包含 [${HOT_INDUSTRIES.join(' / ')}] 之一`,
    direction: 'set',
    filter: inIndustry(HOT_INDUSTRIES),
  },
  {
    id: 'defensive', name: '防御型', icon: <SafetyOutlined />, color: '#14b8a6',
    category: '行业', description: '公用事业/银行/食品', tooltip: '公用事业、银行、食品饮料、医药生物、交通运输等防御型行业',
    field: 'industry', expr: `industry 包含 [${DEFENSIVE_INDUSTRIES.join(' / ')}] 之一`,
    direction: 'set',
    filter: inIndustry(DEFENSIVE_INDUSTRIES),
  },
];

/** 指标说明 tooltip —— 内容全部来自 FILTER_METRICS 的真实定义，不额外编写公式 */
const renderMetricTooltip = (m: FilterMetric) => (
  <div style={{ fontSize: 12, lineHeight: 1.7, maxWidth: 260 }}>
    <div style={{ fontWeight: 700, marginBottom: 4 }}>{m.name}（{m.category}）</div>
    <div>{m.tooltip}</div>
    <div style={{ marginTop: 6, opacity: 0.85 }}>
      判定式：<code style={{ fontFamily: 'monospace' }}>{m.expr}</code>
    </div>
    {m.unit && <div style={{ opacity: 0.85 }}>口径：{m.unit}</div>}
    <div style={{ opacity: 0.85 }}>方向：{DIRECTION_TEXT[m.direction]}</div>
  </div>
);

// ===== 8大推荐策略模板 =====
// 每个策略先声明 conditions（展示 + 执行同源），filter 再由 buildFilter 组合，
// 保证「策略原理卡」里展示的条件就是真正跑的条件。

// 复用度较高的条件构造器
const condMarketCap = (op: '>' | '<', threshold: number, label: string): RuntimeCondition => ({
  field: 'marketCapNum',
  label,
  expr: `marketCapNum ${op} ${threshold}（万元，即 ${threshold / 10000} 亿）`,
  test: (s) => (op === '>' ? Number(s.marketCapNum) > threshold : Number(s.marketCapNum) > 0 && Number(s.marketCapNum) < threshold),
});

const condIndustry = (list: string[], label: string): RuntimeCondition => ({
  field: 'industry',
  label,
  expr: `industry 包含 [${list.join(' / ')}] 之一`,
  test: inIndustry(list),
});

/** 策略声明：不含 filter，filter 统一由 conditions 组合生成 */
type StrategyTemplateDef = Omit<StrategyTemplate, 'filter'>;

const STRATEGY_DEFS: StrategyTemplateDef[] = [
  {
    id: 'value_investing', name: '价值投资', description: '大盘蓝筹 + 低估值',
    icon: <TrophyOutlined />, color: 'var(--color-down)',
    metrics: ['large_cap', 'low_pe'],
    conditions: [
      condMarketCap('>', 2000000, '大盘蓝筹'),
      { field: 'pe', label: '估值不高', expr: 'pe > 0 && pe < 20', test: (s) => Number(s.pe) > 0 && Number(s.pe) < 20 },
    ],
    explanation: '筛选市值>200亿且PE<20的蓝筹股，适合中长期价值投资。核心逻辑：大市值保证流动性，低估值提供安全边际。',
  },
  {
    id: 'momentum_strategy', name: '动量策略', description: '强势上涨 + 活跃成交',
    icon: <RiseOutlined />, color: '#f59e0b',
    metrics: ['strong_momentum', 'high_turnover'],
    conditions: [
      { field: 'changePercent', label: '当日强势', expr: 'changePercent > 3', test: (s) => Number(s.changePercent) > 3 },
      { field: 'turnoverRate', label: '成交活跃', expr: 'turnoverRate > 3', test: (s) => Number(s.turnoverRate) > 3 },
    ],
    explanation: '筛选涨幅>3%且换手>3%的强势股，适合趋势跟踪。核心逻辑：追涨强势标的，量价配合确认动能。',
  },
  {
    id: 'small_growth', name: '小而美', description: '小盘 + 活跃 + 热门赛道',
    icon: <RocketOutlined />, color: '#ec4899',
    metrics: ['small_cap', 'high_turnover', 'hot_industry'],
    conditions: [
      condMarketCap('<', 500000, '小市值'),
      { field: 'turnoverRate', label: '成交活跃', expr: 'turnoverRate > 3', test: (s) => Number(s.turnoverRate) > 3 },
      condIndustry(HOT_INDUSTRIES, '热门赛道'),
    ],
    explanation: '筛选市值<50亿、换手>3%且处于热门赛道的成长股。核心逻辑：小市值弹性大，叠加行业风口提升胜率。',
  },
  {
    id: 'defensive_yield', name: '防御收益', description: '防御行业 + 估值合理',
    icon: <SafetyOutlined />, color: '#14b8a6',
    metrics: ['defensive', 'large_cap', 'low_pb'],
    conditions: [
      condIndustry(DEFENSIVE_INDUSTRIES, '防御行业'),
      condMarketCap('>', 500000, '中大市值'),
      { field: 'pb', label: '市净率合理', expr: 'pb > 0 && pb < 2', test: (s) => Number(s.pb) > 0 && Number(s.pb) < 2 },
    ],
    explanation: '筛选防御型行业中市值>50亿且PB<2的标的。核心逻辑：弱市中防御板块抗跌，低PB提供下行保护。',
  },
  {
    id: 'oversold_bounce', name: '超跌反弹', description: '深跌 + 高换手',
    icon: <FallOutlined />, color: '#8b5cf6',
    metrics: ['oversold', 'high_turnover'],
    conditions: [
      { field: 'changePercent', label: '当日深跌', expr: 'changePercent < -5', test: (s) => Number(s.changePercent) < -5 },
      { field: 'turnoverRate', label: '有资金承接', expr: 'turnoverRate > 3', test: (s) => Number(s.turnoverRate) > 3 },
      { field: 'name', label: '排除 ST', expr: "!name.includes('ST')", test: (s) => !s.name?.includes('ST') },
    ],
    explanation: '筛选跌幅>5%、换手>3%的非ST股。核心逻辑：短期超卖后资金博弈反弹，高换手说明有资金承接。',
  },
  {
    id: 'hot_chase', name: '热门追击', description: '热门赛道 + 趋势确认',
    icon: <ThunderboltOutlined />, color: '#f97316',
    metrics: ['hot_industry', 'strong_momentum', 'large_cap'],
    conditions: [
      condIndustry(HOT_INDUSTRIES, '热门赛道'),
      { field: 'changePercent', label: '趋势确认', expr: 'changePercent > 2', test: (s) => Number(s.changePercent) > 2 },
      condMarketCap('>', 500000, '中大市值'),
    ],
    explanation: '筛选热门赛道中涨>2%且市值>50亿的标的。核心逻辑：热点行业+资金确认+流动性保障，三重过滤提高胜率。',
  },
  {
    id: 'low_valuation', name: '低估值修复', description: 'PE<15 + PB<1.5 + 盈利',
    icon: <DollarOutlined />, color: '#3b82f6',
    metrics: ['low_pe', 'low_pb', 'large_cap'],
    conditions: [
      { field: 'pe', label: '低市盈率', expr: 'pe > 0 && pe < 15', test: (s) => Number(s.pe) > 0 && Number(s.pe) < 15 },
      { field: 'pb', label: '低市净率', expr: 'pb > 0 && pb < 1.5', test: (s) => Number(s.pb) > 0 && Number(s.pb) < 1.5 },
      condMarketCap('>', 500000, '中大市值'),
    ],
    explanation: 'PE<15、PB<1.5且市值>50亿的低估标的。核心逻辑：双低估值+大市值，适合逆向布局等待估值修复。',
  },
  {
    id: 'ai_gems', name: 'AI潜力发现', description: 'AI多因子综合评分',
    icon: <RobotOutlined />, color: '#ec4899',
    metrics: ['ai_gems'],
    // 前端不做条件过滤，结果整体来自 /api/ai/gems 打分
    conditions: [],
    fetchFromApi: true,
    apiEndpoint: '/api/ai/gems',
    explanation: 'AI模型综合动量、成交、规模、行业四维因子打分。机器挖掘人眼难以发现的潜力标的，适合辅助决策。',
  },
];

const STRATEGY_TEMPLATES: StrategyTemplate[] = STRATEGY_DEFS.map((t) => ({
  ...t,
  filter: buildFilter(t.conditions),
}));

// /tech/batch 至多处理 40 只，返回的日期窗口独立于模板的筛选日。
const TECH_BATCH_LIMIT = 40;
const TECH_FIELDS = ['change5d', 'change20d', 'maDeviation', 'rsi14'] as const;
type TechData = Record<typeof TECH_FIELDS[number], number | null>;
type TechRows = Record<string, TechData>;
interface TechPage {
  page: StockData[];
  rows: TechRows;
  cutoff: string | null;
  missing: string[];
  dateIssue: boolean;
  busy: boolean;
}
const NO_TECH: TechRows = {};

function technicalCutoff(days: unknown): string | null {
  if (!Array.isArray(days) || !days.length) return null;
  let last = '';
  for (const day of days) {
    if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) || day <= last ||
        !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0, 10) !== day) return null;
    last = day;
  }
  return last;
}

async function readTechnicalBatch(symbols: string[], signal: AbortSignal, prior: boolean, latest?: string | null) {
  const response = await apiFetch('/api/tech/batch', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
    body: JSON.stringify({ symbols }),
  });
  const body = await response.json();
  const payload = body?.data;
  if (!body?.success || body.dataSource === 'unavailable' || !payload || payload.dataSource === 'unavailable') return null;
  const cutoff = technicalCutoff(payload.expectedDays);
  // 旧接口不带日期，只在非旧日模式兼容。明确给出了无效窗口时一律隐藏。
  const dateIssue = (!cutoff && (prior || payload.expectedDays !== undefined)) ||
    !!(cutoff && latest && cutoff > latest);
  const rows: TechRows = {};
  if (!dateIssue) {
    const map = payload.data ?? payload;
    for (const symbol of symbols) {
      const row = map[symbol];
      if (!row || (row.symbol && row.symbol !== symbol) || row.dataSource === 'unavailable') continue;
      rows[symbol] = {
        change5d: finiteOrNull(row.change5d), change20d: finiteOrNull(row.change20d),
        maDeviation: finiteOrNull(row.maDeviation), rsi14: finiteOrNull(row.rsi14),
      };
    }
  }
  return { rows, cutoff, dateIssue };
}

function usePageTechnicals(page: StockData[], enabled: boolean, prior: boolean, latest?: string | null) {
  const [state, setState] = useState<TechPage | null>(null);
  const request = useRef<AbortController | null>(null);
  const load = useCallback(async (previous?: TechPage) => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const symbols = page.map(row => row.symbol);
    const needed = previous?.missing ?? symbols;
    const rows = { ...previous?.rows };
    for (const symbol of needed) delete rows[symbol];
    const cutoff = previous?.cutoff ?? null;
    setState({ page, rows, cutoff, missing: [], dateIssue: false, busy: true });
    // 首次挂载被取消时不发请求，响应状态、漏项集合均不触发下一轮请求。
    await Promise.resolve();
    if (controller.signal.aborted) return;
    const tasks = [];
    for (let i = 0; i < needed.length; i += TECH_BATCH_LIMIT) {
      tasks.push(readTechnicalBatch(needed.slice(i, i + TECH_BATCH_LIMIT), controller.signal, prior, latest));
    }
    const batches = await Promise.allSettled(tasks);
    if (controller.signal.aborted || request.current !== controller) return;
    const clocks = new Set<string | null>();
    if (Object.keys(rows).length) clocks.add(cutoff);
    let dateIssue = false;
    for (const batch of batches) {
      if (batch.status !== 'fulfilled' || !batch.value) continue;
      dateIssue ||= batch.value.dateIssue;
      if (!Object.keys(batch.value.rows).length) continue;
      clocks.add(batch.value.cutoff);
      Object.assign(rows, batch.value.rows);
    }
    if (clocks.size > 1) {
      // 看不到一致的截止日时，不能在表头标一个日期却展示不同窗口的值。
      setState({ page, rows: {}, cutoff: null, missing: symbols, dateIssue: true, busy: false });
      return;
    }
    const missing = symbols.filter(symbol => TECH_FIELDS.some(field => rows[symbol]?.[field] == null));
    setState({ page, rows, cutoff: [...clocks][0] ?? null, missing, dateIssue, busy: false });
  }, [page, prior, latest]);

  useEffect(() => {
    if (enabled && page.length) void load();
    else setState(null);
    return () => request.current?.abort();
  }, [enabled, page, load]);

  // 同一代码也可能已换价。翻页、刷新或重筛时立即隔离上一页的渲染状态。
  const current = enabled && state?.page === page ? state : null;
  return { current, retry: () => { if (current?.missing.length && !current.busy) void load(current); } };
}

function filterTemplate(rows: StockData[], search: string) {
  if (!search) return rows;
  const q = search.toLowerCase();
  return rows.filter(s => s.symbol.toLowerCase().includes(q) || s.name.includes(q) || s.industry?.includes(q));
}

const ScreenerPage: React.FC = () => {
  const { key } = useLocation();
  const action = useNavigationType();
  const root = useRef<HTMLDivElement>(null);
  const returning = useRef<{ saved: ScreenPosition; focused?: HTMLElement; y?: number } | null>(null);
  const [returnChanged, setReturnChanged] = useState(false);
  const navigate = useNavigate();
  const [searchParams,setSearchParams] = useSearchParams();

  const [stocks, setStocks] = useState<StockData[]>([]);
  const [loading, setLoading] = useState(true);
  const [activeMetrics, setActiveMetrics] = useState<string[]>([]);
  const [activeStrategy, setActiveStrategy] = useState<string | null>(null);
  const [searchText, setSearchText] = useState('');
  const [page, setPage] = useState(1);
  const [showExplanations, setShowExplanations] = useState(false);
  const pageSize = 100;

  const [aiFilterQuery, setAiFilterQuery] = useState('');
  const [aiFilterLoading, setAiFilterLoading] = useState(false);
  const [aiFilterResult, setAiFilterResult] = useState<string>('');
  const [aiFilterSymbols, setAiFilterSymbols] = useState<string[]>([]);
  const [aiFilterStocks, setAiFilterStocks] = useState<StockData[]>([]);
  const [aiGems, setAiGems] = useState<any[]>([]);
  const [aiGemsLoading, setAiGemsLoading] = useState(false);

  // ── 服务端模板筛选（POST /api/screener/templates/:id/run）的诚实状态 ──
  // 改前：StrategyTemplatesPage 跳 `/screener?template=<id>`，本页**静默忽略**该参数，
  //       照旧展示全市场；即便调用了后端，也只读 stocks，把 unavailable 渲染成
  //       「未找到匹配股票」。现在把 dataSource / unsupportedFields / unavailableReason
  //       一并存进 state，空态怎么说由后端的诚实标注决定。
  const [templateId, setTemplateId] = useState<string | null>(null);
  const [templateStocks, setTemplateStocks] = useState<StockData[] | null>(null);
  const [allowPriorSnapshot, setAllowPriorSnapshot] = useState(false);
  const [templateLoading, setTemplateLoading] = useState(false);
  const [templateError, setTemplateError] = useState<string | null>(null);
  const [honesty, setHonesty] = useState<ScreenerHonesty>(REAL_HONESTY);
  /** 同一 template 只跑一次，避免 searchParams 引用变化导致请求回环 */
  const templateSequence=useRef(0);
  const [screenInfo,setScreenInfo]=useState<(ScreenInfo & { batch?: string }) | null>(null);
  const [selected,setSelected]=useState<StockData|null>(null);
  const templateRanRef = useRef<string | null>(null);

  const searchInputRef = useRef<HTMLInputElement>(null);

  // Cmd/Ctrl+K 快捷键聚焦搜索框
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, []);

  // 游戏化埋点：使用选股器（config 无专属计数器，复用 page_visited_distinct 计入「探索者」成就；每会话仅记一次）
  const screenerTracked = useRef(false);
  useEffect(() => {
    if (!screenerTracked.current) {
      screenerTracked.current = true;
      useGamificationStore.getState().track('page_visited_distinct');
    }
  }, []);

  const watchlistStore = useWatchlistStore();

  // 将任意来源(全量列表/涨跌榜/板块)的原始股票数组统一转为 StockData[]
  const toStockData = useCallback((rawList: any[], capUnit: '万元' | '元' = '万元'): StockData[] => {
    const seen = new Set<string>();
    const deduped: any[] = [];
    for (const s of rawList) {
      if (s && s.symbol && !seen.has(s.symbol)) { seen.add(s.symbol); deduped.push(s); }
    }
    const parsed = parseStockList(deduped);
    return parsed.map((s,i) => {
      const raw = deduped[i];
      const q = raw.latestQuote ?? raw.latest_quote ?? {};
      // parseStockList 会给缺失行情补零。此页保留原始的缺值和真实 0。
      const price = finiteOrNull(raw.close_price ?? raw.closePrice ?? q.closePrice ?? q.close_price ?? raw.price ?? raw.current_price);
      const changePercent = finiteOrNull(raw.change_percent ?? raw.changePercent ?? q.changePercent ?? q.change_percent);
      const volume = finiteOrNull(raw.volume ?? q.volume);
      const marketCapNum = s.marketCap == null ? null : s.marketCap / (capUnit === '元' ? 10_000 : 1);
      return {
        raw, proof:raw.fundamentalEvidence, tradeDate:raw.tradeDate ?? raw.trade_date,
        symbol:s.symbol, name:s.name, price, changePercent,
        change:price == null || changePercent == null ? null : price * changePercent / 100,
        volume:volume == null ? '—' : String(volume),
        marketCap:marketCapNum == null ? '—' : String(marketCapNum), marketCapNum,
        industry:s.industry || '—',
        pe:s.peRatio ?? undefined, pb:s.pbRatio ?? undefined,
        turnoverRate:finiteOrNull(raw.turnover_rate ?? raw.turnoverRate ?? q.turnoverRate ?? q.turnover_rate),
        amplitude:finiteOrNull(raw.amplitude ?? q.amplitude) ?? undefined,
      };
    });
  }, []);

  /** 退出服务端模板态：回到前端本地筛选，诚实标注一并复位 */
  const exitTemplateMode = useCallback(() => {
    if (searchParams.has('template')) {
      const params=new URLSearchParams(searchParams);
      params.delete('template');
      setSearchParams(params,{replace:true});
    }
    templateSequence.current++;
    setScreenInfo(null);
    setSelected(null);
    templateRanRef.current = null;
    setAllowPriorSnapshot(false);
    setTemplateId(null);
    setTemplateStocks(null);
    setTemplateError(null);
    setTemplateLoading(false);
    setHonesty(REAL_HONESTY);
  }, [searchParams,setSearchParams]);

  /**
   * 跑后端预设/自定义模板：POST /api/screener/templates/:id/run
   *
   * 响应恒为 HTTP 200 + success:true，因此**不判状态码**，只读
   * dataSource（顶层与 data 内同值）/ data.unsupportedFields / unavailableReason。
   */
  // 只在本次模板内保留选择。切换模板、离开筛选页和浏览器重载均恢复严格模式。
  const runTemplate = useCallback(async (id: string, allowPrior = false, returnKey?: string) => {
    returning.current = null;
    setReturnChanged(false);
    setAllowPriorSnapshot(allowPrior);
    setHonesty(REAL_HONESTY);
    const request=++templateSequence.current;
    setPage(1);
    setSearchText('');
    setSelected(null);
    setScreenInfo(null);
    setAiFilterStocks([]);
    setAiFilterSymbols([]);
    templateRanRef.current = id;
    setTemplateId(id);
    setTemplateLoading(true);
    setTemplateError(null);
    setTemplateStocks(null);
    try {
      const fetchPage=async (n:number)=>{
        const resp=await apiFetch(`/api/screener/templates/${encodeURIComponent(id)}/run`,{
          method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({page:n,pageSize:100,allowPriorSnapshot:allowPrior}),
        });
        const body=await resp.json();
        if (resp.ok===false || body?.success===false || !body?.data) throw Error('模板读取失败');
        const result=body.data;
        if (result.fundamentalsMode==='prior_aligned_snapshot') {
          const asOf=result.fundamentalsAsOf, latest=result.fundamentalFreshness?.quotesLatestDate;
          const lag=result.fundamentalsLagDays;
          if (!allowPrior || (body.dataSource ?? result.dataSource)!=='partial' ||
              (result.dataSource && result.dataSource!=='partial') ||
              !Number.isInteger(lag) || lag<1 || lag>3 ||
              typeof latest!=='string' || typeof asOf!=='string' || asOf>=latest ||
              !Array.isArray(result.stocks) || result.stocks.some((row: Record<string,any>) =>
                row.tradeDate!==latest || row.fundamentalEvidence?.tradeDate!==asOf ||
                row.screeningQuote?.tradeDate!==asOf || !Number.isFinite(row.screeningQuote?.price) ||
                row.screeningQuote.price!==row.fundamentalEvidence.close)) throw Error('快照已变化');
        }
        return body;
      };
      const body=await fetchPage(1);
      if (templateSequence.current!==request) return;
      const data=body.data;
      const rawDs = body?.dataSource ?? data?.dataSource;
      const unsupportedFields: string[] = Array.isArray(data?.unsupportedFields)
        ? data.unsupportedFields.filter((f: unknown): f is string => typeof f === 'string')
        : [];
      const reason = body?.unavailableReason ?? data?.unavailableReason;
      const reasonText = typeof reason === 'string' && reason.trim() !== '' ? reason : undefined;

      if (rawDs !== 'real' && rawDs !== 'partial' && rawDs !== 'unavailable') {
        // 后端没标来源 → 无法判断结果能不能当真。宁可说「不可评估」，也不冒充真实空结果。
        setHonesty({
          dataSource: 'unavailable',
          unsupportedFields,
          unavailableReason: reasonText ?? '后端未标注本次筛选的数据来源，无法判定结果是否可信',
        });
        setTemplateStocks([]);
        return;
      }

      const all=Array.isArray(data.stocks)?[...data.stocks]:[];
      if (rawDs!=='unavailable') {
        const total=data.pagination?.totalCount;
        const pages=data.pagination?.totalPages;
        if (pages>100) throw Error('模板页数无效');
        for (let n=2;n<=pages;n++) {
          const nextBody=await fetchPage(n);
          const next=nextBody.data;
          if (templateSequence.current!==request) return;
          if (!data.coverage?.batch || next.coverage?.batch!==data.coverage.batch ||
            next.pagination?.totalCount!==total || next.pagination?.page!==n || next.pagination?.totalPages!==pages ||
            (nextBody.dataSource ?? next.dataSource)!==rawDs ||
            next.fundamentalsMode!==data.fundamentalsMode || next.fundamentalsAsOf!==data.fundamentalsAsOf ||
            next.fundamentalsLagDays!==data.fundamentalsLagDays ||
            next.fundamentalFreshness?.quotesLatestDate!==data.fundamentalFreshness?.quotesLatestDate ||
            JSON.stringify(data.template?.conditions)!==JSON.stringify(next.template?.conditions))
            throw Error('快照已变化');
          all.push(...next.stocks);
        }
        if (typeof total==='number' && (total!==all.length || new Set(all.map(x=>x.symbol)).size!==total))
          throw Error('快照已变化');
      }
      // 旧接口可能只在 coverage 里写了缺口。无论有无命中，聊天和页面都只对可核验范围负责。
      const coverage: ScreenInfo['coverage'] = data.coverage;
      const limitedSample = !!coverage && Object.values(coverage.valid ?? {}).some(
        n => Number.isInteger(n) && n > 0 && n < coverage.universe,
      );
      const conditions = data.template?.conditions || [];
      const batch = data.coverage?.batch;
      setScreenInfo({ coverage, conditions, batch });
      setHonesty({
        dataSource: rawDs === 'real' && limitedSample ? 'partial' : rawDs,
        limitedSample,
        unsupportedFields,
        unavailableReason: reasonText,
        quotesLatestDate: data?.fundamentalFreshness?.quotesLatestDate ?? null,
        fundamentalsMode: typeof data?.fundamentalsMode === 'string' ? data.fundamentalsMode : null,
        fundamentalsAsOf: typeof data?.fundamentalsAsOf === 'string' ? data.fundamentalsAsOf : null,
        fundamentalsLagDays: typeof data?.fundamentalsLagDays === 'number' ? data.fundamentalsLagDays : null,
      });
      const rows = toStockData(all, '元');
      setTemplateStocks(rows);
      // 严格模式重取并核完所有分页，按标识定位，不沿用旧页下标或旧对象。
      const saved = returnKey && screenPosition(returnKey, id);
      if (saved) {
        const matches = filterTemplate(rows, saved.search);
        const index = matches.findIndex(row => row.symbol === saved.symbol);
        const current = matches[index];
        if (rawDs === 'unavailable' || !batch || batch !== saved.batch ||
            JSON.stringify(conditions) !== saved.conditions || !current ||
            current.proof?.id !== saved.version || current.tradeDate !== saved.tradeDate) {
          setReturnChanged(true);
        } else {
          setSearchText(saved.search);
          setPage(Math.floor(index / pageSize) + 1);
          if (saved.showProof) setSelected(current);
          returning.current = { saved };
        }
      }
    } catch (error) {
      if (templateSequence.current!==request) return;
      if (error instanceof Error && error.message==='快照已变化') {
        setTemplateError('快照已变化或结果不完整，请重新筛选');
        setTemplateStocks([]);
        return;
      }
      // 请求没完成 ≠ 没有符合条件的股票：单独给「请求失败」态，不走空态文案。
      setTemplateError('模板筛选请求失败，未能取得结果；这不代表「没有符合条件的股票」');
      setTemplateStocks(null);
      setHonesty(REAL_HONESTY);
    } finally {
      if (templateSequence.current===request) setTemplateLoading(false);
    }
  }, [toStockData]);

  // Load data — 打开即默认展示全市场(对标同花顺/富途)，多端点容错保证页面非空
  const fetchData = useCallback(async () => {
    setLoading(true);
    try {
      let merged: StockData[] = [];

      // 1) 主数据源：全市场股票列表。用相对路径走全局 fetch 代理
      //    (dev→Vite proxy→Express 返回 5541 只；prod→main.tsx→clair-api.pages.dev)
      //    信封兼容多种返回结构，避免后端形态差异导致解析为空。
      try {
        const resp = await fetch('/api/stocks?pageSize=6000');
        if (resp.ok) {
          const listResp = await resp.json();
          const apiStocks =
            listResp?.data?.stocks ??
            listResp?.data?.items ??
            (Array.isArray(listResp?.data) ? listResp.data : null) ??
            listResp?.stocks ??
            listResp?.items ??
            (Array.isArray(listResp) ? listResp : null) ??
            [];
          merged = toStockData(apiStocks);
        }
      } catch { /* 全量端点不可用 → 进入兜底 */ }

      // 2) 兜底：生产 Worker 未暴露 /api/stocks 全量端点时，
      //    用实时涨跌榜(gainers+losers)保证默认页有真实非空数据，而非空白。
      //    死链清算（2026-10-06）：旧代码打的 `/api/stocks/top` 后端**从未注册**（实测 404），
      //    该兜底分支实际从未生效。现改接后端真实注册的
      //    GET /api/market/top-gainers 与 GET /api/market/top-losers（app.ts:122 → stock.ts:306/316，
      //    本地真实行情库，dataSource:'real'|'unavailable'），并按其真实字段名 topGainers/topLosers 取值。
      if (merged.length === 0) {
        try {
          const [gRes, lRes] = await Promise.all([
            fetch('/api/market/top-gainers?limit=30'),
            fetch('/api/market/top-losers?limit=30'),
          ]);
          const readList = async (r: Response, key: 'topGainers' | 'topLosers') => {
            if (!r.ok) return [] as any[];
            const body = await r.json();
            return Array.isArray(body?.data?.[key]) ? body.data[key] : [];
          };
          const [gainers, losers] = await Promise.all([
            readList(gRes, 'topGainers'),
            readList(lRes, 'topLosers'),
          ]);
          merged = toStockData([...gainers, ...losers]);
        } catch { /* ignore */ }
      }

      // 默认按涨跌幅降序(对标同花顺/富途：打开即见涨幅榜)；搜索/策略在此基础上进一步过滤
      merged.sort((a, b) => Number(b.changePercent) - Number(a.changePercent));
      setStocks(merged);
      if (merged.length === 0) message.warning('暂时无法加载行情数据，请点击刷新重试');
    } catch (e) {
      console.error('加载数据失败:', e);
      message.error('数据加载失败');
    } finally { setLoading(false); }
  }, [toStockData]);

  useEffect(() => {
    if (searchParams.has('template')) { setLoading(false); return; }
    if (templateRanRef.current) {
      templateSequence.current++;
      templateRanRef.current=null;
      setAllowPriorSnapshot(false);
      setTemplateId(null);
      setTemplateStocks(null);
      setTemplateError(null);
      setTemplateLoading(false);
      setScreenInfo(null);
      setSelected(null);
      setHonesty(REAL_HONESTY);
    }
    fetchData();
  }, [fetchData,searchParams]);

  useEffect(() => {
    const metric = searchParams.get('metric');
    const strategy = searchParams.get('strategy');
    const industry = searchParams.get('industry');
    const template = searchParams.get('template');
    if (metric) setActiveMetrics([metric]);
    else if (strategy) setActiveStrategy(strategy);
    else if (industry) setActiveMetrics(['hot_industry']);
    // StrategyTemplatesPage 跳转带 ?template=<id>：改前被静默忽略，页面照旧显示全市场。
    // 现在真正去后端跑模板，并把诚实标注（dataSource 等）带回来决定空态怎么说。
    if (template && templateRanRef.current !== template) {
      runTemplate(template, false, action === 'POP' ? key : undefined);
    }
  }, [searchParams, runTemplate, action, key]);

  const toggleWatchlist = (symbol: string, name?: string) => {
    const added = watchlistStore.toggle({ symbol, name: name || symbol });
    message.success(added ? '已加入自选' : '已取消自选');
  };

  const toggleMetric = (metricId: string) => {
    exitTemplateMode();
    setActiveStrategy(null);
    setActiveMetrics(prev => prev.includes(metricId) ? prev.filter(id => id !== metricId) : [...prev, metricId]);
    setPage(1);
  };

  const selectStrategy = (strategyId: string) => {
    exitTemplateMode();
    setActiveMetrics([]);
    setActiveStrategy(prev => prev === strategyId ? null : strategyId);
    setPage(1);
    if (strategyId === 'ai_gems') fetchAiGems();
  };

  const fetchAiGems = useCallback(async () => {
    setAiGemsLoading(true);
    try {
      const resp = await apiFetch('/api/ai/gems', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ topN: 50, minScore: 40 }),
      });
      const data = await resp.json();
      if (data?.success && data.data?.gems) setAiGems(data.data.gems);
    } catch { message.error('潜力股数据加载失败'); }
    finally { setAiGemsLoading(false); }
  }, []);

  const handleAiFilter = useCallback(async () => {
    if (!aiFilterQuery.trim()) return;
    setAiFilterLoading(true);
    setAiFilterResult(''); setAiFilterSymbols([]); setAiFilterStocks([]);
    try {
      const isWatchlistQuery = /自选|我的股票|我的持仓|重点关注/.test(aiFilterQuery);
      let watchlistSymbols: string[] | undefined;
      if (isWatchlistQuery) {
        try {
          const saved = localStorage.getItem(watchlistKey());
          if (saved) {
            const groups = JSON.parse(saved);
            watchlistSymbols = groups.flatMap((g: any) => g.stocks || []).map((s: any) => s.symbol);
          }
        } catch { /* localStorage 读取/解析失败时回退到 watchlistStore */ }
        if (!watchlistSymbols || watchlistSymbols.length === 0) watchlistSymbols = watchlistStore.items.map(i => i.symbol);
      }
      if (isWatchlistQuery && (!watchlistSymbols || watchlistSymbols.length === 0)) {
        setAiFilterResult('您的自选股列表为空，请先添加自选股');
        setAiFilterLoading(false); return;
      }
      const resp = await apiFetch('/api/ai/filter', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: aiFilterQuery, watchlistSymbols }),
      });
      const data = await resp.json();
      // 结构化判据（HTTP 200 不代表业务成功）：
      // 后端 success/dataSource/code 决定成败；失败时**不透传**后端 error
      // （可能含 Cloudflare/DEEPSEEK 运维指令），改显示本地兜底的诚实中文提示。
      const verdict = classifyAiResponse(data, {
        unavailableMessage: 'AI 筛选服务未接入，暂时无法使用自然语言筛选。请稍后再试。',
        errorMessage: 'AI 筛选执行失败，暂时无法完成本次筛选。请稍后再试。',
      });
      if (!verdict.ok) {
        setAiFilterResult(verdict.message);
        return;
      }
      const results = (data?.data?.results || []) as any[];
      const stocks: StockData[] = results.map((s: any) => ({
        raw:s,proof:s.fundamentalEvidence,tradeDate:s.tradeDate, symbol: s.symbol || '', name: s.name || '',
        price: finiteOrNull(s.price ?? s.close_price),
        change: finiteOrNull(s.change_amount),
        changePercent: finiteOrNull(s.changePercent ?? s.change_percent),
        volume: s.volume || '—', marketCap: s.marketCap || s.market_cap || '—',
        marketCapNum: finiteOrNull(s.marketCap ?? s.market_cap),
        industry: s.industry || '—', pe: s.pe_ratio ?? s.pe ?? s.peRatio, pb:s.pb_ratio ?? s.pbRatio,
        turnoverRate: finiteOrNull(s.turnoverRate ?? s.turnover_rate),
      }));
      if (stocks.length > 0) {
        setAiFilterStocks(stocks);
        setAiFilterResult(`找到 ${results.length} 只符合条件的股票`);
      } else setAiFilterResult('未找到符合条件的股票');
    } catch { setAiFilterResult('筛选失败，请换个说法试试'); }
    finally { setAiFilterLoading(false); }
  }, [aiFilterQuery, watchlistStore.items]);

  const filtered = useMemo(() => {
    if (aiFilterStocks.length > 0) return aiFilterStocks;
    if (aiFilterSymbols.length > 0) return stocks.filter(s => aiFilterSymbols.includes(s.symbol));
    // 服务端模板结果：后端已按模板条件筛过，不再叠加前端指标/策略谓词
    //（前端谓词的单位口径与后端字段不同，叠加会把后端结论改写成另一份事实）
    if (templateStocks) return filterTemplate(templateStocks, searchText);
    let result = [...stocks];
    if (activeStrategy) {
      const strategy = STRATEGY_TEMPLATES.find(s => s.id === activeStrategy);
      if (strategy) result = result.filter(strategy.filter);
    } else if (activeMetrics.length > 0) {
      result = result.filter(s => activeMetrics.every(mid => {
        const m = FILTER_METRICS.find(fm => fm.id === mid);
        return m ? m.filter(s) : true;
      }));
    }
    if (searchText) {
      const q = searchText.toLowerCase();
      result = result.filter(s => s.symbol.toLowerCase().includes(q) || s.name.includes(q) || s.industry?.includes(q));
    }
    return result;
  }, [stocks, activeMetrics, activeStrategy, searchText, aiFilterStocks, aiFilterSymbols, templateStocks]);

  const paged = useMemo(() => filtered.slice((page - 1) * pageSize, page * pageSize), [filtered, page]);

  /** 骨架屏：本地全量加载中 / 服务端模板请求中（模板态以 templateStocks 是否落地为准） */
  const showSkeleton = templateId
    ? templateLoading && templateStocks === null
    : loading && stocks.length === 0;

  const screenerPageDs = templateId
    ? (templateLoading ? null : templateError ? 'unavailable' : honesty.dataSource)
    : (loading ? null : stocks.length > 0 ? 'real' : 'unavailable');

  const activeStrategyObj = activeStrategy ? STRATEGY_TEMPLATES.find(s => s.id === activeStrategy) : null;
  const activeMetricLabels = activeMetrics.map(mid => FILTER_METRICS.find(fm => fm.id === mid)?.name).filter(Boolean);

  // Group metrics by category for display
  const metricCategories = useMemo(() => {
    const cats: Record<string, FilterMetric[]> = {};
    for (const m of FILTER_METRICS) {
      if (!cats[m.category]) cats[m.category] = [];
      cats[m.category].push(m);
    }
    return cats;
  }, []);

  const usingPrior = honesty.fundamentalsMode === 'prior_aligned_snapshot' && !templateError;
  const { current: tech, retry: retryTech } = usePageTechnicals(
    paged, !loading && !templateLoading && !templateError && (!templateId || templateStocks !== null),
    usingPrior, honesty.quotesLatestDate ?? templateStocks?.[0]?.tradeDate,
  );
  useEffect(() => {
    if (!returnChanged) return;
    searchInputRef.current?.focus({ preventScroll: true });
    searchInputRef.current?.scrollIntoView?.({ block: 'center' });
  }, [returnChanged]);

  useEffect(() => {
    // 依据先于技术指标可用。先回原入口，技术列落地时只校正位置，不抢回用户已移走的焦点。
    const pending = returning.current;
    if (!pending || !templateId || !root.current || !tech) return;
    const { saved, focused } = pending;
    if (!tech.busy) returning.current = null;
    if (screenPosition(key, templateId) !== saved || !paged.some(row => row.symbol === saved.symbol)) return;
    if (focused) {
      if (document.activeElement === focused && window.scrollY === pending.y) alignScreenEntry(focused, saved.top);
    } else {
      pending.focused = restoreScreenFocus(root.current, saved);
      pending.y = window.scrollY;
    }
  }, [key, templateId, paged, tech]);

  function rememberEntry(event: React.MouseEvent<HTMLDivElement>) {
    if (!templateId || !screenInfo || !(event.target instanceof Element) || event.button !== 0) return;
    const link = event.target.closest('section[aria-label="命中证据"] a');
    if (link && (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey)) return;
    const button = event.target.closest<HTMLButtonElement>('button[data-stock-detail]');
    const origin = link ?? button;
    const row = link ? selected : paged.find(item => item.symbol === button?.dataset.stockDetail);
    if (!origin || !row) return;
    rememberScreen(key, {
      template: templateId, batch: screenInfo.batch, conditions: JSON.stringify(screenInfo.conditions),
      symbol: row.symbol, version: row.proof?.id, tradeDate: row.tradeDate, search: searchText,
      showProof: selected === row, expanded: !!event.currentTarget.querySelector('section[aria-label="命中证据"] details[open]'),
      entry: link ? 'cite' : 'detail', top: origin.getBoundingClientRect().top,
      left: screenTable(event.currentTarget)?.scrollLeft ?? 0,
    });
  }

  const techData = tech?.rows ?? NO_TECH;
  // 筛选是否可评估与整页能否供聊天引用是两个范围。缺项不能升级为 real，
  // 无命中时没有技术列要加载，也不应把已确认的空结果降为 partial。
  const incompleteTech = paged.length > 0 &&
    (!tech || tech.busy || tech.dateIssue || tech.missing.length > 0 ||
      (!tech.cutoff && !!(honesty.quotesLatestDate ?? templateStocks?.[0]?.tradeDate)));
  useSyncPageDataSource(screenerPageDs === 'real' && incompleteTech ? 'partial' : screenerPageDs);
  const columns = useMemo(() => [
    { title: '代码', dataIndex: 'symbol', width: 95,
      render: (v: string) => <span style={{ fontFamily: 'monospace', fontWeight: 600, color: ACCENT }}>{v.replace(/\.(SH|SZ)$/, '')}</span>
    },
    { title: '名称', dataIndex: 'name', width: 80, ellipsis: true,
      render: (v: string) => <span style={{ color: TEXT }}>{v}</span>
    },
    ...(usingPrior ? [{
      title:'筛选依据',key:'prior-clock',width:210,
      render:(_:unknown,r:StockData)=><div data-testid="screener-row-clock" style={{fontSize:12,lineHeight:1.6}}>
        <div>快照 {r.proof?.tradeDate} · 收盘 {r.proof?.close?.toFixed(2)} 元</div>
        <div style={{color:TEXT_SEC}}>行情 {r.tradeDate} · 滞后 {honesty.fundamentalsLagDays} 个交易日</div>
      </div>,
    }] : []),
    ...(screenInfo ? [{title:'核对',key:'proof',width:90,render:(_:unknown,r:StockData)=>
      <Button size="small" type="link" aria-expanded={selected?.symbol===r.symbol}
        onClick={()=>setSelected(selected?.symbol===r.symbol?null:r)}>命中依据</Button>}] : []),
    { title: '行业', dataIndex: 'industry', width: 80,
      render: (v: string) => <Tag style={{ fontSize: 11, margin: 0 }}>{v}</Tag>
    },
    { title: '最新价', dataIndex: 'price', width: 80, align: 'right' as const,
      render: (v: number | null) => v != null && Number.isFinite(v)
        ? <span style={{ fontFamily: 'monospace', color: TEXT, fontWeight: 600 }}>{v.toFixed(2)}</span>
        : <span style={{ color: TEXT_SEC }}>—</span>
    },
    { title: '涨跌幅', dataIndex: 'changePercent', width: 85, align: 'right' as const,
      sorter: (a: StockData, b: StockData) => (a.changePercent ?? -Infinity) - (b.changePercent ?? -Infinity),
      render: (v: number | null) => v != null && Number.isFinite(v)
        ? <span style={{ fontFamily: 'monospace', fontWeight: 700, color: v >= 0 ? COLOR_UP : COLOR_DOWN }}>
            {v >= 0 ? '+' : ''}{v.toFixed(2)}%
          </span>
        : <span style={{ color: TEXT_SEC }}>—</span>
    },
    { title: '换手率', dataIndex: 'turnoverRate', width: 75, align: 'right' as const,
      render: (v?: number | null) => <span style={{ fontFamily: 'monospace', color: TEXT_SEC, fontSize: 12 }}>
        {v != null && Number.isFinite(v) ? `${Number(v).toFixed(1)}%` : '—'}
      </span>
    },
    { title: '振幅', dataIndex: 'amplitude', width: 70, align: 'right' as const,
      render: (v?: number) => <span style={{ fontFamily: 'monospace', color: TEXT_SEC, fontSize: 12 }}>
        {v != null ? `${Number(v).toFixed(1)}%` : '—'}
      </span>
    },
    { title: 'PE', dataIndex: 'pe', width: 60, align: 'right' as const,
      render: (v?: number) => <span style={{ fontFamily: 'monospace', color: TEXT_SEC, fontSize: 12 }}>
        {v && v > 0 ? Number(v).toFixed(1) : '—'}
      </span>
    },
    { title: 'PB', dataIndex: 'pb', width: 60, align: 'right' as const,
      render: (v?: number) => <span style={{ fontFamily: 'monospace', color: TEXT_SEC, fontSize: 12 }}>
        {v && v > 0 ? Number(v).toFixed(2) : '—'}
      </span>
    },
    { title: '5日', width: 65, align: 'right' as const,
      render: (_: any, r: StockData) => {
        const t = techData[r.symbol];
        if (!t?.change5d && t?.change5d !== 0) return <span style={{ color: TEXT_SEC, fontSize: 11 }}>—</span>;
        const v = t.change5d!;
        return <span style={{ fontFamily: 'monospace', fontWeight: 600, fontSize: 11, color: v >= 0 ? COLOR_UP : COLOR_DOWN }}>{v >= 0 ? '+' : ''}{v.toFixed(1)}%</span>;
      }
    },
    { title: '20日', width: 65, align: 'right' as const,
      render: (_: any, r: StockData) => {
        const t = techData[r.symbol];
        if (!t?.change20d && t?.change20d !== 0) return <span style={{ color: TEXT_SEC, fontSize: 11 }}>—</span>;
        const v = t.change20d!;
        return <span style={{ fontFamily: 'monospace', fontWeight: 600, fontSize: 11, color: v >= 0 ? COLOR_UP : COLOR_DOWN }}>{v >= 0 ? '+' : ''}{v.toFixed(1)}%</span>;
      }
    },
    { title: 'MA偏离', width: 70, align: 'right' as const,
      render: (_: any, r: StockData) => {
        const t = techData[r.symbol];
        if (!t?.maDeviation && t?.maDeviation !== 0) return <span style={{ color: TEXT_SEC, fontSize: 11 }}>—</span>;
        const v = t.maDeviation!;
        return <span style={{ fontFamily: 'monospace', fontWeight: 600, fontSize: 11, color: v >= 0 ? COLOR_UP : COLOR_DOWN }}>{v >= 0 ? '+' : ''}{v.toFixed(1)}%</span>;
      }
    },
    { title: 'RSI', width: 50, align: 'right' as const,
      render: (_: any, r: StockData) => {
        const t = techData[r.symbol];
        if (t?.rsi14 == null) return <span style={{ color: TEXT_SEC, fontSize: 11 }}>—</span>;
        const v = t.rsi14;
        return <span style={{ fontFamily: 'monospace', fontWeight: 700, fontSize: 11, color: v >= 70 ? COLOR_DOWN : v <= 30 ? COLOR_UP : TEXT_SEC }}>{v}</span>;
      }
    },
    { title: '市值', dataIndex: 'marketCap', width: 85, align: 'right' as const,
      render: (v: string) => {
        const n = Number(v);
        if (n >= 1e4) return <span style={{ fontFamily: 'monospace', color: TEXT_SEC, fontSize: 12 }}>{(n/1e4).toFixed(0)}亿</span>;
        if (n > 0) return <span style={{ fontFamily: 'monospace', color: TEXT_SEC, fontSize: 12 }}>{n.toFixed(0)}万</span>;
        return <span style={{ color: TEXT_SEC }}>—</span>;
      }
    },
    { title: '操作', width: 80,
      render: (_: any, r: StockData) => (
        <Space size={4}>
          <Tooltip title={watchlistStore.has(r.symbol) ? '取消自选' : '加入自选'}>
            <Button type="text" size="small"
              aria-label={watchlistStore.has(r.symbol) ? `取消自选 ${r.name || r.symbol}` : `加入自选 ${r.name || r.symbol}`}
              icon={watchlistStore.has(r.symbol) ? <StarFilled style={{ color: GOLD }} /> : <StarOutlined />}
              onClick={() => toggleWatchlist(r.symbol, r.name)}
            />
          </Tooltip>
          <Button
            type="link"
            size="small"
            data-stock-detail={r.symbol}
            onClick={() => navigate(
              r.proof?.id
                ? `/stocks/${r.symbol}?evidence=${encodeURIComponent(r.proof.id)}#stock-thesis`
                : `/stocks/${r.symbol}`,
            )}
          >
            详情
          </Button>
        </Space>
      ),
    },
  ], [techData, watchlistStore, navigate, toggleWatchlist, screenInfo,selected,usingPrior,honesty.fundamentalsLagDays]);

  return (
    <div ref={root} onClickCapture={rememberEntry} className="screener-page" style={{ background: BG, minHeight: '100vh', padding: '24px' }}>
      <div style={{ maxWidth: 1300, margin: '0 auto' }}>

        {/* 页面标题 */}
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 24 }}>
          <div>
            <Title level={3} style={{ color: TEXT, marginBottom: 8 }}>
              <FilterOutlined style={{ marginRight: 8 }} /> 策略选股
            </Title>
            <Text style={{ color: TEXT_SEC }}>8大策略模板 + 10个核心指标 × 5维度筛选</Text>
          </div>
        </div>

        {templateId && (
          <div style={{padding:'12px 16px',marginBottom:16,border:'1px solid var(--border-default)',borderRadius:8}}>
            <label style={{display:'flex',alignItems:'center',gap:8,cursor:'pointer',color:TEXT}}>
              <input type="checkbox" checked={allowPriorSnapshot} aria-describedby="prior-snapshot-help"
                onChange={e=>runTemplate(templateId,e.currentTarget.checked)} />
              允许使用旧快照（最多滞后 3 个交易日）
            </label>
            <div id="prior-snapshot-help" style={{fontSize:13,marginTop:6,color:TEXT_SEC,lineHeight:1.6}}>
              默认只用同日数据。勾选后，若基本面滞后，所有筛选条件和排序都按快照日计算。重新载入页面后恢复默认。
            </div>
            {usingPrior && <div role="status" style={{fontSize:13,color:TEXT,marginTop:6}}>
              筛选日 {honesty.fundamentalsAsOf} · 行情日 {honesty.quotesLatestDate} · 滞后 {honesty.fundamentalsLagDays} 个交易日。最新价仅供对照。
            </div>}
          </div>
        )}

        {/* === 推荐策略（8个） === */}
        <Card
          title={<span style={{ color: TEXT, display: 'flex', alignItems: 'center', gap: 8 }}>
            <TrophyOutlined style={{ color: GOLD }} /> 推荐策略
            <Button type="link" size="small" onClick={() => setShowExplanations(!showExplanations)}
              icon={<InfoCircleOutlined />}>
              {showExplanations ? '收起说明' : '展开说明'}
            </Button>
          </span>}
          style={{ background: CARD_BG, border: `1px solid ${BORDER}`, marginBottom: 16 }}
          bodyStyle={{ padding: '16px' }}
        >
          <div style={{ display: 'grid', gridTemplateColumns: "repeat(auto-fill, minmax(190px, 1fr))", gap: 10 }} className="strategy-grid">
            {STRATEGY_TEMPLATES.map(strategy => (
              <div key={strategy.id}
                onClick={() => selectStrategy(strategy.id)}
                style={{
                  background: activeStrategy === strategy.id ? `${strategy.color}18` : 'var(--bg-secondary)',
                  border: `1px solid ${activeStrategy === strategy.id ? strategy.color : BORDER}`,
                  borderRadius: 8, padding: '12px', cursor: 'pointer', transition: 'all 0.2s',
                  position: 'relative',
                }}
              >
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 6 }}>
                  <span style={{ color: strategy.color, fontSize: 18 }}>{strategy.icon}</span>
                  <span style={{ color: TEXT, fontWeight: 700, fontSize: 13 }}>{strategy.name}</span>
                  {strategy.fetchFromApi && <Tag color="purple" style={{ fontSize: 9, margin: 0, padding: '0 4px', lineHeight: '16px' }}>AI</Tag>}
                </div>
                <div style={{ color: TEXT_SEC, fontSize: 11, marginBottom: 6 }}>{strategy.description}</div>
                <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                  {strategy.metrics.slice(0, 3).map(mid => {
                    const m = FILTER_METRICS.find(fm => fm.id === mid);
                    return m ? <Tag key={mid} style={{ fontSize: 9, margin: 0, padding: '0 4px', lineHeight: '16px', background: `${m.color}20`, color: m.color, border: 'none' }}>{m.name}</Tag> : null;
                  })}
                </div>
              </div>
            ))}
          </div>

          {/* 策略说明展开区 */}
          {showExplanations && activeStrategyObj && (
            <div style={{ marginTop: 16, padding: '14px 16px', background: 'var(--bg-secondary)', borderRadius: 8, borderLeft: `3px solid ${activeStrategyObj.color}` }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                <span style={{ color: activeStrategyObj.color, fontSize: 18 }}>{activeStrategyObj.icon}</span>
                <span style={{ color: TEXT, fontWeight: 700, fontSize: 14 }}>{activeStrategyObj.name} — 策略说明</span>
              </div>
              <div style={{ fontSize: 13, color: 'var(--text-primary)', lineHeight: 1.7 }}>
                {activeStrategyObj.explanation}
              </div>
              <div style={{ marginTop: 8, display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                {/* 指标标签展示的是指标自身阈值，策略实际阈值可能不同（如价值投资用 PE<20），
                    以结果区「策略原理卡」的条件为准 */}
                <span style={{ fontSize: 11, color: TEXT_SEC }}>相关指标（实际阈值见下方原理卡）：</span>
                {activeStrategyObj.metrics.map(mid => {
                  const m = FILTER_METRICS.find(fm => fm.id === mid);
                  return m ? (
                    <Tooltip key={mid} title={renderMetricTooltip(m)}>
                      <Tag style={{ fontSize: 10, cursor: 'help' }}>{m.name}: {m.description}</Tag>
                    </Tooltip>
                  ) : <Tag key={mid} style={{ fontSize: 10 }}>{mid}</Tag>;
                })}
              </div>
            </div>
          )}
        </Card>

        {/* === 核心指标（按维度分组） === */}
        <Card
          title={<span style={{ color: TEXT }}><FilterOutlined style={{ marginRight: 6 }} />核心指标 <span style={{ fontSize: 12, color: TEXT_SEC, fontWeight: 400 }}>— 行情 · 估值 · 财务 · 技术 · 行业 5维度</span></span>}
          style={{ background: CARD_BG, border: `1px solid ${BORDER}`, marginBottom: 16 }}
          bodyStyle={{ padding: '12px 16px' }}
        >
          {Object.entries(metricCategories).map(([cat, metrics]) => (
            <div key={cat} style={{ marginBottom: 8 }}>
              <div style={{ fontSize: 11, fontWeight: 600, color: TEXT_SEC, textTransform: 'uppercase', letterSpacing: '0.05em', marginBottom: 6 }}>
                {cat === '行情' && '📈 '}{cat === '估值' && '💰 '}{cat === '财务' && '🏢 '}{cat === '技术' && '⚡ '}{cat === '行业' && '🏭 '}
                {cat}
              </div>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                {metrics.map(metric => (
                  <Tooltip key={metric.id} title={renderMetricTooltip(metric)}>
                    <div onClick={() => toggleMetric(metric.id)}
                      style={{
                        display: 'flex', alignItems: 'center', gap: 6, padding: '6px 12px',
                        background: activeMetrics.includes(metric.id) ? `${metric.color}18` : 'var(--bg-secondary)',
                        border: `1px solid ${activeMetrics.includes(metric.id) ? metric.color : BORDER}`,
                        borderRadius: 6, cursor: 'pointer', transition: 'all 0.15s',
                      }}
                    >
                      <span style={{ color: metric.color, fontSize: 14 }}>{metric.icon}</span>
                      <span style={{ color: activeMetrics.includes(metric.id) ? metric.color : TEXT, fontSize: 12, fontWeight: activeMetrics.includes(metric.id) ? 600 : 400 }}>
                        {metric.name}
                      </span>
                    </div>
                  </Tooltip>
                ))}
              </div>
            </div>
          ))}
        </Card>

        {/* AI 筛选 + 搜索 + 控制栏 */}
        <section className={controls.toolbar} aria-label="筛选与搜索">
          <div className={controls.layout}>
            <div className={controls.query}>
              <span aria-hidden="true">🤖</span>
              <input type="text" aria-label="自然语言筛选" placeholder="自然语言筛选" aria-describedby="screener-query-examples"
                value={aiFilterQuery} onChange={(e) => setAiFilterQuery(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') handleAiFilter(); }}
              />
              <Button type="primary" loading={aiFilterLoading} onClick={handleAiFilter}>AI筛选</Button>
              <div id="screener-query-examples" className={controls.examples}>
                <span>例如涨幅超 3% 的科技股</span>
                <span>或市盈率低于 20 的银行股</span>
              </div>
            </div>
            <div className={controls.summary}>
              {/* 条件无法评估时不得显示「共 0 只」——那是「没有符合条件的股票」的假事实 */}
              {honesty.dataSource !== 'unavailable' && !templateError && !templateLoading && (
                <span style={{ color: TEXT_SEC, fontSize: 13 }}>
                  共 <b style={{ color: ACCENT }}>{filtered.length}</b> 只
                </span>
              )}
              {templateId && !templateLoading && !templateError && screenerDsTag(honesty.dataSource)}
              {activeStrategyObj && <Tag color={activeStrategyObj.color}>{activeStrategyObj.name}</Tag>}
              {activeMetricLabels.map(name => <Tag key={name} color="blue">{name}</Tag>)}
            </div>
            <label className={controls.search}>
              <input ref={searchInputRef} type="text" placeholder="搜索代码/名称" aria-label="搜索代码/名称"
                value={searchText} onChange={(e) => { setSearchText(e.target.value); setPage(1); }}
              />
              <kbd aria-hidden="true">⌘K</kbd>
            </label>
            <Button icon={<ReloadOutlined />} onClick={() => templateId ? runTemplate(templateId, allowPriorSnapshot) : fetchData()}
              loading={loading || templateLoading}>刷新</Button>
          </div>
        </section>

        {templateId && returnChanged && (
          <p role="status">筛选结果已变化或无法核对原批次，请按当前结果重新核对命中依据。</p>
        )}

        {/* AI筛选结果 */}
        {aiFilterResult && (
          <div style={{ marginBottom: 12, padding: '8px 12px', background: 'var(--accent-light)', borderRadius: 8, fontSize: 13, color: ACCENT }}>
            🤖 {aiFilterResult}
          </div>
        )}

        {/* AI潜力股 */}
        {activeStrategy === 'ai_gems' && (
          <Card
            title={<span style={{ color: TEXT, display: 'flex', alignItems: 'center', gap: 8 }}><RobotOutlined style={{ color: '#ec4899' }} /> AI潜力股 — Top 20</span>}
            loading={aiGemsLoading}
            style={{ background: 'linear-gradient(135deg, rgba(236,72,153,0.06), rgba(139,92,246,0.03))', border: '1px solid rgba(236,72,153,0.2)', marginBottom: 16 }}
          >
            {aiGems.length > 0 && (
              <div style={{ overflowX: 'auto' }}>
                <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 13 }}>
                  <thead>
                    <tr style={{ borderBottom: '1px solid rgba(255,255,255,0.1)' }}>
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: TEXT_SEC }}>#</th>
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: TEXT_SEC }}>代码</th>
                      <th style={{ padding: '8px 12px', textAlign: 'left', color: TEXT_SEC }}>名称</th>
                      <th style={{ padding: '8px 12px', textAlign: 'right', color: TEXT_SEC }}>总分</th>
                      <th style={{ padding: '8px 12px', textAlign: 'right', color: TEXT_SEC }}>动量</th>
                      <th style={{ padding: '8px 12px', textAlign: 'right', color: TEXT_SEC }}>成交</th>
                      <th style={{ padding: '8px 12px', textAlign: 'right', color: TEXT_SEC }}>规模</th>
                      <th style={{ padding: '8px 12px', textAlign: 'right', color: TEXT_SEC }}>行业</th>
                    </tr>
                  </thead>
                  <tbody>
                    {aiGems.map((gem, i) => (
                      <tr key={gem.symbol} tabIndex={0} style={{ borderBottom: '1px solid rgba(255,255,255,0.05)', cursor: 'pointer' }}
                        onClick={() => navigate(`/stocks/${gem.symbol.replace(/\.(SH|SZ)$/, '')}`)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' || e.key === ' ') {
                            e.preventDefault();
                            navigate(`/stocks/${gem.symbol.replace(/\.(SH|SZ)$/, '')}`);
                          }
                        }}
                        onMouseEnter={e => e.currentTarget.style.background = 'rgba(255,255,255,0.03)'}
                        onMouseLeave={e => e.currentTarget.style.background = 'transparent'}
                      >
                        <td style={{ padding: '8px 12px', color: TEXT_SEC }}>#{i + 1}</td>
                        <td style={{ padding: '8px 12px', fontFamily: 'monospace', color: ACCENT }}>{gem.symbol.replace(/\.(SH|SZ)$/, '')}</td>
                        <td style={{ padding: '8px 12px', color: TEXT, fontWeight: 600 }}>{gem.name}</td>
                        <td style={{ padding: '8px 12px', textAlign: 'right', color: '#ec4899', fontWeight: 800, fontSize: 16 }}>{gem.score}</td>
                        <td style={{ padding: '8px 12px', textAlign: 'right', color: TEXT_SEC }}>{gem.momentumScore}</td>
                        <td style={{ padding: '8px 12px', textAlign: 'right', color: TEXT_SEC }}>{gem.volumeScore}</td>
                        <td style={{ padding: '8px 12px', textAlign: 'right', color: TEXT_SEC }}>{gem.sizeScore}</td>
                        <td style={{ padding: '8px 12px', textAlign: 'right' }}><Tag style={{ fontSize: 11 }}>{gem.industry}</Tag></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>
        )}

        {/* 🤖 AI筛选助手 — 快捷提问+场景感知 */}
        <Card style={{ background: CARD_BG, border: `1px solid ${BORDER}`, marginBottom: 16 }} bodyStyle={{ padding: '10px 16px' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
            <span style={{ color: ACCENT, fontSize: 13, fontWeight: 600, whiteSpace: 'nowrap' }}>🤖 AI助手</span>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', flex: 1 }}>
              {[
                { label: '最近涨得好的科技股', icon: '📈' },
                { label: '低估值高分红的蓝筹', icon: '💎' },
                { label: '市值小但成交活跃', icon: '🚀' },
                { label: '帮我优化筛选条件', icon: '🎯' },
              ].map(chip => (
                <Tag key={chip.label} color="blue" style={{ cursor: 'pointer', margin: 0, padding: '2px 10px', fontSize: 12 }}
                  onClick={() => window.dispatchEvent(new CustomEvent('clair:prefill-question', { detail: chip.label }))}
                >{chip.icon} {chip.label}</Tag>
              ))}
            </div>
            <Button size="small" type="primary" ghost icon={<AudioOutlined />} onClick={() => message.info('语音功能开发中')} />
          </div>
        </Card>

        {screenInfo && !usingPrior && <ScreenCoverage info={screenInfo}/>}
        {screenInfo?.coverage && usingPrior && (
          <div style={{fontSize:13,color:TEXT_SEC,marginBottom:8}}>
            快照日 {honesty.fundamentalsAsOf} 可核对 {screenInfo.coverage.universe} 只。缺失字段不参与匹配。
          </div>
        )}
        {selected && screenInfo && paged.includes(selected) && <ScreenEvidence symbol={selected.symbol} name={selected.name}
          proof={selected.proof}
          raw={usingPrior ? {...selected.raw,...(selected.raw.screeningQuote as Record<string,unknown>)} : selected.raw}
          conditions={screenInfo.conditions}/>}
        {templateStocks?.[0]?.tradeDate && !templateError && !usingPrior && (
          <div style={{ color: TEXT_SEC, marginBottom: 8 }}>
            行情日 {templateStocks[0].tradeDate}，只比较当日有报价的股票。财务指标为库内快照。
          </div>
        )}
        {/* 策略原理卡 —— 选中策略后在结果区说明「为什么是这些股票」+ 排雷 */}
        {activeStrategyObj && (
          <StrategyPrincipleCard
            name={activeStrategyObj.name}
            description={activeStrategyObj.description}
            color={activeStrategyObj.color}
            icon={activeStrategyObj.icon}
            explanation={activeStrategyObj.explanation}
            conditions={activeStrategyObj.conditions as StrategyCondition[]}
            apiEndpoint={activeStrategyObj.apiEndpoint}
            matchedCount={filtered.length}
            totalCount={stocks.length}
          />
        )}

        {/* 字段仅覆盖部分股票和跳过整个条件是两种不同的限制。 */}
        {honesty.dataSource === 'partial' && !templateError && (
          <div
            data-testid="screener-partial"
            style={{
              marginBottom: 12, padding: '10px 14px', borderRadius: 8,
              background: 'var(--bg-secondary)', border: '1px solid var(--border-default)',
              fontSize: 13, color: 'var(--text-primary)',
            }}
          >
            <div style={{ fontWeight: 600, marginBottom: 4 }}>
              {honesty.fundamentalsMode === 'prior_aligned_snapshot' && honesty.fundamentalsAsOf
                ? `行情日 ${honesty.quotesLatestDate} · 基本面快照截至 ${honesty.fundamentalsAsOf}（非当日口径，滞后 ${honesty.fundamentalsLagDays ?? '—'} 个交易日）`
                : honesty.limitedSample ? '部分股票缺少筛选数据' : '⚠️ 结果只反映了部分条件'}
            </div>
            <div style={{ color: 'var(--text-tertiary)' }}>
              {honesty.unavailableReason ?? (honesty.limitedSample ? '结果仅反映有可核验数据的范围。'
                : usingPrior ? '筛选与估值采用快照日数据。' : '部分筛选字段在数据库中不存在，对应条件已被跳过')}
            </div>
            {honesty.unsupportedFields.length > 0 && (
              <div style={{ color: 'var(--text-tertiary)', marginTop: 4 }}>
                当前无法评估的筛选条件：{honesty.unsupportedFields.join('、')}
              </div>
            )}
            {!honesty.limitedSample && honesty.unsupportedFields.length === 0 && honesty.fundamentalsMode !== 'prior_aligned_snapshot' && (
              <div style={{ color: 'var(--text-tertiary)', marginTop: 4 }}>
                当前无法评估的筛选条件：（后端未列出）
              </div>
            )}
          </div>
        )}

        {tech?.cutoff && (
          <div data-testid="screener-tech-clock" style={{ color: TEXT_SEC, marginBottom: 8 }}>
            技术指标截至 {tech.cutoff}（5日、20日、MA偏离、RSI）
            {usingPrior && `，仅供对照，不参与 ${honesty.fundamentalsAsOf} 的筛选和排序`}
          </div>
        )}
        {tech?.busy && <div role="status" style={{ color: TEXT_SEC, marginBottom: 8 }}>正在读取本页技术指标…</div>}
        {tech && tech.missing.length > 0 && (
          <div data-testid="screener-tech-failed" role="status" style={{ marginBottom: 12, color: TEXT_SEC }}>
            本页 {tech.missing.length} 只股票的技术指标获取失败或不完整。
            {tech.dateIssue && '技术指标截止日无法核实或不一致，已隐藏相关值。'}
            「—」表示未取得可核验的数据，不代表该股没有这些指标。
            <Button size="small" onClick={retryTech}>重试技术指标</Button>
          </div>
        )}

        {/* 股票列表 */}
        <Card style={{ background: CARD_BG, border: `1px solid ${BORDER}` }} bodyStyle={{ padding: 0 }}>
          {showSkeleton ? (
            <div style={{ padding: 16 }}>
              {Array.from({ length: 10 }).map((_, i) => (
                <Skeleton key={i} active paragraph={{ rows: 1 }} style={{ marginBottom: 8 }} />
              ))}
            </div>
          ) : templateError ? (
            /* 请求没完成：与「没有符合条件的股票」是两件事，单独说 */
            <div
              data-testid="screener-template-error"
              style={{ padding: '28px 24px', textAlign: 'center' }}
            >
              <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>
                模板筛选请求失败
              </div>
              <div style={{ fontSize: 13, color: 'var(--text-tertiary)' }}>{templateError}</div>
            </div>
          ) : honesty.dataSource === 'unavailable' ? (
            /* 条件无法评估：**不得**渲染「未找到匹配股票 / 建议放宽条件」——
               那会把「字段不存在」说成「市场上没有符合条件的股票」。 */
            <div
              data-testid="screener-unavailable"
              style={{ padding: '28px 24px', textAlign: 'center' }}
            >
              <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 8 }}>
                本次筛选条件无法评估
              </div>
              <div style={{ fontSize: 13, color: 'var(--text-tertiary)', marginBottom: 10 }}>
                {honesty.unavailableReason ?? '筛选字段在数据库中不存在，条件无法评估；空结果不代表「没有符合条件的股票」'}
              </div>
              <div style={{ fontSize: 13, color: 'var(--text-tertiary)' }}>
                当前无法评估的筛选条件：{honesty.unsupportedFields.length > 0 ? honesty.unsupportedFields.join('、') : '（后端未列出）'}
              </div>
              <div style={{ fontSize: 12, color: 'var(--text-tertiary)', marginTop: 8 }}>
                缺列或缺少同日有效证据时无法比较。可核查数据来源，或调整筛选条件。
              </div>
            </div>
          ) : (
            <Table scroll={{ x: "max-content" }}
              dataSource={paged} columns={columns} loading={loading}
              rowKey="symbol" size="small"
              pagination={{
                current: page, pageSize, total: filtered.length,
                onChange: setPage, showSizeChanger: false,
                showTotal: (total) => `共 ${total} 只`,
              }}
              locale={{ emptyText: (
              <Empty
                description={
                  honesty.dataSource === 'partial' && honesty.limitedSample ? (
                    <div style={{ textAlign: 'center' }}>
                      <div style={{ fontSize: 15, fontWeight: 600, marginBottom: 6 }}>可核验范围内没有匹配的股票</div>
                      <div style={{ fontSize: 13, color: 'var(--text-tertiary)' }}>其余股票数据不足，暂无法判断。</div>
                    </div>
                  ) : honesty.dataSource === 'partial' ? (
                    <div style={{ textAlign: 'center' }}>
                      <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>在可评估的条件下没有匹配的股票</div>
                      <div style={{ fontSize: 13, color: 'var(--text-tertiary)' }}>
                        {usingPrior && !honesty.unsupportedFields.length ? '结果仅反映所选快照日。'
                          : `另有 ${honesty.unsupportedFields.length > 0 ? honesty.unsupportedFields.join('、') : '部分'} 条件缺少可核验值，结果不代表完整筛选`}
                      </div>
                    </div>
                  ) : (
                    <div style={{ textAlign: 'center' }}>
                      <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 6 }}>未找到匹配股票</div>
                      <div style={{ fontSize: 13, color: 'var(--text-tertiary)' }}>建议尝试放宽筛选条件、减少筛选指标，或更换策略模板</div>
                    </div>
                  )
                }
              />
            ) }}
              style={{ background: 'transparent' }}
            />
          )}
        </Card>
      </div>
    </div>
  );
};

export default ScreenerPage;
