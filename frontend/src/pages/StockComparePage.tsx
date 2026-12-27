/**
 * 股票对比分析页面
 * 多指标雷达图 + 横向对比表格 + 柱状图
 */

import { useState, useEffect } from 'react';
import { toStockSymbol } from '../utils/symbolCode';
import { shanghaiDateKey } from '../utils/thesisCheck';
import { apiService } from '../services/api';
import { Alert, Card, Select, Table, Tag, Row, Col, Button, Tabs, Statistic } from 'antd';
import { LoadingStateDetail, EmptyState } from '../components/Common/StateComponents';
import { ApiStatusNotice } from '../components/Common/ApiStatusNotice';
import { type ApiStatus, readDataSource } from '../utils/apiStatus';
import { statusFromFailure } from '../services/apiGateway';
import { isShowcaseBuild } from '../utils/showcase';
import { useSyncPageDataSource } from '../utils/pageDataSource';
import { DeleteOutlined } from '@ant-design/icons';
import {
  RadarChart, PolarGrid, PolarAngleAxis, PolarRadiusAxis, Radar, Legend,
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
} from 'recharts';

interface CompareStock {
  symbol: string;
  name: string | null;
  hasQuote?: boolean;
  quoteDate?: string | null;
  price: number | null;
  changePercent: number | null;
  metrics: Record<string, number | null>;
  metricsDataSource?: Record<string, string>;
}

interface RadarStock {
  symbol: string;
  scores: Record<string, number | null>;
  scoredDimensions?: number;
  totalDimensions?: number;
}

interface Comparison {
  stocks: CompareStock[];
  metrics: MetricDef[];
  radarStocks: CompareStock[];
  radarData: Record<string, string | number | null>[];
  warnings: string[];
  status?: ApiStatus;
}

interface MetricDef {
  label: string;
  key: string;
  unit: string;
  higher: 'better' | 'worse' | 'neutral';
}

const STOCK_OPTIONS = [
  { value: '600519', label: '贵州茅台' },
  { value: '000858', label: '五粮液' },
  { value: '000001', label: '平安银行' },
  { value: '000333', label: '美的集团' },
  { value: '000651', label: '格力电器' },
  { value: '002415', label: '海康威视' },
  { value: '601318', label: '中国平安' },
  { value: '600036', label: '招商银行' },
  { value: '002594', label: '比亚迪' },
  { value: '300750', label: '宁德时代' },
  { value: '601012', label: '隆基绿能' },
  { value: '002714', label: '牧原股份' },
];

const COLORS = ['#1890ff', '#52c41a', '#faad14', '#ff4d4f', '#722ed1'];


// 两个端点独立返回，顺序和名称都不能用来关联，同一代码返回多条也无法确认归属。
function match<T extends { symbol: string }>(rows: T[], symbol: string) {
  const matches = rows.filter(row => typeof row?.symbol === 'string' && toStockSymbol(row.symbol) === toStockSymbol(symbol));
  return matches.length === 1 ? matches[0] : undefined;
}

const finite = (value: number | null) => Number.isFinite(value) ? value : null;

// /compare 返回 YYYY-MM-DD 日历日。undefined 表示未提供，null 表示日期无效。
// 只用上海当日排除未来报价，不用系统时间、年报期或披露日填补。
function readQuoteDate(value: unknown, today: string): string | null | undefined {
  if (value == null || value === '') return undefined;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value > today) return null;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().startsWith(value) ? value : null;
}

function unavailable(status: ApiStatus): Comparison {
  return { stocks: [], metrics: [], radarStocks: [], radarData: [], warnings: [], status };
}

