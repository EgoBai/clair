/**
 * 组合风控中心
 * 相关性矩阵 / 压力测试 / VaR 分解 三大板块
 * 接入已有风控引擎：correlationEngine / portfolioStressEngine / tailRiskEngine
 * 仅对当前账号可核对的持仓和连续行情计算风险。
 */

import { useMemo, useEffect, useState } from 'react';
import {
  Card, Table, Tag, Statistic, Typography, Alert, Empty, Spin, Button,
  type TableColumnsType,
} from 'antd';
import {
  BarChart, Bar, XAxis, YAxis, Cell, ResponsiveContainer, Tooltip as RTooltip,
} from 'recharts';
import {
  SafetyCertificateOutlined, AlertOutlined, FundOutlined, DotChartOutlined, ReloadOutlined,
} from '@ant-design/icons';
import { calculateCorrelationMatrix } from '../utils/correlationEngine';
import {
  portfolioDailyStats, stressTestPortfolio, type StressScenario, type PortfolioHolding, type PortfolioStressAnalysis,
} from '../utils/portfolioStressEngine';
import { analyzeTailRisk, maxDrawdownFromReturns } from '../utils/tailRiskEngine';
import { getColorByChange } from '../utils/formatters';
import { useSyncPageDataSource } from '../utils/pageDataSource';
import { recoveryDisclosure, recoveryLimit, recoveryMethod, shortSampleLimit, usePublishRecovery } from '../utils/riskRecovery';
import { accountId } from '../utils/authToken';
import { toStockSymbol } from '../utils/symbolCode';
import logger from '../utils/logger';
import './RiskCenterPage.css';

interface RiskHolding {
  symbol: string;
  name: string;
  quantity: number;
  costPrice: number;
  currentPrice: number;
  returns: number[];
}

const { Title, Text } = Typography;

const TRADING_DAYS = 252;
const ACCENT = '#3B82F6';

// 图表始终使用原值。贡献接近 0 或 100 时，提示保留小仓位的方向和抵消关系。
function contributionLabel(pct: number) {
  if (pct === 0) return '0';
  const rounded = Number(pct.toFixed(1));
  if (rounded !== 0 && Math.abs(rounded) !== 100) return String(rounded);
  const precise = Number(pct.toFixed(5));
  if (precise === 100 && pct > 100) return '>100';
  if (precise === -100 && pct < -100) return '<-100';
  return precise === 0 ? pct.toExponential(1) : String(precise);
}

// 入参已换算为百分数。只在通常精度会把非零值显示成零时增加小数位。
function percentNumber(pct: number, mode: 'metric' | 'change' = 'metric') {
  const magnitude = Math.abs(pct);
  if (magnitude === 0) return '0.00';
  if (magnitude < 0.0001) {
    if (mode === 'change') return pct < 0 ? '降幅不足 0.0001' : '增幅不足 0.0001';
    return pct < 0 ? '负值，绝对值不足 0.0001' : '<0.0001';
  }
  const normal = magnitude.toFixed(2);
  const sign = pct < 0 ? '-' : mode === 'change' ? '+' : '';
  if (Number(normal) === 0) return sign + magnitude.toFixed(4);
  return sign + normal;
}

// ==================== 后端真实持仓接口 ====================

interface RiskResponse {
  success: boolean;
  dataSource?: string;
  data?: {
    dataSource?: string;
    holdings?: RiskHolding[];
    notes?: string;
    priceDates?: string[];
    continuity?: { gaps?: unknown[] };
  };
}

interface RiskReport {
  dataSource: 'real' | 'partial' | 'unavailable';
  holdings: RiskHolding[];
  notes: string;
  hasGap?: boolean;
}

