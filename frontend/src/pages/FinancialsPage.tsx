/**
 * 财务报表可视化页面
 * 资产负债表 / 利润表 / 现金流量表
 * 参考 Wind / Bloomberg 数据展示风格
 */

import { useState, useEffect, useRef } from 'react';
import logger from '../utils/logger';
import { apiService } from '../services/api';
import { useParams } from 'react-router-dom';
import { Breadcrumb, Card, Tabs, Table, Row, Col, Statistic, Tag, Spin, Alert, Progress, Descriptions, List, Divider, Button } from 'antd';
import { ArrowUpOutlined, ArrowDownOutlined, WarningOutlined, RobotOutlined, CompassOutlined, StockOutlined } from '@ant-design/icons';
import { computeFinancialInsight, type FinancialInsight } from '../utils/financialInsightDemo';
import { ErrorState } from '../components/Common/StateComponents';
import { DataSourceBadge } from '../components/discover/DataSourceIndicator';
import { useSyncPageDataSource } from '../utils/pageDataSource';
import {
  BarChart, Bar, LineChart, Line, PieChart, Pie, Cell,
  XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer, Legend,
  RadarChart, PolarGrid, PolarAngleAxis, PolarRadiusAxis, Radar,
} from 'recharts';

interface BalanceSheet {
  symbol: string;
  period: string;
  totalAssets: number;
  currentAssets: number;
  nonCurrentAssets: number;
  cash: number;
  accountsReceivable: number;
  inventory: number;
  fixedAssets: number;
  totalLiabilities: number;
  currentLiabilities: number;
  totalEquity: number;
  currentRatio: number;
  debtToAssetRatio: number;
}

interface IncomeStatement {
  symbol: string;
  period: string;
  totalRevenue: number;
  operatingCost: number;
  /** 单位：元。null = 无营业成本口径（银行/保险） */
  grossProfit: number | null;
  operatingProfit: number;
  netProfit: number;
  /** 归母净利润（元）。用于「归母净利率」口径的逐期计算 */
  parentNetProfit: number;
  eps: number;
  /** 毛利率（%）。null = 无营业成本口径，不能现算 */
  grossMargin: number | null;
  /**
   * 利润表自算净利率（%）= 净利润(含少数股东)/营业总收入。
   * **不用于展示**：全站净利率统一归母口径（见下面的 parentNetMargin 派生序列）。
   */
  netMargin: number;
  /** 利润表端恒为 null：ROE 唯一可信来源是 summary.indicators.roe */
  roe: null;
  roa: null;
}

interface CashFlow {
  symbol: string;
  period: string;
  /** 以下金额单位均为「元」（东财现金流量表原始口径） */
  netOperatingCashFlow: number;
  netInvestingCashFlow: number;
  netFinancingCashFlow: number;
  netCashFlow: number;
  freeCashFlow: number;
  /** 经营现金流/净利润 × 100，**百分数**（72.12 表示 72.12%，不是倍数 72.12x） */
  operatingCashToNetProfit: number;
}

interface FinancialSummary {
  balanceSheet: BalanceSheet;
  incomeStatement: IncomeStatement;
  cashFlow: CashFlow;
  indicators: {
    /** 毛利率（%）。null = 该标的无此口径（银行/保险无营业成本） */
    grossMargin: number | null;
    /** **归母净利率**（%）。null = 营收缺失，不可算 */
    netMargin: number | null;
    roe: number;
    roa: number;
    currentRatio: number;
    debtToAssetRatio: number;
    revenueGrowth: number;
    profitGrowth: number;
  };
}

const COLORS = ['#1890ff', '#52c41a', '#faad14', '#ff4d4f', '#722ed1', '#13c2c2'];

/** 金额格式化。**入参单位：元**（后端三表金额均为元），输出带中文量级后缀 */
function formatMoney(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs >= 1e12) return `${(value / 1e12).toFixed(2)}万亿`;
  if (abs >= 1e8) return `${(value / 1e8).toFixed(2)}亿`;
  if (abs >= 1e4) return `${(value / 1e4).toFixed(2)}万`;
  return `${value.toFixed(2)}元`;
}