async function loadComparison(selected: string[]): Promise<Comparison> {
  const symbols = selected.join(',');
  const [compare, radar] = await Promise.allSettled([
    apiService.get<{ stocks: CompareStock[]; metrics: MetricDef[] }>('/compare', { symbols }),
    apiService.get<{ indicators: { label: string; fullMark: number; key: string }[]; stocks: RadarStock[] }>('/compare/radar', { symbols }),
  ]);
  if (compare.status === 'rejected') return unavailable(statusFromFailure(compare.reason, '/api/compare'));
  const response = compare.value;
  const source = readDataSource(response);
  if (source === 'unavailable') return unavailable({ kind: 'unavailable', reason: '对比行情不可用' });
  if (!response.success) return unavailable({ kind: 'failed', reason: response.error || '对比请求失败' });

  const rows = response.data?.stocks ?? [];
  const metrics = response.data?.metrics ?? [];
  const warnings: string[] = [];
  const stocks: CompareStock[] = [];
  const today = shanghaiDateKey();
  for (const symbol of selected) {
    const row = match(rows, symbol);
    if (!row) {
      warnings.push(symbol + ' 未返回唯一匹配的股票数据');
      continue;
    }
    const price = row.hasQuote === false ? null : finite(row.price);
    const changePercent = row.hasQuote === false ? null : finite(row.changePercent);
    if (price === null || changePercent === null) warnings.push(symbol + ' 行情缺失');
    const values = Object.fromEntries(metrics.map(({ key }) => [
      key, row.metricsDataSource?.[key] === 'unavailable' ? null : finite(row.metrics?.[key]),
    ]));
    const name = row.name?.trim();
    const duplicateName = name && rows.some(other => other !== row && other?.name?.trim() === name);
    stocks.push({
      symbol, name: duplicateName ? name + '（' + symbol + '）' : name || symbol,
      quoteDate: readQuoteDate(row.quoteDate, today), price, changePercent, metrics: values,
    });
  }
  if (!stocks.some(stock => stock.price !== null)) {
    return unavailable({ kind: 'unavailable', reason: '所选股票均无可核对的价格' });
  }
  const dates = stocks.flatMap(stock => stock.quoteDate ? [stock.quoteDate] : []);
  if (new Set(dates).size > 1) {
    warnings.push('各股报价日不一致，不能按同日行情比较');
  } else if (dates.length !== stocks.length) {
    warnings.push('报价日缺失或无效，无法确认各股行情是否来自同一天');
  }
  if (source !== 'real' || rows.length !== selected.length) warnings.push('对比接口返回的数据不完整');
  if (!metrics.length || stocks.some(stock => Object.values(stock.metrics).includes(null))) {
    warnings.push('部分指标缺失或不适用，详表用 — 标示，柱状图仅展示可共同对比的指标');
  }

  const radarResponse = radar.status === 'fulfilled' ? radar.value : undefined;
  const radarSource = readDataSource(radarResponse);
  const radarRows = radarResponse?.data?.stocks ?? [];
  const indicators = radarResponse?.data?.indicators ?? [];
  const radarStocks: CompareStock[] = [];
  const radarData: Comparison['radarData'] = indicators.map(ind => ({ metric: ind.label, fullMark: ind.fullMark }));
  if (!radarResponse?.success || radarSource === 'unavailable' || !indicators.length) {
    warnings.push(!radarResponse?.success ? '雷达评分请求失败' : '雷达评分不可用');
  } else {
    if (radarSource !== 'real' || radarRows.length !== selected.length) warnings.push('雷达评分返回不完整');
    for (const stock of stocks) {
      const row = match(radarRows, stock.symbol);
      // Recharts 会将缺失半径画在中心。缺维度时跳过整条序列，保留其它股票的真实零分。
      if (!row || (row.scoredDimensions != null && row.scoredDimensions < (row.totalDimensions ?? indicators.length))
        || !indicators.every(ind => Number.isFinite(row.scores?.[ind.key]))) {
        warnings.push(stock.symbol + ' 雷达评分缺失，未绘制该股');
        continue;
      }
      radarStocks.push(stock);
      indicators.forEach((ind, i) => { radarData[i][stock.symbol] = row.scores[ind.key]; });
    }
  }
  return { stocks, metrics, radarStocks, radarData, warnings };
}