function readReport(response: RiskResponse): RiskReport {
  const data = response?.data;
  const holdings = data?.holdings;
  const sources = [response?.dataSource, data?.dataSource];
  if (!response?.success || !Array.isArray(holdings)) {
    return { dataSource: 'unavailable', holdings: [], notes: '组合风控接口未返回有效数据。' };
  }
  if (sources.includes('unavailable') || (!holdings.length && !sources.includes('partial'))) {
    return { dataSource: 'unavailable', holdings: [], notes: data?.notes || '当前没有可核对的持仓数据。' };
  }

  // 与后端一致，只在全体持仓同一连续段内至少有两期收益时汇总。
  const dates = data?.priceDates;
  const gaps = data?.continuity?.gaps;
  const count = dates ? dates.length - 1 : holdings[0]?.returns?.length;
  const invalidDates = dates != null && (!Array.isArray(dates) ||
    dates.some((day, i) => typeof day !== 'string' || !day || (i > 0 && day <= dates[i - 1])));
  const missingPrice = holdings.some(h => !Number.isFinite(h?.currentPrice) || h.currentPrice <= 0);
  const incomplete = holdings.some(h => typeof h?.symbol !== 'string' || !h.symbol.trim() ||
    !Number.isFinite(h.quantity) || h.quantity <= 0 ||
    !Array.isArray(h.returns) || h.returns.length < 2 || h.returns.length !== count ||
    !Array.from(h.returns).every(rate => Number.isFinite(rate) && rate >= -1));
  const partial = sources.some(ds => ds != null && ds !== 'real');
  if (gaps?.length) {
    const usable = sources.includes('real') && !partial && dates && !invalidDates && !missingPrice && !incomplete;
    return {
      dataSource: 'partial', holdings: usable ? holdings : [], hasGap: true,
      notes: `历史行情存在 ${gaps.length} 个交易日缺口，${usable ? '仅按最近连续段计算' : '连续收益已暂停'}。`,
    };
  }
  if (missingPrice || incomplete || invalidDates || partial) {
    const reason = missingPrice ? '持仓缺少有效当日价格。' : '持仓或历史行情不完整。';
    return { dataSource: 'partial', holdings: [], notes: holdings.length ? reason : data?.notes || reason };
  }
  return { dataSource: 'real', holdings, notes: data?.notes ?? '' };
}

interface DerivedData {
  centered: Map<string, number[]>;
  weights: number[];
  stressHoldings: PortfolioHolding[];
  portRet: number[];
  dailyVolatility: number;
  assets: RiskHolding[];
}

/** 由后端返回的真实持仓 + 历史收益序列推导风控所需派生数据 */
function buildDerived(holdings: RiskHolding[]): DerivedData {
  const centered = new Map<string, number[]>();
  for (const { symbol, returns } of holdings) {
    // 与组合波动共用分价误差判据，单独判断每只标的能否参与配对。
    const { portRet } = portfolioDailyStats([{ weight: 1, returns }]);
    centered.set(symbol, deviations(portRet));
  }

  const marketValues = holdings.map(h => h.quantity * h.currentPrice);
  const totalMV = marketValues.reduce((s, v) => s + v, 0);
  const weights = totalMV > 0 ? marketValues.map((v) => v / totalMV) : holdings.map(() => 0);

  const stressHoldings = holdings.map((h, i) => ({
    code: h.symbol, weight: weights[i], returns: h.returns, beta: 1,
  }));
  return { centered, weights, stressHoldings, assets: holdings, ...portfolioDailyStats(stressHoldings) };
}

// ==================== 相关性与降级计算 ====================

function deviations(returns: number[]) {
  const offsets = returns.map(r => r - returns[0]);
  const mean = offsets.reduce((sum, r) => sum + r, 0) / offsets.length;
  return offsets.map(r => r - mean);
}

function dot(a: number[], b: number[]) {
  return a.reduce((sum, v, i) => sum + v * b[i], 0);
}

function correlations(centered: Map<string, number[]>) {
  const symbols = Array.from(centered.keys());
  const varying = new Map<string, number[]>();
  for (const [symbol, values] of centered) {
    // 平移与正比例缩放不改变相关性。避免微小真变化在原始二阶矩相减时消失。
    const norm = Math.hypot(...values);
    if (norm > 0) varying.set(symbol, values.map(v => v / norm));
  }
  const active = Array.from(varying.keys());
  let ok = true;
  let values: number[][];
  try {
    values = active.length ? calculateCorrelationMatrix(varying).matrix : [];
    if (values.length !== active.length || values.some(row => row.length !== active.length || !row.every(Number.isFinite))) {
      throw new Error('相关性矩阵不完整');
    }
  } catch {
    ok = false;
    // 中心化的单位向量点积即为 Pearson 相关系数。
    values = active.map(a => active.map(b => dot(varying.get(a)!, varying.get(b)!)));
  }
  const indices = symbols.map(symbol => active.indexOf(symbol));
  let total = 0, valid = 0;
  const matrix = indices.map((a, i) => indices.map((b, j) => {
    if (a < 0 || b < 0) return null;
    const value = Math.min(1, Math.max(-1, values[a][b]));
    if (j > i) { total += value; valid++; }
    return value;
  }));
  const pairs = symbols.length * (symbols.length - 1) / 2;
  return { ok, symbols, matrix, pairs, valid, average: valid ? total / valid : null, missing: valid < pairs };
}

