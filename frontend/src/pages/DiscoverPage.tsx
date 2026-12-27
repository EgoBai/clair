/**
 * 发掘页 v3 🔭 — 核心循环入口
 * 大盘 → 板块景气度评分 → 个股深挖
 * 陪伴式引导：全宽AI解读 + 关键数据高亮 + 双栏布局
 * v3.1: 统一展示(行业/概念) + 评分优化(公式标注/分数格式/颜色渐变)
 */

import React, { useState, useEffect, useMemo, useCallback, Suspense } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Table, Tag, Empty, Typography, Badge, Progress, Tooltip, message, Button, Result } from 'antd';
import { LoadingState } from '../components/Common/StateComponents';
import { ApiStatusNotice } from '../components/Common/ApiStatusNotice';
import { useSyncPageDataSource } from '../utils/pageDataSource';
import {
  CompassOutlined, RightOutlined, StarOutlined, FilterOutlined, ApartmentOutlined,
  CalendarOutlined, FileSearchOutlined, FileTextOutlined, UnorderedListOutlined,
} from '@ant-design/icons';
import { ROUTE_PATHS } from '../routes/paths';
import { useThesisStore } from '../store/useThesisStore';
import { getThesisReviewStatus } from '../utils/thesisCheck';

const { Title, Text, Paragraph } = Typography;

import { safeGetItem } from '../utils/safeStorage';
import { saveGroups, watchlistKey } from '../hooks/useWatchlistGroups';
// (演示数据生成器已移除：诚实数据红线 —— 无真实源时如实置空，绝不注入伪造数据)
import {
  DataSourceBanner, DataSourceBadge, DimLoadingPlaceholder,
  resolveDataSource, failedDataSource, isUntrusted, LIVE_SOURCE, normalizeSourceKind,
  type DataSourceState,
} from '../components/discover/DataSourceIndicator';
import { loadMultidimAll } from '../components/discover/loadMultidimBatched';
import { isShowcaseBuild, DEMO_LABEL } from '../utils/showcase';
import {
  DEMO_INDICES,
  DEMO_MARKET_SUMMARY,
  DEMO_L2_INDUSTRIES,
  DEMO_STOCKS,
  buildDemoScores,
  buildDemoMultidim,
} from '../utils/demoData';
import MarketSentiment from '../components/Market/MarketSentiment';
import MarketBreadthSection from '../components/Market/MarketBreadthSection';
const EChartsWrapper = React.lazy(() => import('../components/Charts/EChartsWrapper'));
import { THEME } from '../styles/theme-constants';
import { CHART_COLORS } from '../styles/chart-theme';
import {
  keepSectorFocusVisible, rememberSector, restoreSectorFocus, useSectorPosition, type SectorPosition,
} from './discoverSectorReturn';
import styles from './DiscoverSector.module.css';
const BG = THEME.bg;
const CARD_BG = THEME.cardBg;
const BORDER = THEME.border;
const TEXT = THEME.text;
const TEXT_SEC = THEME.textSec;
const WARN = 'var(--color-warning)';
const COLOR_UP = THEME.up;
const COLOR_DOWN = THEME.down;
const ACCENT = THEME.accent;

type DiscoverNewsItem = {
  publishTime?: string | null;
  time?: string | null;
  title?: string;
  url?: string;
  sentiment?: string;
};

/** 新闻日期只接受完整且可解析的日期。旧 Worker 没有 publishTime 时才读取 time。 */
function formatDiscoverNewsDate(item: DiscoverNewsItem): string {
  const hasPublishTime = Object.prototype.hasOwnProperty.call(item, 'publishTime');
  const raw = hasPublishTime ? item.publishTime : item.time;
  if (typeof raw !== 'string' || raw.trim() === '') return '未知日期';
  const timestamp = new Date(raw).getTime();
  if (!Number.isFinite(timestamp)) return '未知日期';
  return new Date(timestamp).toISOString().slice(0, 10);
}

function formatDiscoverNewsTitle(item: DiscoverNewsItem): string {
  const title = typeof item.title === 'string' ? item.title : '';
  if (!title) return '未知标题';
  return title.length > 40 ? `${title.slice(0, 40)}...` : title;
}

/**
 * 首页研究入口（P1）：从行情看板第一屏直接进入研究工作流。
 * 只做导航，不展示计数/推荐，不新增数据请求——入口不能伪装成结论。
 */
const RESEARCH_ENTRIES = [
  {
    id: 'companies',
    title: '研究公司',
    description: '从全市场列表进入个股：财务、估值、同业与研报一页看完',
    path: ROUTE_PATHS.STOCKS,
    icon: UnorderedListOutlined,
  },
  {
    id: 'reports',
    title: '读研报',
    description: '用 AI 摘要筛选研报，先看分歧，再形成自己的判断',
    path: ROUTE_PATHS.REPORT_CENTER,
    icon: FileSearchOutlined,
  },
  {
    id: 'events',
    title: '看事件',
    description: '解禁、财报与市场日程，提前知道影响价格的节点',
    path: ROUTE_PATHS.EVENT_CALENDAR,
    icon: CalendarOutlined,
  },
  {
    id: 'notes',
    title: '继续笔记',
    description: '回到已有研究记录，补上结论、复盘与下一步跟踪',
    path: ROUTE_PATHS.KNOWLEDGE,
    icon: FileTextOutlined,
  },
] as const;

interface IndexData { name: string; symbol: string; closePrice: number; changePercent: number; volume: number; category?: string; }
interface SectorScore { industry: string;
 score: number; changeScore: number; volumeScore: number; breadthScore: number; momentumScore?: number; stock_count: number; avg_change_percent: number; total_turnover: number; limit_up_count: number | null; avgChange?: number; code?: string; leaderStock?: string | null; leaderChangePercent?: number | null; leaderSymbol?: string | null; }

interface MultidimData {
  industry: string;
  totalScore: number;
  maxScore: number;
  boomScore: number;
  crowdingScore: number;
  dimensions: {
    crowding:      { score: number; label: string };
    diffusion:     { score: number; label: string };
    concentration: { score: number; label: string };
    retail:        { score: number; label: string };
    recovery:      { score: number; label: string };
    panic:         { score: number; label: string };
    volatility:    { score: number; label: string };
    momIndex:      { score: number; label: string };
    searchHeat:    { score: number; label: string };
    spreadDegree:  { score: number; label: string };
    momentumPosition: { score: number; label: string };
    zScore:        { score: number; label: string };
    leverage:      { score: number; label: string };
    fundFlow:      { score: number; label: string };
  };
}

interface StockData { symbol: string; name: string; price: number | null; changePercent: number | null; turnoverRate?: number; peRatio?: number; market: string; }

interface MemberQuote {
  symbol: string;
  name?: string;
  market?: string;
  latestQuote?: { closePrice: number; changePercent: number; turnoverRate?: number; peRatio?: number } | null;
}

function sectorRows(items: MemberQuote[]): StockData[] {
  return items.map(({ symbol, name, market, latestQuote: q }) => ({
    symbol, name: name || symbol, market: market || '',
    price: q?.closePrice ?? null, changePercent: q?.changePercent ?? null,
    turnoverRate: q?.turnoverRate, peRatio: q?.peRatio,
  })).sort((a, b) => (b.changePercent ?? -Infinity) - (a.changePercent ?? -Infinity));
}

function onSectorFocus(event: React.FocusEvent<HTMLElement>) {
  if (event.target.matches(':focus-visible')) keepSectorFocusVisible(event.target);
}

/**
 * 市场温度仪表盘的**诚实渲染契约**（P0-TEMPGAUGE）。
 *
 * 后端 `ai-market-pulse` 在信号计算失败时返回 `temperature: { score: null, label: '未知' }`
 * 且 `dataSource: 'unavailable'`（诚实红线）。此前前端写 `percent={score ?? 0}` +
 * `score >= 60 ? 绿 : score >= 45 ? 橙 : 红`，于是 null 被吃成 0：
 *   - `null ?? 0`        → 显示「0/100」（假数值）
 *   - `null >= 60` 为 false、`null >= 45` 也为 false → 落到 `#ef4444`（红）
 * 而后端 `computeTemperature` 里 0 分对应的真实 label 恰恰是「弱势」，
 * 所以「0/100 + 红色」在视觉上就是一个**真实但完全错误的「市场极度弱势」结论**。
 * 这比直接报错更坏：用户无从分辨「算不出来」与「算出来很弱」。
 *
 * 因此不可得态必须同时满足三条：
 *   1. 不渲染任何看起来像真实温度的数字（不给 percent，不显示 0）
 *   2. 不用红/绿/橙任何一档档位色 —— 改用中性灰，明确区别于三档语义
 *   3. 给出可解释文案，指明是「数据源不可得」而非「市场很弱」
 */
export const GAUGE_UNAVAILABLE_COLOR = '#94a3b8'; // 中性灰：三档档位色之外，语义上不表示强弱

/** 真实值档位色：与后端 computeTemperature 的 label 阈值保持一致（>=60 偏暖/强势，>=45 中性，<45 偏冷/弱势） */
export function temperatureGaugeColor(score: number): string {
  return score >= 60 ? CHART_COLORS.down : score >= 45 ? ACCENT : CHART_COLORS.up;
}

/**
 * 指数涨跌幅的诚实渲染契约（D5 红线）。
 * JS 陷阱：null >= 0 === true，直接比较会把「无数据」标成上涨并显示 +undefined%。
 * 统一在此判空：无数据 → 中性态 + '—'，有数据 → 正常红涨绿跌。
 */
export function formatIndexChange(value: number | null | undefined): {
  text: string;
  tone: 'up' | 'down' | 'neutral';
} {
  if (value == null || !Number.isFinite(value)) return { text: '—', tone: 'neutral' };
  const up = value >= 0;
  return { text: `${up ? '+' : ''}${value.toFixed(2)}%`, tone: up ? 'up' : 'down' };
}

/**
 * 把后端 temperature 字段解析成「可直接渲染」的仪表盘契约。
 * score 为 null / 非有限数 / 缺失 → 走不可得分支，绝不退化成 0。
 */
export function resolveTemperatureGauge(temperature: any): {
  available: boolean;
  /** 仅 available 时有值；不可得时为 null，调用方不得再拿它做算术或比较 */
  score: number | null;
  color: string;
  /** 顶部主文案 */
  text: string;
  /** 底部副文案 */
  subText: string;
} {
  const raw = temperature?.score;
  const score = typeof raw === 'number' && Number.isFinite(raw) ? raw : null;

  if (score === null) {
    return {
      available: false,
      score: null,
      color: GAUGE_UNAVAILABLE_COLOR,
      text: '暂不可用',
      subText: temperature?.label === '未知' || !temperature?.label ? '数据源不可得' : `数据源不可得 · ${temperature.label}`,
    };
  }

  return {
    available: true,
    score,
    color: temperatureGaugeColor(score),
    text: `${score}/100`,
    subText: temperature?.label ?? '',
  };
}

/**
 * 规则C 诚实渲染：可空数值 → '—'。
 * 后端把「可空列缺数」从 0 改成 null 后，直接把 null 丢进比较/算术会退化成 0 或渲染出 "+%"/"NaN"，
 * 故统一由本函数兜底，不产生任何看起来像真实数值的东西。
 */
