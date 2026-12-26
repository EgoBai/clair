/**
 * 策略回测仪表盘 v2 📊
 * 支持多策略选择 + 参数配置 + 深色主题
 */

import React, { useState } from 'react';
import { 
  Input, InputNumber, Button, Card, Tag, Typography, Table, 
  Select, Tooltip, message, Row, Col, Statistic, DatePicker, Alert
} from 'antd';
import dayjs, { type Dayjs } from 'dayjs';
import { LoadingState, EmptyState } from '../components/Common/StateComponents';
import { 
  SearchOutlined, TrophyOutlined,
  LineChartOutlined, ThunderboltOutlined,
  FundOutlined, BarChartOutlined, CalendarOutlined
} from '@ant-design/icons';
import { apiFetch } from '../utils/api';
import { statusFromFailure } from '../services/apiGateway';
import { readDataSource, type ApiStatus } from '../utils/apiStatus';
import { ApiStatusNotice } from '../components/Common/ApiStatusNotice';
import { statusToDataSource, useSyncPageDataSource } from '../utils/pageDataSource';
import { useGamificationStore } from '../store/useGamificationStore';
// RangePicker 弹层（portal 到 body）的暗色适配，避免在深色页面弹出白底日历
import '../styles/antd-picker-dark.css';
// BacktestResult 已下沉到 leaf 类型层（消除 utils -> pages 越层依赖），此处仅为兼容既有消费方 re-export
import type { BacktestResult } from '../types/backtest';

export type { BacktestResult } from '../types/backtest';

const { Title, Text } = Typography;
const { Option } = Select;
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
  { id: 'ma_cross', name: '均线交叉', icon: <LineChartOutlined />, description: 'MA5/MA20金叉死叉', color: '#3b82f6' },
  { id: 'rsi_reversal', name: 'RSI策略', icon: <FundOutlined />, description: '超买超卖反转', color: '#8b5cf6' },
  { id: 'macd_trend', name: 'MACD策略', icon: <BarChartOutlined />, description: 'MACD金叉死叉', color: '#f59e0b' },
  { id: 'breakout', name: '布林带策略', icon: <ThunderboltOutlined />, description: '布林带突破', color: 'var(--color-down)' },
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