function percentileSorted(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * (1 - p)));
  return sorted[idx];
}

interface StressRow { name: string; description: string; loss: number; worst: { code: string; loss: number }; recoveryDays: number | null; varImpact: number | null; }
interface StressSummary { rows: StressRow[]; worstLoss: number; avgLoss: number; resilientScore: number | null; }
interface TailSummary { var95: number; var99: number; cvar95: number; cvar99: number; maxDrawdown: number; }

// 压力测试情景：大盘急跌 / 加息 / 行业黑天鹅 / 产业链冲击 / 全球 Risk-Off
const STRESS_SCENARIOS: StressScenario[] = [
  { name: '大盘急跌 -10%', description: '沪深300单日重挫', marketReturn: -0.10, volatilityMultiplier: 1.6, factorShocks: {} },
  { name: '加息 利率 +50bp', description: '无风险利率上行', marketReturn: -0.03, volatilityMultiplier: 1.2, factorShocks: { '600036': -0.02, '000001': -0.03, '601318': -0.02, '600519': -0.01 } },
  { name: '白酒行业黑天鹅', description: '高端消费政策冲击', marketReturn: -0.04, volatilityMultiplier: 1.8, factorShocks: { '600519': -0.22, '000858': -0.24 } },
  { name: '新能源产业链冲击', description: '补贴退坡/需求担忧', marketReturn: -0.06, volatilityMultiplier: 1.5, factorShocks: { '300750': -0.26, '000333': -0.05 } },
  { name: '全球 Risk-Off', description: '外资大幅流出', marketReturn: -0.12, volatilityMultiplier: 2.0, factorShocks: { '601318': -0.05, '600036': -0.04 } },
];

// 风险贡献分解（基于协方差矩阵的 Component VaR）
function computeRiskContrib(d: DerivedData) {
  // 直接用中心化收益计算协方差，不依赖无定义的相关系数。
  const portfolio = deviations(d.portRet);
  const sumSquares = dot(portfolio, portfolio);
  if (!sumSquares) return null;
  return d.assets.map(({ symbol, name }, i) => ({
    symbol, name, pct: d.weights[i] * dot(d.centered.get(symbol)!, portfolio) / sumSquares * 100,
  }));
}

// ==================== 颜色 ====================

function corrColor(c: number): string {
  if (c >= 0) return `rgba(239, 68, 68, ${(0.12 + c * 0.6).toFixed(3)})`;
  return `rgba(59, 130, 246, ${Math.min(0.6, -c * 0.6).toFixed(3)})`;
}

const BAR_COLORS = ['#3B82F6', '#F97316', '#14B8A6', '#F59E0B', '#8B5CF6', '#EC4899', '#06B6D4'];

function dataSourceLabel(ds: string): string {
  switch (ds) {
    case 'real': return '数据来源：真实（当前账号首个持久化组合 + 本地行情库 daily_quotes）';
    case 'partial': return '数据来源：部分可用';
    case 'unavailable': return '数据来源：暂不可用';
    default: return '数据来源：未知';
  }
}

// ==================== 组件 ====================