export function fmtNullablePct(v: number | null | undefined): string {
  return typeof v === 'number' && Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${v.toFixed(2)}%` : '—';
}

/**
 * 市场温度仪表盘（P0-TEMPGAUGE）。
 *
 * 诚实红线：后端降级态给 `score: null` 时，这里**不渲染 Progress、不给 percent**，
 * 改用一个中性灰的虚线圆占位 + 「暂不可用 / 数据源不可得」文案。
 * 绝不能出现「0/100 + 红色」—— 那等于凭空断言「市场极度弱势」。
 */
export function MarketTemperatureGauge({ temperature }: { temperature: any }) {
  const g = resolveTemperatureGauge(temperature);

  if (!g.available) {
    return (
      <div
        role="status"
        aria-label="市场温度暂不可用"
        data-testid="market-temperature-unavailable"
        data-gauge-color={g.color}
        style={{
          width: 104, height: 104, borderRadius: '50%',
          border: `2px dashed ${g.color}`,
          display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center',
          color: g.color, fontSize: 12, textAlign: 'center', lineHeight: 1.5,
          background: 'var(--bg-surface)', flexShrink: 0,
        }}
      >
        <span style={{ fontSize: 16, fontWeight: 700 }}>{g.text}</span>
        <span style={{ fontSize: 10 }}>{g.subText}</span>
      </div>
    );
  }

  return (
    <Progress
      type="dashboard"
      percent={g.score as number}
      size={104}
      strokeColor={g.color}
      data-testid="market-temperature-gauge"
      format={() => (
        <span style={{ color: TEXT, fontSize: 13 }} data-testid="gauge-text">
          {g.text}<br />{g.subText}
        </span>
      )}
    />
  );
}

/** Highlight numbers in text: percentages in green/red, plain numbers in monospace bold */
function renderInsightLine(line: string) {
  const trimmed = line.trim();
  if (!trimmed) return null;
  
  const isBullet = trimmed.startsWith('·') || trimmed.startsWith('-') || trimmed.startsWith('•');
  
  const parts = trimmed.split(/(\*\*[^*]+\*\*)/g).map((part, idx) => {
    if (part.startsWith('**') && part.endsWith('**')) {
      return <b key={idx} style={{ color: 'var(--color-highlight, #60a5fa)', fontWeight: 700 }}>{part.slice(2, -2)}</b>;
    }
    // Color percentages and key numbers
    const segments = part.split(/([+-]?\d+\.?\d*%|[+-]?\d+\.?\d*[万亿]|[+-]?\d+\.?\d*倍)/g);
    return <React.Fragment key={idx}>
      {segments.map((seg, sIdx) => {
        if (/^[+-]?\d+/.test(seg)) {
          const isPositive = seg.startsWith('+') || (!seg.startsWith('-') && /^\d/.test(seg) && (seg.includes('%') || seg.includes('亿') || seg.includes('万')));
          if (seg.includes('%') || seg.includes('涨') || seg.includes('跌')) {
            return <span key={sIdx} style={{ fontWeight: 700, fontFamily: 'monospace', color: isPositive && !seg.includes('跌') ? COLOR_UP : seg.includes('跌') ? COLOR_DOWN : 'var(--text-primary)' }}>{seg}</span>;
          }
          return <span key={sIdx} style={{ fontWeight: 600, fontFamily: 'monospace', color: 'var(--text-primary)' }}>{seg}</span>;
        }
        return <span key={sIdx}>{seg}</span>;
      })}
    </React.Fragment>;
  });

  return (
    <div style={{
      marginBottom: 6, paddingLeft: isBullet ? 16 : 0,
      color: 'var(--text-primary)', display: 'flex', alignItems: 'flex-start', gap: 6,
    }}>
      {isBullet && <span style={{ color: ACCENT, flexShrink: 0, marginTop: 2 }}>›</span>}
      <span>{parts}</span>
    </div>
  );
}

// 维度注册表：唯一真值源（14 维，消除标签/公式/维度集合三处重复与 11 维写死）
// polarity: 'positive' 越高越好(红→蓝=低→高景气)；'negative' 越高越风险(蓝→红=低→高风险)
// group: 控制热力图列顺序（boom 景气组 → crowding 拥挤组 → other 其他组）
type DimPolarity = 'positive' | 'negative';
type DimGroup = 'boom' | 'crowding' | 'other';
interface DimMeta { key: string; label: string; short: string; group: DimGroup; polarity: DimPolarity; formula: string; }
const DIM_REGISTRY: DimMeta[] = [
  { key: 'diffusion', label: '扩散度', short: '扩散', group: 'boom', polarity: 'positive', formula: '扩散程度=站上MA20的股票占比×20' },
  { key: 'recovery', label: '回补动能', short: '回补', group: 'boom', polarity: 'positive', formula: '回补动能=MACD金叉股票占比×20' },
  { key: 'momentumPosition', label: '动量仓位', short: '动量', group: 'boom', polarity: 'positive', formula: '动量仓位=机构仓位变化率×20' },
  // ⚠️ 命名必须与后端真实算法一致。此处曾写着「搜索热度=百度搜索指数归一化」「传播度=舆情扩散速率」，
  //    而后端 calcSearchHeat 实际统计的是板块涉及的概念标签数量、calcSpreadDegree 是涨停股占比，
  //    全仓并无任何舆情数据源 —— 属虚构口径。现已改为如实命名（后端 label/detail 本就是诚实的）。
  { key: 'searchHeat', label: '概念广度', short: '概念', group: 'boom', polarity: 'positive', formula: '概念广度=板块涉及细分领域/概念标签数量分档 (0-20)' },
  { key: 'spreadDegree', label: '涨停扩散', short: '涨停', group: 'boom', polarity: 'positive', formula: '涨停扩散=板块内涨停股占比分档 (0-20)' },
  { key: 'crowding', label: '拥挤度', short: '拥挤', group: 'crowding', polarity: 'negative', formula: '拥挤度=PE分位数×15+资金集中度×5 (越高越拥挤)' },
  { key: 'concentration', label: '集中度', short: '集中', group: 'crowding', polarity: 'negative', formula: '集中度=前5大权重股成交占比×20' },
  { key: 'zScore', label: 'Z值', short: 'Z值', group: 'crowding', polarity: 'negative', formula: 'Z值=(PE-均值)/标准差×20归一化' },
  { key: 'leverage', label: '杠杆率', short: '杠杆', group: 'crowding', polarity: 'negative', formula: '杠杆率=融资余额/流通市值×20' },
  { key: 'panic', label: '恐慌指数', short: '恐慌', group: 'crowding', polarity: 'negative', formula: '恐慌指数=(1-VIX归一化)×20 (越低越恐慌)' },
  { key: 'fundFlow', label: '基金流向', short: '基金', group: 'crowding', polarity: 'positive', formula: '基金流向=ETF资金净流入归一化×20' },
  { key: 'retail', label: '散户情绪', short: '散户', group: 'other', polarity: 'negative', formula: '散户情绪=散户买入占比×20 (越高越危险)' },
  { key: 'volatility', label: '波动率', short: '波动', group: 'other', polarity: 'negative', formula: '波动率=历史波动率分位×20 (越高越动荡)' },
  { key: 'momIndex', label: '动量指数', short: '动量指', group: 'other', polarity: 'positive', formula: '动量指数=RSI>60的股票占比×20' },
];
const DIM_BY_KEY: Record<string, DimMeta> = Object.fromEntries(DIM_REGISTRY.map(d => [d.key, d]));
const ALL_DIM_KEYS = DIM_REGISTRY.map(d => d.key);
const DIM_LABELS: Record<string, string> = Object.fromEntries(DIM_REGISTRY.map(d => [d.key, d.label]));
const DIM_FORMULAS: Record<string, string> = Object.fromEntries(DIM_REGISTRY.map(d => [d.key, d.formula]));
const DIM_SHORT: Record<string, string> = Object.fromEntries(DIM_REGISTRY.map(d => [d.key, d.short]));
// 景气度(boom)组维度：与后端 boomScore 口径完全一致
// 后端 sector-multidim-v3.ts:745 → boomScore = 扩散+回补+动量仓位+搜索热度+传播度 (5×20 = 0-100)
const BOOM_GROUP_KEYS = DIM_REGISTRY.filter(d => d.group === 'boom').map(d => d.key);

/**
 * 统一的「景气度」取值口径 —— 列表排序 / 热力图行尾 / 维度徽标三处共用，杜绝同词两义。
 *
 * 兜底规则（明确且可预期）：
 *   1. 优先使用后端 boomScore（0-100，权威值）
 *   2. boomScore 缺失但 14 维明细已到 → 按后端同一公式重算：boom 组 5 维分数求和(5×20=100)
 *      这不是编造数据，而是用同一份真实明细复算同一个公式
 *   3. 明细也缺失（尚未加载 / 加载失败）→ 返回 null，排序时统一沉底，
 *      并保持这些板块之间的综合评分相对次序（而不是伪造 0 分混入真实分数中）
 */
const getBoomScore = (md?: MultidimData): number | null => {
  if (!md) return null;
  if (typeof md.boomScore === 'number' && Number.isFinite(md.boomScore)) return md.boomScore;
  const dims = md.dimensions as Record<string, { score: number }> | undefined;
  if (!dims) return null;
  const present = BOOM_GROUP_KEYS.filter(k => typeof dims[k]?.score === 'number');
  if (present.length !== BOOM_GROUP_KEYS.length) return null; // 明细不全 → 不猜
  return present.reduce((sum, k) => sum + dims[k].score, 0);
};

/** 拥挤度同口径兜底：后端 crowdingScore = round(6维求和 / 120 × 100) */
const CROWDING_GROUP_KEYS = DIM_REGISTRY.filter(d => d.group === 'crowding').map(d => d.key);
const getCrowdingScore = (md?: MultidimData): number | null => {
  if (!md) return null;
  if (typeof md.crowdingScore === 'number' && Number.isFinite(md.crowdingScore)) return md.crowdingScore;
  const dims = md.dimensions as Record<string, { score: number }> | undefined;
  if (!dims) return null;
  const present = CROWDING_GROUP_KEYS.filter(k => typeof dims[k]?.score === 'number');
  if (present.length !== CROWDING_GROUP_KEYS.length) return null;
  return Math.min(100, Math.round(present.reduce((sum, k) => sum + dims[k].score, 0) / 120 * 100));
};

// 色阶（0-20）：positive 维度高分=蓝(景气)，negative 维度高分=红(风险)，与"红涨绿跌"解耦为独立风险语义
const HEAT_COLORS = [CHART_COLORS.up, '#f59e0b', CHART_COLORS.down, '#3b82f6'];
const getDimColor = (score: number, polarity: DimPolarity = 'positive'): string => {
  const t = score <= 5 ? 0 : score <= 10 ? 1 : score <= 15 ? 2 : 3;
  const scale = polarity === 'negative' ? [...HEAT_COLORS].reverse() : HEAT_COLORS;
  return scale[t];
};
// ECharts canvas 只吃 hex，HTML 角标必须走主题令牌；同一套分档，不能拼接透明度。
const DIM_TONES = [
  { color: 'var(--color-error)', bg: 'var(--color-error-bg)', border: 'var(--color-error)' },
  { color: 'var(--color-warning)', bg: 'var(--color-warning-bg)', border: 'var(--color-warning)' },
  { color: 'var(--color-down)', bg: 'var(--color-down-bg)', border: 'var(--color-down)' },
  { color: 'var(--accent-solid)', bg: 'var(--accent-light)', border: 'var(--accent-border)' },
] as const;
const getDimTone = (score: number, polarity: DimPolarity = 'positive') => {
  const t = score <= 5 ? 0 : score <= 10 ? 1 : score <= 15 ? 2 : 3;
  const scale = polarity === 'negative' ? [...DIM_TONES].reverse() : DIM_TONES;
  return scale[t];
};

const DiscoverPage: React.FC = () => {
  const navigate = useNavigate();
  /**
   * 展示模式（VITE_SHOWCASE=1）专用：演示数据源状态。
   * kind='demo' 会让 DataSourceBanner 渲染「当前展示演示数据 — 非真实行情」，
   * 并在对应卡片上渲染「演示数据」角标（诚实红线：绝不静默冒充真实数据）。
   */
  const demoSource = (error: string): DataSourceState => ({ kind: 'demo', updatedAt: null, error });
  const [indices, setIndices] = useState<IndexData[]>([]);
  const [scores, setScores] = useState<SectorScore[]>([]);
  const [multidimMap, setMultidimMap] = useState<Record<string, MultidimData>>({});
  const [marketSummary, setMarketSummary] = useState<any>(null);
  const [selectedSector, setSelectedSector] = useState<SectorScore | null>(null);
  const [sectorStocks, setSectorStocks] = useState<StockData[]>([]);
  /** 板块内个股是否为演示数据（展示模式降级），为 true 时必须渲染「演示数据」标识 */
  const [sectorStocksDemo, setSectorStocksDemo] = useState(false);
  const { key: homeKey, initial } = useSectorPosition();
  const [sector, setSector] = useState<{ industry: string; restore?: SectorPosition } | null>(
    initial ? { industry: initial.industry, restore: initial } : null,
  );
  const restore = sector?.restore;
  const [membersLoading, setMembersLoading] = useState(true);
  const [membersError, setMembersError] = useState<string>();
  const backButton = React.useRef<HTMLButtonElement>(null);
  const originalLink = React.useRef<HTMLAnchorElement>(null);
  const activeSort = React.useRef<HTMLDivElement>(null);
  const pendingFocus = React.useRef(!!initial);
  const [loading, setLoading] = useState(true);
  const [insight, setInsight] = useState<any>(null);
  const [insightLoading, setInsightLoading] = useState(false);
  // AI 行情诊脉（原生高浓度 AI 能力）：组合真实信号 + 可选 LLM 观点
  const [pulse, setPulse] = useState<any>(null);
  const [pulseLoading, setPulseLoading] = useState(false);
  const thesisCards = useThesisStore((state) => state.cards);
  const homeThesisSummary = useMemo(() => {
    const now = new Date();
    let overdue = 0;
    let dueToday = 0;
    let stale = 0;
    for (const card of thesisCards) {
      // 首页不额外请求批量行情：只统计本地复查日与未复核时长，不冒充价格越界检测。
      const status = getThesisReviewStatus(card, null, now);
      if (!status.needsReview) continue;
      if (status.kind === 'overdue') overdue += 1;
      else if (status.kind === 'due_today') dueToday += 1;
      else if (status.kind === 'stale') stale += 1;
    }
    return {
      total: thesisCards.length,
      dueCount: overdue + dueToday + stale,
      overdue,
      dueToday,
      stale,
    };
  }, [thesisCards]);
  const [sectorType, setSectorType] = useState<SectorPosition['sectorType']>(initial?.sectorType ?? 'industry');
  const [industryLevel, setIndustryLevel] = useState<1 | 2>(initial?.industryLevel ?? 1);
  const [l2Industries, setL2Industries] = useState<Array<{parent?: string; name: string; stock_count: number; avg_change: string; avg_turnover: string; total_cap: string}>>([]);
  const [news, setNews] = useState<DiscoverNewsItem[]>([]);
  // 资讯请求失败/来源不可用：必须显式提示，不能整块消失冒充「今天没有资讯」
  const [newsFailed, setNewsFailed] = useState(false);
  const [loadError, setLoadError] = useState(false);
  // ---- 数据可信度：每个数据集独立追踪来源，任何非 live 都会触发顶部显性 Banner + 卡片角标 ----
  const [indicesSource, setIndicesSource] = useState<DataSourceState>(LIVE_SOURCE);
  const [summarySource, setSummarySource] = useState<DataSourceState>(LIVE_SOURCE);
  const [sectorSource, setSectorSource] = useState<DataSourceState>(LIVE_SOURCE);
  const [l2Source, setL2Source] = useState<DataSourceState>(LIVE_SOURCE);
  const [multidimSource, setMultidimSource] = useState<DataSourceState>(LIVE_SOURCE);
  // 多因子分批加载进度：已解析(成功或失败)的板块名集合 + 总数，用于区分「加载中」与「确实无数据」
  const [multidimResolved, setMultidimResolved] = useState<Set<string>>(new Set());
  const [multidimTotal, setMultidimTotal] = useState(0);
  // 重试：递增即重新触发加载 effect
  const [reloadKey, setReloadKey] = useState(0);
  const [retrying, setRetrying] = useState(false);
  // 列表 / 热力图 视图切换（热力图作为独立可切换区块）
  const [displayMode, setDisplayMode] = useState<SectorPosition['displayMode']>(initial?.displayMode ?? 'list');
  // 列表排序维度：综合评分(默认) / 景气度 / 交易拥挤度 / 涨跌幅（列表与热力图共用此唯一排序源）
  const [sortBy, setSortBy] = useState<SectorPosition['sortBy']>(initial?.sortBy ?? 'default');
  const [isMobileHeatmap, setIsMobileHeatmap] = useState(window.innerWidth < 768);
  useEffect(() => {
    const handler = () => setIsMobileHeatmap(window.innerWidth < 768);
    window.addEventListener('resize', handler);
    return () => window.removeEventListener('resize', handler);
  }, []);

  // Load market overview + scores (fast, show immediately)
  useEffect(() => {
    const ac = new AbortController();
    (async () => {
      setLoading(true);
      setInsightLoading(true);
      setLoadError(false);
      setNewsFailed(false);
      setIndicesSource(LIVE_SOURCE);
      setSummarySource(LIVE_SOURCE);
      setSectorSource(LIVE_SOURCE);
      setMultidimSource(LIVE_SOURCE);
      setMultidimMap({});
      setMultidimResolved(new Set());
      setMultidimTotal(0);
      const apiPath = sectorType === 'industry' ? '/api/sectors/momentum' : '/api/sectors/concept';

      try {
        const results = await Promise.allSettled([
          fetch('/api/market/indices', { signal: ac.signal }).then(r => r.json()),
          fetch(apiPath, { signal: ac.signal }).then(r => r.json()),
          fetch('/api/market/summary', { signal: ac.signal }).then(r => r.json()),
        ]);
        if (ac.signal.aborted) return;

        // ---- indices ----
        if (results[0].status === 'fulfilled') {
          const list = (results[0].value?.data?.indices || []) as IndexData[];
          // 诚实红线：后端无数据 / 返回空 → 如实置空，绝不注入演示数据；标注为「数据不可用」
          // 例外：展示模式（VITE_SHOWCASE=1）无后端，降级为演示数据并显式标注「演示数据」
          if (list.length === 0 && isShowcaseBuild()) {
            setIndices(DEMO_INDICES as unknown as IndexData[]);
            setIndicesSource(demoSource('展示模式：无后端，指数为演示数据'));
          } else {
            const st = resolveDataSource(results[0].value, list.length === 0, false);
            setIndices(list);
            setIndicesSource(st);
          }
        } else if (isShowcaseBuild()) {
          setIndices(DEMO_INDICES as unknown as IndexData[]);
          setIndicesSource(demoSource('展示模式：指数接口请求失败'));
        } else {
          setIndices([]);
          setIndicesSource(failedDataSource(false, '指数接口请求失败'));
        }

        // ---- sectors ----
        let sectorState: DataSourceState = LIVE_SOURCE;
        let finalScores: SectorScore[] = [];
        if (results[1].status === 'fulfilled') {
          const secs = (results[1].value?.data?.sectors || []) as SectorScore[];
          // 诚实红线：无数据如实置空，绝不注入演示数据
          // 例外：展示模式降级为演示数据（带「演示数据」标识）
          if (secs.length === 0 && isShowcaseBuild()) {
            finalScores = buildDemoScores(sectorType) as unknown as SectorScore[];
            sectorState = demoSource('展示模式：无后端，板块为演示数据');
          } else {
            sectorState = resolveDataSource(results[1].value, secs.length === 0, false);
            finalScores = secs;
          }
        } else if (isShowcaseBuild()) {
          finalScores = buildDemoScores(sectorType) as unknown as SectorScore[];
          sectorState = demoSource('展示模式：板块接口请求失败');
        } else {
          sectorState = failedDataSource(false, '板块接口请求失败');
          finalScores = [];
        }
        setScores(finalScores);
        setSectorSource(sectorState);

        // ---- 多因子：全量分批加载（A-03）----
        // 板块列表为真实数据时，按板块分批加载真实多因子；无数据时不注入演示值，显示 loading 占位。
        // 展示模式：板块本身已是演示数据，多因子直接用确定性演示值（与演示板块配套）。
        if (sectorState.kind === 'demo') {
          setMultidimTotal(finalScores.length);
          setMultidimMap(buildDemoMultidim(finalScores) as unknown as Record<string, MultidimData>);
          setMultidimResolved(new Set(finalScores.map(s => s.industry)));
          setMultidimSource(demoSource('展示模式：多因子为演示数据'));
        } else if (finalScores.length > 0) {
          const codes = finalScores.map(s => s.industry);
          setMultidimTotal(codes.length);
          // 不 await：让板块列表先渲染，多因子渐进式补齐
          loadMultidimAll<MultidimData>(codes, {
            mode: sectorType,
            signal: ac.signal,
            onChunk: (items, batchCodes) => {
              if (items.length > 0) {
                setMultidimMap(prev => {
                  const next = { ...prev };
                  items.forEach(it => { next[it.industry] = it; });
                  return next;
                });
              }
              // 无论成功与否都标记为已解析，避免这些板块永久停在 loading 态
              setMultidimResolved(prev => {
                const next = new Set(prev);
                batchCodes.forEach(c => next.add(c));
                return next;
              });
            },
          }).then(res => {
            if (ac.signal.aborted || res.aborted) return;
            const meta = res.meta;
            const metaKind = normalizeSourceKind(meta?.source);
            if (meta && metaKind && metaKind !== 'live') {
              setMultidimSource({ kind: metaKind, updatedAt: meta.updatedAt ?? null, error: meta.error });
            } else if (res.failedBatches > 0) {
              setMultidimSource({
                kind: 'unavailable', updatedAt: null,
                error: `${res.failedBatches}/${res.totalBatches} 批多因子数据加载失败`,
              });
            } else if (res.okCount === 0) {
              setMultidimSource(failedDataSource(false, '多因子接口无数据'));
            }
          });
        }

        // ---- summary ----
        if (results[2].status === 'fulfilled' && results[2].value?.data) {
          const st = resolveDataSource(results[2].value, !results[2].value.data, false);
          // 诚实红线：不可用则置空，绝不注入演示数据
          if (st.kind === 'unavailable') setMarketSummary(null);
          else setMarketSummary(results[2].value.data);
          setSummarySource(st);
        } else if (isShowcaseBuild()) {
          // 展示模式：市场总览降级为演示数据（带「演示数据」标识）
          setMarketSummary(DEMO_MARKET_SUMMARY);
          setSummarySource(demoSource('展示模式：市场总览为演示数据'));
        } else {
          setMarketSummary(null);
          setSummarySource(failedDataSource(false, '市场总览接口请求失败'));
        }
      } catch {
        if (ac.signal.aborted) return;
        if (isShowcaseBuild()) {
          // 展示模式：整体加载异常 → 全部降级为演示数据（每项都带「演示数据」标识）
          const demoScores = buildDemoScores(sectorType) as unknown as SectorScore[];
          setIndices(DEMO_INDICES as unknown as IndexData[]);
          setScores(demoScores);
          setMultidimMap(buildDemoMultidim(demoScores) as unknown as Record<string, MultidimData>);
          setMultidimResolved(new Set(demoScores.map(s => s.industry)));
          setMultidimTotal(demoScores.length);
          setMarketSummary(DEMO_MARKET_SUMMARY);
          const demo = demoSource('展示模式：页面数据加载异常');
          setIndicesSource(demo);
          setSectorSource(demo);
          setMultidimSource(demo);
          setSummarySource(demo);
          setLoading(false);
          setRetrying(false);
          return;
        }
        // 诚实红线：异常时如实置空，绝不注入演示数据
        setIndices([]);
        setScores([]);
        setMultidimMap({});
        setMultidimResolved(new Set());
        setMultidimTotal(0);
        setMarketSummary(null);
        const failed = failedDataSource(false, '页面数据加载异常');
        setIndicesSource(failed);
        setSectorSource(failed);
        setMultidimSource(failed);
        setSummarySource(failed);
      }

      setLoading(false);
      setRetrying(false);

      // AI insight: instant rule-based (0 delay)
      fetch('/api/ai/market-insight', { signal: ac.signal })
        .then(r => { if (!r.ok) throw new Error(`market-insight HTTP ${r.status}`); return r.json(); })
        .then(d => { if (d?.data) setInsight(d.data); })
        .catch(() => {})
        .finally(() => setInsightLoading(false));

      // LLM enhanced insight loads in background（失败时保留规则引擎结果，不静默置空）
      fetch('/api/ai/market-insight-llm', { signal: ac.signal })
        .then(r => { if (!r.ok) throw new Error(`market-insight-llm HTTP ${r.status}`); return r.json(); })
        .then(d => { if (d?.data) setInsight(d.data); })
        .catch(() => {});

      // AI 行情诊脉：组合真实信号（LLM 不可用时自动降级为规则结论，绝不 500）
      setPulseLoading(true);
      fetch('/api/ai/market-pulse', { signal: ac.signal })
        .then(r => { if (!r.ok) throw new Error(`market-pulse HTTP ${r.status}`); return r.json(); })
        // #107-C8 信封已拍平：data 直接是业务载荷（旧实现是 d.data.data）
        .then(d => { if (d?.data) setPulse(d.data); })
        .catch(() => {})
        .finally(() => setPulseLoading(false));

      // News loads in background
      // 诚实红线：请求失败 / 后端明确标注 dataSource:'unavailable' 时必须置失败态，
      // 不能静默吞掉让资讯块整块消失——否则用户会把「取不到」误读成「今天没有资讯」。
      fetch('/api/news?limit=6', { signal: ac.signal })
        .then(r => {
          if (!r.ok) throw new Error(`news HTTP ${r.status}`);
          return r.json();
        })
        .then(d => {
          if (ac.signal.aborted) return;
          if (d?.success === false) throw new Error(d?.error || 'news API failed');
          // 后端分页信封是 { data: { items: [...] } }，也兼容数组形态 { data: [...] }
          const raw = Array.isArray(d?.data)
            ? d.data
            : (Array.isArray(d?.data?.items) ? d.data.items : null);
          if (raw === null) throw new Error('news response missing data');
          const ds = d?.dataSource ?? d?.data?.dataSource;
          if (ds === 'unavailable') {
            // 真实来源取不到（后端诚实标注）：这不是「没有资讯」
            setNews([]);
            setNewsFailed(true);
            return;
          }
          setNews(raw);
          setNewsFailed(false);
        })
        .catch(() => {
          if (ac.signal.aborted) return;
          setNews([]);
          setNewsFailed(true);
        });
    })();
    return () => ac.abort();
  }, [sectorType, reloadKey]);

  // Load L2 industries
  useEffect(() => {
    if (sectorType === 'industry' && industryLevel === 2) {
      setL2Industries([]);
      setL2Source(LIVE_SOURCE);
      fetch('/api/industries?level=2')
        .then(r => r.json())
        .then(d => {
          const list = (d?.success && d?.data?.industries) ? d.data.industries : [];
          // 诚实红线：无数据如实置空，绝不注入演示数据
          // 例外：展示模式降级为演示数据（带「演示数据」标识）
          if (list.length === 0 && isShowcaseBuild()) {
            setL2Industries(DEMO_L2_INDUSTRIES);
            setL2Source(demoSource('展示模式：二级行业为演示数据'));
            return;
          }
          const st = resolveDataSource(d, list.length === 0, false);
          setL2Industries(list);
          setL2Source(st);
        })
        .catch(() => {
          if (isShowcaseBuild()) {
            setL2Industries(DEMO_L2_INDUSTRIES);
            setL2Source(demoSource('展示模式：二级行业接口请求失败'));
            return;
          }
          setL2Industries([]);
          setL2Source(failedDataSource(false, '二级行业接口请求失败'));
        });
    }
  }, [sectorType, industryLevel, reloadKey]);

  // Load sector stocks
  const openSector = useCallback((s: SectorScore, keyboard = false) => {
    // 重选同一板块也会发起新请求；用户改选时放弃之前的返回定位。
    pendingFocus.current = keyboard;
    setSector({ industry: s.industry });
  }, []);

  // 只按板块标识回读当次列表，使用新的评分和行情。切板块、离页、换号时撤销旧请求。
  React.useLayoutEffect(() => {
    if (loading || !sector) return;
    const fresh = scores.find(s => s.industry === sector.industry);
    setSectorStocks([]);
    setSectorStocksDemo(false);
    if (!fresh || sectorSource.kind === 'unavailable') {
      setSelectedSector(null);
      setMembersError('当前板块不可用，无法恢复原位置');
      setMembersLoading(false);
      return;
    }
    setSelectedSector(fresh);
    setMembersError(undefined);
    setMembersLoading(true);
    const ac = new AbortController();
    (async () => {
      try {
        const r = await fetch(`/api/sectors/${encodeURIComponent(sector.industry)}/stocks?pageSize=50`, { signal: ac.signal });
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const d = await r.json();
        if (ac.signal.aborted) return;
        const items = d.data?.items ?? d.data?.stocks;
        const source = d.dataSource ?? d.data?.dataSource ?? d.meta?.source ?? d.data?.meta?.source;
        if (d.success === false || source === 'unavailable' || !Array.isArray(items)) {
          setMembersError('板块内个股暂不可用');
          return;
        }
        setSectorStocks(sectorRows(items));
      } catch {
        if (ac.signal.aborted) return;
        if (isShowcaseBuild()) {
          setSectorStocks(sectorRows(DEMO_STOCKS));
          setSectorStocksDemo(true);
          if (sector.restore) setMembersError('板块内个股加载失败，演示数据无法确认原位置');
        } else {
          setMembersError('板块内个股加载失败');
        }
      } finally {
        if (!ac.signal.aborted) setMembersLoading(false);
      }
    })();
    return () => ac.abort();
  }, [loading, sector, scores, sectorSource.kind]);

  const sectorNotice = membersError ?? (restore && !membersLoading && !sectorStocks.some(s => s.symbol === restore.symbol)
    ? `当前板块列表未找到 ${restore.symbol}，请重新选择个股` : null);

  React.useLayoutEffect(() => {
    if (!pendingFocus.current || loading) return;
    if (!sector) {
      if (activeSort.current) restoreSectorFocus(activeSort.current);
    } else if (!restore || sectorNotice) {
      if (backButton.current) restoreSectorFocus(backButton.current);
    } else {
      if (!originalLink.current) return;
      restoreSectorFocus(originalLink.current, restore?.top);
    }
    pendingFocus.current = false;
  }, [loading, sector, sectorNotice, membersLoading, restore]);

  const stockState = { sectorFrom: homeKey };
  function rememberMember(symbol: string, link: HTMLElement) {
    if (!sector) return;
    rememberSector(homeKey, {
      industry: sector.industry, symbol, top: link.getBoundingClientRect().top,
      sectorType, industryLevel, displayMode, sortBy,
    });
  }

  const formatBig = (n: number) => n >= 1e8 ? (n / 1e8).toFixed(1) + '亿' : n >= 1e4 ? (n / 1e4).toFixed(1) + '万' : String(n);

  const scoreColor = (s: number) => s >= 70 ? 'var(--color-down)' : s >= 45 ? 'var(--color-warning)' : s >= 25 ? 'var(--color-warning)' : 'var(--text-tertiary)';
  const scoreLabel = (s: number) => s >= 70 ? '高景气' : s >= 45 ? '较活跃' : s >= 25 ? '一般' : '冷门';

  // 板块涨跌口径（原「板块宽度」卡已升级为 MarketSentiment 个股情绪卡）
  const topScores = scores.slice(0, 3);

  // 真实市场涨跌家数
  const realUpStocks = marketSummary?.risingStocks ?? 0;
  const realDownStocks = marketSummary?.fallingStocks ?? 0;
  const _realFlatStocks = marketSummary?.unchangedStocks ?? 0;
  const realLimitUp = marketSummary?.limitUpCount ?? 0;
  const realLimitDown = marketSummary?.limitDownCount ?? 0;
  const realTotalStocks = marketSummary?.totalStocks ?? 0;
  const realTurnover = marketSummary?.totalTurnover ?? 0;
  const breadthPct = realTotalStocks > 0 ? Math.round((realUpStocks / realTotalStocks) * 100) : 0;

  // 涨跌幅排序
  const sortedByChange = [...scores].sort(
    (a, b) => Number(b.avg_change_percent ?? b.avgChange ?? 0) - Number(a.avg_change_percent ?? a.avgChange ?? 0)
  );
  const topGainers = sortedByChange.slice(0, 5);
  const topLosers = sortedByChange.slice(-3).reverse();
  const hasGainers = topGainers.length > 0 && Number(topGainers[0].avg_change_percent ?? topGainers[0].avgChange ?? 0) > 0;
  const leaderTitle = hasGainers ? '🏆 领涨板块' : '💪 相对抗跌';

  // ---- 列表排序（P1：景气/拥挤为排序维度，与热力图解耦） ----
  // 列表排序：唯一排序真值源，列表与热力图共用（解决列表/热力图排序不一致）
  // 'default'=综合评分(score) | 'boom'=多因子景气(boomScore) | 'crowding'=交易拥挤(crowdingScore) | 'change'=涨跌幅
  const sortedScores = useMemo(() => {
    const arr = [...scores];
    if (sortBy === 'change') {
      return arr.sort((a, b) =>
        Number(b.avg_change_percent ?? b.avgChange ?? 0) - Number(a.avg_change_percent ?? a.avgChange ?? 0));
    }
    // 景气度：独立比较器，口径 = getBoomScore()（后端 boomScore，缺失则由 boom 组 5 维按同公式复算）
    // 兜底规则：无法得出景气度的板块（多因子尚未加载 / 加载失败）一律沉底，
    //          并在沉底区内保持综合评分降序，保证次序稳定可预期，绝不伪造 0 分参与排序。
    if (sortBy === 'boom') {
      return arr.sort((a, b) => {
        const av = getBoomScore(multidimMap[a.industry]);
        const bv = getBoomScore(multidimMap[b.industry]);
        if (av === null && bv === null) return b.score - a.score;
        if (av === null) return 1;
        if (bv === null) return -1;
        return bv - av || b.score - a.score;
      });
    }
    // 拥挤度：同上兜底规则
    if (sortBy === 'crowding') {
      return arr.sort((a, b) => {
        const av = getCrowdingScore(multidimMap[a.industry]);
        const bv = getCrowdingScore(multidimMap[b.industry]);
        if (av === null && bv === null) return b.score - a.score;
        if (av === null) return 1;
        if (bv === null) return -1;
        return bv - av || b.score - a.score;
      });
    }
    // 'default' → 综合评分
    return arr.sort((a, b) => b.score - a.score);
  }, [scores, sortBy, multidimMap]);

  // 二级行业列表排序（仅有涨跌幅数据，统一按 avg_change；景气度/拥挤度在二级模式已禁用）
  const sortedL2 = useMemo(() => {
    const arr = [...l2Industries];
    return arr.sort((a, b) => Number(b.avg_change ?? 0) - Number(a.avg_change ?? 0));
  }, [l2Industries]);

  // 当前展示的板块列表（用于热力图取数，P6：避免 L2 时显示 L1 数据）
  const isL2 = sectorType === 'industry' && industryLevel === 2;
  const listIndustries = useMemo(
    () => isL2 ? l2Industries.map(l => l.name) : sortedScores.map(s => s.industry),
    [isL2, l2Industries, sortedScores]
  );
  const heatmapRows = useMemo(
    () => listIndustries.map(name => multidimMap[name]).filter((d): d is MultidimData => !!d),
    [listIndustries, multidimMap]
  );

  // ---- 数据可信度汇总（顶部显性 Banner 的唯一数据源）----
  const sourceEntries = useMemo(() => {
    const list = [
      { name: '大盘指数', state: indicesSource },
      { name: '市场总览', state: summarySource },
      { name: sectorType === 'industry' ? '行业板块' : '概念板块', state: sectorSource },
      { name: '多因子数据', state: multidimSource },
    ];
    if (isL2) list.push({ name: '二级行业', state: l2Source });
    return list;
  }, [indicesSource, summarySource, sectorSource, multidimSource, l2Source, isL2, sectorType]);

  const hasUntrustedData = sourceEntries.some(e => isUntrusted(e.state));
  const discoverDataSource = loadError
    ? 'unavailable'
    : hasUntrustedData
      ? (sourceEntries.every((e) => e.state.kind === 'unavailable') ? 'unavailable' : 'partial')
      : 'real';
  useSyncPageDataSource(discoverDataSource);

  const handleRetry = useCallback(() => {
    setRetrying(true);
    setReloadKey(k => k + 1);
  }, []);

  /** 多因子是否仍在分批加载中（用于 loading 占位，而非显示假数值） */
  const multidimLoading = multidimTotal > 0 && multidimResolved.size < multidimTotal;
  /** 某板块的多因子是否「已尝试加载但确实没有数据」 */
  const isMultidimResolved = useCallback(
    (industry: string) => multidimResolved.has(industry),
    [multidimResolved]
  );

  // ---- Heatmap rendering helpers ----
  // 热力图展示全部 14 维多因子矩阵(0-20 量程)；行序跟随列表排序(sortBy)，与列表完全一致
  const renderHeatmap = (industryList: string[]) => {
    // 仅基于当前展示的板块列表取数，缺失多因子数据的板块跳过（行序与列表一致，不再独立重排）
    const rows = industryList
      .map(name => multidimMap[name])
      .filter((d): d is MultidimData => !!d)
      // 景气/拥挤与列表排序使用同一 getBoomScore/getCrowdingScore 口径，杜绝"同一个词两种含义"
      .map(d => ({
        industry: d.industry,
        boomScore: getBoomScore(d),
        crowdingScore: getCrowdingScore(d),
        dimensions: d.dimensions,
      }))
      .slice(0, 10);

    if (rows.length === 0) return null;

    // 14 维全部展示（来自 DIM_REGISTRY 唯一真值源）
    const allDimKeys = ALL_DIM_KEYS;
    const xLabels = allDimKeys.map(k => DIM_LABELS[k]);

    // 行尾标注 景气/拥挤 汇总分（不进入色阶）
    const yLabels = rows.map(r => `${r.industry}  景${r.boomScore ?? '—'}/拥${r.crowdingScore ?? '—'}`);

    // 构建热力图数据：每格按维度极性独立着色（negative 高分=红/风险，positive 高分=蓝/景气）
    const heatData: Array<{ value: [number, number, number]; itemStyle: { color: string } }> = [];
    rows.forEach((item, rowIdx) => {
      allDimKeys.forEach((k, colIdx) => {
        const dim = (item.dimensions as any)[k];
        if (dim) heatData.push({ value: [colIdx, rowIdx, dim.score], itemStyle: { color: getDimColor(dim.score, DIM_BY_KEY[k].polarity) } });
      });
    });

    // Hover 详情
    const hoverDetail: Record<string, string> = {};
    rows.forEach(item => {
      allDimKeys.forEach(k => {
        const dim = (item.dimensions as any)[k];
        if (!dim) return;
        const label = dim.label || DIM_LABELS[k];
        const formula = DIM_FORMULAS[k] || '';
        hoverDetail[`${item.industry}__${DIM_LABELS[k]}`] = formula ? `${label}\n${formula}` : label;
      });
    });

    const option = {
      tooltip: {
        position: 'top' as const,
        backgroundColor: 'rgba(15,23,42,0.95)',
        borderColor: 'var(--border-subtle, #334155)',
        textStyle: { color: '#e2e8f0', fontSize: 12 },
        formatter: (params: any) => {
          const data = (params.data?.value ?? params.data) as [number, number, number];
          if (!data) return '';
          const colIdx = data[0];
          const rowIdx = data[1];
          const val = data[2];
          const industry = rows[rowIdx].industry;
          const dimName = xLabels[colIdx];
          const detailKey = `${industry}__${dimName}`;
          const detail = hoverDetail[detailKey] || '';
          return `<div style="font-weight:700;margin-bottom:4px">${industry}</div>
            <div style="color:#94a3b8">${dimName}: <span style="color:${getDimColor(val, DIM_BY_KEY[dimName]?.polarity)};font-weight:700;font-size:16px">${val}分</span></div>
            <div style="color:#64748b;font-size:11px;margin-top:2px;max-width:260px;white-space:pre-line">${detail}</div>
            <div style="color:#475569;font-size:10px;margin-top:4px">点击查看板块详情</div>`;
        },
      },
      grid: {
        left: typeof window !== 'undefined' && window.innerWidth < 480 ? 60 : 110,
        right: typeof window !== 'undefined' && window.innerWidth < 480 ? 40 : 60,
        top: 30, bottom: 50,
        containLabel: false,
      },
      xAxis: {
        type: 'category' as const,
        data: xLabels,
        position: 'top' as const,
        axisLabel: {
          color: '#94a3b8',
          fontSize: 10,
          fontWeight: 600,
          rotate: 0,
        },
        axisLine: { show: false },
        axisTick: { show: false },
        splitArea: { show: true },
      },
      yAxis: {
        type: 'category' as const,
        data: yLabels,
        axisLabel: {
          color: '#e2e8f0',
          fontSize: 11,
          fontWeight: 600,
          width: typeof window !== 'undefined' && window.innerWidth < 480 ? 60 : 100,
          overflow: 'truncate' as const,
        },
        axisLine: { show: false },
        axisTick: { show: false },
        splitArea: { show: true },
      },
      series: [{
        type: 'heatmap' as const,
        data: heatData,
        label: {
          show: true,
          color: '#1e293b',
          fontSize: 10,
          fontWeight: 800,
        },
        emphasis: {
          itemStyle: {
            shadowBlur: 10,
            shadowColor: 'rgba(0,0,0,0.5)',
            borderColor: '#fff',
            borderWidth: 1,
          },
        },
        itemStyle: {
          borderColor: 'var(--border-subtle, #1e293b)',
          borderWidth: 1,
          borderRadius: 2,
        },
      }],
    };
    
    return (
      <div>
        <div style={{ marginBottom: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <Text strong style={{ color: TEXT, fontSize: 15 }}>📊 多维因子热力图</Text>
            <Tag style={{ fontSize: 10, borderRadius: 4, padding: '0 6px', background: 'var(--bg-surface)', color: TEXT_SEC }}>行序=列表排序</Tag>
            <DataSourceBadge state={multidimSource} />
            {multidimLoading && (
              <span style={{ fontSize: 10, color: TEXT_SEC }}>
                多因子加载中 {multidimResolved.size}/{multidimTotal}
              </span>
            )}
          </div>
          <div style={{ fontSize: 11, color: TEXT_SEC, marginTop: 2 }}>
            维度 × 板块 · 14 个多因子维度(0-20) · 行尾标注 景气/拥挤 汇总分(0-100) · 行序与左侧列表完全一致
          </div>
          <div style={{ fontSize: 11, color: TEXT_SEC, marginTop: 2 }}>
            <span style={{ color: 'var(--color-down)' }}>景气/机会类</span>：红(低)→蓝(高) ·
            <span style={{ color: CHART_COLORS.up }}> 风险类(拥挤/散户/波动等)</span>：蓝(低)→红(高=风险)
          </div>
        </div>
        <div style={{ background: CARD_BG, borderRadius: 10, border: `1px solid ${BORDER}`, overflow: 'hidden', padding: '8px 0' }}>
          <Suspense fallback={<div style={{ height: 460, display: 'flex', alignItems: 'center', justifyContent: 'center' }}><LoadingState /></div>}>
            <EChartsWrapper
              option={option}
              style={{ width: '100%', height: 460 }}
              onEvents={{
                click: (params: any) => {
                  if (params.data) {
                    const rowIdx = (params.data?.value ?? params.data) ? (params.data.value ?? params.data)[1] : -1;
                    const industry = rows[rowIdx].industry;
                    const s = scores.find(x => x.industry === industry);
                    if (s) openSector(s);
                  }
                },
              }}
            />
          </Suspense>
        </div>
      </div>
    );
  };

  // ---- Mobile heatmap（与桌面一致：14 维度集合，行序=列表排序，按极性着色）----
  const renderMobileHeatmap = (industryList: string[]) => {
    const rows = industryList
      .map(name => multidimMap[name])
      .filter((d): d is MultidimData => !!d)
      .slice(0, 10);
    if (rows.length === 0) return null;

    const allDimKeys = ALL_DIM_KEYS;

    return (
      <div style={{ marginTop: 24 }}>
        <div style={{ marginBottom: 12 }}>
          <Text strong style={{ color: TEXT, fontSize: 15 }}>🌡️ 多维景气热力</Text>
          <DataSourceBadge state={multidimSource} />
          <div style={{ fontSize: 11, color: TEXT_SEC, marginTop: 2 }}>
            Top{rows.length}板块 · 点击查看详情
            {multidimLoading && ` · 加载中 ${multidimResolved.size}/${multidimTotal}`}
          </div>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {rows.map(item => (
            <div key={item.industry}
              onClick={() => {
                const s = scores.find(x => x.industry === item.industry);
                if (s) openSector(s);
              }}
              style={{
                background: CARD_BG, borderRadius: 8, border: `1px solid ${BORDER}`,
                padding: '10px 12px', cursor: 'pointer',
                display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8,
              }}
            >
              <div style={{ minWidth: 0 }}>
                <div style={{ color: TEXT, fontWeight: 600, fontSize: 13 }}>{item.industry}</div>
                <div style={{ display: 'flex', gap: 4, marginTop: 4, flexWrap: 'wrap' }}>
            {allDimKeys.map(k => {
              const dim = (item.dimensions as any)[k];
              if (!dim) return null;
              const label = DIM_SHORT[k] || k;
              const polarity = DIM_BY_KEY[k].polarity;
              const tone = getDimTone(dim.score, polarity);
              return (
                <Tag key={k} style={{ fontSize: 10, margin: 0, padding: '0 4px', lineHeight: '16px',
                  background: tone.bg, color: tone.color, border: `1px solid ${tone.border}` }}>
                  {label}{dim.score}
                </Tag>
              );
            })}
                </div>
              </div>
              <div style={{ textAlign: 'right', flexShrink: 0 }}>
                <div style={{ fontSize: 14, fontWeight: 800, color: 'var(--color-down)' }}>景{getBoomScore(item) ?? '—'}</div>
                <div style={{ fontSize: 13, fontWeight: 800, color: WARN }}>拥{getCrowdingScore(item) ?? '—'}</div>
              </div>
            </div>
          ))}
        </div>
      </div>
    );
  };

  // ---- Score list item renderer ----
  const renderScoreItem = (s: SectorScore) => {
    const md = multidimMap[s.industry];
    return (
      <div key={s.industry} onClick={() => openSector(s)}
        style={{
          background: CARD_BG, borderRadius: 10, border: `1px solid ${BORDER}`, padding: '12px 16px',
          cursor: 'pointer', transition: 'border-color .15s', display: 'flex', alignItems: 'flex-start', gap: 16,
        }}
        onMouseEnter={e => e.currentTarget.style.borderColor = ACCENT}
        onMouseLeave={e => e.currentTarget.style.borderColor = BORDER}
      >
        {/* Score Badge */}
        <div style={{ textAlign: 'center', minWidth: 50 }}>
          <div style={{ fontSize: 22, fontWeight: 800, color: scoreColor(s.score), fontFamily: 'monospace' }}>{s.score}</div>
          <Tag style={{ fontSize: 10, margin: 0, borderRadius: 4, padding: '0 4px', lineHeight: '16px' }}
            color={s.score >= 70 ? 'green' : s.score >= 45 ? 'gold' : 'default'}>{scoreLabel(s.score)}</Tag>
        </div>

        {/* Sector Info */}
        <div style={{ flex: 1 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 4 }}>
            <Text strong style={{ color: TEXT, fontSize: 13 }}>{s.industry}</Text>
            <Tag style={{ fontSize: 10, borderRadius: 4, margin: 0 }}>{s.stock_count}只</Tag>
            {(s.limit_up_count ?? 0) > 0 && <Tag color="red" style={{ fontSize: 10, borderRadius: 4, margin: 0 }}>🔥{s.limit_up_count}涨停</Tag>}
            <Button
              type="link" size="small" icon={<ApartmentOutlined />}
              style={{ fontSize: 10, padding: 0, color: 'var(--accent-solid)' }}
              onClick={(e) => { e.stopPropagation(); navigate(`/industry-map?industry=${encodeURIComponent(s.industry)}`); }}
            >产业链</Button>
          </div>
          {/* 口径与后端 buildSectorScores 严格对齐。此处曾标注「绝对值」「总成交金额」「涨停家数」三处
              与实现不符的描述，且权重 50/30/20 为虚构。后端实际：带方向的涨跌幅线性变换 /
              成交量(手)对数 / 上涨家数占比，权重 25/15/25（另 momentumScore 占 35%，此处未展示）。 */}
          <div style={{ display: 'flex', gap: 16, fontSize: 11, color: TEXT_SEC, flexWrap: 'wrap' }}>
            <Tooltip title="价格强度（权重25%）：50 + 板块平均涨跌幅×6，截断至 0-100。带方向，下跌越多分越低">
              <span>📈 {s.changeScore}</span>
            </Tooltip>
            <Tooltip title="量能活跃度（权重15%）：log10(板块平均成交量(手)+1)×8，截断至 0-100。衡量成交活跃度，非资金净流入">
              <span>💰 {s.volumeScore}</span>
            </Tooltip>
            <Tooltip title="上涨广度（权重25%）：板块内上涨个股数 ÷ 总个股数 ×100。衡量普涨程度，与涨停家数无关">
              <span>🎯 {s.breadthScore}</span>
            </Tooltip>
            <span style={{ color: Number(s.avg_change_percent) >= 0 ? COLOR_UP : COLOR_DOWN, fontWeight: 600 }}>
              {Number(s.avg_change_percent) >= 0 ? '+' : ''}{Number(s.avg_change_percent).toFixed(2)}%
            </span>
            <span>额{formatBig(Number(s.total_turnover))}</span>
          </div>

          {/* 多因子未加载完成 → loading 占位（绝不用演示值填充真实板块，A-03） */}
          {!md && !isMultidimResolved(s.industry) && (
            <div style={{ display: 'flex', gap: 4, marginTop: 8, flexWrap: 'wrap', alignItems: 'center' }}>
              {Array.from({ length: 8 }).map((_, i) => <DimLoadingPlaceholder key={i} />)}
              <span style={{ fontSize: 10, color: TEXT_SEC }}>多因子加载中…</span>
            </div>
          )}
          {/* 已尝试加载但后端确实无该板块多因子数据 → 明示缺失，不编造 */}
          {!md && isMultidimResolved(s.industry) && (
            <div style={{ fontSize: 10, color: TEXT_SEC, marginTop: 8 }}>该板块暂无多因子数据</div>
          )}

          {/* Multidim dimension chips */}
          {md && (
            <div style={{ display: 'flex', gap: 4, marginTop: 8, flexWrap: 'wrap' }}>
              {/* 全部 14 维多因子（来自 DIM_REGISTRY 唯一真值源，按极性着色） */}
              {ALL_DIM_KEYS.map(key => {
                const dim = (md.dimensions as any)[key];
                if (!dim) return null;
                const label = DIM_LABELS[key] || key;
                const formula = DIM_FORMULAS[key] || '';
                const score = dim.score;
                const polarity = DIM_BY_KEY[key].polarity;
                const tone = getDimTone(score, polarity);
                return (
                  <Tooltip key={key} title={<div style={{ whiteSpace: 'pre-line' }}>{`${label}: ${dim.label}\n分数: ${score}/20${formula ? '\n公式: '+formula : ''}`}</div>}>
                    <span style={{
                      fontSize: 10, padding: '2px 6px', borderRadius: 3, fontWeight: 600,
                      background: tone.bg, color: tone.color,
                      border: `1px solid ${tone.border}`, cursor: 'help',
                    }}>
                      {label.slice(0, 2)}{score}/20
                    </span>
                  </Tooltip>
                );
              })}
              <span style={{ color: BORDER, fontSize: 10, alignSelf: 'center' }}>|</span>
              {/* 景气/拥挤统一走 getBoomScore/getCrowdingScore，与列表排序、热力图行尾同一口径 */}
              <Tooltip title={`景气度: ${getBoomScore(md) ?? '—'}/100 (扩散+回补+动量仓位+搜索+传播)`}>
                <span style={{
                  fontSize: 10, padding: '2px 6px', borderRadius: 3, fontWeight: 700,
                  background: 'var(--color-down-bg)', color: 'var(--color-down)',
                  border: '1px solid var(--color-down)',
                }}>
                  📈{getBoomScore(md) ?? '—'}
                </span>
              </Tooltip>
              <Tooltip title={`拥挤度: ${getCrowdingScore(md) ?? '—'}/100 (拥挤度+集中度+Z值+杠杆+恐慌+基金流向)`}>
                <span style={{
                  fontSize: 10, padding: '2px 6px', borderRadius: 3, fontWeight: 700,
                  background: 'var(--color-warning-bg)', color: WARN,
                  border: '1px solid var(--color-warning)',
                }}>
                  🔥{getCrowdingScore(md) ?? '—'}
                </span>
              </Tooltip>
              {isUntrusted(multidimSource) && <DataSourceBadge state={multidimSource} compact />}
            </div>
          )}
        </div>

        <RightOutlined style={{ color: TEXT_SEC, fontSize: 12 }} />
      </div>
    );
  };

  // Skeleton 加载骨架屏
  if (loading) return (
    <div style={{ background: BG, minHeight: '100vh', color: TEXT }}>
      <div style={{ maxWidth: 1400, margin: '0 auto', padding: '24px 24px 40px' }}>
        <div style={{ marginBottom: 20 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 }}>
            <div style={{
              width: 22, height: 22, borderRadius: 4,
              background: 'linear-gradient(90deg, #1e293b 25%, #334155 50%, #1e293b 75%)',
              backgroundSize: '200% 100%', animation: 'skeleton-shimmer 1.5s infinite',
            }} />
            <div style={{
              width: 120, height: 28, borderRadius: 6,
              background: 'linear-gradient(90deg, #1e293b 25%, #334155 50%, #1e293b 75%)',
              backgroundSize: '200% 100%', animation: 'skeleton-shimmer 1.5s infinite',
            }} />
          </div>
          <div style={{
            width: 280, height: 14, borderRadius: 4, marginTop: 6,
            background: 'linear-gradient(90deg, #1e293b 25%, #334155 50%, #1e293b 75%)',
            backgroundSize: '200% 100%', animation: 'skeleton-shimmer 1.5s infinite',
          }} />
        </div>

        <div style={{
          borderRadius: 12, padding: '28px 32px', marginBottom: 20,
          background: 'var(--card-bg)', border: '1px solid var(--border-subtle)',
        }}>
          <div style={{ display: 'flex', gap: 16, marginBottom: 20 }}>
            <div style={{
              width: 48, height: 48, borderRadius: 12,
              background: 'linear-gradient(90deg, #334155 25%, #475569 50%, #334155 75%)',
              backgroundSize: '200% 100%', animation: 'skeleton-shimmer 1.5s infinite',
            }} />
            <div>
              <div style={{
                width: 160, height: 22, borderRadius: 4, marginBottom: 6,
                background: 'linear-gradient(90deg, #334155 25%, #475569 50%, #334155 75%)',
                backgroundSize: '200% 100%', animation: 'skeleton-shimmer 1.5s infinite',
              }} />
              <div style={{
                width: 240, height: 14, borderRadius: 4,
                background: 'linear-gradient(90deg, #334155 25%, #475569 50%, #334155 75%)',
                backgroundSize: '200% 100%', animation: 'skeleton-shimmer 1.5s infinite',
              }} />
            </div>
          </div>
          <div className="ai-insight-grid" style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.2fr) minmax(0, 0.8fr)", gap: 24 }}>
            <div>
              {Array.from({ length: 3 }).map((_, i) => (
                <div key={i} style={{ marginBottom: 18 }}>
                  <div style={{
                    width: i === 0 ? '55%' : '40%', height: 16, borderRadius: 4, marginBottom: 10,
                    background: 'linear-gradient(90deg, #334155 25%, #475569 50%, #334155 75%)',
                    backgroundSize: '200% 100%', animation: 'skeleton-shimmer 1.5s infinite',
                  }} />
                  {Array.from({ length: 2 }).map((__, j) => (
                    <div key={j} style={{
                      width: '75%', height: 12, borderRadius: 4, marginTop: 6, marginLeft: 16,
                      background: 'linear-gradient(90deg, #334155 25%, #475569 50%, #334155 75%)',
                      backgroundSize: '200% 100%', animation: 'skeleton-shimmer 1.5s infinite',
                    }} />
                  ))}
                </div>
              ))}
            </div>
            <div>
              {Array.from({ length: 4 }).map((_, i) => (
                <div key={i} style={{ display: 'flex', gap: 8, marginBottom: 10 }}>
                  <div style={{
                    width: 64, height: 12, borderRadius: 4,
                    background: 'linear-gradient(90deg, #334155 25%, #475569 50%, #334155 75%)',
                    backgroundSize: '200% 100%', animation: 'skeleton-shimmer 1.5s infinite',
                  }} />
                  <div style={{
                    flex: 1, height: 12, borderRadius: 4,
                    background: 'linear-gradient(90deg, #334155 25%, #475569 50%, #334155 75%)',
                    backgroundSize: '200% 100%', animation: 'skeleton-shimmer 1.5s infinite',
                  }} />
                </div>
              ))}
            </div>
          </div>
        </div>

        {Array.from({ length: 5 }).map((_, i) => (
          <div key={i} style={{
            height: 72, borderRadius: 10, marginBottom: 8,
            background: 'linear-gradient(90deg, #1e293b 25%, #334155 50%, #1e293b 75%)',
            backgroundSize: '200% 100%', animation: 'skeleton-shimmer 1.5s infinite',
          }} />
        ))}
      </div>
    </div>
  );

  if (loadError) return (
    <div style={{ background: BG, minHeight: '100vh', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
      <Result status="error" title="数据加载失败" subTitle="请检查网络连接后重试"
        extra={<Button type="primary" onClick={() => window.location.reload()}>刷新页面</Button>} />
    </div>
  );

  return (
    <div style={{ background: BG, minHeight: '100vh', color: TEXT }}>
      <div style={{ maxWidth: 1400, margin: '0 auto', padding: '24px 24px 40px' }}>
        {/* Header */}
        <div style={{ marginBottom: 16 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6, flexWrap: 'wrap' }}>
            <CompassOutlined style={{ fontSize: 22, color: ACCENT }} />
            <Title level={3} style={{ color: TEXT, margin: 0, fontWeight: 800 }}>今日研究简报</Title>
            {hasUntrustedData && <DataSourceBadge state={sectorSource.kind !== 'live' ? sectorSource : multidimSource} />}
          </div>
          <div style={{ fontSize: 12, color: TEXT_SEC }}>
            先看市场，再研究公司 · 市场概览 → 板块线索 → 公司研究 · 当前{sectorType === 'industry' ? '行业' : '概念'}分类
          </div>
        </div>

        {/* 研究入口：首屏第一动作，只做导航，不展示无数据支撑的计数 */}
        <section className="research-entry" aria-labelledby="research-entry-title">
          <div className="research-entry-head">
            <div>
              <div className="research-entry-title" id="research-entry-title">今天研究什么</div>
              <div className="research-entry-sub">从市场线索进入公司研究；入口只负责缩短路径，结论仍由你判断。</div>
            </div>
            <div className="research-entry-loop">研究闭环：发现线索 → 建立档案 → 写下结论</div>
          </div>
          <div className="research-entry-grid">
            {RESEARCH_ENTRIES.map((entry) => {
              const EntryIcon = entry.icon;
              return (
                <Link
                  key={entry.id}
                  to={entry.path}
                  className="research-entry-card"
                  aria-label={`${entry.title}：${entry.description}`}
                >
                  <EntryIcon className="research-entry-icon" aria-hidden="true" />
                  <span className="research-entry-body">
                    <span className="research-entry-card-title">{entry.title}</span>
                    <span className="research-entry-card-desc">{entry.description}</span>
                  </span>
                  <RightOutlined className="research-entry-arrow" aria-hidden="true" />
                </Link>
              );
            })}
          </div>
          <div className="home-thesis-status" data-testid="home-thesis-status">
            {homeThesisSummary.total === 0 ? (
              <>
                <span className="home-thesis-status-text">
                  本机暂无观点卡（仅存当前账号浏览器，不等于云端备份）
                </span>
                <Link className="home-thesis-status-link" to="/knowledge?tab=theses">
                  建立或导入本机档案 →
                </Link>
              </>
            ) : homeThesisSummary.dueCount > 0 ? (
              <>
                <span className="home-thesis-status-text">
                  本机观点 <b>{homeThesisSummary.total}</b> 条 · 待复查 <b>{homeThesisSummary.dueCount}</b> 条
                  （逾期 {homeThesisSummary.overdue} / 今日到期 {homeThesisSummary.dueToday} / 久未复核 {homeThesisSummary.stale}；价格越界请在观点页核对）
                </span>
                <Link className="home-thesis-status-link" to="/knowledge?tab=theses&review=1">
                  去复查 {homeThesisSummary.dueCount} 条 →
                </Link>
              </>
            ) : (
              <>
                <span className="home-thesis-status-text">
                  本机观点 <b>{homeThesisSummary.total}</b> 条 · 暂未到复查日（价格越界请在观点页核对）
                </span>
                <Link className="home-thesis-status-link" to="/knowledge?tab=theses">
                  管理观点与档案 →
                </Link>
              </>
            )}
          </div>
        </section>

        {/* 数据可信度警示 Banner：任何非 live 数据都必须显性告知，禁止静默降级 */}
        <DataSourceBanner entries={sourceEntries} onRetry={handleRetry} retrying={retrying} />

        {/* AI Insight Section */}
        <div style={{
          borderRadius: 12, padding: '20px 24px', marginBottom: 20,
          background: 'var(--card-bg)', border: '1px solid var(--border-subtle)',
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 12 }}>
            <span style={{ fontSize: 24 }}>🧠</span>
            <Title level={5} style={{ color: TEXT, margin: 0 }}>AI 市场解读</Title>
            <Tag color="purple" style={{ fontSize: 10 }}>实时分析</Tag>
            <DataSourceBadge state={summarySource} />

          </div>
          {insightLoading && !insight ? (
            <div style={{ color: TEXT_SEC, fontSize: 13 }}>正在生成市场解读...</div>
          ) : insight ? (
            <div className="ai-insight-grid" style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.2fr) minmax(0, 0.8fr)", gap: 24 }}>
              <div>
                {insight.summary && <Paragraph style={{ color: TEXT, fontSize: 13, marginBottom: 12, whiteSpace: 'pre-wrap' }}>{insight.summary}</Paragraph>}
                {insight.points && insight.points.map((pt: string, i: number) => (
                  <div key={i}>{renderInsightLine(pt)}</div>
                ))}
              </div>
              <div>
                {insight.metrics && Object.entries(insight.metrics).map(([k, v]: [string, any]) => (
                  <div key={k} style={{ marginBottom: 8, display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <span style={{ fontSize: 12, color: TEXT_SEC }}>{k}</span>
                    <span style={{ fontFamily: 'monospace', fontWeight: 600, color: TEXT }}>{typeof v === 'number' ? v.toFixed(2) : String(v)}</span>
                  </div>
                ))}
                {!insight.metrics && (
                  <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap' }}>
                    <div style={{ textAlign: 'center' }}>
                      <div style={{ fontSize: 24, fontWeight: 800, color: realUpStocks > realDownStocks ? COLOR_UP : COLOR_DOWN }}>{realUpStocks}</div>
                      <div style={{ fontSize: 10, color: TEXT_SEC }}>上涨家数</div>
                    </div>
                    <div style={{ textAlign: 'center' }}>
                      <div style={{ fontSize: 24, fontWeight: 800, color: COLOR_DOWN }}>{realDownStocks}</div>
                      <div style={{ fontSize: 10, color: TEXT_SEC }}>下跌家数</div>
                    </div>
                    <div style={{ textAlign: 'center' }}>
                      <div style={{ fontSize: 24, fontWeight: 800, color: ACCENT }}>{breadthPct}%</div>
                      <div style={{ fontSize: 10, color: TEXT_SEC }}>上涨占比</div>
                    </div>
                    <div style={{ textAlign: 'center' }}>
                      <div style={{ fontSize: 24, fontWeight: 800, color: 'var(--color-up)' }}>{realLimitUp}</div>
                      <div style={{ fontSize: 10, color: TEXT_SEC }}>涨停</div>
                    </div>
                  </div>
                )}
              </div>
            </div>
          ) : (
            <div style={{ color: TEXT_SEC, fontSize: 13 }}>AI 市场解读暂不可用，请稍后重试</div>
          )}
        </div>

        {/* AI 行情诊脉（原生高浓度 AI 能力） */}
        <div style={{
          borderRadius: 12, padding: '20px 24px', marginBottom: 20,
          background: 'linear-gradient(135deg, rgba(102,122,234,0.08), rgba(236,72,153,0.06))',
          border: '1px solid var(--border-subtle)',
        }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, marginBottom: 14, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 22 }}>🩺</span>
            <Title level={5} style={{ color: TEXT, margin: 0 }}>AI 行情诊脉</Title>
            <Tag color="purple" style={{ fontSize: 10 }}>信号诊断</Tag>
            {pulse?.llmUsed ? (
              <Tag color="green" style={{ fontSize: 10 }}>LLM 观点</Tag>
            ) : pulse?.dataSource === 'real' ? (
              <Tag color="blue" style={{ fontSize: 10 }}>规则结论</Tag>
            ) : pulse?.dataSource === 'unavailable' ? (
              <Tag style={{ fontSize: 10 }}>数据源不可得</Tag>
            ) : null}
            {pulseLoading && <span style={{ fontSize: 12, color: TEXT_SEC }}>正在诊脉…</span>}
          </div>

          {pulse ? (
            <div className="ai-pulse-grid">
              {/* 左：市场温度 + 主线行业 */}
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 14, marginBottom: 14 }}>
                  <MarketTemperatureGauge temperature={pulse.temperature} />
                  <div style={{ fontSize: 12, color: TEXT_SEC, lineHeight: 1.8 }}>
                    <div>上涨 <b style={{ color: COLOR_UP }}>{pulse.breadth?.rising ?? '—'}</b> / 下跌 <b style={{ color: COLOR_DOWN }}>{pulse.breadth?.falling ?? '—'}</b>（占比 {pulse.breadth?.risingRatio ?? '—'}%）</div>
                    <div>涨停 <b style={{ color: WARN }}>{pulse.limitUp ?? '—'}</b> 只</div>
                  </div>
                </div>
                <div style={{ fontSize: 12, color: TEXT_SEC, marginBottom: 6 }}>资金主线行业</div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                  {pulse.themes?.map((t: any) => (
                    <div key={t.industry} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                      <span style={{ width: 72, fontSize: 12, color: TEXT }}>{t.industry}</span>
                      <Progress percent={Math.min(100, t.score)} size="small" showInfo={false}
                        strokeColor="#667eea" style={{ flex: 1 }} />
                      <span style={{ width: 96, textAlign: 'right', fontSize: 12, fontFamily: 'monospace',
                        color: t.avgChangePercent == null ? TEXT_SEC : t.avgChangePercent >= 0 ? COLOR_UP : COLOR_DOWN }}>
                        {fmtNullablePct(t.avgChangePercent)}
                      </span>
                    </div>
                  ))}
                  {(!pulse.themes || pulse.themes.length === 0) && (
                    <div style={{ fontSize: 12, color: TEXT_SEC }}>暂无清晰主线</div>
                  )}
                </div>
              </div>

              {/* 右：风险信号 + AI 观点 + 候选标的 */}
              <div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginBottom: 10 }}>
                  {pulse.risks?.map((r: any, i: number) => (
                    <Tag key={i} color={r.level === 'high' ? 'red' : r.level === 'medium' ? 'orange' : 'default'}
                      style={{ fontSize: 11 }}>
                      {r.label}
                    </Tag>
                  ))}
                </div>
                <Paragraph style={{ color: TEXT, fontSize: 13, whiteSpace: 'pre-wrap', marginBottom: 12,
                  background: 'rgba(255,255,255,0.03)', padding: '10px 12px', borderRadius: 8 }}>
                  {pulse.narrative}
                </Paragraph>
                <div style={{ fontSize: 12, color: TEXT_SEC, marginBottom: 6 }}>主线领涨候选（点击查看个股）</div>
                <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                  {pulse.candidates?.map((c: any) => (
                    <Tooltip key={c.symbol} title={`${c.industry} · 换手 ${c.turnoverRate == null ? '—' : c.turnoverRate.toFixed(2) + '%'}${c.peRatio != null ? ` · PE ${c.peRatio.toFixed(1)}` : ''}`}>
                      <Tag
                        style={{ cursor: 'pointer', fontSize: 12, padding: '2px 8px' }}
                        color="geekblue"
                        onClick={() => navigate(`/stocks/${c.symbol}`)}
                      >
                        {c.name} <span style={{ fontFamily: 'monospace', opacity: 0.8 }}>{fmtNullablePct(c.changePercent)}</span>
                      </Tag>
                    </Tooltip>
                  ))}
                  {(!pulse.candidates || pulse.candidates.length === 0) && (
                    <span style={{ fontSize: 12, color: TEXT_SEC }}>暂无候选标的</span>
                  )}
                </div>
              </div>
            </div>
          ) : !pulseLoading ? (
            <div style={{ color: TEXT_SEC, fontSize: 13 }}>行情诊脉暂不可用，请稍后重试</div>
          ) : null}
        </div>

        {/* News：取不到时必须显式说「获取失败」，不能整块消失冒充「无资讯」 */}
        {news.length === 0 && newsFailed && (
          <div data-testid="discover-news-failed" style={{ marginBottom: 20 }}>
            <ApiStatusNotice
              compact
              status={{ kind: 'failed', endpoint: '/api/news' }}
              moduleName="实时资讯"
              extra="实时资讯获取失败，暂不可用——这不代表「今天没有资讯」。"
            />
          </div>
        )}
        {news.length > 0 && (
          <div style={{ background: CARD_BG, border: `1px solid ${BORDER}`, borderRadius: 12, padding: '12px 16px', marginBottom: 20 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
              <span style={{ fontSize: 14 }}>📰</span>
              <span style={{ fontSize: 13, fontWeight: 700, color: TEXT }}>实时资讯</span>
              <span style={{ fontSize: 10, color: TEXT_SEC, marginLeft: 'auto' }}>东方财富</span>
            </div>
            <div className="news-grid" style={{ gap: 8 }}>
              {news.slice(0, 6).map((item, i) => (
                <div key={i} className="news-item" style={{
                  background: 'var(--bg-surface)', border: `1px solid ${BORDER}`,
                  borderRadius: 6, padding: '8px 10px', cursor: 'pointer',
                }} onClick={() => {
                  // 新窗口打开外部资讯：必须显式 `noopener,noreferrer`。
                  // 浏览器对 `<a target="_blank">` 会隐式加 noopener，但**不适用于 window.open**，
                  // 否则被打开的第三方页可通过 window.opener 反向导航本页（tabnabbing）。
                  // 仅放行 http(s)：若上游哪天改成站内相对路径（如 `/news/xxx`），
                  // 这里会静默放弃而不是把用户送到站点根（那会命中 GitHub 通用 404）。
                  if (item.url && /^https?:\/\//i.test(item.url)) {
                    window.open(item.url, '_blank', 'noopener,noreferrer');
                  }
                }}>
                  <div style={{ display: 'flex', alignItems: 'flex-start', gap: 6 }}>
                    <Tag color={item.sentiment === 'positive' ? 'red' : item.sentiment === 'negative' ? 'green' : 'default'} 
                      style={{ fontSize: 10, lineHeight: '16px', padding: '0 4px', margin: 0, flexShrink: 0 }}>
                      {item.sentiment === 'positive' ? '利好' : item.sentiment === 'negative' ? '利空' : '中性'}
                    </Tag>
                    <div style={{ fontSize: 12, color: TEXT, lineHeight: 1.5, flex: 1 }}>
                      {formatDiscoverNewsTitle(item)}
                    </div>
                  </div>
                  <div style={{ fontSize: 10, color: TEXT_SEC, marginTop: 4 }}>{formatDiscoverNewsDate(item)}</div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* 市场宽度（/api/breadth/current 真实涨跌家数）—— 与上方指数/情绪同属「大盘概览」层 */}
        <MarketBreadthSection />

        {/* Index + Breadth */}
        <div className="index-breadth-grid" style={{ gap: 12, marginBottom: 20 }}>
          <div className="index-grid" style={{ gap: 8 }}>
            {indices.map(idx => {
              const change = formatIndexChange(idx.changePercent);
              return (
                <div key={idx.symbol} onClick={() => navigate(`/index/${idx.symbol}`)} style={{ background: CARD_BG, borderRadius: 10, border: `1px solid ${BORDER}`, padding: '10px 12px', cursor: 'pointer' }}>
                  <div style={{ fontSize: 11, color: TEXT_SEC, display: 'flex', alignItems: 'center', gap: 4 }}>
                    {idx.name}<DataSourceBadge state={indicesSource} compact />
                  </div>
                  <div style={{ fontSize: 15, fontWeight: 700, fontFamily: 'monospace', color: TEXT }}>{idx.closePrice?.toLocaleString()}</div>
                  <span style={{ fontSize: 12, fontWeight: 600, fontFamily: 'monospace', color: change.tone === 'neutral' ? TEXT_SEC : change.tone === 'up' ? COLOR_UP : COLOR_DOWN }}>
                    {change.text}
                  </span>
                </div>
              );
            })}
          </div>
          <div style={{ background: CARD_BG, borderRadius: 10, border: `1px solid ${BORDER}`, padding: '14px 16px' }}>
            <div style={{ fontSize: 12, color: TEXT_SEC, marginBottom: 8, display: 'flex', alignItems: 'center', gap: 6 }}>
              市场情绪<DataSourceBadge state={summarySource} compact />
            </div>
            {marketSummary ? (
              <MarketSentiment
                riseCount={marketSummary.risingStocks}
                fallCount={marketSummary.fallingStocks}
                flatCount={marketSummary.unchangedStocks}
                limitUp={marketSummary.limitUpCount}
                limitDown={marketSummary.limitDownCount}
                totalTurnover={marketSummary.totalTurnover}
                avgChangePercent={marketSummary.avgChangePercent}
              />
            ) : (
              <div style={{ fontSize: 12, color: TEXT_SEC, padding: '20px 0', textAlign: 'center' }}>
                市场总览暂不可用，情绪指标无法计算
              </div>
            )}
            <div style={{ fontSize: 11, color: TEXT_SEC, lineHeight: 1.6, marginTop: 8 }}>
              {topScores.slice(0, 2).map(s => (
                <div key={s.industry}>🏆 {s.industry} 景气度 <span style={{ color: scoreColor(s.score), fontWeight: 600 }}>{s.score}分</span></div>
              ))}
            </div>
          </div>
        </div>

        {/* 同一组排序控件在板块展开前后保持可见，Tab 顺序与阅读顺序一致。 */}
        <div className={styles.toolbar}>
          <span id="sector-order">板块列表排序</span>
          <div role="group" aria-labelledby="sector-order" className={styles.sort} onFocus={onSectorFocus}>
            {([['default', '综合评分'], ['boom', '景气度'], ['crowding', '交易拥挤度'], ['change', '涨跌幅']] as const).map(([k, label]) => {
              const disabled = isL2 && (k === 'boom' || k === 'crowding');
              const active = sortBy === k;
              return (
                <Tooltip key={k} title={disabled ? '二级行业暂无多因子数据，仅支持按涨跌幅排序' : ''}>
                  <div className={styles.control} ref={active ? activeSort : undefined}
                    role="button" aria-pressed={active} aria-disabled={disabled} tabIndex={disabled ? -1 : 0}
                    onClick={() => !disabled && setSortBy(k)}
                    onKeyDown={e => {
                      if (!disabled && (e.key === 'Enter' || e.key === ' ')) {
                        e.preventDefault();
                        setSortBy(k);
                      }
                    }}
                    style={{
                      padding: '3px 10px', borderRadius: 6, cursor: disabled ? 'not-allowed' : 'pointer',
                      fontWeight: active ? 700 : 400,
                      color: disabled ? 'var(--text-disabled, #475569)' : (active ? TEXT : TEXT_SEC),
                      background: active ? 'var(--border)' : 'transparent', opacity: disabled ? 0.5 : 1,
                    }}>{label}</div>
                </Tooltip>
              );
            })}
          </div>
        </div>
        {/* 领涨/领跌面板 */}
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12, marginBottom: 20 }}>
          <div style={{ background: CARD_BG, border: `1px solid ${BORDER}`, borderRadius: 12, padding: "12px 16px" }}>
            <div style={{ fontSize: 14, fontWeight: 700, color: TEXT, marginBottom: 8, display: 'flex', alignItems: 'center', gap: 6 }}>
              {leaderTitle}<DataSourceBadge state={sectorSource} compact />
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {topGainers.slice(0, 5).map(s => (
                <button key={s.industry} type="button" className={styles.control}
                  onFocus={onSectorFocus} onClick={e => openSector(s, e.detail === 0)} style={{
                  display: "flex", justifyContent: "space-between", alignItems: "center",
                  padding: "6px 8px", borderRadius: 6, cursor: "pointer",
                  background: "var(--bg-primary)", transition: "all .15s",
                }}>
                  <span style={{ fontSize: 12, fontWeight: 600, color: TEXT }}>{s.industry}</span>
                  <span style={{ fontFamily: "monospace", fontSize: 12, fontWeight: 700, color: COLOR_UP }}>
                    +{Number(s.avg_change_percent || s.avgChange || 0).toFixed(1)}%
                  </span>
                </button>
              ))}
            </div>
          </div>
          <div style={{ background: CARD_BG, border: `1px solid ${BORDER}`, borderRadius: 12, padding: "12px 16px" }}>
            <div style={{ fontSize: 14, fontWeight: 700, color: TEXT, marginBottom: 8, display: 'flex', alignItems: 'center', gap: 6 }}>
              📉 领跌板块<DataSourceBadge state={sectorSource} compact />
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {topLosers.slice(0, 3).map(s => (
                <button key={s.industry} type="button" className={styles.control}
                  onFocus={onSectorFocus} onClick={e => openSector(s, e.detail === 0)} style={{
                  display: "flex", justifyContent: "space-between", alignItems: "center",
                  padding: "6px 8px", borderRadius: 6, cursor: "pointer",
                  background: "var(--bg-primary)", transition: "all .15s",
                }}>
                  <span style={{ fontSize: 12, fontWeight: 600, color: TEXT }}>{s.industry}</span>
                  <span style={{ fontFamily: "monospace", fontSize: 12, fontWeight: 700, color: COLOR_DOWN }}>
                    {Number(s.avg_change_percent || s.avgChange || 0).toFixed(1)}%
                  </span>
                </button>
              ))}
            </div>
          </div>
        </div>
        {/* ====== 板块景气度主区域 ====== */}
        {!sector ? (
          <>
            {/* Section Header + Tabs */}
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12, flexWrap: 'wrap', gap: 8 }}>
              <div>
                <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                  <Text strong style={{ color: TEXT, fontSize: 15 }}>🏢 板块景气度评分</Text>
                  <DataSourceBadge state={isL2 ? l2Source : sectorSource} />
                </div>
                <div style={{ fontSize: 11, color: TEXT_SEC, marginTop: 2 }}>
                  {/* 权重与后端 buildSectorScores 严格对齐：动量35% + 价格25% + 广度25% + 量能15%。
                      此处曾写「板块热度50% + 成交活跃30% + 赚钱效应20%」，为虚构权重。 */}
                  综合评分 = 价格动量×35% + 价格强度×25% + 上涨广度×25% + 量能活跃×15%
                  {sortBy === 'boom' && ' · 景气度 = 扩散+回补+动量仓位+概念广度+涨停扩散 (0-100)'}
                  {multidimLoading && sortBy === 'boom' && ` · 多因子加载中 ${multidimResolved.size}/${multidimTotal}，未加载板块暂列末尾`}
                </div>
              </div>
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
                {/* 分类 toggle */}
                <div style={{ display: 'flex', gap: 4, background: 'var(--bg-surface)', borderRadius: 8, padding: 2 }}>
                  {(['industry', 'concept'] as const).map(t => (
                    <div key={t} onClick={() => { setSectorType(t); setDisplayMode('list'); }} style={{
                      padding: '3px 12px', borderRadius: 6, fontSize: 12, cursor: 'pointer',
                      fontWeight: sectorType === t ? 700 : 400,
                      color: sectorType === t ? TEXT : TEXT_SEC,
                      background: sectorType === t ? 'var(--border)' : 'transparent',
                      transition: 'all .15s',
                    }}>
                      {t === 'industry' ? '行业板块' : '概念板块'}
                    </div>
                  ))}
                </div>
                {sectorType === 'industry' && (
                  <div style={{ display: 'flex', gap: 4 }}>
                    {([1, 2] as const).map(lv => (
                      <div key={lv} onClick={() => { setIndustryLevel(lv); setDisplayMode('list'); if (lv === 2) setSortBy('change'); }} style={{
                        padding: '2px 8px', borderRadius: 4, fontSize: 11, cursor: 'pointer',
                        fontWeight: industryLevel === lv ? 600 : 400,
                        color: industryLevel === lv ? ACCENT : TEXT_SEC,
                        background: industryLevel === lv ? 'rgba(59,130,246,0.1)' : 'transparent',
                        transition: 'all .15s',
                      }}>
                        {lv === 1 ? '一级' : '二级'}
                      </div>
                    ))}
                  </div>
                )}
                {/* 列表 / 热力图 切换（热力图作为独立可切换区块） */}
                <div style={{ display: 'flex', gap: 4, background: 'var(--bg-surface)', borderRadius: 8, padding: 2 }}>
                  {([['list', '列表'], ['heatmap', '热力图']] as const).map(([k, label]) => (
                    <div key={k} onClick={() => setDisplayMode(k)} style={{
                      padding: '3px 10px', borderRadius: 6, fontSize: 12, cursor: 'pointer',
                      fontWeight: displayMode === k ? 700 : 400,
                      color: displayMode === k ? TEXT : TEXT_SEC,
                      background: displayMode === k ? 'var(--border)' : 'transparent',
                      transition: 'all .15s',
                    }}>{label}</div>
                  ))}
                </div>
              </div>
            </div>

            {/* Display Mode Content */}
            {displayMode === 'list' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                {sectorType === 'industry' && industryLevel === 2 ? (
                  /* 二级板块按一级行业(parent)分组渲染 */
                  Array.from(new Set(sortedL2.map(l => l.parent || '二级行业'))).map(parent => (
                    <div key={parent}>
                      <div style={{ fontSize: 13, fontWeight: 700, color: TEXT, margin: '4px 0 8px', display: 'flex', alignItems: 'center', gap: 6 }}>
                        <span style={{ color: ACCENT }}>▸</span>{parent}
                      </div>
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                        {sortedL2.filter(l => (l.parent || '二级行业') === parent).map(s => (
                          <div key={s.name} onClick={() => navigate(`/screener?industry=${encodeURIComponent(s.name)}`)}
                            style={{
                              background: CARD_BG, borderRadius: 10, border: `1px solid ${BORDER}`, padding: '10px 16px',
                              cursor: 'pointer', transition: 'border-color .15s', display: 'flex', alignItems: 'center', gap: 16,
                            }}
                            onMouseEnter={e => e.currentTarget.style.borderColor = ACCENT}
                            onMouseLeave={e => e.currentTarget.style.borderColor = BORDER}
                          >
                            <div style={{ flex: 1 }}>
                              <div style={{ color: TEXT, fontWeight: 600, fontSize: 14 }}>{s.name}</div>
                              <div style={{ color: TEXT_SEC, fontSize: 11, marginTop: 2 }}>{s.stock_count}只 · 涨幅 {s.avg_change}% · 换手 {s.avg_turnover}%</div>
                            </div>
                            <div style={{ color: Number(s.avg_change) >= 0 ? COLOR_UP : COLOR_DOWN, fontWeight: 700, fontSize: 16 }}>
                              {s.avg_change}%
                            </div>
                          </div>
                        ))}
                      </div>
                    </div>
                  ))
                ) : (
                  sortedScores.slice(0, 15).map(s => renderScoreItem(s))
                )}
              </div>
            )}

            {displayMode === 'heatmap' && (
              heatmapRows.length === 0
                ? <Empty description={isL2 ? "二级行业暂不支持多因子热力图，请切换一级或列表视图" : "当前板块暂无多因子数据"} style={{ marginTop: 24 }} />
                : (isMobileHeatmap ? renderMobileHeatmap(listIndustries) : renderHeatmap(listIndustries))
            )}

            {/* Bottom actions */}
            <div style={{ marginTop: 20, paddingTop: 16, borderTop: '1px solid var(--border-subtle)', display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
              <Button type="primary" size="small" icon={<FilterOutlined />} onClick={() => navigate('/screener')} style={{ background: ACCENT, borderColor: ACCENT, borderRadius: 6 }}>立即筛选</Button>
              <Button size="small" icon={<ApartmentOutlined />} onClick={() => navigate('/industry-map')} style={{ borderRadius: 6 }}>产业地图</Button>
              <span style={{ fontSize: 11, color: TEXT_SEC, marginLeft: 'auto' }}>数据实时更新 · 点击板块查看详情</span>
            </div>
          </>
        ) : (
          /* Sector Detail View */
          <div onFocus={onSectorFocus}>
            <div className={styles.toolbar}>
              <button type="button" className={styles.control} ref={backButton}
                aria-describedby={sectorNotice ? 'sector-notice' : undefined}
                onClick={() => {
                  pendingFocus.current = true;
                  setSector(null);
                }}>返回板块列表</button>
              <strong>{sector.industry}</strong>
            </div>
            {sectorNotice && <p id="sector-notice" role="status">{sectorNotice}</p>}
            {selectedSector && (
              <div style={{ marginBottom: 20, background: CARD_BG, borderRadius: 12, border: `1px solid ${BORDER}`, padding: '16px 20px' }}>
                <div className="sector-detail-stats" style={{ display: 'flex', gap: 24, flexWrap: 'wrap' }}>
                  <div style={{ textAlign: 'center', minWidth: 80 }}>
                    <div style={{ fontSize: 28, fontWeight: 800, color: scoreColor(selectedSector.score), fontFamily: 'monospace' }}>{selectedSector.score}</div>
                    <div style={{ fontSize: 11, color: TEXT_SEC }}>景气度评分</div>
                  </div>
                  <div style={{ flex: 1 }}>
                    <div style={{ display: 'flex', gap: 16, flexWrap: 'wrap', marginBottom: 8 }}>
                      <span style={{ fontSize: 12, color: TEXT_SEC }}>涨跌幅: <span style={{ color: selectedSector.avg_change_percent >= 0 ? COLOR_UP : COLOR_DOWN, fontWeight: 600 }}>{selectedSector.avg_change_percent >= 0 ? '+' : ''}{selectedSector.avg_change_percent.toFixed(2)}%</span></span>
                      <span style={{ fontSize: 12, color: TEXT_SEC }}>成交额: {formatBig(selectedSector.total_turnover)}</span>
                      <span style={{ fontSize: 12, color: TEXT_SEC }}>{selectedSector.stock_count}只{selectedSector.limit_up_count != null ? ` · ${selectedSector.limit_up_count}涨停` : ''}{selectedSector.leaderStock ? ` · 领涨: ${selectedSector.leaderStock}` : ''}</span>
                    </div>
                    {/* 与列表项、后端 buildSectorScores 统一命名。此处曾称「技术面/资金面」，
                        但 changeScore 不含任何 MA/MACD/RSI，volumeScore 不含任何资金净流入，
                        属名不副实（真正的资金流在 FundFlowPage）。 */}
                    <div style={{ display: 'flex', gap: 8, fontSize: 11, color: TEXT_SEC, flexWrap: 'wrap', alignItems: 'center' }}>
                      <Tooltip title="价格强度（权重25%）：50 + 平均涨跌幅×6，带方向">
                        <span>价格强度 {selectedSector.changeScore}分</span>
                      </Tooltip>
                      <Progress percent={selectedSector.changeScore} showInfo={false} size="small" strokeColor={COLOR_UP} style={{ width: 60 }} />
                      <Tooltip title="量能活跃度（权重15%）：平均成交量(手)对数，非资金流向">
                        <span>量能活跃 {selectedSector.volumeScore}分</span>
                      </Tooltip>
                      <Progress percent={selectedSector.volumeScore} showInfo={false} size="small" strokeColor={ACCENT} style={{ width: 60 }} />
                      <Tooltip title="上涨广度（权重25%）：上涨个股数 ÷ 总个股数 ×100">
                        <span>上涨广度 {selectedSector.breadthScore}分</span>
                      </Tooltip>
                      <Progress percent={selectedSector.breadthScore} showInfo={false} size="small" strokeColor={WARN} style={{ width: 60 }} />
                    </div>
                  </div>
                  <div className="sector-detail-actions">
                    <Button type="primary" icon={<FilterOutlined />}
                      onClick={() => navigate(`/screener?industry=${encodeURIComponent(selectedSector.industry)}`)}
                      style={{ background: ACCENT, borderColor: ACCENT }}>筛选该板块</Button>
                  </div>
                </div>
              </div>
            )}

            <Title level={5} style={{ color: TEXT, marginBottom: 12 }}>
              板块内个股 <Badge count={sectorStocks.length} style={{ backgroundColor: ACCENT }} />
              {/* 诚实红线：演示数据必须显式标注 */}
              {sectorStocksDemo && <Tag color="gold" style={{ marginLeft: 8, fontSize: 11 }}>{DEMO_LABEL}</Tag>}
            </Title>
            <div style={{ background: CARD_BG, borderRadius: 10, border: `1px solid ${BORDER}`, overflow: 'hidden' }}>
              <Table dataSource={sectorStocks} rowKey="symbol" size="middle" pagination={false} scroll={{ x: "max-content" }}
                className="dark-table"
                locale={{ emptyText: membersLoading ? '正在加载板块内个股…' : <Empty description="暂无数据" /> }}
                columns={[
                  { title: '#', width: 45, render: (_: any, __: any, i: number) => (
                    <span style={{ color: i < 3 ? WARN : TEXT_SEC, fontWeight: 700 }}>{i + 1}</span>
                  )},
                  { title: '代码', dataIndex: 'symbol', width: 95, render: (v: string, r: StockData) => (
                    <Link aria-label={`查看 ${r.name} ${v}`} to={`/stocks/${v}`} state={stockState} className={styles.code}
                      ref={v === restore?.symbol ? originalLink : undefined}
                      onClick={e => {
                        e.stopPropagation();
                        if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey) rememberMember(v, e.currentTarget);
                      }}>{v.replace(/\.(SH|SZ)$/, '')}</Link>
                  )},
                  { title: '名称', dataIndex: 'name', ellipsis: true, render: (v: string) => <span style={{ color: TEXT }}>{v}</span> },
                  { title: '最新价', dataIndex: 'price', align: 'right' as const, width: 85, render: (v: number | null) => <span style={{ fontFamily: 'monospace', fontWeight: 600, color: v != null ? TEXT : TEXT_SEC }}>{v != null ? v.toFixed(2) : '—'}</span> },
                  { title: '涨跌幅', dataIndex: 'changePercent', align: 'right' as const, width: 85, render: (v: number | null) => (
                    v == null ? <span style={{ color: TEXT_SEC }}>—</span> :
                    <span style={{ color: v >= 0 ? COLOR_UP : COLOR_DOWN, fontWeight: 700, fontFamily: 'monospace' }}>{v >= 0 ? '+' : ''}{v.toFixed(2)}%</span>
                  )},
                  { title: '换手率', dataIndex: 'turnoverRate', align: 'right' as const, width: 75, render: (v?: number) => <span style={{ color: TEXT_SEC, fontSize: 12 }}>{v?.toFixed(2) ?? '-'}%</span> },
                  { title: 'PE', dataIndex: 'peRatio', align: 'right' as const, width: 65, render: (v?: number) => <span style={{ color: TEXT_SEC, fontSize: 12 }}>{v?.toFixed(1) ?? '-'}</span> },
                  { title: '', width: 40, render: (_: any, r: StockData) => (
                    <button type="button" aria-label={`${r.name} 加入自选`} className={styles.star}
                      onClick={e => {
                        e.stopPropagation();
                        try {
                          const KEY = watchlistKey();
                          const saved = safeGetItem(KEY);
                          const groups = saved ? JSON.parse(saved) : [{ id: 'default', name: '默认分组', stocks: [], isDefault: true }];
                          const def = groups.find((g: any) => g.id === 'default') || groups[0];
                          if (def.stocks.find((s: any) => s.symbol === r.symbol)) {
                            message.warning(`${r.name} 已在自选列表中`);
                            return;
                          }
                          def.stocks.push({ symbol: r.symbol, name: r.name, market: r.market || '', sortIndex: def.stocks.length, groupId: def.id });
                          saveGroups(KEY, groups, saved);
                          message.success(`已将 ${r.name} 添加到自选股`);
                        } catch { message.error('添加失败'); }
                      }}><StarOutlined /></button>
                  )},
                ]}
                onRow={r => ({
                  onClick: e => {
                    rememberMember(r.symbol, e.currentTarget.querySelector('a') ?? e.currentTarget);
                    navigate(`/stocks/${r.symbol}`, { state: stockState });
                  },
                  style: { cursor: 'pointer' },
                })} />
            </div>
          </div>
        )}

        <style>{`
          .research-entry {
            margin-bottom: 20px;
            padding: 18px 20px;
            border-radius: 12px;
            background: var(--bg-secondary);
            border: 1px solid var(--border-subtle);
          }
          .research-entry-head {
            display: flex;
            align-items: flex-start;
            justify-content: space-between;
            gap: 16px;
            margin-bottom: 14px;
            flex-wrap: wrap;
          }
          .research-entry-title {
            margin-bottom: 4px;
            color: var(--text-primary);
            font-size: 16px;
            font-weight: 700;
          }
          .research-entry-sub {
            color: var(--text-secondary);
            font-size: 12px;
            line-height: 1.6;
          }
          .research-entry-loop {
            color: var(--text-tertiary);
            font-size: 11px;
            line-height: 1.6;
            white-space: nowrap;
          }
          .research-entry-grid {
            display: grid;
            grid-template-columns: repeat(4, minmax(0, 1fr));
            gap: 10px;
          }
          .research-entry-card {
            display: flex;
            align-items: flex-start;
            gap: 10px;
            min-width: 0;
            padding: 12px 14px;
            border-radius: 10px;
            border: 1px solid var(--border-subtle);
            background: var(--bg-primary);
            color: inherit;
            text-align: left;
            text-decoration: none;
            box-sizing: border-box;
            cursor: pointer;
            transition: border-color 0.15s ease, background 0.15s ease, transform 0.15s ease;
          }
          .research-entry-card:hover {
            border-color: var(--accent-solid);
            background: var(--accent-light);
            transform: translateY(-1px);
          }
          .research-entry-card:focus-visible {
            outline: 2px solid var(--accent-solid);
            outline-offset: 2px;
          }
          .research-entry-icon {
            flex-shrink: 0;
            margin-top: 2px;
            color: var(--accent-solid);
            font-size: 18px;
          }
          .research-entry-body {
            display: flex;
            flex: 1;
            min-width: 0;
            flex-direction: column;
            gap: 3px;
          }
          .research-entry-card-title {
            color: var(--text-primary);
            font-size: 13px;
            font-weight: 600;
          }
          .research-entry-card-desc {
            color: var(--text-secondary);
            font-size: 11px;
            line-height: 1.55;
          }
          .research-entry-arrow {
            flex-shrink: 0;
            margin-top: 3px;
            color: var(--text-tertiary);
            font-size: 11px;
          }
          .home-thesis-status {
            display: flex;
            align-items: center;
            justify-content: space-between;
            flex-wrap: wrap;
            gap: 8px 16px;
            margin-top: 12px;
            padding-top: 10px;
            border-top: 1px dashed var(--border-subtle);
            font-size: 12px;
            line-height: 1.6;
          }
          .home-thesis-status-text {
            color: var(--text-secondary);
            min-width: 0;
            overflow-wrap: anywhere;
          }
          .home-thesis-status-link {
            color: var(--accent-solid);
            font-weight: 600;
            white-space: nowrap;
            text-decoration: none;
          }
          .home-thesis-status-link:hover {
            text-decoration: underline;
          }
          @media (max-width: 1100px) {
            .research-entry-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
          }
          @media (max-width: 640px) {
            .research-entry { padding: 14px; }
            .research-entry-loop { white-space: normal; }
            .research-entry-grid { grid-template-columns: minmax(0, 1fr); }
          }
        `}</style>
      </div>
    </div>
  );
};

export default DiscoverPage;
