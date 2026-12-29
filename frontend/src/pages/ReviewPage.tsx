import { accountId } from '../utils/authToken';
import { withLocalWrite } from '../utils/accountStore';
import type { WatchlistPanelProps } from '../hooks/useWatchlistData';
import { watchlistKey } from '../hooks/useWatchlistGroups';
import React, { useState, useEffect, useCallback, useMemo, useSyncExternalStore } from 'react';
import { useSyncPageDataSource } from '../utils/pageDataSource';
import { asRow, text, loadWatchlistBatch, type WatchlistBatch } from '../utils/watchlistBatches';
import { toStockSymbol } from '../utils/symbolCode';
import { safeGetItem } from '../utils/safeStorage';
import {
  Table,
  Card,
  Tag,
  Button,
  Statistic,
  Row,
  Col,
  Typography,
  Space,
  Empty,
  Skeleton,
  Modal,
  Input,
  Radio,
  message,
} from 'antd';
import {
  ArrowDownOutlined,
  TrophyOutlined,
  RiseOutlined,
  FallOutlined,
  RobotOutlined,
  LineChartOutlined,
  CalendarOutlined,
  ThunderboltOutlined,
  ReloadOutlined,
  HistoryOutlined,
} from '@ant-design/icons';
import { useNavigate } from 'react-router-dom';
import { renderMarkdown } from '../utils/markdown';
import { apiFetch } from '../utils/api';
import { readAiResponse } from '../utils/aiResponse';
import LookbackCard from '../components/review/LookbackCard';
import {
  loadSnapshots,
  createSnapshot,
  removeSnapshot,
  computeOutcome,
  fetchBenchmarkLevel,
  fetchCurrentPrices,
  pickCurrentPrice,
  LOOKBACK_MIN_AGE_DAYS,
  // 合并 type-only 导入（no-duplicate-imports）：TS5.9 内联 type 修饰符与独立
  // `import type` 语义等价（编译期擦除），且避免与上一条 import 构成同模块重复。
  type ReviewSnapshot,
  type SnapshotOutcome,
  type SnapshotBenchmark,
  type ExpectedDirection,
} from '../services/reviewSnapshot';

const { Title, Text, Paragraph } = Typography;

/* ------------------------------------------------------------------ */
/*  Theme tokens — 使用共享 CSS 变量                                    */
/* ------------------------------------------------------------------ */
import { THEME as SharedTheme } from '../styles/theme-constants';
const THEME = {
  bg: SharedTheme.bg,
  cardBg: SharedTheme.cardBg,
  cardBorder: SharedTheme.border,
  text: SharedTheme.text,
  textSecondary: SharedTheme.textSec,
  up: SharedTheme.up,
  down: SharedTheme.down,
  accent: SharedTheme.accent,
  accentHover: SharedTheme.accent,
};

/* ------------------------------------------------------------------ */
/*  TypeScript interfaces                                              */
/* ------------------------------------------------------------------ */
interface StockRecord {
  key: string;
  symbol: string;
  name: string;
  price: number | null;
  changeAmt: number | null;
  volume: number | null;
  industry: string;
  // 当日涨跌幅仅用于复盘摘要请求体，绝不参与区间统计或替代区间涨跌幅渲染。
  dailyChangePercent: number | null;
  // 区间涨跌幅（来自 /api/tech/batch 的 changeRange，按所选 dateRange 的交易日数计算）。
  // null = 缺口门控拒绝、历史样本不足或接口不可用，不能回退到当日涨跌幅。
  rangeChangePct: number | null;
  rangeUnavailableReason: string | null;
  partialQuote: boolean;
  partialRange: boolean;
}

interface WatchlistGroup {
  name: string;
  stocks: { symbol: string; name?: string }[];
}

interface StatsResult {
  totalStocks: number;
  availableStocks: number;
  unavailableStocks: number;
  avgChangePct: number | null;
  bestPerformer: { symbol: string; name: string; changePct: number } | null;
  worstPerformer: { symbol: string; name: string; changePct: number } | null;
  upCount: number;
  downCount: number;
  flatCount: number;
}

/* ------------------------------------------------------------------ */
/*  Helper: read watchlist from localStorage                           */
/* ------------------------------------------------------------------ */
function subscribeWatchlist(update: () => void) {
  window.addEventListener('storage', update);
  window.addEventListener('clair-watchlist-changed', update);
  return () => {
    window.removeEventListener('storage', update);
    window.removeEventListener('clair-watchlist-changed', update);
  };
}

function readWatchlistSymbols(raw: string | null): WatchlistGroup['stocks'] {
  if (!raw) return [];
  try {
    const data = JSON.parse(raw);
    const groups: WatchlistGroup[] = Array.isArray(data) ? data : data.groups;
    return groups.flatMap(group => Array.isArray(group.stocks) ? group.stocks : [])
      .filter(stock => typeof stock?.symbol === 'string' && stock.symbol.trim() !== '');
  } catch {
    return [];
  }
}

function quoteNumber(v: unknown) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  // 与服务端的行情十进制规则一致，避免 Number("0x10") 等转换生成虚假涨跌。
  if (typeof v !== 'string' || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(v.trim())) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