function RiskCenterPage() {
  const owner = accountId();
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<{ owner: string | null; refresh: number; report: RiskReport } | null>(null);
  const report = result?.owner === owner && result.refresh === refresh ? result.report : null;
  // 有持仓时由 RiskMetrics 合并行情和计算结果后同步，避免先广播完整状态。
  useSyncPageDataSource(report?.holdings.length ? undefined : report?.dataSource ?? null);

  useEffect(() => {
    const controller = new AbortController();
    const active = () => !controller.signal.aborted && owner === accountId();
    (async () => {
      try {
        const res = await fetch('/api/risk-center/portfolio', { signal: controller.signal });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const json = await res.json();
        if (active()) setResult({ owner, refresh, report: readReport(json) });
      } catch (err) {
        if (!active()) return;
        logger.warn('组合风控接口不可用，已如实置空:', err);
        setResult({ owner, refresh, report: {
          holdings: [], dataSource: 'unavailable', notes: '后端组合风控接口未就绪或返回异常。',
        } });
      }
    })();
    return () => controller.abort();
  }, [owner, refresh]);

  return (
    <div className="risk-center">
      <div className="risk-center-header">
        <Title level={3} style={{ margin: 0 }}>
          <SafetyCertificateOutlined style={{ marginRight: 8, color: ACCENT }} />
          组合风控中心
        </Title>
        <Button icon={<ReloadOutlined />} onClick={() => setRefresh(n => n + 1)} loading={!report}>
          刷新
        </Button>
      </div>
      {!report ? (
        <Card><div style={{ textAlign: 'center', padding: 40 }}><Spin size="large" /><div>正在加载持仓与行情…</div></div></Card>
      ) : report.holdings.length === 0 ? (
        <Card>
          <Empty description={report.dataSource === 'partial' ? '持仓行情不完整，暂缓计算风险指标' : '风险指标暂不可用'}>
            <Text type="secondary">{report.notes}</Text>
          </Empty>
          <Text type="secondary">{dataSourceLabel(report.dataSource)}</Text>
        </Card>
      ) : (
        <RiskMetrics {...report} />
      )}
    </div>
  );
}