const BacktestPage: React.FC = () => {
  const [symbol, setSymbol] = useState('');
  const [strategy, setStrategy] = useState<string>('ma_cross');
  const [dateRange, setDateRange] = useState<[Dayjs, Dayjs]>(DEFAULT_RANGE);
  // A股1手=100股，高价股（如茅台1手≈15万）需要足够本金，默认 100 万
  const [initialCapital, setInitialCapital] = useState<number>(1000000);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<BacktestResult | null>(null);
  const [error, setError] = useState('');
  /** `/api/backtest/run` 的失败形态：未部署 / 数据不足 / 真失败 */
  const [runStatus, setRunStatus] = useState<ApiStatus | null>(null);
  useSyncPageDataSource(loading ? null : statusToDataSource(runStatus));

  /**
   * 区间前置校验 — 返回错误文案，null 表示通过。
   * 与后端 backtest-routes.ts 的规则一致，前端先拦一道减少无效请求。
   */
  const validateRange = (range: [Dayjs, Dayjs] | null): string | null => {
    if (!range || !range[0] || !range[1]) return '请选择回测区间';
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
    const invalid = validateRange(dateRange);
    if (invalid) {
      setError(invalid);
      message.warning(invalid);
      return;
    }

    setLoading(true);
    setError('');
    setRunStatus(null);
    const startDate = dateRange[0].format('YYYY-MM-DD');
    const endDate = dateRange[1].format('YYYY-MM-DD');

    try {
      const resp = await apiFetch('/api/backtest/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ 
          symbol: symbol.trim(),
          strategy: strategy,
          startDate,
          endDate,
          initialCapital,
        })
      });
      // 只标注 data 的形状，其余字段（success/error/details）保持 any，
      // 否则下面 data.details || data.error 会被收窄成 {} 而报 TS2345
      const data = await resp.json() as { data?: BacktestResult } & Record<string, any>;
      // 区间披露字段由后端附在 data 内（实测确认）；data ?? 顶层 兼容其它摆放方式
      const payload = (data.data ?? data) as BacktestResult;

      if (readDataSource(data) === 'unavailable') {
        const reason = data.details || data.error || data.message || '回测数据源暂不可用';
        setResult(null);
        setError(reason);
        setRunStatus({ kind: 'unavailable', reason });
        return;
      }

      if (data.success && payload) {
        setResult(payload);
        setRunStatus({ kind: 'ok' });
        return;
      }

      // 后端明确拒绝（区间无效 / 数据不足 / 参数非法）→ 如实展示原因，
      // 不用演示数据掩盖，否则用户会误以为回测成功。
      const reason = data.details || data.error || '回测失败';
      setResult(null);
      setError(reason);
      message.error(reason);
      if (data.error === 'Not found') {
        // Worker 未挂载 /api/backtest/run 的形态就是这条 body，
        // 但 apiFetch 已经把它拍平成字符串抛出，此处显式补回结构。
        setRunStatus({ kind: 'not-deployed', httpStatus: 404, endpoint: '/api/backtest/run' });
      }
    } catch (e) {
      // 网络层失败（后端未启动）→ 如实置空，绝不回填演示数据
      setResult(null);
      setRunStatus(statusFromFailure(e, '/api/backtest/run'));
      setError('回测服务暂不可用（后端未就绪或网络异常），请稍后重试');
      message.error('回测服务暂不可用');
      console.error('回测请求失败:', e);
    } finally {
      setLoading(false);
      // 游戏化埋点：运行回测事件（backtest_run）
      useGamificationStore.getState().track('backtest_run');
    }
  };

  const _formatPct = (v: number) => {
    const sign = v >= 0 ? '+' : '';
    return { text: `${sign}${v.toFixed(2)}%`, color: v >= 0 ? COLOR_UP : COLOR_DOWN };
  };

  const formatMoney = (v: number) => {
    return new Intl.NumberFormat('zh-CN', { style: 'currency', currency: 'CNY' }).format(v);
  };

  // 获取当前策略信息
  const currentStrategy = STRATEGIES.find(s => s.id === strategy);
  const requestedRange = result?.requestedRange;
  const actualRange = result?.actualRange;
  const hasRangeMismatch = Boolean(
    requestedRange
    && actualRange
    && (requestedRange.start !== actualRange.start || requestedRange.end !== actualRange.end),
  );
  // truncated=false 也可能是「数据起点晚于请求起点」（实测存在），不能用它单独判否
  const rangeTruncated = Boolean(actualRange?.truncated);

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
                onClick={() => setStrategy(s.id)}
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
              onChange={e => setSymbol(e.target.value)}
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
            <RangePicker
              value={dateRange}
              onChange={(v) => {
                if (v && v[0] && v[1]) {
                  setDateRange([v[0], v[1]]);
                  setError('');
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
              style={{ flex: '0 1 280px', background: BG, borderColor: BORDER }}
            />
            <Tooltip title="A股最小交易单位为 1 手（100 股），本金需至少够买 1 手，否则买入信号会被放弃">
              <InputNumber
                value={initialCapital}
                onChange={(v) => setInitialCapital(Number(v) || 1000000)}
                min={10000}
                max={100000000000}
                step={100000}
                formatter={(v) => `¥ ${v ?? ''}`.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}
                parser={(v) => Number(String(v ?? '').replace(/[^\d]/g, ''))}
                style={{ flex: '0 1 170px', background: BG, borderColor: BORDER, color: TEXT }}
              />
            </Tooltip>
            <Button 
              type="primary" 
              onClick={runBacktest} 
              loading={loading} 
              disabled={!!rangeError}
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

        {/* 形态级解释：先把「为什么没跑起来」说清楚（未部署 ≠ 失败 ≠ 无数据） */}
        {runStatus && !loading && (
          <ApiStatusNotice status={runStatus} moduleName="策略回测" style={{ marginBottom: 16 }} />
        )}

        {/* 错误信息 — 如实展示后端拒绝原因（区间过短/无数据等），不静默兜底 */}
        {error && !loading && (
          <Alert
            type="error"
            showIcon
            message="回测未能执行"
            description={
              <div style={{ color: TEXT_SEC }}>
                <div style={{ marginBottom: 6 }}>{error}</div>
                <div style={{ fontSize: 12 }}>可尝试：扩大回测区间、更换股票代码，或选择上方的快捷区间。</div>
              </div>
            }
            style={{ background: CARD_BG, border: `1px solid ${BORDER}`, marginBottom: 16 }}
          />
        )}

        {/* 回测结果 */}
        {result && !loading && (
          <>
            {/* 后端 K 线条数上限可能截断请求区间；仅在实际覆盖范围不一致时警示 */}
            {hasRangeMismatch && requestedRange && actualRange && (
              <Alert
                type="warning"
                showIcon
                message={rangeTruncated
                  ? '区间已截断：回测未覆盖完整请求范围'
                  : '区间未覆盖完整：实际回测区间与请求不一致'}
                description={
                  <div style={{ color: TEXT_SEC, fontSize: 13 }}>
                    <div>
                      你请求的是 {requestedRange.start} ~ {requestedRange.end}，
                      实际仅回测到 {actualRange.start} ~ {actualRange.end}。
                      该结果仅代表实际覆盖区间，结论不代表完整请求区间。
                    </div>
                    {result.rangeNote && (
                      <div style={{ marginTop: 6 }}>后端说明：{result.rangeNote}</div>
                    )}
                  </div>
                }
                style={{
                  background: 'rgba(245, 158, 11, 0.08)',
                  border: '1px solid var(--color-warning, #F59E0B)',
                  marginBottom: 16,
                }}
              />
            )}

            {/* 策略信息 */}
            <Card 
              title={
                <span style={{ color: TEXT }}>
                  {currentStrategy?.icon} {currentStrategy?.name} - {result.symbol}
                </span>
              }
              style={{ background: CARD_BG, border: `1px solid ${BORDER}`, marginBottom: 16 }}
              bodyStyle={{ padding: '16px' }}
            >
              <div style={{ color: TEXT_SEC, fontSize: 13 }}>
                回测区间: {result.startDate} 至 {result.endDate} | 共 {result.totalDays} 个交易日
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
                    {result.winningTrades}/{result.totalTrades} 笔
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
            <Row gutter={16} style={{ marginBottom: 16 }}>
              <Col span={6}>
                <Card style={{ background: CARD_BG, border: `1px solid ${BORDER}`, textAlign: 'center' }}>
                  <Statistic
                    title={<span style={{ color: TEXT_SEC }}>初始资金</span>}
                    value={result.initialCapital}
                    precision={0}
                    prefix="¥"
                    valueStyle={{ color: TEXT, fontSize: 20 }}
                  />
                </Card>
              </Col>
              <Col span={6}>
                <Card style={{ background: CARD_BG, border: `1px solid ${BORDER}`, textAlign: 'center' }}>
                  <Statistic
                    title={<span style={{ color: TEXT_SEC }}>最终资产</span>}
                    value={result.finalValue}
                    precision={0}
                    prefix="¥"
                    valueStyle={{ color: result.finalValue >= result.initialCapital ? COLOR_UP : COLOR_DOWN, fontSize: 20 }}
                  />
                </Card>
              </Col>
              <Col span={6}>
                <Card style={{ background: CARD_BG, border: `1px solid ${BORDER}`, textAlign: 'center' }}>
                  <Statistic
                    title={<span style={{ color: TEXT_SEC }}>盈亏笔数</span>}
                    value={`${result.winningTrades} / ${result.losingTrades}`}
                    valueStyle={{ color: TEXT, fontSize: 20 }}
                  />
                </Card>
              </Col>
              <Col span={6}>
                <Card style={{ background: CARD_BG, border: `1px solid ${BORDER}`, textAlign: 'center' }}>
                  <Statistic
                    title={<span style={{ color: TEXT_SEC }}>回测交易日</span>}
                    value={result.totalDays}
                    suffix="天"
                    valueStyle={{ color: TEXT, fontSize: 20 }}
                  />
                </Card>
              </Col>
            </Row>

            {/* 数据源 / 口径说明 / 告警 —— 诚实披露，不让用户误读 */}
            {(result.note || (result.warnings && result.warnings.length > 0) || result.source) && (
              <Alert
                type={result.warnings && result.warnings.length > 0 ? 'warning' : 'info'}
                showIcon
                message="回测口径说明"
                description={
                  <div style={{ color: TEXT_SEC, fontSize: 12 }}>
                    {result.note && <div>· {result.note}</div>}
                    {(result.warnings || []).map((w, i) => <div key={i}>· {w}</div>)}
                    {result.source && <div>· 行情数据源：{result.source}（真实历史日K，前复权）</div>}
                    <div>· 交易规则：收盘价成交、整手买入、全仓进出、期末强制平仓；未计入手续费与滑点</div>
                  </div>
                }
                style={{ background: CARD_BG, border: `1px solid ${BORDER}`, marginBottom: 16 }}
              />
            )}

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
                        <Tooltip key={i} title={`${p.date}: ${formatMoney(p.value)}`}>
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
                    render: (a: number) => <span style={{ color: TEXT }}>{formatMoney(a)}</span>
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