// 以自选清单为准。行情与区间各自匹配市场和代码，保留任一侧的有效数据。
function reviewRows(list: WatchlistGroup['stocks'], quotes?: WatchlistBatch, tech?: WatchlistBatch) {
  return list.map(({ symbol, name }, i): StockRecord => {
    const code = toStockSymbol(symbol);
    const q = quotes?.rows.get(code) ?? {};
    const latest = asRow(q.latestQuote);
    const quoteRejected = latest.dataSource === 'unavailable';
    const range = tech?.rows.get(code);
    const change = range?.changeRange;
    return {
      key: String(i),
      symbol,
      name: text(q.name ?? q.stockName) ?? text(name) ?? symbol,
      price: quoteRejected ? null : quoteNumber(latest.close_price ?? latest.closePrice ?? q.price ?? q.currentPrice),
      changeAmt: quoteRejected ? null : quoteNumber(latest.change_amount ?? latest.changeAmount ?? latest.change ?? q.changeAmt ?? q.change),
      volume: quoteRejected ? null : quoteNumber(latest.volume ?? q.volume),
      industry: text(q.industry ?? q.sector) ?? '—',
      dailyChangePercent: quoteRejected ? null : quoteNumber(latest.change_percent ?? latest.changePercent ?? q.changePercent ?? q.change_pct),
      rangeChangePct: range?.dataSource !== 'unavailable' && typeof change === 'number' && Number.isFinite(change)
        ? change : null,
      rangeUnavailableReason: text(range?.unavailableReason) ?? tech?.reason ?? null,
      partialQuote: q.dataSource === 'partial' || latest.dataSource === 'partial',
      partialRange: range?.dataSource === 'partial',
    };
  });
}

/* ------------------------------------------------------------------ */
/*  Date-range helpers — 把按钮选项映射成交易日数 + 显示标签            */
/* ------------------------------------------------------------------ */
// 区间按钮 → tech/batch days 参数。custom 暂映射为 30 天。
const dateRangeToDays = (range: string): number => {
  switch (range) {
    case '7days':
      return 7;
    case '90days':
      return 90;
    case 'custom':
      return 30; // 自定义暂按 30 天处理
    case '30days':
    default:
      return 30;
  }
};

// 区间按钮 → 标题用的中文标签
const dateRangeLabel = (range: string): string => {
  switch (range) {
    case '7days':
      return '近7天';
    case '90days':
      return '近90天';
    case 'custom':
      return '近30天(自定义)';
    case '30days':
    default:
      return '近30天';
  }
};

// 只接受经过缺口门控的区间涨跌，不回退到实时 changePct。
const effChange = (s: StockRecord): number | null => s.rangeChangePct;

/* ------------------------------------------------------------------ */
/*  Derived stats                                                      */
/* ------------------------------------------------------------------ */
const computeStats = (stocks: StockRecord[]): StatsResult => {
  const validStocks = stocks.filter((s): s is StockRecord & { rangeChangePct: number } =>
    typeof s.rangeChangePct === 'number' && Number.isFinite(s.rangeChangePct),
  );
  if (validStocks.length === 0) {
    return {
      totalStocks: stocks.length,
      availableStocks: 0,
      unavailableStocks: stocks.length,
      avgChangePct: null,
      bestPerformer: null,
      worstPerformer: null,
      upCount: 0,
      downCount: 0,
      flatCount: 0,
    };
  }

  const totalChangePct = validStocks.reduce((acc, s) => acc + s.rangeChangePct, 0);
  const avgChangePct = totalChangePct / validStocks.length;
  const sorted = [...validStocks].sort((a, b) => b.rangeChangePct - a.rangeChangePct);
  const bestPerformer = {
    symbol: sorted[0].symbol,
    name: sorted[0].name,
    changePct: sorted[0].rangeChangePct,
  };
  const worstPerformer = {
    symbol: sorted[sorted.length - 1].symbol,
    name: sorted[sorted.length - 1].name,
    changePct: sorted[sorted.length - 1].rangeChangePct,
  };

  return {
    totalStocks: stocks.length,
    availableStocks: validStocks.length,
    unavailableStocks: stocks.length - validStocks.length,
    avgChangePct,
    bestPerformer,
    worstPerformer,
    upCount: validStocks.filter((s) => s.rangeChangePct > 0).length,
    downCount: validStocks.filter((s) => s.rangeChangePct < 0).length,
    flatCount: validStocks.filter((s) => s.rangeChangePct === 0).length,
  };
};

/* ------------------------------------------------------------------ */
/*  Sub-components                                                     */
/* ------------------------------------------------------------------ */

const SectionTitle: React.FC<{ children: React.ReactNode; icon?: React.ReactNode }> = ({
  children,
  icon,
}) => (
  <div style={{ marginBottom: 16 }}>
    <Space align="center" size={8}>
      {icon}
      <Text style={{ color: THEME.text, fontSize: 18, fontWeight: 600 }}>{children}</Text>
    </Space>
  </div>
);

/* ------------------------------------------------------------------ */
/*  Main Component                                                     */
/* ------------------------------------------------------------------ */

