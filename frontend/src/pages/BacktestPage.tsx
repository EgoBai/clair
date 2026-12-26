/**
 * 策略回测仪表盘 v2 📊
 * 支持多策略选择 + 参数配置 + 深色主题
 */

import React, { useEffect, useRef, useState } from 'react';
import { 
  Input, InputNumber, Button, Card, Tag, Typography, Table, 
  Tooltip, message, Row, Col, Statistic, DatePicker, Alert
} from 'antd';
import dayjs, { type Dayjs } from 'dayjs';
import { LoadingState, EmptyState } from '../components/Common/StateComponents';
import { 
  SearchOutlined, TrophyOutlined,
  LineChartOutlined, ThunderboltOutlined,
  FundOutlined, BarChartOutlined, CalendarOutlined
} from '@ant-design/icons';
import { toStockSymbol } from '../utils/symbolCode';
import { statusFromFailure } from '../services/apiGateway';
import { classifyApiResponse, type ApiStatus } from '../utils/apiStatus';
import { ApiStatusNotice } from '../components/Common/ApiStatusNotice';
import { useSyncPageDataSource } from '../utils/pageDataSource';
import { useGamificationStore } from '../store/useGamificationStore';
// RangePicker 弹层（portal 到 body）的暗色适配，避免在深色页面弹出白底日历
import '../styles/antd-picker-dark.css';
// BacktestResult 已下沉到 leaf 类型层（消除 utils -> pages 越层依赖），此处仅为兼容既有消费方 re-export
import type { BacktestResult } from '../types/backtest';

export type { BacktestResult } from '../types/backtest';

const { Title, Text } = Typography;
const { RangePicker } = DatePicker;

import { THEME, GOLD } from '../styles/theme-constants';
const BG = THEME.bg;
const CARD_BG = THEME.cardBg;
const BORDER = THEME.border;
const TEXT = THEME.text;
const TEXT_SEC = THEME.textSec;
const COLOR_UP = THEME.up;
const COLOR_DOWN = THEME.down;
const _ACCENT = THEME.accent;

// 策略类型配置
// id 必须落在后端 backtestRunSchema.strategy 的枚举内
// （ma_cross / rsi_reversal / macd_trend / breakout / custom），
// 后端 backtest-routes.ts 的 STRATEGY_ALIAS 再映射到引擎的 StrategyType。
const STRATEGIES = [
  { id: 'ma_cross', engine: 'ma_cross', name: '均线交叉', icon: <LineChartOutlined />, description: 'MA5/MA20金叉死叉', color: '#3b82f6' },
  { id: 'rsi_reversal', engine: 'rsi', name: 'RSI策略', icon: <FundOutlined />, description: '超买超卖反转', color: '#8b5cf6' },
  { id: 'macd_trend', engine: 'macd', name: 'MACD策略', icon: <BarChartOutlined />, description: 'MACD金叉死叉', color: '#f59e0b' },
  { id: 'breakout', engine: 'boll', name: '布林带策略', icon: <ThunderboltOutlined />, description: '布林带突破', color: 'var(--color-down)' },
];

// 回测区间约束 — 与后端 backtest-routes.ts 保持一致
const MIN_RANGE_DAYS = 30;   // 少于 30 个自然日覆盖不到 20 个交易日
const MAX_RANGE_DAYS = 3650; // 单次最多 10 年

/** 快捷区间：降低手动选日期的操作成本 */
const RANGE_PRESETS: { label: string; value: [Dayjs, Dayjs] }[] = [
  { label: '近1月', value: [dayjs().subtract(1, 'month'), dayjs()] },
  { label: '近3月', value: [dayjs().subtract(3, 'month'), dayjs()] },
  { label: '近1年', value: [dayjs().subtract(1, 'year'), dayjs()] },
  { label: '今年以来', value: [dayjs().startOf('year'), dayjs()] },
];

/** 默认区间：近 1 年 */
const DEFAULT_RANGE: [Dayjs, Dayjs] = [dayjs().subtract(1, 'year'), dayjs()];

interface RunRequest {
  symbol: string;
  strategy: string;
  startDate: string;
  endDate: string;
  initialCapital: number;
}

// 旧版服务只返回成交列表，不一定包含引擎参数、逐笔费用及持仓明细。
interface ExecutionResult extends BacktestResult {
  dataSource?: string;
  params?: { type?: string; slippage?: number };
  dailyPortfolio?: Array<{ date: string; position: number; totalValue: number }>;
  trades: Array<BacktestResult['trades'][number] & { commission?: number; signal?: string }>;
}