function RiskMetrics({ holdings, dataSource, notes, hasGap = false }: RiskReport) {
  const derived = useMemo(() => buildDerived(holdings), [holdings]);

  // --- 相关性矩阵 ---
  const corr = useMemo(() => correlations(derived.centered), [derived]);

  // --- 压力测试 ---
  const stress = useMemo<{ ok: boolean; value: StressSummary }>(() => {
    const { stressHoldings } = derived;
    // 只按股票市场身份匹配配置，传给引擎和展示的仍是响应原码。
    const scenarios = STRESS_SCENARIOS.map(scenario => {
      const configured = new Map(
        Object.entries(scenario.factorShocks).map(([code, value]) => [toStockSymbol(code), value]),
      );
      const factorShocks: Record<string, number> = Object.create(null);
      for (const { code } of stressHoldings) {
        const shock = configured.get(toStockSymbol(code));
        if (shock != null) factorShocks[code] = shock;
      }
      return { ...scenario, factorShocks };
    });
    try {
      const a: PortfolioStressAnalysis = stressTestPortfolio(stressHoldings, scenarios);
      const rows: StressRow[] = a.results.map((r) => ({
        name: r.scenario.name, description: r.scenario.description, loss: r.portfolioLoss,
        worst: r.worstHoldings[0] ?? { code: '-', loss: 0 }, recoveryDays: r.estimatedRecoveryDays, varImpact: r.varImpact,
      }));
      return { ok: true, value: { rows, worstLoss: a.maxDrawdownUnderStress, avgLoss: a.averageStressLoss, resilientScore: a.resilientScore } };
    } catch {
      const rows: StressRow[] = scenarios.map((sc) => {
        let loss = 0;
        const losses = stressHoldings.map((h) => {
          // 情景未单列该股特质冲击时仅承受市场系统性冲击（无额外因子冲击，并非缺行情）
          const shock = Object.prototype.hasOwnProperty.call(sc.factorShocks, h.code) ? sc.factorShocks[h.code] : 0;
          const l = h.weight * (h.beta * sc.marketReturn + shock);
          loss += l;
          return { code: h.code, loss: l };
        });
        losses.sort((x, y) => x.loss - y.loss);
        return { name: sc.name, description: sc.description, loss, worst: losses[0], recoveryDays: null, varImpact: null };
      });
      const losses = rows.map((r) => r.loss);
      return { ok: false, value: { rows, worstLoss: Math.min(...losses), avgLoss: losses.reduce((s, v) => s + v, 0) / losses.length, resilientScore: null } };
    }
  }, [derived]);

  // --- 尾部风险 / VaR ---
  const tail = useMemo<{ ok: boolean; value: TailSummary }>(() => {
    try {
      // 这里只消费组合指标，主备尾险和压力测试共用已处理舍入误差的组合日收益。
      const a = analyzeTailRisk([{ code: 'portfolio', weights: 1, returns: derived.portRet }], 0.95);
      return { ok: true, value: { var95: a.portfolio.var95, var99: a.portfolio.var99, cvar95: a.portfolio.cvar95, cvar99: a.portfolio.cvar99, maxDrawdown: a.portfolio.maxDrawdown } };
    } catch {
      const sorted = [...derived.portRet].sort((x, y) => x - y);
      const v95 = percentileSorted(sorted, 0.95);
      const v99 = percentileSorted(sorted, 0.99);
      const t95 = sorted.filter((r) => r <= v95);
      const t99 = sorted.filter((r) => r <= v99);
      const c95 = t95.length ? t95.reduce((s, v) => s + v, 0) / t95.length : v95;
      const c99 = t99.length ? t99.reduce((s, v) => s + v, 0) / t99.length : v99;
      return { ok: false, value: {
        var95: v95, var99: v99, cvar95: c95, cvar99: c99, maxDrawdown: maxDrawdownFromReturns(derived.portRet),
      } };
    }
  }, [derived]);

  // --- 风险贡献分解 ---
  const contrib = useMemo(() => computeRiskContrib(derived), [derived]);

  const degraded = !corr.ok || !stress.ok || !tail.ok;
  const missingRecovery = stress.ok && stress.value.rows.some(row => row.recoveryDays == null);
  const source = degraded || missingRecovery || corr.missing ? 'partial' : dataSource;
  useSyncPageDataSource(source);
  const recovery = useMemo(() => recoveryDisclosure(
    derived.portRet.length, stress.value.rows, stress.ok, hasGap,
  ), [derived, stress, hasGap]);
  usePublishRecovery(recovery);

  // --- 概览 ---
  const annVol = derived.dailyVolatility * Math.sqrt(TRADING_DAYS);
  const var95 = Math.abs(tail.value.var95);
  const maxDD = Math.abs(tail.value.maxDrawdown);
  const { rating, ratingColor } = (() => {
    if (annVol >= 0.30) return { rating: '高', ratingColor: 'var(--color-error)' };
    if (annVol >= 0.22) return { rating: '中高', ratingColor: 'var(--color-warning)' };
    if (annVol >= 0.15) return { rating: '中', ratingColor: ACCENT };
    return { rating: '低', ratingColor: 'var(--color-down)' };
  })();

  const sign = (x: number) => percentNumber(x * 100, 'change') + '%';

  // --- 相关性矩阵表格 ---
  const corrText = (value: number) => value.toFixed(2).replace(/^-0\.00$/, '0.00');
  const corrColumns: TableColumnsType<{ key: string; name: string; symbol: string; values: (number | null)[] }> = [
    { title: '标的', dataIndex: 'name', key: 'name', fixed: 'left', width: 110,
      render: (_: unknown, r) => (<span><Text strong>{r.name}</Text><br /><Text type="secondary" style={{ fontSize: 12 }}>{r.symbol}</Text></span>) },
    ...corr.symbols.map((sym, j) => ({
      title: sym, key: sym, align: 'center' as const, width: 108,
      render: (_: unknown, row: { values: (number | null)[] }) => {
        const v = row.values[j];
        if (v == null) return '—';
        return (
          <div style={{ background: corrColor(v), margin: -8, padding: 8, borderRadius: 4 }}>
            <Text style={{ color: '#f8fafc', fontFamily: 'var(--font-mono)', fontSize: 12 }}>{corrText(v)}</Text>
          </div>
        );
      },
    })),
  ];
  const corrData = corr.symbols.map((sym, i) => ({
    key: sym, symbol: sym, name: derived.assets.find((a) => a.symbol === sym)?.name ?? sym, values: corr.matrix[i],
  }));

  // --- 压力测试表格 ---
  const stressColumns: TableColumnsType<StressRow> = [
    { title: '压力情景', key: 'name', width: 150,
      render: (_: unknown, r) => (<span><Text strong>{r.name}</Text><br /><Text type="secondary" style={{ fontSize: 12 }}>{r.description}</Text></span>) },
    { title: '组合预估损益', dataIndex: 'loss', key: 'loss', width: 120, align: 'right',
      render: (v: number) => <Text style={{ color: getColorByChange(v), fontFamily: 'var(--font-mono)' }}>{sign(v)}</Text> },
    { title: '最大受损标的', key: 'worst', width: 150,
      render: (_: unknown, r) => {
        const nm = derived.assets.find((a) => a.symbol === r.worst.code)?.name ?? r.worst.code;
        return <Text style={{ color: getColorByChange(r.worst.loss), fontSize: 12 }}>{nm} {sign(r.worst.loss)}</Text>;
      } },
    { title: 'VaR 冲击', dataIndex: 'varImpact', key: 'varImpact', width: 100, align: 'right',
      render: (v: number | null) => v == null ? '—' : <Text type="secondary" style={{ fontFamily: 'var(--font-mono)' }}>{sign(v)}</Text> },
    { title: '预估恢复天数', dataIndex: 'recoveryDays', key: 'recoveryDays', width: 180, align: 'right',
      render: (v: number | null) => v == null ? '—' : <Tag color={v > 90 ? 'red' : v > 45 ? 'orange' : 'green'}>{v} 天</Tag> },
  ];

  return (
    <>
      <Alert
        type={source === 'real' ? 'info' : 'warning'}
        showIcon
        message={dataSourceLabel(source) + '。数据来源不代表恢复期估算可靠。'}
        description={notes || '根据当前持仓与可用的连续历史收益计算。'}
        style={{ marginBottom: 16 }}
      />
      {degraded && (
        <Alert type="warning" showIcon message="部分风控引擎调用失败，已降级为本地计算"
          description={!stress.ok && '压力测试仅保留情景损益和受损标的，VaR 冲击、恢复期和韧性评分暂不可用。'}
          style={{ marginBottom: 16 }} />
      )}

      {/* 顶部风险概览 */}
      <div className="risk-overview" role="group" aria-label="风险概览">
        <Card>
          <Statistic title="组合年化波动率" value={percentNumber(annVol * 100)} suffix="%"
            valueStyle={{ color: ACCENT }} />
        </Card>
        <Card>
          <Statistic title="最大回撤" value={percentNumber(maxDD * 100)} suffix="%"
            valueStyle={{ color: 'var(--color-error)' }} />
        </Card>
        <Card>
          <Statistic title="VaR (95%, 单日)" value={percentNumber(var95 * 100)} suffix="%"
            valueStyle={{ color: '#F59E0B' }} />
        </Card>
        <Card>
          <div style={{ marginBottom: 4 }}><Text type="secondary">风险评级</Text></div>
          <Tag color={ratingColor} style={{ fontSize: 18, padding: '2px 12px', marginTop: 4 }}>{rating}</Tag>
        </Card>
      </div>

      {/* 板块 a：相关性矩阵 */}
      <Card
        title={<><FundOutlined style={{ marginRight: 6, color: ACCENT }} />相关性矩阵</>}
        extra={corr.pairs === 0 ? <Text type="secondary">单一持仓，平均相关性不适用</Text>
          : corr.average == null ? <Text type="secondary">平均相关性 —</Text>
          : <Tag color="blue">平均相关性 {corrText(corr.average)}{corr.missing && `（有效配对 ${corr.valid}/${corr.pairs}）`}</Tag>}
        style={{ marginBottom: 16 }}
      >
        <div className="risk-table-scroll" role="region" aria-label="相关性矩阵，可横向滚动" tabIndex={0}>
          <Table
            columns={corrColumns}
            dataSource={corrData}
            rowKey="key"
            size="small"
            pagination={false}
            tableLayout="fixed"
            style={{ minWidth: 110 + corr.symbols.length * 108 }}
          />
        </div>
        <Text type="secondary" style={{ fontSize: 12, display: 'block', marginTop: 8 }}>
          {corr.matrix.some((row, i) => row[i] == null) && '收益恒定的持仓与自身及其他持仓的相关性无法计算，显示为 —。'}
          {corr.pairs > 0 && '平均值只计不同持仓间的有效配对。红色表示正相关，蓝色表示负相关。'}
        </Text>
      </Card>

      <div className="risk-panels">
        {/* 板块 b：压力测试 */}
        <div>
          <Card title={<><AlertOutlined style={{ marginRight: 6, color: ACCENT }} />压力测试</>}>
            {missingRecovery && (
              <Alert
                type="warning"
                showIcon
                message={<>恢复期估算已暂停{' '}<Tag color="warning">不可信</Tag></>}
                description={derived.dailyVolatility === 0
                  ? '组合日收益的标准差为 0（历史波动为零），无法估算受损情景的恢复期。'
                  : '当前样本无法得出有效的恢复天数。'}
                style={{ marginBottom: 12 }}
              />
            )}
            <div style={{ marginBottom: 12 }}>
              <Text>{recovery.sample}</Text>
              {recovery.days.length > 0 && (
                <>
                  {recovery.short && <Text type="warning" style={{ display: 'block', marginTop: 4 }}>{shortSampleLimit}</Text>}
                  <Text type="secondary" style={{ display: 'block', marginTop: 4 }}>
                    恢复天数仅为公式输出。{recoveryMethod}{recoveryLimit}
                  </Text>
                </>
              )}
            </div>
            <div className="risk-table-scroll" role="region" aria-label="压力测试，可横向滚动" tabIndex={0}>
              <Table
                columns={stressColumns}
                dataSource={stress.value.rows}
                rowKey="name"
                size="small"
                pagination={false}
                tableLayout="fixed"
                style={{ minWidth: 700 }}
              />
            </div>
            <div className="risk-stress-summary">
              <Text type="secondary" style={{ fontSize: 12 }}>最差情景损失 <Text style={{ color: getColorByChange(stress.value.worstLoss) }}>{sign(stress.value.worstLoss)}</Text></Text>
              <Text type="secondary" style={{ fontSize: 12 }}>平均损失 <Text style={{ color: getColorByChange(stress.value.avgLoss) }}>{sign(stress.value.avgLoss)}</Text></Text>
              <Text type="secondary" style={{ fontSize: 12 }}>组合韧性评分 <Text strong>
                {stress.value.resilientScore == null ? '—' : `${stress.value.resilientScore.toFixed(0)}/100`}
              </Text></Text>
            </div>
          </Card>
        </div>

        {/* 板块 c：VaR 分解 */}
        <div>
          <Card title={<><DotChartOutlined style={{ marginRight: 6, color: ACCENT }} />VaR 分解</>}>
            <div className="risk-tail-stats" role="group" aria-label="组合尾部风险">
              <Statistic title="组合 VaR (95%)" value={percentNumber(var95 * 100)} suffix="%" valueStyle={{ color: '#F59E0B' }} />
              <Statistic title="组合 CVaR (95%)" value={percentNumber(Math.abs(tail.value.cvar95) * 100)} suffix="%" valueStyle={{ color: 'var(--color-error)' }} />
            </div>
            {contrib ? <ResponsiveContainer width="100%" height={Math.max(200, 40 * contrib.length + 44)}>
              <BarChart data={contrib} layout="vertical" margin={{ left: 0, right: 28 }}>
                <XAxis type="number" unit="%" minTickGap={6} interval="preserveStartEnd"
                  domain={[0, 'auto']} tickFormatter={contributionLabel} tick={{ fontSize: 11, fill: '#94a3b8' }} />
                <YAxis type="category" dataKey="name" width="auto" interval={0} tick={{ fontSize: 11, fill: '#cbd5e1' }} />
                {/* 提示在图框内横向居中，纵向跟随悬停行，避免被纵轴标签挤出卡片。 */}
                <RTooltip
                  position={{ x: 0 }}
                  wrapperStyle={{ width: '100%' }}
                  contentStyle={{
                    width: 'fit-content', maxWidth: '100%', boxSizing: 'border-box', margin: '0 auto',
                    whiteSpace: 'normal', overflowWrap: 'anywhere', padding: '6px 10px',
                    color: '#f8fafc', backgroundColor: '#0f172a', border: '1px solid #64748b', borderRadius: 8,
                  }}
                  labelStyle={{ color: '#e2e8f0' }}
                  itemStyle={{ color: '#f8fafc' }}
                  formatter={(v) => [contributionLabel(Number(v)) + '%', '风险贡献']}
                />
                <Bar dataKey="pct" radius={[0, 4, 4, 0]}>
                  {contrib.map((_, i) => <Cell key={i} fill={BAR_COLORS[i % BAR_COLORS.length]} />)}
                </Bar>
              </BarChart>
            </ResponsiveContainer> : <Text type="secondary">组合波动为零，无法计算风险贡献占比。</Text>}
            {contrib && <Text type="secondary" style={{ fontSize: 12 }}>各持仓对组合整体风险（波动率）的贡献占比</Text>}
          </Card>
        </div>
      </div>
    </>
  );
}

export default RiskCenterPage;