export default function StockComparePage() {
  const [selectedSymbols, setSelectedSymbols] = useState<string[]>(['600519', '000858', '000001']);
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<Comparison | null>(null);
  const fetchCompare = () => {
    // 静态展示站已确认对比端点未部署时，不再重复发送相同选股请求；改选股票后重新尝试。
    if (isShowcaseBuild() && result?.status?.kind === 'not-deployed') return;
    setResult(null);
    setRefresh(n => n + 1);
  };
  useEffect(() => {
    let active = true;
    loadComparison(selectedSymbols).then(
      next => { if (active) setResult(next); },
      error => { if (active) setResult(unavailable(statusFromFailure(error, '/api/compare'))); },
    );
    return () => { active = false; };
  }, [selectedSymbols, refresh]);

  const loading = !result;
  const { stocks = [], metrics = [], radarData = [], radarStocks = [], warnings = [], status: loadStatus } = result ?? {};
  const blockedByShowcase = isShowcaseBuild() && loadStatus?.kind === 'not-deployed';
  useSyncPageDataSource(loading || loadStatus ? 'unavailable' : warnings.length ? 'partial' : 'real');

  const addStock = (symbol: string) => {
    if (selectedSymbols.length < 5 && !selectedSymbols.includes(symbol)) {
      setResult(null);
      setSelectedSymbols([...selectedSymbols, symbol]);
    }
  };

  const removeStock = (symbol: string) => {
    if (selectedSymbols.length > 2) {
      setResult(null);
      setSelectedSymbols(selectedSymbols.filter(s => s !== symbol));
    }
  };

  // 对比表格列
  const compareColumns = [
    {
      title: '指标',
      dataIndex: 'label',
      key: 'label',
      width: 140,
      fixed: true,
    },
    ...stocks.map(stock => ({
      title: (
        <span>
          {stock.name}
          {selectedSymbols.length > 2 && (
            <DeleteOutlined
              style={{ marginLeft: 8, color: '#ff4d4f', fontSize: 12 }}
              onClick={() => removeStock(stock.symbol)}
            />
          )}
        </span>
      ),
      dataIndex: stock.symbol,
      key: stock.symbol,
      align: 'right' as const,
      render: (v: number | null, record: Record<string, unknown>) => {
        const def = metrics.find(m => m.key === record.key);
        // null = 该标的无此口径（例：银行/保险的毛利率）。
        // 渲染「—」而不是 0/空：{null} 只会输出单位，表格里会出现一个孤零零的「%」，
        // 且视觉上与"取不到"无法区分；也绝不能落成「0.0%」冒充真实值。
        if (v === null || v === undefined || !Number.isFinite(v)) {
          return <span style={{ color: '#bfbfbf' }}>—</span>;
        }
        const isPositive = def?.higher === 'better' ? v > 0 : def?.higher === 'worse' ? v < 0 : null;
        return (
          <span style={{ color: isPositive === true ? '#52c41a' : isPositive === false ? '#ff4d4f' : undefined }}>
            {v}{def?.unit || ''}
          </span>
        );
      },
    })),
  ];

  const compareDataSource = metrics.map((m) => {
    const row: Record<string, string | number | null> = { key: m.key, label: m.label };
    stocks.forEach(s => {
      row[s.symbol] = s.metrics[m.key];
    });
    return row;
  });

  // 柱状图数据
  const barData = metrics.slice(0, 8).filter(m => stocks.every(s => s.metrics[m.key] !== null)).map(m => {
    const row: Record<string, string | number | null> = { metric: m.label.replace(/[()]/g, '') };
    stocks.forEach(s => {
      row[s.symbol] = s.metrics[m.key];
    });
    return row;
  });

  return (
    <div style={{ padding: 16 }}>
      <h2 style={{ marginBottom: 16 }}>📊 股票对比分析</h2>

      {/* 选择器 */}
      <Card size="small" style={{ marginBottom: 16 }}>
        <Row gutter={16} align="middle">
          <Col flex="auto">
            <span style={{ marginRight: 8 }}>已选 ({selectedSymbols.length}/5):</span>
            {selectedSymbols.map(s => {
              const opt = STOCK_OPTIONS.find(o => o.value === s);
              return <Tag key={s} color="blue" closable={selectedSymbols.length > 2} onClose={() => removeStock(s)}>{opt?.label || s}</Tag>;
            })}
          </Col>
          <Col>
            <Select
              placeholder="添加股票"
              style={{ width: 160 }}
              onSelect={addStock}
              options={STOCK_OPTIONS.filter(o => !selectedSymbols.includes(o.value))}
              disabled={selectedSymbols.length >= 5}
            />
          </Col>
          <Col>
            <Button type="primary" onClick={fetchCompare} loading={loading}>刷新对比</Button>
          </Col>
        </Row>
      </Card>

      {blockedByShowcase && (
        <Alert
          data-testid="compare-not-deployed-blocked"
          type="info"
          showIcon
          message="当前为静态展示站，对比服务未接入；相同选股不会重复发送请求。添加或移除股票后可重新尝试。"
          style={{ marginBottom: 12 }}
        />
      )}

      {loading ? (
        <LoadingStateDetail />
      ) : !stocks.length ? (
        <>
          <ApiStatusNotice status={loadStatus} moduleName="个股对比" onRetry={fetchCompare} style={{ marginBottom: 12 }} />
          <EmptyState title="暂无对比数据" description="请确认所选股票及行情可用性" />
        </>
      ) : (
        <>
          {warnings.length > 0 && (
            <Alert type="warning" showIcon message="对比数据提示" description={warnings.join('。')} style={{ marginBottom: 12 }} />
          )}
          {/* 价格速览 */}
          <Row gutter={[16, 16]} style={{ marginBottom: 16 }}>
            {stocks.map((stock, i) => (
              <Col key={stock.symbol} flex="1 1 180px">
                <Card size="small" style={{ borderLeft: `3px solid ${COLORS[i]}` }}>
                  <Statistic
                    title={stock.name}
                    value={stock.price ?? '—'}
                    precision={2}
                    suffix={stock.changePercent !== null && (
                      <Tag color={stock.changePercent >= 0 ? 'red' : 'green'}>
                        {stock.changePercent >= 0 ? '+' : ''}{stock.changePercent}%
                      </Tag>
                    )}
                  />
                  <div style={{ fontSize: 13, color: 'var(--text-secondary, #64748b)' }}>
                    报价日 {stock.quoteDate
                      ? <time dateTime={stock.quoteDate}>{stock.quoteDate}</time>
                      : stock.quoteDate === null ? '无效' : '未提供'}
                  </div>
                </Card>
              </Col>
            ))}
          </Row>

          <Tabs
            items={[
              {
                key: 'radar',
                label: '雷达图对比',
                children: (
                  <Card size="small">
                    {radarStocks.length < 2 ? <EmptyState title="完整评分不足两只，无法绘制雷达对比" /> : (
                      <ResponsiveContainer width="100%" height={400}>
                        <RadarChart data={radarData}>
                          <PolarGrid />
                          <PolarAngleAxis dataKey="metric" tick={{ fontSize: 12 }} />
                          <PolarRadiusAxis />
                          {radarStocks.map(stock => {
                            const color = COLORS[stocks.indexOf(stock)];
                            return <Radar key={stock.symbol} name={stock.name ?? stock.symbol} dataKey={stock.symbol}
                              stroke={color} fill={color} fillOpacity={0.15} strokeWidth={2} />;
                          })}
                          <Legend />
                        </RadarChart>
                      </ResponsiveContainer>
                    )}
                  </Card>
                ),
              },
              {
                key: 'bar',
                label: '柱状图对比',
                children: (
                  <Card size="small">
                    {stocks.length < 2 || !barData.length ? <EmptyState title="暂无可共同对比的指标" /> : (
                      <ResponsiveContainer width="100%" height={400}>
                        <BarChart data={barData}>
                          <CartesianGrid strokeDasharray="3 3" />
                          <XAxis dataKey="metric" tick={{ fontSize: 10 }} angle={-30} textAnchor="end" height={60} />
                          <YAxis />
                          <Tooltip />
                          <Legend />
                          {stocks.map((stock, i) => (
                            <Bar key={stock.symbol} dataKey={stock.symbol} name={stock.name ?? stock.symbol} fill={COLORS[i]} />
                          ))}
                        </BarChart>
                      </ResponsiveContainer>
                    )}
                  </Card>
                ),
              },
              {
                key: 'table',
                label: '详细对比表',
                children: (
                  <Card size="small">
                    <Table
                      columns={compareColumns}
                      dataSource={compareDataSource}
                      pagination={false}
                      size="small"
                      bordered
                      scroll={{ x: 800 }}
                    />
                  </Card>
                ),
              },
            ]}
          />
        </>
      )}
    </div>
  );
}