interface RunReport {
  request: RunRequest;
  result: ExecutionResult & { dataSource: 'real' | 'partial' };
  dataSource: 'real' | 'partial';
  coverageNote?: string;
}

type RunState = { kind: 'loading' } | { kind: 'error'; status: ApiStatus } | { kind: 'done'; report: RunReport };

function reportSource(outer?: string, inner?: string) {
  const sources = [outer, inner].filter(source => source != null);
  if (sources.includes('unavailable')) return 'unavailable';
  return sources.length && sources.every(source => source === 'real') ? 'real' : 'partial';
}

function validDate(date: string) {
  return typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date) && dayjs(date).format('YYYY-MM-DD') === date;
}

const cents = (value: number) => Math.round(value * 100);

// 简版可能省略或抽样序列，只核对明确返回的记录与汇总，不按自然日推算点数。
function evidenceConflict(result: ExecutionResult, start: string, end: string) {
  const count = result.actualRange?.klineCount;
  if (count != null && (!Number.isSafeInteger(count) || count <= 0)) return '实际区间的 K 线条数无效';
  if (result.totalDays != null && (!Number.isSafeInteger(result.totalDays) || result.totalDays <= 0)) return '交易日数无效';
  if (count != null && result.totalDays != null && count !== result.totalDays) return '实际区间的 K 线条数与交易日数不一致';
  if ((start && !validDate(start)) || (end && !validDate(end))) return '实际回测区间日期无效';
  const curve = result.equityCurve;
  if (curve != null && !Array.isArray(curve)) return '权益曲线格式无效';
  if (curve?.length) {
    for (const [i, point] of curve.entries()) {
      if (!point || !validDate(point.date) || !Number.isFinite(point.value)) return '权益曲线存在无效日期或资产金额';
      if (point.date < start || (i > 0 && point.date <= curve[i - 1].date)) return '权益曲线日期越界或顺序异常';
    }
    const last = curve[curve.length - 1];
    if (end && last.date !== end) return '权益曲线末日与实际回测结束日不一致';
    if (cents(last.value) !== cents(result.finalValue)) return '权益曲线末值与最终资产不一致';
  }
  const portfolio = result.dailyPortfolio;
  if (portfolio != null && !Array.isArray(portfolio)) return '每日资产格式无效';
  if (portfolio?.length) {
    const last = portfolio[portfolio.length - 1];
    if (!last || !validDate(last.date) || (end && end !== last.date)) return '每日资产末日无效或与回测结束日不一致';
    if (!Number.isFinite(last.totalValue) || cents(last.totalValue) !== cents(result.finalValue)) {
      return '每日资产末值无效或与最终资产不一致，无法确认手续费及结算方式';
    }
  }
  return undefined;
}

function checkReport(request: RunRequest, result: ExecutionResult & { requestedInitialCapital?: number }, source?: string): RunState {
  const strategy = STRATEGIES.find(s => s.id === request.strategy);
  const requested = result.requestedRange;
  const actual = result.actualRange;
  const start = actual?.start ?? result.startDate;
  const end = actual?.end ?? result.endDate;
  if (typeof result.symbol !== 'string' || toStockSymbol(result.symbol) !== toStockSymbol(request.symbol)
    || (result.strategy !== request.strategy && result.strategy !== strategy?.engine)
    || result.initialCapital !== request.initialCapital
    || (result.requestedInitialCapital != null && result.requestedInitialCapital !== request.initialCapital)
    || (requested && (requested.start !== request.startDate || requested.end !== request.endDate))
    || (actual && ((result.startDate && result.startDate !== start) || (result.endDate && result.endDate !== end)))
    || start < request.startDate || end > request.endDate || start > end) {
    return { kind: 'error', status: { kind: 'failed', reason: '返回的股票、策略、本金或区间与本次回测不符' } };
  }
  if (![result.totalReturn, result.finalValue, result.maxDrawdown, result.winRate, result.totalTrades,
    result.winningTrades, result.losingTrades].every(Number.isFinite)) {
    return { kind: 'error', status: { kind: 'unavailable', reason: '缺少回测收益或交易统计，无法核对结果' } };
  }

  const conflict = evidenceConflict(result, start, end);
  if (conflict) return { kind: 'error', status: { kind: 'failed', reason: conflict } };
  let coverageNote: string | undefined;
  if (!start || !end || !Number.isFinite(result.totalDays)) {
    coverageNote = '回测区间或交易日数缺失，无法确认完整覆盖';
  } else if (actual?.truncated || start !== request.startDate || end !== request.endDate) {
    coverageNote = actual?.truncated ? '区间可能已截断，无法确认完整覆盖' : '区间未覆盖完整，仅展示实际回测结果';
  } else if (source !== 'real') {
    coverageNote = '回测数据仅部分可用，接口未确认数据完整';
  }
  // 后端在信封和结果中都写入 dataSource，缩短区间后导出的两层也必须一致。
  const dataSource = coverageNote ? 'partial' : 'real';
  return { kind: 'done', report: { request, result: { ...result, dataSource }, dataSource, coverageNote } };
}