/** 元 → 亿元（配合 Statistic suffix="亿" 使用，避免出现「61522204989 亿」） */
function toYi(value: number | null | undefined): number | null {
  if (value === null || value === undefined || !Number.isFinite(value)) return null;
  return value / 1e8;
}

/** 百分比/倍率类指标缺失时的占位，不用 0 冒充真实值 */
function pctOrDash(value: number | null | undefined): string | number {
  return value === null || value === undefined ? '—' : value;
}

export default function FinancialsPage() {
  const { symbol } = useParams<{ symbol?: string }>();
  const targetSymbol = symbol || '600519';
  const [loading, setLoading] = useState(true);
  const [summary, setSummary] = useState<FinancialSummary | null>(null);
  const [balanceHistory, setBalanceHistory] = useState<BalanceSheet[]>([]);
  const [incomeHistory, setIncomeHistory] = useState<IncomeStatement[]>([]);
  const [cashFlowHistory, setCashFlowHistory] = useState<CashFlow[]>([]);
  const [activeTab, setActiveTab] = useState('summary');
  // 部分失败原因：区分「后端返回空财报」与「请求失败」，缺失表名如实列出，不补 0
  const [loadError, setLoadError] = useState<string | null>(null);
  const [failedTables, setFailedTables] = useState<string[]>([]);
  const financialsPageDs = loading
    ? null
    : !summary
      ? 'unavailable'
      : !summary.balanceSheet || !summary.incomeStatement || !summary.cashFlow || !summary.indicators || failedTables.length > 0
        ? 'partial'
        : 'real';
  useSyncPageDataSource(financialsPageDs);

  const sequence=useRef(0);
  useEffect(() => {
    loadData();
    return ()=>{sequence.current++;};
  }, [targetSymbol]);

  const loadData = async () => {
    const request=++sequence.current;
    setLoading(true);
    setLoadError(null);
    setFailedTables([]);
    let summaryData: FinancialSummary | null = null;
    let bs: BalanceSheet[] = [];
    let is: IncomeStatement[] = [];
    let cf: CashFlow[] = [];
    const failed: string[] = [];
    try {
      // 逐表记账：单表失败不应让另外三表一起消失，也不能把失败说成「没有财报」
      const results = await Promise.allSettled([
        apiService.get<FinancialSummary>('/financials/summary', { symbol: targetSymbol }),
        apiService.get<{ periods: BalanceSheet[] }>('/financials/balance-sheet', { symbol: targetSymbol, periods: 4 }),
        apiService.get<{ periods: IncomeStatement[] }>('/financials/income-statement', { symbol: targetSymbol, periods: 4 }),
        apiService.get<{ periods: CashFlow[] }>('/financials/cash-flow', { symbol: targetSymbol, periods: 4 }),
      ]);
      const [summaryRes, bsRes, isRes, cfRes] = results;

      if (summaryRes.status === 'fulfilled' && summaryRes.value.success && summaryRes.value.data) {
        summaryData = summaryRes.value.data;
      } else {
        failed.push('财务摘要');
      }
      if (bsRes.status === 'fulfilled' && bsRes.value.success) {
        bs = Array.isArray(bsRes.value.data?.periods) ? bsRes.value.data.periods : [];
      } else {
        failed.push('资产负债表');
      }
      if (isRes.status === 'fulfilled' && isRes.value.success) {
        is = Array.isArray(isRes.value.data?.periods) ? isRes.value.data.periods : [];
      } else {
        failed.push('利润表');
      }
      if (cfRes.status === 'fulfilled' && cfRes.value.success) {
        cf = Array.isArray(cfRes.value.data?.periods) ? cfRes.value.data.periods : [];
      } else {
        failed.push('现金流量表');
      }
    } catch (error) {
      logger.error('加载财务数据失败:', error);
      failed.push('财务数据');
    } finally {
      // 诚实数据红线：缺失的表如实置空，绝不回填演示数据或补 0
      if (sequence.current===request) {
        setSummary(summaryData);
        setBalanceHistory(bs);
        setIncomeHistory(is);
        setCashFlowHistory(cf);
        setFailedTables(failed);
        setLoadError(failed.length ? `以下数据加载失败：${failed.join('、')}` : null);
        setLoading(false);
      }
    }
  };

  if (loading) return <div style={{ textAlign: 'center', padding: 100 }}><Spin size="large" tip="加载财务数据..." /></div>;
  if (!summary) {
    return (
      <div style={{ padding: 16 }}>
        <DataSourceBadge state={{ kind: 'unavailable', updatedAt: null, error: loadError ?? '无法加载财务数据' }} />
        <ErrorState message={loadError ?? '无法加载财务数据'} onRetry={loadData} />
      </div>
    );
  }
  // summary 为「空对象/字段不全」（接口降级）时不硬算洞察与结构图，如实提示，绝不填 0 冒充
  if (!summary.balanceSheet || !summary.incomeStatement || !summary.cashFlow || !summary.indicators) {
    return (
      <div style={{ padding: 16 }}>
        <DataSourceBadge state={{ kind: 'partial', updatedAt: null, error: loadError ?? undefined }} />
        <Alert
          type="warning"
          showIcon
          message="接口未取到完整财务三表数据"
          description={`${loadError ? loadError + '。' : ''}后端返回的财务摘要缺少资产负债表 / 利润表 / 现金流量表 / 指标之一，页面已如实置空，不做任何估算填充。`}
          action={<Button size="small" onClick={loadData}>重试</Button>}
        />
      </div>
    );
  }

  const { balanceSheet, incomeStatement, cashFlow, indicators } = summary;
  const periods = incomeHistory.map(i=>i.period).sort();
  const aligned = periods.length>=2 && periods[periods.length-1]===balanceSheet.period &&
    periods.every((p,i)=>i===0 || Number(p.slice(0,4))===Number(periods[i-1].slice(0,4))+1)
    && [balanceHistory,cashFlowHistory].every(rows=>rows.map(r=>r.period).sort().join()===periods.join());
  // 只在同年、字段齐全时生成趋势。接口按新到旧返回，趋势计算需要从旧到新。
  const safe=aligned && [indicators.roe,indicators.profitGrowth,indicators.revenueGrowth,
    indicators.netMargin,incomeStatement.netProfit,incomeStatement.totalRevenue,
    balanceSheet.totalEquity,balanceSheet.currentRatio,balanceSheet.currentAssets,balanceSheet.currentLiabilities,
    cashFlow.netOperatingCashFlow,cashFlow.operatingCashToNetProfit,
    ...incomeHistory.flatMap(i=>[i.totalRevenue,i.netProfit,i.parentNetProfit]),
    ...balanceHistory.flatMap(b=>[b.debtToAssetRatio,b.currentRatio]),
    ...cashFlowHistory.map(c=>c.operatingCashToNetProfit)].every(Number.isFinite)
    && incomeHistory.every(i=>i.totalRevenue>0);
  const ordered=<T extends {period:string}>(items:T[])=>[...items].sort((a,b)=>a.period.localeCompare(b.period));
  const insight=safe ? computeFinancialInsight(summary,ordered(incomeHistory),ordered(balanceHistory),ordered(cashFlowHistory),false) : null;
  const parts = [
    { name:'现金',value:balanceSheet.cash },
    { name:'应收账款',value:balanceSheet.accountsReceivable },
    { name:'存货',value:balanceSheet.inventory },
    { name:'固定资产',value:balanceSheet.fixedAssets },
  ];
  const complete=parts.every(p=>Number.isFinite(p.value) && p.value>=0) && balanceSheet.totalAssets>0;
  const rest=complete ? balanceSheet.totalAssets-parts.reduce((sum,p)=>sum+p.value,0) : null;
  const assetComposition=rest!=null && rest>=0 ? [...parts,{name:'其他',value:rest}]:[];
  const cashFlowData = ordered(cashFlowHistory).map(cf => ({
    period: cf.period,
    经营现金流: cf.netOperatingCashFlow,
    投资现金流: cf.netInvestingCashFlow,
    筹资现金流: cf.netFinancingCashFlow,
  }));

  // 归母净利率逐期序列（%）：归母净利润 / 营业总收入。
  // 全站唯一净利率口径；营收缺失的期次为 null（图表断点，不补 0）。
  const incomeHistoryWithMargin = incomeHistory.map((is) => ({
    ...is,
    parentNetMargin: is.totalRevenue > 0 && Number.isFinite(is.parentNetProfit) ? +((is.parentNetProfit / is.totalRevenue) * 100).toFixed(2) : null,
  }));

  // 盈利能力雷达图（null = 该标的本期无此口径，直接剔除该维度，不画成 0）
  const radarData = [
    { metric: 'ROE', value: indicators.roe, fullMark: 30 },
    { metric: '毛利率', value: indicators.grossMargin, fullMark: 60 },
    { metric: '归母净利率', value: indicators.netMargin, fullMark: 40 },
    { metric: 'ROA', value: indicators.roa, fullMark: 15 },
    { metric: '收入增长', value: indicators.revenueGrowth, fullMark: 30 },
    { metric: '利润增长', value: indicators.profitGrowth, fullMark: 40 },
  ].filter((d): d is { metric: string; value: number; fullMark: number } => d.value !== null);

  // 资产负债表表格
  const bsColumns = [
    { title: '项目', dataIndex: 'label', key: 'label', width: 180 },
    ...balanceHistory.map(bs => ({
      title: bs.period,
      dataIndex: bs.period,
      key: bs.period,
      align: 'right' as const,
      render: (v: number) => formatMoney(v),
    })),
  ];

  const bsTableData = [
    { label: '总资产', ...Object.fromEntries(balanceHistory.map(bs => [bs.period, bs.totalAssets])) },
    { label: '流动资产', ...Object.fromEntries(balanceHistory.map(bs => [bs.period, bs.currentAssets])) },
    { label: '货币资金', ...Object.fromEntries(balanceHistory.map(bs => [bs.period, bs.cash])) },
    { label: '应收账款', ...Object.fromEntries(balanceHistory.map(bs => [bs.period, bs.accountsReceivable])) },
    { label: '存货', ...Object.fromEntries(balanceHistory.map(bs => [bs.period, bs.inventory])) },
    { label: '固定资产', ...Object.fromEntries(balanceHistory.map(bs => [bs.period, bs.fixedAssets])) },
    { label: '总负债', ...Object.fromEntries(balanceHistory.map(bs => [bs.period, bs.totalLiabilities])) },
    { label: '流动负债', ...Object.fromEntries(balanceHistory.map(bs => [bs.period, bs.currentLiabilities])) },
    { label: '股东权益', ...Object.fromEntries(balanceHistory.map(bs => [bs.period, bs.totalEquity])) },
  ].map((item, i) => ({ ...item, key: i }));

  // 利润表表格
  const incomeColumns = [
    { title: '项目', dataIndex: 'label', key: 'label', width: 180 },
    ...incomeHistory.map(is => ({
      title: is.period,
      dataIndex: is.period,
      key: is.period,
      align: 'right' as const,
      render: (v: number) => formatMoney(v),
    })),
  ];

  const incomeTableData = [
    { label: '营业收入', ...Object.fromEntries(incomeHistory.map(is => [is.period, is.totalRevenue])) },
    { label: '营业成本', ...Object.fromEntries(incomeHistory.map(is => [is.period, is.operatingCost])) },
    { label: '毛利润', ...Object.fromEntries(incomeHistory.map(is => [is.period, is.grossProfit])) },
    { label: '营业利润', ...Object.fromEntries(incomeHistory.map(is => [is.period, is.operatingProfit])) },
    { label: '净利润', ...Object.fromEntries(incomeHistory.map(is => [is.period, is.netProfit])) },
    { label: '每股收益(EPS)', ...Object.fromEntries(incomeHistory.map(is => [is.period, is.eps])) },
  ].map((item, i) => ({ ...item, key: i }));

  const tabItems = [
    {
      key: 'summary',
      label: '财务摘要',
      children: (
        <>
          <p>年报期末 {balanceSheet.period} · 东方财富 F10 与主要财务指标 · 缺项以横线表示</p>
          <Row gutter={[16, 16]} style={{ marginBottom: 24 }}>
            <Col xs={12} sm={8} md={6}>
              <Card size="small">
                {/* ROE 唯一口径：summary.indicators.roe（东财加权净资产收益率）。利润表端 roe 恒为 null */}
                <Statistic title="ROE" value={pctOrDash(indicators.roe)} precision={2} suffix={indicators.roe==null?"":"%"} valueStyle={{ color: indicators.roe==null?undefined:indicators.roe > 10 ? '#52c41a' : '#ff4d4f' }} />
              </Card>
            </Col>
            <Col xs={12} sm={8} md={6}>
              <Card size="small">
                {/* 毛利率口径：东财指标源 XSMLL；银行/保险无营业成本 → null → 显示「—」 */}
                <Statistic title="毛利率" value={pctOrDash(indicators.grossMargin)} precision={2} suffix={indicators.grossMargin==null?"":"%"} valueStyle={{ color: indicators.grossMargin == null ? undefined : indicators.grossMargin > 30 ? '#52c41a' : '#faad14' }} />
              </Card>
            </Col>
            <Col xs={12} sm={8} md={6}>
              <Card size="small">
                {/* 归母口径（东财/同花顺同源），营收缺失时为 null → 显示「—」 */}
                <Statistic title="归母净利率" value={pctOrDash(indicators.netMargin)} precision={2} suffix={indicators.netMargin==null?"":"%"} />
              </Card>
            </Col>
            <Col xs={12} sm={8} md={6}>
              <Card size="small">
                <Statistic title="资产负债率" value={pctOrDash(indicators.debtToAssetRatio)} precision={2} suffix={indicators.debtToAssetRatio==null?"":"%"} valueStyle={{ color: indicators.debtToAssetRatio==null?undefined:indicators.debtToAssetRatio > 60 ? '#ff4d4f' : '#52c41a' }} />
              </Card>
            </Col>
            <Col xs={12} sm={8} md={6}>
              <Card size="small">
                <Statistic title="营业总收入同比" value={pctOrDash(indicators.revenueGrowth)} precision={2} suffix={indicators.revenueGrowth==null?"":"%"} prefix={!indicators.revenueGrowth ? null : indicators.revenueGrowth > 0 ? <ArrowUpOutlined /> : <ArrowDownOutlined />} valueStyle={{ color: indicators.revenueGrowth==null?undefined:indicators.revenueGrowth > 0 ? '#52c41a' : '#ff4d4f' }} />
              </Card>
            </Col>
            <Col xs={12} sm={8} md={6}>
              <Card size="small">
                <Statistic title="归母净利润同比" value={pctOrDash(indicators.profitGrowth)} precision={2} suffix={indicators.profitGrowth==null?"":"%"} prefix={!indicators.profitGrowth ? null : indicators.profitGrowth > 0 ? <ArrowUpOutlined /> : <ArrowDownOutlined />} valueStyle={{ color: indicators.profitGrowth==null?undefined:indicators.profitGrowth > 0 ? '#52c41a' : '#ff4d4f' }} />
              </Card>
            </Col>
            <Col xs={12} sm={8} md={6}>
              <Card size="small">
                {/* 银行/保险报表不区分流动/非流动，缺失科目被记 0 → 现算必得「0.00 倍」假数，故置「—」 */}
                <Statistic
                  title="流动比率"
                  value={pctOrDash(balanceSheet.currentLiabilities > 0 && Number.isFinite(balanceSheet.currentAssets) ? indicators.currentRatio : null)}
                  precision={2}
                  suffix={balanceSheet.currentLiabilities > 0 && Number.isFinite(balanceSheet.currentAssets) ? '倍' : ''}
                />
              </Card>
            </Col>
            <Col xs={12} sm={8} md={6}>
              <Card size="small">
                <Statistic title="归母净利润/期末资产（未年化）" value={pctOrDash(indicators.roa)} precision={2} suffix={indicators.roa==null?"":"%"} />
              </Card>
            </Col>
          </Row>

          {/* 图表区 */}
          <Row gutter={[16, 16]}>
            <Col xs={24} md={12}>
              <Card title="盈利能力雷达图" size="small">
                <ResponsiveContainer width="100%" height={280}>
                  <RadarChart data={radarData}>
                    <PolarGrid />
                    <PolarAngleAxis dataKey="metric" tick={{ fontSize: 12 }} />
                    <PolarRadiusAxis />
                    <Radar name="指标" dataKey="value" stroke="#1890ff" fill="#1890ff" fillOpacity={0.3} />
                  </RadarChart>
                </ResponsiveContainer>
              </Card>
            </Col>
            <Col xs={24} md={12}>
              <Card title="资产构成" size="small">
                {!assetComposition.length && <span>本期资产分项不全或合计不符</span>}
                <ResponsiveContainer width="100%" height={280}>
                  <PieChart>
                    <Pie data={assetComposition} cx="50%" cy="50%" outerRadius={80} label={({ name, percent }: { name?: string; percent?: number }) => `${name} ${((percent ?? 0) * 100).toFixed(0)}%`} labelLine={false}>
                      {assetComposition.map((_, index) => <Cell key={index} fill={COLORS[index % COLORS.length]} />)}
                    </Pie>
                    <Tooltip formatter={(value) => formatMoney(Number(value))} />
                  </PieChart>
                </ResponsiveContainer>
              </Card>
            </Col>
          </Row>
        </>
      ),
    },
    {
      key: 'balance',
      label: '资产负债表',
      children: (
        <>
          <Table columns={bsColumns} dataSource={bsTableData} pagination={false} size="small" bordered style={{ marginBottom: 24 }} />
          <Card title="主要资产趋势" size="small">
            <ResponsiveContainer width="100%" height={300}>
              <BarChart data={[...balanceHistory].reverse()}>
                <CartesianGrid strokeDasharray="3 3" />
                <XAxis dataKey="period" />
                <YAxis tickFormatter={v => formatMoney(v)} />
                <Tooltip formatter={(value) => formatMoney(Number(value))} />
                <Legend />
                <Bar dataKey="totalAssets" name="总资产" fill="#1890ff" />
                <Bar dataKey="totalLiabilities" name="总负债" fill="#ff4d4f" />
                <Bar dataKey="totalEquity" name="股东权益" fill="#52c41a" />
              </BarChart>
            </ResponsiveContainer>
          </Card>
        </>
      ),
    },
    {
      key: 'income',
      label: '利润表',
      children: (
        <>
          <Table columns={incomeColumns} dataSource={incomeTableData} pagination={false} size="small" bordered style={{ marginBottom: 24 }} />
          <Row gutter={16}>
            <Col xs={24} md={12}>
              <Card title="收入与利润趋势" size="small">
                <ResponsiveContainer width="100%" height={300}>
                  <LineChart data={[...incomeHistory].reverse()}>
                    <CartesianGrid strokeDasharray="3 3" />
                    <XAxis dataKey="period" />
                    <YAxis tickFormatter={v => formatMoney(v)} />
                    <Tooltip formatter={(value) => formatMoney(Number(value))} />
                    <Legend />
                    <Line type="monotone" dataKey="totalRevenue" name="营业收入" stroke="#1890ff" strokeWidth={2} />
                    <Line type="monotone" dataKey="netProfit" name="净利润" stroke="#52c41a" strokeWidth={2} />
                    <Line type="monotone" dataKey="grossProfit" name="毛利润" stroke="#faad14" />
                  </LineChart>
                </ResponsiveContainer>
              </Card>
            </Col>
            <Col xs={24} md={12}>
              <Card title="利润率趋势" size="small">
                <ResponsiveContainer width="100%" height={300}>
                  <LineChart data={[...incomeHistoryWithMargin].reverse()}>
                    <CartesianGrid strokeDasharray="3 3" />
                    <XAxis dataKey="period" />
                    <YAxis tickFormatter={v => `${v}%`} />
                    <Tooltip formatter={(v) => (v === null || v === undefined ? '—' : `${v}%`)} />
                    <Legend />
                    <Line type="monotone" dataKey="grossMargin" name="毛利率" stroke="#1890ff" strokeWidth={2} />
                    {/* 归母净利率（parentNetMargin）替代利润表自算 netMargin：
                        后者含少数股东损益，与卡片/洞察卡的归母口径差 1.7pp，
                        同页并列会出现两个「净利率」 */}
                    <Line type="monotone" dataKey="parentNetMargin" name="归母净利率" stroke="#52c41a" strokeWidth={2} />
                    {/* 利润表端不再提供 ROE（恒 null，见后端 IncomeStatement.roe 注释），
                        此处不画 ROE 折线，避免图例出现一个永远无数据的 ROE 系列 */}
                  </LineChart>
                </ResponsiveContainer>
              </Card>
            </Col>
          </Row>
        </>
      ),
    },
    {
      key: 'cashflow',
      label: '现金流量表',
      children: (
        <>
          {/* 单位：后端 net*CashFlow 为「元」，展示前统一 /1e8 换算成「亿元」，
              否则会出现「61522204989.35 亿」这类量级错乱 */}
          <Row gutter={[16, 16]} style={{ marginBottom: 24 }}>
            <Col xs={8}>
              <Card size="small">
                <Statistic title="经营现金流" value={pctOrDash(toYi(cashFlow.netOperatingCashFlow))} precision={2} suffix={cashFlow.netOperatingCashFlow==null?"":"亿"} valueStyle={{ color: cashFlow.netOperatingCashFlow == null ? undefined : cashFlow.netOperatingCashFlow > 0 ? '#52c41a' : '#ff4d4f' }} />
              </Card>
            </Col>
            <Col xs={8}>
              <Card size="small">
                <Statistic title="投资现金流" value={pctOrDash(toYi(cashFlow.netInvestingCashFlow))} precision={2} suffix={cashFlow.netInvestingCashFlow==null?"":"亿"} />
              </Card>
            </Col>
            <Col xs={8}>
              <Card size="small">
                <Statistic title="筹资现金流" value={pctOrDash(toYi(cashFlow.netFinancingCashFlow))} precision={2} suffix={cashFlow.netFinancingCashFlow==null?"":"亿"} />
              </Card>
            </Col>
          </Row>
          <Card title="现金流趋势" size="small">
            <ResponsiveContainer width="100%" height={300}>
              <BarChart data={cashFlowData}>
                <CartesianGrid strokeDasharray="3 3" />
                <XAxis dataKey="period" />
                <YAxis tickFormatter={v => formatMoney(v)} />
                <Tooltip formatter={(value) => formatMoney(Number(value))} />
                <Legend />
                <Bar dataKey="经营现金流" fill="#1890ff" />
                <Bar dataKey="投资现金流" fill="#faad14" />
                <Bar dataKey="筹资现金流" fill="#ff4d4f" />
              </BarChart>
            </ResponsiveContainer>
          </Card>
        </>
      ),
    },
  ];

  return (
    <div style={{ padding: 16 }}>
      <Breadcrumb
        style={{ marginBottom: 12 }}
        items={[
          { href: '/', title: <><CompassOutlined /> 发掘</> },
          { href: '/stocks', title: <><StockOutlined /> 股票</> },
          { title: `财务三表 · ${targetSymbol}` },
        ]}
      />
      <Row justify="space-between" align="middle" style={{ marginBottom: 16 }}>
        <h2 style={{ margin: 0 }}>📊 财务报表 - {targetSymbol}</h2>
        <span style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <DataSourceBadge state={{ kind: failedTables.length ? 'partial' : 'live', updatedAt: null, error: loadError ?? undefined }} />
          <Tag color="blue">最近更新: {new Date().toLocaleDateString('zh-CN')}</Tag>
        </span>
      </Row>
      {loadError && (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 16 }}
          message="部分财务数据不可用"
          description={`${loadError}。页面仅显示已成功获取的数据，缺失项不补 0。`}
          action={<Button size="small" onClick={loadData}>重试</Button>}
        />
      )}
      {insight ? <AiInsightPanel insight={insight} /> :
        <Alert type="info" message="可比年度或关键字段不足，暂停趋势评分。缺项以横线表示。" />}
      <Tabs activeKey={activeTab} onChange={setActiveTab} items={tabItems} />
    </div>
  );
}

