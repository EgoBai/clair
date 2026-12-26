/**
 * 股票对比分析页面
 * 多指标雷达图 + 横向对比表格 + 柱状图
 */

import { useState, useEffect, useCallback } from 'react';
import logger from '../utils/logger';
import { apiService } from '../services/api';
import { Card, Select, Table, Tag, Row, Col, Button, Tabs, Statistic } from 'antd';
import { LoadingStateDetail, EmptyState } from '../components/Common/StateComponents';
import { ApiStatusNotice } from '../components/Common/ApiStatusNotice';
import { type ApiStatus, readDataSource } from '../utils/apiStatus';
import { statusFromFailure } from '../services/apiGateway';
import { statusToDataSource, useSyncPageDataSource } from '../utils/pageDataSource';
import { DeleteOutlined } from '@ant-design/icons';
import {
  RadarChart, PolarGrid, PolarAngleAxis, PolarRadiusAxis, Radar, Legend,
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
} from 'recharts';

interface CompareStock {
  symbol: string;
  name: string;
  /** 指标值可能为 null：银行/保险无营业成本 → 毛利率不适用（后端诚实给 null，不用 0 顶替） */
  metrics: Record<string, number | null>;
  radarScores: Record<string, number | null>;
  price: number;
  changePercent: number;
  marketCap: number;
  volume: number;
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


export default function StockComparePage() {
  const [selectedSymbols, setSelectedSymbols] = useState<string[]>(['600519', '000858', '000001']);
  const [stocks, setStocks] = useState<CompareStock[]>([]);
  const [metrics, setMetrics] = useState<MetricDef[]>([]);
  const [radarData, setRadarData] = useState<any[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadStatus, setLoadStatus] = useState<ApiStatus | null>(null);
  useSyncPageDataSource(loading ? null : statusToDataSource(loadStatus));

  const fetchCompare = useCallback(async () => {
    if (selectedSymbols.length < 2) return;
    setLoading(true);
    setLoadStatus(null);
    try {
      const symbols = selectedSymbols.join(',');
      const [compareRes, radarRes] = await Promise.all([
        apiService.get<{ stocks: CompareStock[]; metrics: MetricDef[] }>('/compare', { symbols }),
        apiService.get<{ indicators: { label: string; fullMark: number; key: string }[]; stocks: { name: string; scores: Record<string, number> }[] }>('/compare/radar', { symbols }),
      ]);

      // 后端无 /compare 接口（success 为 false 会进入下方 catch），此处仅处理成功且非空的情况
      const compareDs = readDataSource(compareRes);
      if (compareDs === 'unavailable') {
        setStocks([]);
        setMetrics([]);
        setRadarData([]);
        setLoadStatus({ kind: 'unavailable', reason: '对比接口真实数据源暂不可用' });
        return;
      }
      if (compareRes.success && compareRes.data?.stocks?.length) {
        setStocks(compareRes.data.stocks);
        setMetrics(compareRes.data.metrics);
        setLoadStatus({ kind: 'ok' });
      } else {
        // 接口返回成功但无数据，同样降级
        throw new Error('对比接口返回空数据');
      }

      if (radarRes.success) {
        const indicators = radarRes.data.indicators;
        const radar = indicators.map((ind) => {
          const row: Record<string, string | number> = { metric: ind.label, fullMark: ind.fullMark };
          radarRes.data.stocks.forEach((s) => {
            row[s.name] = s.scores[ind.key];
          });
          return row;
        });
        setRadarData(radar);
      }
    } catch (error) {
      // 诚实数据红线：真实接口不可用（不存在/网络错误/返回空）时如实置空，绝不回填演示数据
      logger.warn('获取对比数据失败，已如实置空:', error);
      setStocks([]);
      setMetrics([]);
      setRadarData([]);
      setLoadStatus(statusFromFailure(error, '/api/compare'));
    } finally {
      setLoading(false);
    }
  }, [selectedSymbols]);

  useEffect(() => {
    fetchCompare();
  }, [fetchCompare]);

  const addStock = (symbol: string) => {
    if (selectedSymbols.length < 5 && !selectedSymbols.includes(symbol)) {
      setSelectedSymbols([...selectedSymbols, symbol]);
    }
  };

  const removeStock = (symbol: string) => {
    if (selectedSymbols.length > 2) {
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
    ...stocks.map((stock, i) => ({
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
        if (v === null || v === undefined || !Number.isFinite(Number(v))) {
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
  const barData = metrics.slice(0, 8).map(m => {
    const row: Record<string, string | number | null> = { metric: m.label.replace(/[()]/g, '') };
    stocks.forEach(s => {
      row[s.name] = s.metrics[m.key];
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

      {loading ? (
        <LoadingStateDetail />
      ) : stocks.length < 2 ? (
        <>
          <ApiStatusNotice status={loadStatus} moduleName="个股对比" onRetry={fetchCompare} style={{ marginBottom: 12 }} />
          <EmptyState title="暂无对比数据" description="后端接口未返回数据或不可达" />
        </>
      ) : (
        <>
          {/* 价格速览 */}
          <Row gutter={[16, 16]} style={{ marginBottom: 16 }}>
            {stocks.map((stock, i) => (
              <Col key={stock.symbol} xs={24 / stocks.length} style={{ minWidth: 180 }}>
                <Card size="small" style={{ borderLeft: `3px solid ${COLORS[i]}` }}>
                  <Statistic
                    title={stock.name}
                    value={stock.price}
                    precision={2}
                    suffix={
                      <Tag color={stock.changePercent >= 0 ? 'red' : 'green'}>
                        {stock.changePercent >= 0 ? '+' : ''}{stock.changePercent}%
                      </Tag>
                    }
                  />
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
                    <ResponsiveContainer width="100%" height={400}>
                      <RadarChart data={radarData}>
                        <PolarGrid />
                        <PolarAngleAxis dataKey="metric" tick={{ fontSize: 12 }} />
                        <PolarRadiusAxis />
                        {stocks.map((stock, i) => (
                          <Radar key={stock.symbol} name={stock.name} dataKey={stock.name}
                            stroke={COLORS[i]} fill={COLORS[i]} fillOpacity={0.15} strokeWidth={2} />
                        ))}
                        <Legend />
                      </RadarChart>
                    </ResponsiveContainer>
                  </Card>
                ),
              },
              {
                key: 'bar',
                label: '柱状图对比',
                children: (
                  <Card size="small">
                    <ResponsiveContainer width="100%" height={400}>
                      <BarChart data={barData}>
                        <CartesianGrid strokeDasharray="3 3" />
                        <XAxis dataKey="metric" tick={{ fontSize: 10 }} angle={-30} textAnchor="end" height={60} />
                        <YAxis />
                        <Tooltip />
                        <Legend />
                        {stocks.map((stock, i) => (
                          <Bar key={stock.symbol} dataKey={stock.name} fill={COLORS[i]} />
                        ))}
                      </BarChart>
                    </ResponsiveContainer>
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