function downloadReport(report: RunReport) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `backtest-${report.result.symbol}-${report.request.strategy}-${report.request.endDate}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const money = new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY' });

function settlementNote(result: ExecutionResult) {
  const { params, dailyPortfolio, strategy, trades } = result;
  const end = dailyPortfolio?.[dailyPortfolio.length - 1];
  const unknown = '本次报告的结算依据不足，无法确认手续费、滑点、卖出印花税及 T+1 的处理方式。';
  if (result.source === 'unknown' || params?.type !== strategy || !end || end.date !== result.endDate
    || !Number.isInteger(end.position) || end.position < 0
    || !Number.isFinite(end.totalValue) || cents(end.totalValue) !== cents(result.finalValue)
    || !Array.isArray(trades)) return unknown;

  // 只汇总能与报告核对的完整成交明细，旧报告可能有同日强平或缺少部分成交。
  let fees = 0;
  let buyDate: string | undefined;
  let exits = 0;
  for (const trade of trades) {
    if (!trade.date || typeof trade.commission !== 'number' || !Number.isFinite(trade.commission)
      || trade.commission < 0) return unknown;
    fees += trade.commission;
    if (trade.type === 'buy') {
      if (buyDate || trade.signal !== `${strategy}:buy`) return unknown;
      buyDate = trade.date;
    } else {
      if (trade.type !== 'sell' || !buyDate || buyDate >= trade.date
        || (trade.signal !== `${strategy}:sell` && trade.signal !== `${strategy}:force_sell`)) return unknown;
      buyDate = undefined;
      exits++;
    }
  }
  if (exits !== result.totalTrades || (end.position > 0) !== Boolean(buyDate)) return unknown;
  const last = trades[trades.length - 1];
  const rules = '成交以当日收盘价为基准，买入当天不能卖出（T+1）。';
  if (!last) return rules + '本次无成交，未产生手续费、滑点成本或卖出印花税。';
  const slip = params.slippage === 0 ? '本次滑点为零。' : '滑点体现在成交价中。';
  const amount = fees > 0 && fees < 0.01 ? '不足 ¥0.01' : money.format(fees);
  const costs = `成交手续费合计${amount}` + (exits ? '（含卖出印花税）。' : '，仅卖出时收取印花税。');
  const settlement = end.position > 0 ? `期末持仓 ${end.position} 股。`
    : last.signal === `${strategy}:force_sell` ? '本次已在期末强制平仓。' : '期末无持仓。';
  return rules + slip + costs + settlement;
}

const BacktestPage: React.FC = () => {
  const [form, setForm] = useState({
    symbol: '', strategy: 'ma_cross', dateRange: DEFAULT_RANGE, initialCapital: 1000000 as number | null,
  });
  const { symbol, strategy, dateRange, initialCapital } = form;
  const [run, setRun] = useState<RunState | null>(null);
  const version = useRef(0);
  useEffect(() => () => { version.current++; }, []);
  // 控件在日期未填完、本金越界时不会触发 onChange，草稿变化也要撤销旧结果。
  const invalidateRun = () => {
    version.current++;
    setRun(null);
  };
  const updateForm = (patch: Partial<typeof form>) => {
    invalidateRun();
    setForm(previous => ({ ...previous, ...patch }));
  };
  const loading = run?.kind === 'loading';
  const report = run?.kind === 'done' ? run.report : null;
  const result = report?.result;
  const actualStart = result?.actualRange?.start ?? result?.startDate ?? '—';
  const actualEnd = result?.actualRange?.end ?? result?.endDate ?? '—';
  useSyncPageDataSource(report?.dataSource ?? 'unavailable');

  /**
   * 区间前置校验 — 返回错误文案，null 表示通过。
   * 与后端 backtest-routes.ts 的规则一致，前端先拦一道减少无效请求。
   */
  const validateRange = (range: [Dayjs, Dayjs] | null): string | null => {
    if (!range || !range[0]?.isValid() || !range[1]?.isValid()) return '请选择回测区间';
    const [start, end] = range;
    if (start.isAfter(end, 'day')) {
      return `起始日期（${start.format('YYYY-MM-DD')}）不能晚于结束日期（${end.format('YYYY-MM-DD')}）`;
    }
    const today = dayjs();
    if (end.isAfter(today, 'day')) {
      return `结束日期（${end.format('YYYY-MM-DD')}）不能晚于今天，回测只能基于已发生的历史行情`;
    }
    const span = end.diff(start, 'day');
    if (span < MIN_RANGE_DAYS) {
      return `回测区间过短（${span} 天），至少需要 ${MIN_RANGE_DAYS} 个自然日才能覆盖 20 个交易日`;
    }
    if (span > MAX_RANGE_DAYS) {
      return `回测区间过长（${span} 天），单次最多支持 ${MAX_RANGE_DAYS} 天（约 10 年）`;
    }
    return null;
  };

  // 区间是否合法（用于禁用「开始回测」并给出即时提示）
  const rangeError = validateRange(dateRange);

  const runBacktest = async () => {
    if (!symbol.trim()) {
      message.warning('请输入股票代码');
      return;
    }
    if (rangeError || initialCapital == null) {
      message.warning(rangeError || '请输入初始本金');
      return;
    }

    // 参数相同的重试也必须区分先后，改选或离开页面立即撤销旧请求的更新资格。
    const id = ++version.current;
    const request = {
      symbol: symbol.trim(), strategy, initialCapital,
      startDate: dateRange[0].format('YYYY-MM-DD'), endDate: dateRange[1].format('YYYY-MM-DD'),
    };
    setRun({ kind: 'loading' });
    const endpoint = '/api/backtest/run';
    try {
      // 通过全局认证 fetch 保留非 2xx 的结构化原因，区分行情不足、未部署和请求失败。
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
      });
      if (id !== version.current) return;
      // 旧版服务可能将内部错误写在任意字段；5xx 一律不解析其内容。
      if (response.status >= 500) {
        const status = classifyApiResponse(response.status, null);
        setRun({ kind: 'error', status: { ...status, endpoint, reason: '回测服务暂不可用' } });
        return;
      }
      const body = await response.json() as {
        success?: boolean; data?: ExecutionResult; dataSource?: string; details?: string; error?: string; message?: string;
      };
      if (id !== version.current) return;
      const source = reportSource(body?.dataSource, body?.data?.dataSource);
      const status = classifyApiResponse(response.status, body);
      if (source === 'unavailable' || status.kind !== 'ok' || body?.success !== true) {
        const reason = [body?.details, body?.error, body?.message, status.reason]
          .find(item => typeof item === 'string' && item.trim());
        const kind = source === 'unavailable' ? 'unavailable'
          : status.kind === 'ok' ? 'failed' : status.kind;
        setRun({ kind: 'error', status: { ...status, kind, endpoint, reason } });
        return;
      }
      setRun(checkReport(request, body.data ?? (body as ExecutionResult), source));
    } catch (error) {
      if (id === version.current) {
        const status = statusFromFailure(error, endpoint);
        setRun({ kind: 'error', status: { ...status, reason: '未能获取有效的回测响应' } });
      }
    } finally {
      if (id === version.current) useGamificationStore.getState().track('backtest_run');
    }
  };

  // 获取当前策略信息
  const currentStrategy = STRATEGIES.find(s => s.id === strategy);
  const executedStrategy = STRATEGIES.find(s => s.id === report?.request.strategy);

  return (
    <div className="backtest-page" style={{ background: BG, minHeight: '100vh', padding: '24px' }}>
      <div style={{ maxWidth: 1200, margin: '0 auto' }}>
        
        {/* 页面标题 */}
        <div style={{ marginBottom: 24 }}>
          <Title level={3} style={{ color: TEXT, marginBottom: 8 }}>
            <TrophyOutlined style={{ color: GOLD, marginRight: 8 }} />
            策略回测
          </Title>
          <Text style={{ color: TEXT_SEC }}>
            选择策略和股票，查看历史回测表现
          </Text>
        </div>

        {/* 策略选择 */}
        <Card 
          title={<span style={{ color: TEXT }}>📊 选择策略</span>}
          style={{ background: CARD_BG, border: `1px solid ${BORDER}`, marginBottom: 16 }}
          bodyStyle={{ padding: '16px' }}
        >
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(140px, 1fr))', gap: 12 }}>
            {STRATEGIES.map(s => (
              <div
                key={s.id}
                onClick={() => { if (strategy !== s.id) updateForm({ strategy: s.id }); }}
                style={{
                  background: strategy === s.id ? s.color + '20' : BG,
                  border: `1px solid ${strategy === s.id ? s.color : BORDER}`,
                  borderRadius: 8,
                  padding: '12px',
                  cursor: 'pointer',
                  transition: 'all 0.2s',
                  textAlign: 'center',
                }}
              >
                <div style={{ color: s.color, fontSize: 24, marginBottom: 8 }}>{s.icon}</div>
                <div style={{ color: TEXT, fontWeight: 600, fontSize: 14 }}>{s.name}</div>
                <div style={{ color: TEXT_SEC, fontSize: 11, marginTop: 4 }}>{s.description}</div>
              </div>
            ))}
          </div>
        </Card>

        {/* 股票输入 */}
        <Card 
          style={{ background: CARD_BG, border: `1px solid ${BORDER}`, marginBottom: 16 }}
          bodyStyle={{ padding: '16px' }}
        >
          <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap' }}>
            <Input
              placeholder="输入股票代码（如：600519）"
              value={symbol}
              onChange={e => updateForm({ symbol: e.target.value })}
              onPressEnter={runBacktest}
              style={{ 
                flex: '1 1 200px',
                minWidth: 0,
                background: BG, 
                border: `1px solid ${BORDER}`,
                color: TEXT 
              }}
              prefix={<SearchOutlined style={{ color: TEXT_SEC }} />}
            />
            <div style={{ flex: '0 1 280px', minWidth: 0 }} onInputCapture={invalidateRun}>
              <RangePicker
                value={dateRange}
                onCalendarChange={invalidateRun}
                onChange={(v) => {
                  if (v && v[0] && v[1]) {
                    updateForm({ dateRange: [v[0], v[1]] });
                  }
                }}
                allowClear={false}
                presets={RANGE_PRESETS}
                // 未来日期不可选：回测只能基于已发生的行情
                disabledDate={(d) => !!d && d.isAfter(dayjs(), 'day')}
                format="YYYY-MM-DD"
                suffixIcon={<CalendarOutlined style={{ color: TEXT_SEC }} />}
                // 弹层挂到页面容器内，配合 antd-picker-dark.css 确保暗色生效
                popupClassName="clair-dark-picker"
                style={{ width: '100%', background: BG, borderColor: BORDER }}
              />
            </div>
            <Tooltip title="A股最小交易单位为 1 手（100 股），本金需至少够买 1 手，否则买入信号会被放弃">
              <InputNumber
                value={initialCapital}
                onInput={invalidateRun}
                onChange={v => updateForm({ initialCapital: v })}
                min={10000}
                max={100000000000}
                step={100000}
                formatter={(v) => `¥ ${v ?? ''}`.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}
                style={{ flex: '0 1 170px', background: BG, borderColor: BORDER, color: TEXT }}
              />
            </Tooltip>
            <Button 
              type="primary" 
              onClick={runBacktest} 
              loading={loading} 
              disabled={!!rangeError || initialCapital == null}
              icon={<SearchOutlined />}
              style={{ background: rangeError ? undefined : currentStrategy?.color }}
            >
              开始回测
            </Button>
          </div>

          {/* 区间说明 / 即时校验反馈 */}
          <div style={{ marginTop: 10 }}>
            {rangeError ? (
              <Alert type="warning" showIcon message={rangeError} style={{ background: 'transparent', border: `1px solid ${BORDER}` }} />
            ) : (
              <Text style={{ color: TEXT_SEC, fontSize: 12 }}>
                回测区间：{dateRange[0].format('YYYY-MM-DD')} 至 {dateRange[1].format('YYYY-MM-DD')}
                （共 {dateRange[1].diff(dateRange[0], 'day')} 个自然日）
                · 支持 {MIN_RANGE_DAYS}~{MAX_RANGE_DAYS} 天
              </Text>
            )}
          </div>
        </Card>

        {/* 加载状态 */}
        {loading && (
          <div style={{ textAlign: 'center', padding: 60 }}>
            <LoadingState />
            <div style={{ color: TEXT_SEC, marginTop: 16 }}>正在执行回测分析...</div>
          </div>
        )}

        {run?.kind === 'error' && (
          <ApiStatusNotice status={run.status} moduleName="策略回测" onRetry={runBacktest} style={{ marginBottom: 16 }} />
        )}

        {report && result && (
          <>
            {report.coverageNote && (
              <Alert
                type="warning"
                showIcon
                message={report.coverageNote}
                description={
                  <div style={{ color: TEXT_SEC, fontSize: 13 }}>
                    请求区间 {report.request.startDate} 至 {report.request.endDate}。
                    实际区间 {actualStart} 至 {actualEnd}。
                    {result.rangeNote && <div>后端说明：{result.rangeNote}</div>}
                  </div>
                }
                style={{ marginBottom: 16 }}
              />
            )}

            {/* 策略信息 */}
            <Card
              extra={<Button onClick={() => downloadReport(report)}>导出回测 JSON</Button>}
              title={
                <span style={{ color: TEXT }}>
                  {executedStrategy?.icon} {executedStrategy?.name} - {result.symbol}
                </span>
              }
              style={{ background: CARD_BG, border: `1px solid ${BORDER}`, marginBottom: 16 }}
              bodyStyle={{ padding: '16px' }}
            >
              <div style={{ color: TEXT_SEC, fontSize: 13 }}>
                回测区间: {actualStart} 至 {actualEnd} | 共 {result.totalDays ?? '—'} 个交易日
              </div>
            </Card>

            {/* 收益对比：策略 vs 基准 —— 回测的核心价值是能否跑赢买入持有 */}
            <Row gutter={16} style={{ marginBottom: 16 }}>
              <Col span={6}>
                <Card style={{ background: CARD_BG, border: `1px solid ${BORDER}`, textAlign: 'center' }}>
                  <Statistic
                    title={<span style={{ color: TEXT_SEC }}>策略收益</span>}
                    value={result.totalReturn}
                    precision={2}
                    suffix="%"
                    valueStyle={{ color: result.totalReturn >= 0 ? COLOR_UP : COLOR_DOWN, fontSize: 28 }}
                  />
                </Card>
              </Col>
              <Col span={6}>
                <Card style={{ background: CARD_BG, border: `1px solid ${BORDER}`, textAlign: 'center' }}>
                  <Statistic
                    title={<span style={{ color: TEXT_SEC }}>基准收益（买入持有）</span>}
                    value={result.benchmarkReturn ?? '—'}
                    precision={2}
                    suffix={result.benchmarkReturn == null ? '' : '%'}
                    valueStyle={{
                      color: result.benchmarkReturn == null ? TEXT : (result.benchmarkReturn >= 0 ? COLOR_UP : COLOR_DOWN),
                      fontSize: 28,
                    }}
                  />
                </Card>
              </Col>
              <Col span={6}>
                <Card style={{ background: CARD_BG, border: `1px solid ${BORDER}`, textAlign: 'center' }}>
                  <Statistic
                    title={<span style={{ color: TEXT_SEC }}>超额收益</span>}
                    value={result.benchmarkReturn == null ? '—' : result.totalReturn - result.benchmarkReturn}
                    precision={2}
                    suffix={result.benchmarkReturn == null ? '' : '%'}
                    valueStyle={{
                      color: result.benchmarkReturn == null ? TEXT : (result.totalReturn - result.benchmarkReturn >= 0 ? COLOR_UP : COLOR_DOWN),
                      fontSize: 28,
                    }}
                  />
                </Card>
              </Col>
              <Col span={6}>
                <Card style={{ background: CARD_BG, border: `1px solid ${BORDER}`, textAlign: 'center' }}>
                  <Statistic
                    title={<span style={{ color: TEXT_SEC }}>最大回撤</span>}
                    value={-result.maxDrawdown}
                    precision={2}
                    suffix="%"
                    valueStyle={{ color: COLOR_DOWN, fontSize: 28 }}
                  />
                </Card>
              </Col>
            </Row>

            {/* 风险调整与交易质量 */}
            <Row gutter={16} style={{ marginBottom: 16 }}>
              <Col span={6}>
                <Card style={{ background: CARD_BG, border: `1px solid ${BORDER}`, textAlign: 'center' }}>
                  <Statistic
                    title={<span style={{ color: TEXT_SEC }}>年化收益</span>}
                    value={result.annualizedReturn ?? '—'}
                    precision={2}
                    suffix={result.annualizedReturn == null ? '' : '%'}
                    valueStyle={{
                      color: result.annualizedReturn == null ? TEXT : (result.annualizedReturn >= 0 ? COLOR_UP : COLOR_DOWN),
                      fontSize: 24,
                    }}
                  />
                </Card>
              </Col>
              <Col span={6}>
                <Card style={{ background: CARD_BG, border: `1px solid ${BORDER}`, textAlign: 'center' }}>
                  <Statistic
                    title={<Tooltip title="按权益日收益年化计算，无风险利率取 0">夏普比率</Tooltip>}
                    value={result.sharpeRatio ?? '—'}
                    precision={2}
                    valueStyle={{
                      color: result.sharpeRatio == null ? TEXT : (result.sharpeRatio >= 1 ? COLOR_UP : COLOR_DOWN),
                      fontSize: 24,
                    }}
                  />
                </Card>
              </Col>
              <Col span={6}>
                <Card style={{ background: CARD_BG, border: `1px solid ${BORDER}`, textAlign: 'center' }}>
                  <Statistic
                    title={<span style={{ color: TEXT_SEC }}>胜率</span>}
                    value={result.winRate}
                    precision={1}
                    suffix="%"
                    valueStyle={{ color: result.winRate >= 50 ? COLOR_UP : COLOR_DOWN, fontSize: 24 }}
                  />
                  <div style={{ color: TEXT_SEC, fontSize: 11 }}>
                    已平仓 {result.totalTrades} 笔
                  </div>
                </Card>
              </Col>
              <Col span={6}>
                <Card style={{ background: CARD_BG, border: `1px solid ${BORDER}`, textAlign: 'center' }}>
                  <Statistic
                    title={<Tooltip title="总盈利 / 总亏损；无亏损交易时数学上无定义，显示 —">盈亏比</Tooltip>}
                    value={result.profitFactor ?? '—'}
                    precision={2}
                    valueStyle={{
                      color: result.profitFactor == null ? TEXT : (result.profitFactor >= 1.5 ? COLOR_UP : COLOR_DOWN),
                      fontSize: 24,
                    }}
                  />
                </Card>
              </Col>
            </Row>

            {/* 资金与样本 */}
            <Row gutter={[16, 16]} style={{ marginBottom: 16 }}>
              <Col xs={24} sm={12} xl={6}>
                <Card style={{ background: CARD_BG, border: `1px solid ${BORDER}`, textAlign: 'center' }}>
                  <Statistic
                    title={<span style={{ color: TEXT_SEC }}>初始资金</span>}
                    value={result.initialCapital}
                    precision={2}
                    prefix="¥"
                    valueStyle={{ color: TEXT, fontSize: 20 }}
                  />
                </Card>
              </Col>
              <Col xs={24} sm={12} xl={6}>
                <Card style={{ background: CARD_BG, border: `1px solid ${BORDER}`, textAlign: 'center' }}>
                  <Statistic
                    title={<span style={{ color: TEXT_SEC }}>最终资产</span>}
                    value={result.finalValue}
                    precision={2}
                    prefix="¥"
                    valueStyle={{ color: result.finalValue >= result.initialCapital ? COLOR_UP : COLOR_DOWN, fontSize: 20 }}
                  />
                </Card>
              </Col>
              <Col xs={12} xl={6}>
                <Card style={{ background: CARD_BG, border: `1px solid ${BORDER}`, textAlign: 'center' }}>
                  <Statistic
                    title={<span style={{ color: TEXT_SEC }}>盈亏笔数</span>}
                    value={`${result.winningTrades} / ${result.losingTrades}`}
                    valueStyle={{ color: TEXT, fontSize: 20 }}
                  />
                </Card>
              </Col>
              <Col xs={12} xl={6}>
                <Card style={{ background: CARD_BG, border: `1px solid ${BORDER}`, textAlign: 'center' }}>
                  <Statistic
                    title={<span style={{ color: TEXT_SEC }}>回测交易日</span>}
                    value={result.totalDays ?? '—'}
                    suffix={result.totalDays == null ? '' : '天'}
                    valueStyle={{ color: TEXT, fontSize: 20 }}
                  />
                </Card>
              </Col>
            </Row>

            {/* 数据源 / 口径说明 / 告警 —— 诚实披露，不让用户误读 */}
            <Alert
              type={result.warnings?.length ? 'warning' : 'info'}
              showIcon
              message="回测口径说明"
              description={
                <div style={{ color: TEXT_SEC, fontSize: 12 }}>
                  {result.note && <div>· {result.note}</div>}
                  {result.warnings?.map((w, i) => <div key={i}>· {w}</div>)}
                  {result.source && <div>· 行情数据源：{result.source}</div>}
                  <div>· {settlementNote(result)}</div>
                </div>
              }
              style={{ background: CARD_BG, border: `1px solid ${BORDER}`, marginBottom: 16 }}
            />

            {/* 权益曲线 */}
            <Card 
              title={<span style={{ color: TEXT }}>📈 权益曲线</span>}
              style={{ background: CARD_BG, border: `1px solid ${BORDER}`, marginBottom: 16 }}
              bodyStyle={{ padding: '16px' }}
            >
              {result.equityCurve && result.equityCurve.length > 0 ? (
                <div>
                  <div style={{ 
                    display: 'flex', 
                    alignItems: 'flex-end', 
                    gap: 1, 
                    height: 150, 
                    padding: '0 4px',
                    background: BG,
                    borderRadius: 8,
                    overflow: 'hidden'
                  }}>
                    {result.equityCurve.map((p, i) => {
                      const maxVal = Math.max(...result.equityCurve.map(e => e.value));
                      const minVal = Math.min(...result.equityCurve.map(e => e.value));
                      const range = maxVal - minVal || 1;
                      const height = ((p.value - minVal) / range) * 100;
                      const isProfit = p.value >= result.initialCapital;
                      return (
                        <Tooltip key={i} title={`${p.date}: ${money.format(p.value)}`}>
                          <div
                            style={{
                              flex: 1,
                              height: `${Math.max(height, 2)}%`,
                              background: isProfit ? COLOR_UP : COLOR_DOWN,
                              opacity: 0.8,
                              borderRadius: '1px 1px 0 0',
                              minWidth: 2,
                            }}
                          />
                        </Tooltip>
                      );
                    })}
                  </div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: TEXT_SEC, marginTop: 8 }}>
                    <span>{result.equityCurve[0]?.date}</span>
                    <span>{result.equityCurve[result.equityCurve.length - 1]?.date}</span>
                  </div>
                </div>
              ) : (
                <EmptyState title="暂无权益数据" />
              )}
            </Card>

            {/* 交易记录 */}
            <Card 
              title={<span style={{ color: TEXT }}>📋 交易记录</span>}
              style={{ background: CARD_BG, border: `1px solid ${BORDER}` }}
              bodyStyle={{ padding: '16px' }}
            >
              <Table
                dataSource={result.trades?.slice(-20) || []}
                rowKey={(r, i) => `${r.date}-${i}`}
                size="small"
                pagination={false}
                style={{ background: 'transparent' }}
                columns={[
                  { 
                    title: '日期', 
                    dataIndex: 'date', 
                    width: 120,
                    render: (d: string) => <span style={{ color: TEXT_SEC }}>{d?.slice(0, 10)}</span>
                  },
                  { 
                    title: '类型', 
                    dataIndex: 'type', 
                    width: 80,
                    render: (t: string) => (
                      <Tag color={t === 'buy' ? 'red' : 'green'}>
                        {t === 'buy' ? '买入' : '卖出'}
                      </Tag>
                    )
                  },
                  { 
                    title: '价格', 
                    dataIndex: 'price', 
                    width: 100,
                    render: (p: number) => <span style={{ color: TEXT, fontFamily: 'monospace' }}>{p?.toFixed(2)}</span>
                  },
                  { 
                    title: '数量', 
                    dataIndex: 'quantity', 
                    width: 100,
                    render: (q: number) => <span style={{ color: TEXT }}>{q}</span>
                  },
                  { 
                    title: '金额', 
                    dataIndex: 'amount', 
                    width: 120,
                    render: (a: number) => <span style={{ color: TEXT }}>{money.format(a)}</span>
                  },
                  { 
                    title: '原因', 
                    dataIndex: 'reason', 
                    ellipsis: true,
                    render: (r: string) => <span style={{ color: TEXT_SEC }}>{r}</span>
                  },
                ]}
              />
            </Card>
          </>
        )}
      </div>
    </div>
  );
};

export default BacktestPage;