// ==================== AI 财报解读面板 ====================

function AiInsightPanel({ insight }: { insight: FinancialInsight }) {
  const { profitability, growth, solvency, cashQuality, overallScore, rating, risks } = insight;
  const dims = [profitability, growth, solvency, cashQuality];
  const scoreColor =
    overallScore >= 85 ? '#52c41a' : overallScore >= 70 ? '#1890ff' : overallScore >= 55 ? '#faad14' : '#f5222d';

  return (
    <Card
      size="small"
      style={{ marginBottom: 16 }}
      title={
        <span>
          <RobotOutlined style={{ marginRight: 6 }} />
          AI 财报解读
          <Tag color="purple" style={{ marginLeft: 8 }}>结构化摘要</Tag>
        </span>
      }
      extra={<Tag color="green">实时数据</Tag>}
    >
      <Row gutter={[16, 16]}>
        {dims.map((d) => (
          <Col xs={24} sm={12} md={6} key={d.title}>
            <Card
              type="inner"
              size="small"
              title={
                <span>
                  {d.title}
                  <Tag color={d.tagColor} style={{ marginLeft: 6 }}>{d.tagText}</Tag>
                </span>
              }
            >
              <Statistic
                value={d.headline === null ? '—' : d.headline}
                suffix={d.headline === null ? '' : d.headlineSuffix}
                precision={d.headlinePrecision}
                valueStyle={{ color: d.color, fontSize: 22 }}
              />
              <div style={{ marginTop: 4, color: '#8c8c8c', fontSize: 12 }}>{d.trendText}</div>
              <div style={{ marginTop: 8, color: d.color, fontSize: 13 }}>{d.conclusion}</div>
              <Divider style={{ margin: '10px 0' }} />
              <Descriptions
                size="small"
                column={1}
                items={d.details.map((x) => ({ key: x.label, label: x.label, children: x.value }))}
              />
            </Card>
          </Col>
        ))}
        <Col xs={24} md={10}>
          <Card type="inner" size="small" title="综合健康度评分">
            <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
              <Progress type="dashboard" percent={overallScore} strokeColor={scoreColor} size={120} />
              <div>
                <div style={{ fontSize: 22, fontWeight: 600 }}>{rating}</div>
                <div style={{ color: '#8c8c8c' }}>综合评分 {overallScore}/100</div>
                <div style={{ color: '#bfbfbf', fontSize: 12, marginTop: 4 }}>生成于 {insight.generatedAt}</div>
              </div>
            </div>
          </Card>
        </Col>
        <Col xs={24} md={14}>
          <Card type="inner" size="small" title="风险提示">
            <List
              size="small"
              dataSource={risks}
              renderItem={(item) => (
                <List.Item>
                  <span>
                    <WarningOutlined style={{ color: '#faad14', marginRight: 8 }} />
                    {item}
                  </span>
                </List.Item>
              )}
            />
          </Card>
        </Col>
      </Row>
    </Card>
  );
}