const ReviewPage: React.FC<WatchlistPanelProps> = ({ onStatus }) => {
  const owner = accountId();
  const navigate = useNavigate();
  const [dateRange, setDateRange] = useState<string>('30days');
  const [aiAnalysis, setAiAnalysis] = useState<string>('');
  const [aiAnalysisLoading, setAiAnalysisLoading] = useState(false);
  /**
   * AI 复盘的诚实提示（服务未接入 / 生成失败）。
   * 非 null 时展示该提示，且**不展示**任何后端运维配置指令。
   */
  const [aiAnalysisNotice, setAiAnalysisNotice] = useState<string | null>(null);

  const raw = useSyncExternalStore(subscribeWatchlist, () => safeGetItem(watchlistKey()));
  const [revision, setRevision] = useState(0);
  const query = useMemo(() => ({
    list: readWatchlistSymbols(raw), days: dateRangeToDays(dateRange), revision, owner,
  }), [raw, dateRange, revision, owner]);
  const [result, setResult] = useState<{
    query: typeof query;
    signal: AbortSignal;
    quotes: WatchlistBatch;
    tech: WatchlistBatch;
  } | null>(null);
  const active = result?.query === query ? result : null;
  const hasWatchlist = query.list.length > 0;
  const loading = hasWatchlist && !active;
  const stocks = useMemo(() => reviewRows(query.list, active?.quotes, active?.tech), [query, active]);

  // --- R0'-6 回头看：判断留档与兑现验证 ---------------------------------
  const [snapshots, setSnapshots] = useState<ReviewSnapshot[]>([]);
  const [snapshotPrices, setSnapshotPrices] = useState<Record<string, number>>({});
  const [snapshotBenchmark, setSnapshotBenchmark] = useState<SnapshotBenchmark | null>(null);
  const [lookbackLoading, setLookbackLoading] = useState(false);
  const [recordTarget, setRecordTarget] = useState<StockRecord | null>(null);
  const [thesisInput, setThesisInput] = useState('');
  const [expectedDir, setExpectedDir] = useState<ExpectedDirection | null>(null);
  const [savingSnapshot, setSavingSnapshot] = useState(false);

  const stats = computeStats(stocks);
  const priced = stocks.filter(s => s.price != null).length;
  const quoteGap = active && (priced < stocks.length || active.quotes.source !== 'real' || stocks.some(s => s.partialQuote));
  const technicalGap = active && (stats.unavailableStocks > 0 || active.tech.source !== 'real' || stocks.some(s => s.partialRange));
  // 本页主指标是所选区间的表现，只有当日行情不能证明区间可用。
  useSyncPageDataSource(!active ? null : !stats.availableStocks ? 'unavailable'
    : quoteGap || technicalGap ? 'partial' : 'real');
  // 仅在新一轮区间结果真正上屏时报告采用时间。摘要、预警等重渲染不推进时间。
  React.useLayoutEffect(() => {
    const updatedAt = active && stats.availableStocks ? new Date() : null;
    onStatus?.({ totalCount: stocks.length, loading, updatedAt });
  }, [onStatus, active, stats.availableStocks, stocks.length, loading]);
  const rangeLabel = dateRangeLabel(dateRange);

  // 逐条计算回看结果：个股当前价取自真实接口，基准点位取自真实接口；
  // 任一缺失 → computeOutcome 内部标注「不可用」，不在 UI 层做任何兜底假值。
  const lookbackRows = useMemo<{ snapshot: ReviewSnapshot; outcome: SnapshotOutcome }[]>(
    () =>
      snapshots.map((snapshot) => ({
        snapshot,
        outcome: computeOutcome(snapshot, {
          price: pickCurrentPrice(snapshotPrices, snapshot.symbol),
          benchmarkLevel: snapshotBenchmark ? snapshotBenchmark.levelAtSnapshot : null,
        }),
      })),
    [snapshots, snapshotPrices, snapshotBenchmark]
  );

  /* --- 回头看：加载快照 + 真实当前价/基准点位 ----------------------- */
  const loadLookback = useCallback(async () => {
    const list = loadSnapshots();
    setSnapshots(list);
    if (list.length === 0) {
      setSnapshotPrices({});
      setSnapshotBenchmark(null);
      return;
    }
    setLookbackLoading(true);
    try {
      const symbols = Array.from(new Set(list.map((s) => s.symbol)));
      const [prices, benchmark] = await Promise.all([
        fetchCurrentPrices(symbols),
        fetchBenchmarkLevel(),
      ]);
      setSnapshotPrices(prices);
      setSnapshotBenchmark(benchmark);
    } finally {
      setLookbackLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadLookback();
  }, [loadLookback]);

  useEffect(() => {
    setAiAnalysis('');
    setAiAnalysisNotice(null);
    setAiAnalysisLoading(false);
    if (!query.list.length) return;
    const ac = new AbortController();
    const symbols = query.list.map(s => s.symbol);
    Promise.all([
      loadWatchlistBatch(symbols, ac.signal),
      loadWatchlistBatch(symbols, ac.signal, { days: query.days }),
    ]).then(([quotes, tech]) => {
      if (!ac.signal.aborted && query.owner === accountId()) setResult({ query, quotes, tech, signal: ac.signal });
    });
    return () => ac.abort();
  }, [query]);

  /* --- AI Analysis ------------------------------------------------- */
  const handleAiAnalysis = async () => {
    if (!active || !stats.availableStocks) return;
    const { signal } = active;
    setAiAnalysisLoading(true);
    setAiAnalysisNotice(null);
    try {
      // 构建自选股复盘摘要数据（区分当日涨跌幅与区间涨跌幅，缺失保持 null）
      const symbols = stocks.map(s => s.symbol);
      const quotes = stocks.map(s => ({
        symbol: s.symbol,
        name: s.name,
        price: s.price,
        changePercent: s.dailyChangePercent,
        rangeChangePct: s.rangeChangePct,
        turnoverRate: null,
      }));
      const resp = await apiFetch('/api/ai/watchlist-summary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal,
        body: JSON.stringify({
          symbols,
          quotes,
          periodLabel: rangeLabel,
          rangeDays: query.days,
        }),
      });
      const data = await resp.json();
      if (signal.aborted) return;
      // 结构化判据：后端 success/dataSource/code 决定成败；
      // 失败时**不渲染**后端文案（那可能是运维配置指令，不是业务内容），
      // 改显示本地兜底的诚实中文提示。
      const verdict = readAiResponse(data, {
        field: 'summary',
        unavailableMessage: 'AI 复盘服务未接入，暂时无法生成复盘分析。',
        errorMessage: 'AI 复盘分析生成失败，暂时无法生成复盘分析。',
      });
      if (verdict.ok) {
        setAiAnalysis(verdict.text);
      } else {
        setAiAnalysis('');
        setAiAnalysisNotice(verdict.message);
      }
    } catch {
      if (signal.aborted) return;
      // 请求本身失败：给出真实原因，绝不静默
      setAiAnalysis('');
      setAiAnalysisNotice('AI 复盘请求失败，暂时无法生成复盘分析。');
    } finally {
      if (!signal.aborted) setAiAnalysisLoading(false);
    }
  };

  /* --- R0'-6 回头看：留档交互 ------------------------------------- */
  const handleOpenRecord = (record: StockRecord) => {
    setRecordTarget(record);
    setThesisInput('');
    setExpectedDir(null);
  };

  const handleCancelRecord = () => {
    setRecordTarget(null);
    setThesisInput('');
    setExpectedDir(null);
  };

  const handleSaveSnapshot = async () => {
    if (!recordTarget) return;
    const price = recordTarget.price;
    if (price == null || !Number.isFinite(price) || price <= 0) {
      // 诚实红线：没有真实价格就不留档，绝不用假价/当前价反推填充。
      message.warning('当前无有效行情价，无法留档（不会用假数填充）');
      return;
    }
    setSavingSnapshot(true);
    try {
      // 基准点位：优先用已缓存的实时点位，没有则现取一次；仍取不到则置 null（不编造）。
      let benchmark = snapshotBenchmark;
      if (!benchmark) benchmark = await fetchBenchmarkLevel();
      const target = recordTarget;
      await withLocalWrite(owner, () => createSnapshot({
        symbol: target.symbol,
        name: target.name,
        priceAtSnapshot: price,
        changePctAtSnapshot: recordTarget.rangeChangePct,
        thesis: thesisInput.trim(),
        benchmark,
        expectedDirection: expectedDir,
      }, owner));
      if (owner !== accountId()) return;
      handleCancelRecord();
      await loadLookback();
      message.success(
        '已记录该判断，满 ' + LOOKBACK_MIN_AGE_DAYS + ' 天后可回看是否兑现'
      );
    } catch {
      message.warning('存储不可用或账号已变化，原稿保留，请核对后再试');
    } finally {
      setSavingSnapshot(false);
    }
  };

  const handleRemoveSnapshot = async (id: string) => {
    try { setSnapshots(await withLocalWrite(owner, () => removeSnapshot(id, owner))); }
    catch { message.warning('未能删除，请刷新核对'); }
  };

  /* --- Table columns ---------------------------------------------- */
  const columns = [
    {
      title: '代码',
      dataIndex: 'symbol',
      key: 'symbol',
      width: 120,
      render: (v: string) => (
        <Text style={{ color: THEME.accent, fontSize: 13, fontFamily: 'monospace' }}>{v}</Text>
      ),
    },
    {
      title: '名称',
      dataIndex: 'name',
      key: 'name',
      width: 100,
      render: (v: string) => (
        <Text style={{ color: THEME.text, fontSize: 13 }}>{v}</Text>
      ),
    },
    {
      title: '最新价',
      dataIndex: 'price',
      key: 'price',
      width: 100,
      render: (v: number | null) => (
        <Text style={{ color: THEME.text, fontSize: 13, fontWeight: 600 }}>
          {v == null ? '—' : `¥${v.toFixed(2)}`}
        </Text>
      ),
    },
    {
      title: `${rangeLabel}涨跌幅`,
      dataIndex: 'rangeChangePct',
      key: 'changePct',
      width: 110,
      render: (_v: number, record: StockRecord) => {
        const v = effChange(record);
        if (v === null) {
          return (
            <Text
              title={record.rangeUnavailableReason || '区间涨跌不可用，未跨越行情缺口计算'}
              style={{ color: THEME.textSecondary, fontSize: 13 }}
            >
              不可用
            </Text>
          );
        }
        const color = v > 0 ? THEME.up : v < 0 ? THEME.down : THEME.text;
        return (
          <Text style={{ color, fontSize: 13, fontWeight: 600 }}>
            {v > 0 ? '+' : ''}{v.toFixed(2)}%
          </Text>
        );
      },
    },
    {
      title: '涨跌额',
      dataIndex: 'changeAmt',
      key: 'changeAmt',
      width: 100,
      render: (v: number | null) => {
        if (v == null) return '—';
        const color = v > 0 ? THEME.up : v < 0 ? THEME.down : THEME.textSecondary;
        return (
          <Text style={{ color, fontSize: 13 }}>
            {v > 0 ? '+' : ''}{v.toFixed(2)}
          </Text>
        );
      },
    },
    {
      title: '成交量',
      dataIndex: 'volume',
      key: 'volume',
      width: 120,
      render: (v: number | null) => (
        <Text style={{ color: THEME.textSecondary, fontSize: 13 }}>
          {v == null ? '—' : v >= 10000 ? `${(v / 10000).toFixed(1)}万` : v.toLocaleString()}
        </Text>
      ),
    },
    {
      title: '行业',
      dataIndex: 'industry',
      key: 'industry',
      width: 120,
      render: (v: string) => v === '—' ? v : (
        <Space size={4}>
          <Tag
            style={{
              background: 'rgba(59,130,246,0.15)',
              color: THEME.accent,
              border: '1px solid rgba(59,130,246,0.3)',
              borderRadius: 4,
              fontSize: 12,
              cursor: 'pointer',
            }}
            onClick={(e) => {
              e.stopPropagation();
              navigate(`/industry-map?industry=${encodeURIComponent(v)}`);
            }}
          >
            {v}
          </Tag>
          <Button
            type="link"
            size="small"
            style={{ fontSize: 10, padding: 0 }}
            onClick={(e) => {
              e.stopPropagation();
              navigate(`/industry-map?industry=${encodeURIComponent(v)}`);
            }}
          >
            产业链
          </Button>
        </Space>
      ),
    },
    {
      title: '操作',
      key: 'action',
      width: 100,
      render: (_v: unknown, record: StockRecord) => (
        <Button
          type="link"
          size="small"
          icon={<HistoryOutlined />}
          disabled={record.price == null || record.price <= 0}
          onClick={(e) => {
            e.stopPropagation();
            handleOpenRecord(record);
          }}
          style={{ fontSize: 12, padding: 0 }}
        >
          记录判断
        </Button>
      ),
    },
  ];

  const handleRowClick = (record: StockRecord) => {
    navigate(`/stocks/${record.symbol}`);
  };

  const cardStyle: React.CSSProperties = {
    background: THEME.cardBg,
    border: `1px solid ${THEME.cardBorder}`,
    borderRadius: 12,
  };

  /* --- Empty state ------------------------------------------------- */
  if (!hasWatchlist) {
    return (
      <div
        style={{
          minHeight: '100vh',
          background: THEME.bg,
          padding: '24px 32px',
          color: THEME.text,
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
        }}
      >
        <Empty
          description={
            <span style={{ color: THEME.textSecondary, fontSize: 16 }}>
              暂无自选股 — 请先在自选页添加股票
            </span>
          }
          style={{ margin: '48px 0' }}
        >
          <Button
            type="primary"
            onClick={() => navigate('/watchlist')}
            style={{
              background: THEME.accent,
              borderColor: THEME.accent,
              borderRadius: 8,
              height: 42,
              fontWeight: 600,
            }}
          >
            前往自选股
          </Button>
        </Empty>
      </div>
    );
  }

  return (
    <div
      className="review-page"
      style={{
        minHeight: '100vh',
        background: THEME.bg,
        padding: '24px 32px',
        color: THEME.text,
      }}
    >
      {/* ============================================================ */}
      {/*  Header                                                       */}
      {/* ============================================================ */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          marginBottom: 28,
          flexWrap: 'wrap',
          gap: 16,
        }}
      >
        <div>
          <Title level={2} style={{ color: THEME.text, margin: 0 }}>
            📋 复盘中心
          </Title>
          <Text style={{ color: THEME.textSecondary, fontSize: 14, marginTop: 4, display: 'block' }}>
            自选股 {rangeLabel} 区间表现复盘与分析
          </Text>
        </div>
        <Space size={8} wrap>
          {(['7days', '30days', '90days', 'custom'] as const).map((range) => {
            const labels = { '7days': '近7天', '30days': '近30天', '90days': '近90天', custom: '自定义' };
            const isActive = dateRange === range;
            return (
              <Button
                key={range}
                size="small"
                icon={range === 'custom' ? <CalendarOutlined /> : undefined}
                onClick={() => setDateRange(range)}
                style={{
                  background: isActive ? THEME.accent : 'transparent',
                  color: isActive ? '#fff' : THEME.textSecondary,
                  border: isActive ? 'none' : `1px solid ${THEME.cardBorder}`,
                  borderRadius: 6,
                  fontSize: 13,
                }}
              >
                {labels[range]}
              </Button>
            );
          })}
          <Button
            size="small"
            icon={<ReloadOutlined />}
            onClick={() => setRevision(n => n + 1)}
            loading={loading}
            style={{
              background: 'transparent',
              color: THEME.textSecondary,
              border: `1px solid ${THEME.cardBorder}`,
              borderRadius: 6,
              fontSize: 13,
            }}
          >
            刷新
          </Button>
        </Space>
      </div>

      {quoteGap && (
        <div role="status" data-testid="review-quote-gap" style={{ marginBottom: 16, color: THEME.textSecondary }}>
          {priced < stocks.length
            ? `最新价仅覆盖 ${priced}/${stocks.length} 只，缺价股票以 — 显示，暂时无法记录判断。`
            : '行情来源仅部分可用。'}
          {active.quotes.reason}
        </div>
      )}

      {technicalGap && (
        <div
          data-testid="review-technical-gap"
          style={{
            marginBottom: 20,
            padding: '12px 16px',
            borderRadius: 8,
            border: '1px solid rgba(245,158,11,0.35)',
            background: 'rgba(245,158,11,0.08)',
            color: THEME.textSecondary,
            fontSize: 13,
            lineHeight: 1.7,
          }}
        >
          {stats.availableStocks ? `区间涨跌仅部分可用，有效样本 ${stats.availableStocks}/${stats.totalStocks}。` : '区间涨跌暂不可用。'}
          {active.tech.reason} 页面不会用当日涨跌幅替代区间结果。
        </div>
      )}

      {/* ============================================================ */}
      {/*  Summary Stats Row                                            */}
      {/* ============================================================ */}
      <Row gutter={[16, 16]} style={{ marginBottom: 24 }}>
        {/* Total Stocks */}
        <Col xs={24} sm={12} lg={6}>
          <Card style={cardStyle} bodyStyle={{ padding: 20 }}>
            <Statistic
              title={<span style={{ color: THEME.textSecondary, fontSize: 13 }}>自选股票数</span>}
              value={stats.totalStocks}
              prefix={<ThunderboltOutlined style={{ color: THEME.accent }} />}
              valueStyle={{ color: THEME.text, fontSize: 28, fontWeight: 700 }}
            />
          </Card>
        </Col>
        {/* Average Change */}
        <Col xs={24} sm={12} lg={6}>
          <Card style={cardStyle} bodyStyle={{ padding: 20 }}>
            <Statistic
              title={<span style={{ color: THEME.textSecondary, fontSize: 13 }}>平均{rangeLabel}涨跌</span>}
              value={stats.avgChangePct ?? '—'}
              precision={stats.avgChangePct === null ? undefined : 2}
              suffix={stats.avgChangePct === null ? undefined : '%'}
              prefix={
                stats.avgChangePct === null ? undefined : stats.avgChangePct >= 0 ? (
                  <RiseOutlined style={{ color: THEME.up }} />
                ) : (
                  <FallOutlined style={{ color: THEME.down }} />
                )
              }
              valueStyle={{
                color: stats.avgChangePct === null ? THEME.textSecondary : stats.avgChangePct >= 0 ? THEME.up : THEME.down,
                fontSize: 28,
                fontWeight: 700,
              }}
            />
          </Card>
        </Col>
        {/* Best Performer */}
        <Col xs={24} sm={12} lg={6}>
          <Card style={cardStyle} bodyStyle={{ padding: 20 }}>
            <Statistic
              title={<span style={{ color: THEME.textSecondary, fontSize: 13 }}>最佳表现</span>}
              value={stats.bestPerformer?.changePct ?? '—'}
              precision={stats.bestPerformer ? 2 : undefined}
              suffix={stats.bestPerformer ? '%' : undefined}
              prefix={<TrophyOutlined style={{ color: stats.bestPerformer ? THEME.up : THEME.textSecondary }} />}
              valueStyle={{ color: stats.bestPerformer ? THEME.up : THEME.textSecondary, fontSize: 28, fontWeight: 700 }}
            />
            {stats.bestPerformer && (
              <Text style={{ color: THEME.textSecondary, fontSize: 12, marginTop: 4, display: 'block' }}>
                {stats.bestPerformer.name} ({stats.bestPerformer.symbol})
              </Text>
            )}
          </Card>
        </Col>
        {/* Worst Performer */}
        <Col xs={24} sm={12} lg={6}>
          <Card style={cardStyle} bodyStyle={{ padding: 20 }}>
            <Statistic
              title={<span style={{ color: THEME.textSecondary, fontSize: 13 }}>最差表现</span>}
              value={stats.worstPerformer?.changePct ?? '—'}
              precision={stats.worstPerformer ? 2 : undefined}
              suffix={stats.worstPerformer ? '%' : undefined}
              prefix={<ArrowDownOutlined style={{ color: stats.worstPerformer ? THEME.down : THEME.textSecondary }} />}
              valueStyle={{ color: stats.worstPerformer ? THEME.down : THEME.textSecondary, fontSize: 28, fontWeight: 700 }}
            />
            {stats.worstPerformer && (
              <Text style={{ color: THEME.textSecondary, fontSize: 12, marginTop: 4, display: 'block' }}>
                {stats.worstPerformer.name} ({stats.worstPerformer.symbol})
              </Text>
            )}
          </Card>
        </Col>
      </Row>

      {/* ============================================================ */}
      {/*  Stock Data Table                                             */}
      {/* ============================================================ */}
      <Card
        style={{ ...cardStyle, marginBottom: 24 }}
        bodyStyle={{ padding: 0 }}
        title={
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <LineChartOutlined style={{ color: THEME.accent }} />
            <Text style={{ color: THEME.text, fontSize: 16, fontWeight: 600 }}>
              自选股{rangeLabel}表现
            </Text>
            <Tag
              style={{
                marginLeft: 8,
                background: 'rgba(59,130,246,0.15)',
                color: THEME.accent,
                border: 'none',
                borderRadius: 4,
              }}
            >
              共 {stocks.length} 只
            </Tag>
          </div>
        }
      >
        {loading ? (
          <div style={{ padding: 16, maxWidth: 1400, margin: '0 auto' }}>
            <Skeleton active paragraph={{ rows: 1 }} style={{ marginBottom: 16 }} />
            <Skeleton active paragraph={{ rows: 6 }} />
          </div>
        ) : (
          <Table<StockRecord>
            columns={columns}
            dataSource={stocks}
            pagination={false}
            onRow={(record) => ({
              onClick: () => handleRowClick(record),
              style: { cursor: 'pointer' },
              onMouseEnter: (e) => {
                (e.currentTarget as HTMLElement).style.background = 'rgba(59,130,246,0.06)';
              },
              onMouseLeave: (e) => {
                (e.currentTarget as HTMLElement).style.background = 'transparent';
              },
            })}
            size="middle"
            scroll={{ x: 'max-content' }}
            style={{ background: 'transparent' }}
          />
        )}
      </Card>

      {/* ============================================================ */}
      {/*  回头看：把「当时的判断」留档并验证（R0'-6 闭环验证格）          */}
      {/* ============================================================ */}
      <Card
        style={{ ...cardStyle, marginBottom: 24 }}
        bodyStyle={{ padding: 20 }}
        title={
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <HistoryOutlined style={{ color: THEME.accent }} />
            <Text style={{ color: THEME.text, fontSize: 16, fontWeight: 600 }}>
              回头看 · 判断兑现追踪
            </Text>
            <Tag
              style={{
                marginLeft: 8,
                background: 'rgba(59,130,246,0.15)',
                color: THEME.accent,
                border: 'none',
                borderRadius: 4,
              }}
            >
              共 {lookbackRows.length} 条
            </Tag>
          </div>
        }
      >
        <Paragraph style={{ color: THEME.textSecondary, fontSize: 12, marginTop: 0, marginBottom: 16 }}>
          在上方自选股表格点击「记录判断」即可留档（仅存本机）。满 {LOOKBACK_MIN_AGE_DAYS} 天后系统按真实行情计算：
          个股区间涨跌幅 − 基准（上证指数）区间涨跌幅 = 超额收益，并给出中性兑现结论；数据取不到时如实标注「不可用」。
        </Paragraph>
        {lookbackLoading ? (
          <Skeleton active paragraph={{ rows: 3 }} />
        ) : lookbackRows.length === 0 ? (
          <Empty
            description={
              <span style={{ color: THEME.textSecondary }}>还没有记录任何判断</span>
            }
            style={{ margin: '24px 0' }}
          />
        ) : (
          lookbackRows.map((row) => (
            <LookbackCard
              key={row.snapshot.id}
              snapshot={row.snapshot}
              outcome={row.outcome}
              onRemove={handleRemoveSnapshot}
            />
          ))
        )}
      </Card>

      {/* ============================================================ */}
      {/*  Market Overview + AI Analysis  (two-col on desktop)          */}
      {/* ============================================================ */}
      <Row gutter={[16, 16]}>
        {/* Market Overview / Strategy Panel */}
        <Col xs={24} lg={14}>
          <Card style={{ ...cardStyle, height: '100%' }} bodyStyle={{ padding: 24 }}>
            <SectionTitle icon={<LineChartOutlined style={{ color: THEME.accent }} />}>
              自选股{rangeLabel}涨跌分布
            </SectionTitle>

            {/* Visual bar for up/down/flat distribution */}
            <div style={{ marginBottom: 24 }}>
              {stats.availableStocks === 0 ? (
                <Text style={{ color: THEME.textSecondary, fontSize: 13 }}>
                  区间涨跌不可用，存在行情缺口或未完成历史核验。
                </Text>
              ) : stocks
                .filter((s): s is StockRecord & { rangeChangePct: number } =>
                  typeof s.rangeChangePct === 'number' && Number.isFinite(s.rangeChangePct),
                )
                .slice()
                .sort((a, b) => b.rangeChangePct - a.rangeChangePct)
                .map((s) => {
                  const cv = s.rangeChangePct;
                  const maxAbs = Math.max(
                    ...stocks
                      .filter((st): st is StockRecord & { rangeChangePct: number } =>
                        typeof st.rangeChangePct === 'number' && Number.isFinite(st.rangeChangePct),
                      )
                      .map((st) => Math.abs(st.rangeChangePct)),
                    1,
                  );
                  const barWidth = (Math.abs(cv) / maxAbs) * 280;
                  const color =
                    cv > 0 ? THEME.up : cv < 0 ? THEME.down : THEME.textSecondary;
                  return (
                    <div
                      key={s.key}
                      style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 6 }}
                    >
                      <div
                        style={{
                          width: 90,
                          textAlign: 'right',
                          color: THEME.textSecondary,
                          fontSize: 12,
                          fontFamily: 'monospace',
                          flexShrink: 0,
                        }}
                      >
                        {s.name}
                      </div>
                      <div
                        style={{
                          height: 18,
                          width: barWidth || 2,
                          borderRadius: 4,
                          background: color,
                          transition: 'width 0.3s ease',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'flex-end',
                          paddingRight: 6,
                          minWidth: 2,
                        }}
                      >
                        {barWidth > 40 && (
                          <span style={{ color: '#fff', fontSize: 10, fontWeight: 600 }}>
                            {cv > 0 ? '+' : ''}{cv.toFixed(2)}%
                          </span>
                        )}
                      </div>
                      {barWidth <= 40 && (
                        <span style={{ color, fontSize: 10, fontWeight: 600 }}>
                          {cv > 0 ? '+' : ''}{cv.toFixed(2)}%
                        </span>
                      )}
                    </div>
                  );
                })}
            </div>

            {/* Legend */}
            <div style={{ display: 'flex', gap: 24, marginBottom: 20 }}>
              <Space size={6}>
                <div
                  style={{
                    width: 12,
                    height: 12,
                    borderRadius: 3,
                    background: THEME.up,
                  }}
                />
                <Text style={{ color: THEME.textSecondary, fontSize: 12 }}>上涨 ({stats.availableStocks ? stats.upCount : '—'})</Text>
              </Space>
              <Space size={6}>
                <div
                  style={{
                    width: 12,
                    height: 12,
                    borderRadius: 3,
                    background: THEME.down,
                  }}
                />
                <Text style={{ color: THEME.textSecondary, fontSize: 12 }}>下跌 ({stats.availableStocks ? stats.downCount : '—'})</Text>
              </Space>
              <Space size={6}>
                <div
                  style={{
                    width: 12,
                    height: 12,
                    borderRadius: 3,
                    background: THEME.textSecondary,
                  }}
                />
                <Text style={{ color: THEME.textSecondary, fontSize: 12 }}>平盘 ({stats.availableStocks ? stats.flatCount : '—'})</Text>
              </Space>
            </div>

            {/* Key Metrics */}
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(3, 1fr)',
                gap: 12,
              }}
            >
              {[
                {
                  label: '上涨占比',
                  value: stats.availableStocks > 0
                    ? `${((stats.upCount / stats.availableStocks) * 100).toFixed(1)}%`
                    : '不可用',
                  desc: stats.unavailableStocks > 0 ? `${rangeLabel}有效样本 ${stats.availableStocks}/${stats.totalStocks}` : `${rangeLabel}上涨比`,
                },
                {
                  label: '平均涨幅',
                  value: stats.avgChangePct === null
                    ? '不可用'
                    : `${stats.avgChangePct >= 0 ? '+' : ''}${stats.avgChangePct.toFixed(2)}%`,
                  desc: `${rangeLabel}均值`,
                },
                {
                  label: '涨跌家数',
                  value: stats.availableStocks > 0 ? `${stats.availableStocks ? stats.upCount : '—'}:${stats.availableStocks ? stats.downCount : '—'}` : '不可用',
                  desc: stats.unavailableStocks > 0 ? '存在缺口，未跨缺口统计' : '多空对比',
                },
              ].map((m) => (
                <div
                  key={m.label}
                  style={{
                    background: 'rgba(59,130,246,0.08)',
                    borderRadius: 8,
                    padding: '12px 14px',
                    textAlign: 'center',
                  }}
                >
                  <Text style={{ color: THEME.textSecondary, fontSize: 11, display: 'block' }}>
                    {m.label}
                  </Text>
                  <Text style={{ color: THEME.accent, fontSize: 20, fontWeight: 700, display: 'block' }}>
                    {m.value}
                  </Text>
                  <Text style={{ color: THEME.textSecondary, fontSize: 10, display: 'block' }}>
                    {m.desc}
                  </Text>
                </div>
              ))}
            </div>
          </Card>
        </Col>

        {/* AI Analysis + Quick Backtest */}
        <Col xs={24} lg={10}>
          {/* AI Behavior Analysis */}
          <Card
            style={{ ...cardStyle, marginBottom: 16 }}
            bodyStyle={{ padding: 24 }}
          >
            <SectionTitle icon={<RobotOutlined style={{ color: THEME.accent }} />}>
              AI 自选股分析
            </SectionTitle>
            <div
              style={{
                background: 'rgba(59,130,246,0.06)',
                borderRadius: 8,
                padding: 20,
                marginBottom: 16,
                border: '1px solid rgba(59,130,246,0.15)',
              }}
            >
              <Paragraph style={{ color: THEME.textSecondary, fontSize: 13, margin: 0, lineHeight: 1.8 }}>
                基于您的自选股实时行情数据，AI 将分析您的持仓结构和市场表现。包括：
              </Paragraph>
              <ul
                style={{
                  color: THEME.textSecondary,
                  fontSize: 13,
                  margin: '12px 0 0 16px',
                  lineHeight: 2,
                }}
              >
                <li>自选股整体涨跌分布</li>
                <li>行业集中度分析</li>
                <li>最佳/最差表现个股解读</li>
                <li>持仓风险暴露评估</li>
                <li>调仓建议</li>
              </ul>
            </div>
            <Button
              type="primary"
              icon={<RobotOutlined />}
              block
              style={{
                background: THEME.accent,
                borderColor: THEME.accent,
                borderRadius: 8,
                height: 42,
                fontWeight: 600,
              }}
              onClick={handleAiAnalysis}
              loading={aiAnalysisLoading}
              disabled={!active || !stats.availableStocks}
            >
              {aiAnalysisLoading ? '分析中...' : '开始分析'}
            </Button>
            {aiAnalysisNotice && (
              <div
                data-testid="ai-analysis-notice"
                style={{
                  marginTop: 16,
                  padding: 16,
                  background: 'rgba(15,23,42,0.5)',
                  borderRadius: 8,
                  border: `1px solid ${THEME.cardBorder}`,
                  color: '#d48806',
                  fontSize: 13,
                  lineHeight: 1.8,
                }}
              >
                {aiAnalysisNotice}
              </div>
            )}
            {aiAnalysis && (
              <div
                style={{
                  marginTop: 16,
                  padding: 16,
                  background: 'rgba(15,23,42,0.5)',
                  borderRadius: 8,
                  border: `1px solid ${THEME.cardBorder}`,
                  color: THEME.text,
                  fontSize: 13,
                  lineHeight: 1.8,
                }}
                dangerouslySetInnerHTML={{ __html: renderMarkdown(aiAnalysis) }}
              />
            )}
          </Card>

          {/* Quick Backtest Entry */}
          <Card
            style={cardStyle}
            bodyStyle={{ padding: 24 }}
          >
            <SectionTitle icon={<ThunderboltOutlined style={{ color: THEME.accent }} />}>
              快速回测
            </SectionTitle>
            <Paragraph style={{ color: THEME.textSecondary, fontSize: 13, marginBottom: 16 }}>
              选择个股，回测不同策略的历史表现，找到最适合的交易模式。
            </Paragraph>
            <Button
              type="primary"
              icon={<LineChartOutlined />}
              block
              size="large"
              style={{
                background: `linear-gradient(135deg, ${THEME.accent}, #6366f1)`,
                border: 'none',
                borderRadius: 8,
                height: 48,
                fontWeight: 600,
                fontSize: 15,
              }}
              onClick={() => navigate('/backtest')}
            >
              进入回测中心
            </Button>
            <div
              style={{
                marginTop: 12,
                display: 'flex',
                justifyContent: 'center',
                gap: 16,
              }}
            >
              {['策略回测', '参数优化', '组合回测'].map((label) => (
                <Text
                  key={label}
                  style={{
                    color: THEME.textSecondary,
                    fontSize: 12,
                    display: 'flex',
                    alignItems: 'center',
                    gap: 4,
                  }}
                >
                  <span style={{ color: THEME.accent, fontSize: 10 }}>●</span>
                  {label}
                </Text>
              ))}
            </div>
          </Card>
        </Col>
      </Row>

      {/* ============================================================ */}
      {/*  记录判断 Modal（R0'-6 留档入口）                              */}
      {/* ============================================================ */}
      <Modal
        open={recordTarget !== null}
        title="记录我的判断"
        okText="留档"
        cancelText="取消"
        onOk={handleSaveSnapshot}
        onCancel={handleCancelRecord}
        confirmLoading={savingSnapshot}
        destroyOnClose
      >
        {recordTarget && (
          <div>
            <Space size={8} style={{ marginBottom: 12 }} wrap>
              <Text style={{ color: THEME.text, fontWeight: 600 }}>{recordTarget.name}</Text>
              <Text style={{ color: THEME.textSecondary, fontSize: 12, fontFamily: 'monospace' }}>
                {recordTarget.symbol}
              </Text>
              <Text style={{ color: THEME.textSecondary, fontSize: 12 }}>
                当前价 {recordTarget.price == null ? '—' : `¥${recordTarget.price.toFixed(2)}`}
              </Text>
            </Space>
            <div style={{ marginBottom: 14 }}>
              <Text style={{ color: THEME.textSecondary, fontSize: 12, display: 'block', marginBottom: 4 }}>
                判断 / 理由（自由文本）
              </Text>
              <Input.TextArea
                value={thesisInput}
                onChange={(e) => setThesisInput(e.target.value)}
                rows={4}
                maxLength={500}
                showCount
                placeholder="例如：订单回暖叠加产能释放，判断未来一个月跑赢大盘"
              />
            </div>
            <div style={{ marginBottom: 14 }}>
              <Text style={{ color: THEME.textSecondary, fontSize: 12, display: 'block', marginBottom: 4 }}>
                方向性预期（可选，用于事后兑现判定）
              </Text>
              <Radio.Group
                value={expectedDir}
                onChange={(e) => setExpectedDir(e.target.value as ExpectedDirection | null)}
              >
                <Radio value="up">看涨</Radio>
                <Radio value="down">看跌</Radio>
                <Radio value="watch">观察</Radio>
                <Radio value={null}>不标注</Radio>
              </Radio.Group>
            </div>
            <Text style={{ color: THEME.textSecondary, fontSize: 12 }}>
              基准：{snapshotBenchmark
                ? `${snapshotBenchmark.name}（当前 ${snapshotBenchmark.levelAtSnapshot.toFixed(2)}）`
                : '暂不可用，本次将不留存基准（事后超额收益标注不可用）'}
            </Text>
          </div>
        )}
      </Modal>
    </div>
  );
};

export default ReviewPage;
