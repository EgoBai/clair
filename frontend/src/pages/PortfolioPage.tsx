/**
 * 投资组合管理页面
 * 持仓管理、收益计算、资产配置饼图
 * 参考雪球投资组合功能
 */

import { requireOwner } from '../utils/accountStore';
import { accountId } from '../utils/authToken';
import { useRef, useState, useCallback, useEffect, useMemo } from 'react';
import {
  Card, Row, Col, Table, Tag, Button, Statistic, Space, Typography,
  Modal, Form, Input, InputNumber, Popconfirm, Tooltip,
  Divider, message,
} from 'antd';
import {
  PieChart, Pie, Cell, ResponsiveContainer, Tooltip as RTooltip,
} from 'recharts';
import {
  PlusOutlined, DeleteOutlined, EditOutlined, WalletOutlined,
  RiseOutlined, FallOutlined, PieChartOutlined,
} from '@ant-design/icons';
import { apiService } from '../services/api';
import { formatNumber, formatChangePercent, formatTurnover } from '../utils/formatters';
import { LoadingStateDetail, EmptyState, ErrorState } from '../components/Common/StateComponents';
import { ApiStatusNotice } from '../components/Common/ApiStatusNotice';
import { type ApiStatus, readDataSource } from '../utils/apiStatus';
import { statusFromFailure } from '../services/apiGateway';
import { useSyncPageDataSource } from '../utils/pageDataSource';

const { Title, Text } = Typography;

// ==================== 类型 ====================

interface Position {
  id: number;
  symbol: string;
  name: string;
  quantity: number;
  costPrice: number;
  currentPrice: number | null;
  marketValue: number | null;
  costTotal: number;
  profit: number | null;
  profitPercent: number | null;
  weight: number | null;
  buyDate: string;
  notes: string;
}

interface ContinuityGap {
  date: string;
  reason: 'missing-day' | 'partial-quote' | 'suspended';
  affectedSymbols: string[];
}

interface PortfolioRisk {
  success: boolean;
  dataSource?: string;
  data?: {
    dataSource?: string;
    notes?: string;
    continuity?: { gaps?: ContinuityGap[] };
    holdings?: { symbol: string; quantity: number; currentPrice: number | null; returns: number[] }[];
    priceDates?: string[];
  };
}

interface Portfolio {
  revision: string;
  quoteDate: string | null;
  storageNote: string;
  id: number;
  name: string;
  description: string;
  totalCost: number;
  totalMarketValue: number | null;
  totalProfit: number | null;
  totalProfitPercent: number | null;
  cashBalance: number;
  totalValue: number | null;
  positions: Position[];
  allocation: { name: string; value: number; weight: number }[];
  createdAt: string;
}

function valuationStatus(portfolio: Portfolio) {
  const { positions, totalValue, totalMarketValue, totalProfit, cashBalance } = portfolio;
  const missingPrice = positions.some(({ currentPrice }) =>
    currentPrice == null || !Number.isFinite(currentPrice) || currentPrice <= 0);
  const incomplete = ![totalValue, totalMarketValue, totalProfit, cashBalance].every(Number.isFinite) ||
    (positions.length > 0 && (!portfolio.quoteDate || !Number.isFinite(portfolio.totalProfitPercent) ||
      positions.some(p => ![p.marketValue, p.profit, p.profitPercent].every(Number.isFinite))));
  const notice = missingPrice
    ? '部分持仓缺少当日价格，仅展示已知持仓，暂不汇总市值、盈亏与资产配置。'
    : incomplete ? '组合估值或行情日期不完整，请核对缺失项。' : null;
  return { missingPrice, notice };
}

function historyNotice(portfolio: Portfolio, risk: PortfolioRisk | null): string | null {
  if (!portfolio.positions.length) return null;
  const data = risk?.data;
  const gaps = data?.continuity?.gaps;
  const holdings = data?.holdings;
  const dates = data?.priceDates;
  const invalidDates = dates != null && (!Array.isArray(dates) || dates[dates.length - 1] !== portfolio.quoteDate ||
    dates.some((day, i) => typeof day !== 'string' || !day || (i > 0 && day <= dates[i - 1])));
  // 早期缺口不影响服务端已核对的最近连续段。日期、持仓与收益须对应当前组合。
  const usable = risk?.success && readDataSource(risk) === 'real' && (!data?.dataSource || data.dataSource === 'real') &&
    !invalidDates && Array.isArray(holdings) && holdings.length === portfolio.positions.length &&
    portfolio.positions.every(p => {
      const holding = holdings.find(h => h?.symbol === p.symbol);
      const series = holding?.returns;
      return holding && holding.quantity === p.quantity && Number.isFinite(p.quantity) && p.quantity > 0 &&
        holding.currentPrice === p.currentPrice && p.currentPrice != null && Number.isFinite(p.currentPrice) &&
        p.currentPrice > 0 && Array.isArray(series) && series.length >= 2 &&
        series.every(Number.isFinite) && (!dates || series.length === dates.length - 1);
    });
  if (gaps?.length) {
    return `历史行情存在 ${gaps.length} 个交易日缺口，${usable && dates ? '仅按最近连续段计算' : '连续收益已暂停'}。`;
  }
  if (!usable) {
    return '历史行情不完整或暂不可用，无法确认连续收益。';
  }
  return null;
}

// ==================== 颜色 ====================

const PIE_COLORS = ['#3B82F6', '#F97316', '#14B8A6', '#F59E0B', '#8B5CF6', '#EC4899', '#06B6D4', '#84CC16', '#6366F1', '#6B7280'];

// ==================== 组件 ====================

function PortfolioPage() {
  const owner = accountId();
  const loadingId = useRef<symbol | null>(null);
  const writeError = useCallback((error: unknown) => {
    if (owner === accountId() && error instanceof Error) message.warning(error.message || '提交失败，请先核对组合');
  }, [owner]);
  const [portfolio, setPortfolio] = useState<Portfolio | null>(null);
  const [risk, setRisk] = useState<PortfolioRisk | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [loadStatus, setLoadStatus] = useState<ApiStatus | null>(null);
  const [partialSource, setPartialSource] = useState(false);
  const valuation = portfolio && valuationStatus(portfolio);
  const history = useMemo(() => portfolio && historyNotice(portfolio, risk), [portfolio, risk]);
  const notice = [valuation?.notice, history, partialSource && '组合数据源仅返回部分数据。'].filter(Boolean).join('');
  const source = loadStatus?.kind !== 'ok' ? 'unavailable' : notice ? 'partial' : 'real';
  useSyncPageDataSource(loading ? null : source);
  const [creating, setCreating] = useState(false);
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [editModalOpen, setEditModalOpen] = useState(false);
  const [editingPosition, setEditingPosition] = useState<Position | null>(null);
  const [form] = Form.useForm();
  const [editForm] = Form.useForm();

  // 加载投资组合
  const loadPortfolio = useCallback(async () => {
    if (owner !== accountId()) return;
    const current = Symbol();
    loadingId.current = current;
    setLoading(true);
    setError(null);
    setLoadStatus(null);
    setRisk(null);
    try {
      // 先获取列表
      const listRes = await apiService.getPortfolios();
      if (current !== loadingId.current || owner !== accountId()) return;
      const listDs = readDataSource(listRes);
      if (!listRes.success) {
        setPortfolio(null);
        setLoadStatus({ kind: listDs === 'unavailable' ? 'unavailable' : 'failed', reason: '后端返回 success=false' });
        setError('投资组合加载失败：后端返回 success=false');
        return;
      }
      if (listDs === 'unavailable') {
        setPortfolio(null);
        setLoadStatus({ kind: 'unavailable', reason: '投资组合数据源暂不可用' });
        setError('投资组合数据源暂不可用');
        return;
      }
      const listData = listRes.data as { portfolios?: Portfolio[] };
      if (!Array.isArray(listData?.portfolios)) throw Error('没有收到有效的组合清单');
      const list = listData.portfolios;
      if (list.length === 0) {
        // 真实接口返回空组合 → 如实置空；这是「没有组合」，不是接口失败
        setPortfolio(null);
        setLoadStatus({ kind: 'ok' });
        setPartialSource(listDs != null && listDs !== 'real');
        return;
      }
      const detailRes = await apiService.getPortfolio(list[0].id);
      if (current !== loadingId.current || owner !== accountId()) return;
      const detailDs = readDataSource(detailRes);
      if (!detailRes.success || !detailRes.data || detailDs === 'unavailable') {
        setPortfolio(null);
        setLoadStatus({ kind: detailDs === 'unavailable' ? 'unavailable' : 'failed', reason: '组合详情接口未返回数据' });
        setError('投资组合加载失败：组合详情接口未返回数据');
        return;
      }
      const detail = detailRes.data as Portfolio;
      if (detail.id !== list[0].id || !detail.revision || !Array.isArray(detail.positions))
        throw Error('组合标识、版本或持仓缺失，请刷新核对');
      setPortfolio(detail);
      setLoadStatus({ kind: 'ok' });
      setPartialSource([listDs, detailDs].some(ds => ds != null && ds !== 'real'));
      if (!detail.positions.length) return;
      try {
        const riskRes = await apiService.getPortfolioRisk();
        if (current === loadingId.current && owner === accountId()) setRisk(riskRes as PortfolioRisk);
      } catch {
        if (current === loadingId.current && owner === accountId()) setRisk(null);
      }
    } catch (err: unknown) {
      if (current !== loadingId.current || owner !== accountId()) return;
      // 接口失败要区分于「空组合」：失败显示错误态与原因，不伪装成未接入/无数据
      setPortfolio(null);
      setRisk(null);
      setLoadStatus(statusFromFailure(err, '/api/portfolio'));
      const reason = err instanceof Error && err.message ? err.message : '后端接口不可用';
      setError(`投资组合加载失败：${reason}`);
    } finally {
      if (current === loadingId.current && owner === accountId()) setLoading(false);
    }
  }, [owner]);

  useEffect(() => {
    loadPortfolio();
    return () => { loadingId.current = null; };
  }, [loadPortfolio]);

  async function createFirst(values: {name:string; cashBalance:number}) {
    if (creating) return;
    try {
      requireOwner(owner);
      setCreating(true);
      await apiService.createPortfolio(values.name.trim(), '', values.cashBalance);
      requireOwner(owner);
      await loadPortfolio();
    } catch (err) { writeError(err); }
    finally { setCreating(false); }
  }

  // 添加持仓
  const handleAdd = useCallback(async () => {
    try {
      const values = await form.validateFields();
      if (!portfolio) return;
      requireOwner(owner);
      await apiService.addPosition(portfolio.id, values, portfolio.revision);
      setAddModalOpen(false);
      form.resetFields();
      await loadPortfolio();
    } catch (err) {
      writeError(err);
    }
  }, [portfolio, form, loadPortfolio, owner, writeError]);

  // 删除持仓
  const handleDelete = useCallback(async (symbol: string) => {
    if (!portfolio) return;
    try {
      requireOwner(owner);
      await apiService.deletePosition(portfolio.id, symbol, portfolio.revision);
      await loadPortfolio();
    } catch (err) { writeError(err); }
  }, [portfolio, loadPortfolio, owner, writeError]);

  // 编辑持仓
  const handleEdit = useCallback(async () => {
    try {
      const values = await editForm.validateFields();
      if (!portfolio || !editingPosition) return;
      requireOwner(owner);
      await apiService.updatePosition(portfolio.id, editingPosition.symbol, values, portfolio.revision);
      setEditModalOpen(false);
      setEditingPosition(null);
      editForm.resetFields();
      await loadPortfolio();
    } catch (err) {
      writeError(err);
    }
  }, [portfolio, editingPosition, editForm, loadPortfolio, owner, writeError]);

  // 持仓表格列
  const columns = [
    {
      title: '股票',
      key: 'stock',
      width: 140,
      render: (_: unknown, r: Position) => (
        <Space direction="vertical" size={0}>
          <Text strong>{r.name}</Text>
          <Text type="secondary" style={{ fontSize: 12 }}>{r.symbol}</Text>
        </Space>
      ),
    },
    {
      title: '持仓量',
      dataIndex: 'quantity',
      key: 'quantity',
      width: 80,
      render: (v: number) => v.toLocaleString(),
    },
    {
      title: '成本价',
      dataIndex: 'costPrice',
      key: 'costPrice',
      width: 80,
      render: (v: number) => formatNumber(v),
    },
    {
      title: '现价',
      dataIndex: 'currentPrice',
      key: 'currentPrice',
      width: 80,
      render: (v: number | null) => v == null ? '—' : formatNumber(v),
    },
    {
      title: '市值',
      dataIndex: 'marketValue',
      key: 'marketValue',
      width: 100,
      render: (v: number | null) => v == null ? '—' : formatTurnover(v),
    },
    {
      title: '盈亏',
      key: 'profit',
      width: 120,
      render: (_: unknown, r: Position) => r.profit == null || r.profitPercent == null ? '—' : (
        <Space direction="vertical" size={0}>
          <Text style={{ color: r.profit >= 0 ? 'var(--color-up)' : 'var(--color-down)' }}>
            {r.profit >= 0 ? '+' : ''}{r.profit.toFixed(2)}
          </Text>
          <Tag color={r.profitPercent >= 0 ? 'red' : 'green'} style={{ fontSize: 11 }}>
            {formatChangePercent(r.profitPercent)}
          </Tag>
        </Space>
      ),
    },
    {
      title: '仓位占比',
      dataIndex: 'weight',
      key: 'weight',
      width: 80,
      render: (v: number | null) => v == null ? '—' : `${v}%`,
    },
    {
      title: '买入日期',
      dataIndex: 'buyDate',
      key: 'buyDate',
      width: 100,
    },
    {
      title: '操作',
      key: 'action',
      width: 100,
      render: (_: unknown, r: Position) => (
        <Space size="small">
          <Tooltip title="编辑">
            <Button
              type="text"
              aria-label={`编辑${r.name}持仓`}
              icon={<EditOutlined />}
              onClick={() => {
                setEditingPosition(r);
                editForm.setFieldsValue(r);
                setEditModalOpen(true);
              }}
            />
          </Tooltip>
          <Popconfirm title="确定删除该持仓？" onConfirm={() => handleDelete(r.symbol)}>
            <Button type="text" danger icon={<DeleteOutlined />} />
          </Popconfirm>
        </Space>
      ),
    },
  ];

  // 资产配置数据
  const pieData = useMemo(() => {
    if (!portfolio?.allocation) return [];
    return portfolio.allocation.map((a) => ({
      name: a.name,
      value: a.weight,
      amount: a.value,
    }));
  }, [portfolio?.allocation]);

  if (loading) {
    return <LoadingStateDetail />;
  }

  return (
    <div style={{ padding: 24 }}>
      <Title level={3}>
        <WalletOutlined style={{ marginRight: 8 }} />
        投资组合
      </Title>
      <ApiStatusNotice status={loadStatus} moduleName="投资组合" onRetry={loadPortfolio} style={{ marginBottom: 12 }} />

      {source === 'partial' && <p role="status" style={{ color: 'var(--color-warning)' }}>{notice}</p>}
      {error ? (
        <Card>
          <ErrorState message={error} onRetry={loadPortfolio} />
        </Card>
      ) : !portfolio ? (
        <Card>
          <EmptyState
            title="暂无投资组合"
            description="创建组合后可在此查看持仓与收益。"
          />
          <Form layout="vertical" onFinish={createFirst} style={{maxWidth:420,margin:'0 auto'}}>
            <Form.Item label="组合名称" name="name" rules={[{required:true,whitespace:true}]}>
              <Input maxLength={50} />
            </Form.Item>
            <Form.Item label="初始现金（元）" name="cashBalance" rules={[{required:true}]}>
              <InputNumber min={0} max={1e12} precision={2} style={{width:'100%'}} />
            </Form.Item>
            <Button type="primary" htmlType="submit" loading={creating}>创建组合</Button>
          </Form>
        </Card>
      ) : (
        <>
          <p>{portfolio.name} · {portfolio.storageNote}
            {portfolio.quoteDate && ` · 行情日 ${portfolio.quoteDate}`}
          </p>
          {/* 组合概览 */}
          <Row gutter={16} style={{ marginBottom: 16 }}>
            <Col span={4}>
              <Card>
                {valuation?.missingPrice || portfolio.totalValue == null ? <Statistic title="总资产" value="—" /> : (
                <Statistic
                  title="总资产"
                  value={portfolio.totalValue}
                  prefix="¥"
                  formatter={(v) => String(Number(v).toLocaleString())}
                />
                )}
              </Card>
            </Col>
            <Col span={4}>
              <Card>
                {valuation?.missingPrice || portfolio.totalMarketValue == null ? <Statistic title="持仓市值" value="—" /> : (
                <Statistic
                  title="持仓市值"
                  value={portfolio.totalMarketValue}
                  prefix="¥"
                  formatter={(v) => String(Number(v).toLocaleString())}
                />
                )}
              </Card>
            </Col>
            <Col span={4}>
              <Card>
                {Number.isFinite(portfolio.cashBalance) ? <Statistic
                  title="现金余额"
                  value={portfolio.cashBalance}
                  prefix="¥"
                  formatter={(v) => String(Number(v).toLocaleString())}
                /> : <Statistic title="现金余额" value="—" />}
              </Card>
            </Col>
            <Col span={4}>
              <Card>
                {valuation?.missingPrice || portfolio.totalProfit == null ? <Statistic title="总盈亏" value="—" /> : (
                <Statistic
                  title="总盈亏"
                  value={portfolio.totalProfit}
                  prefix={portfolio.totalProfit >= 0 ? '+' : ''}
                  formatter={(v) => String(Number(v).toLocaleString())}
                  valueStyle={{ color: portfolio.totalProfit >= 0 ? 'var(--color-up)' : 'var(--color-down)' }}
                  suffix="元"
                />
                )}
              </Card>
            </Col>
            <Col span={4}>
              <Card>
                {valuation?.missingPrice || portfolio.totalProfitPercent == null ? <Statistic title="收益率" value="—" /> : (
                <Statistic
                  title="收益率"
                  value={portfolio.totalProfitPercent}
                  precision={2}
                  suffix="%"
                  prefix={portfolio.totalProfitPercent >= 0 ? <RiseOutlined /> : <FallOutlined />}
                  valueStyle={{ color: portfolio.totalProfitPercent >= 0 ? 'var(--color-up)' : 'var(--color-down)' }}
                />
                )}
              </Card>
            </Col>
            <Col span={4}>
              <Card>
                <Statistic title="持仓数" value={portfolio.positions.length} suffix="只" />
              </Card>
            </Col>
          </Row>

          <Row gutter={16}>
            {/* 持仓列表 */}
            <Col span={17}>
              <Card
                title={`${portfolio.name} - 持仓明细`}
                extra={
                  <Button type="primary" icon={<PlusOutlined />} onClick={() => setAddModalOpen(true)}>
                    添加持仓
                  </Button>
                }
              >
                <Table
                  columns={columns}
                  dataSource={portfolio.positions}
                  rowKey="symbol"
                  size="small"
                  pagination={false}
                  locale={{ emptyText: <EmptyState title="暂无持仓" /> }}
                />
              </Card>
            </Col>

            {/* 资产配置饼图 */}
            <Col span={7}>
              <Card title={<><PieChartOutlined style={{ marginRight: 6 }} />资产配置</>}>
                {!valuation?.missingPrice && pieData.length > 0 ? (
                  <>
                    <ResponsiveContainer width="100%" height={260}>
                      <PieChart>
                        <Pie
                          data={pieData}
                          cx="50%"
                          cy="50%"
                          innerRadius={50}
                          outerRadius={90}
                          dataKey="value"
                          label={({ name, value }) => `${name} ${value}%`}
                          labelLine={{ strokeWidth: 1 }}
                        >
                          {pieData.map((_, index) => (
                            <Cell key={index} fill={PIE_COLORS[index % PIE_COLORS.length]} />
                          ))}
                        </Pie>
                        <RTooltip
                          formatter={(value, name, props) => [
                            `${value == null ? '—' : `${value}%`} (¥${(props as { payload?: { amount?: number } })?.payload?.amount?.toLocaleString() ?? '—'})`,
                            name,
                          ]}
                        />
                      </PieChart>
                    </ResponsiveContainer>
                    <Divider style={{ margin: '8px 0' }} />
                    {pieData.map((item, i) => (
                      <div key={item.name} style={{ display: 'flex', justifyContent: 'space-between', padding: '2px 0' }}>
                        <Space>
                          <div style={{
                            width: 10, height: 10, borderRadius: 2,
                            backgroundColor: PIE_COLORS[i % PIE_COLORS.length],
                          }} />
                          <Text style={{ fontSize: 12 }}>{item.name}</Text>
                        </Space>
                        <Text style={{ fontSize: 12 }} type="secondary">
                          {item.value}%
                        </Text>
                      </div>
                    ))}
                  </>
                ) : (
                  <EmptyState title="暂无配置数据" />
                )}
              </Card>
            </Col>
          </Row>
        </>
      )}

      {/* 添加持仓弹窗 */}
      <Modal
        title="添加持仓"
        open={addModalOpen}
        onOk={handleAdd}
        onCancel={() => { setAddModalOpen(false); form.resetFields(); }}
        destroyOnClose
      >
        <Form form={form} layout="vertical">
          <Form.Item name="symbol" label="股票代码" rules={[{ required: true, message: '请输入股票代码' }]}>
            <Input placeholder="如 000001.SZ" />
          </Form.Item>
          <Form.Item name="name" label="股票名称" rules={[{ required: true, message: '请输入股票名称' }]}>
            <Input placeholder="如 平安银行" />
          </Form.Item>
          <Row gutter={16}>
            <Col span={12}>
              <Form.Item name="quantity" label="持有数量" rules={[{ required: true, message: '请输入数量' }]}>
                <InputNumber min={100} step={100} style={{ width: '100%' }} placeholder="100的倍数" />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="costPrice" label="成本价" rules={[{ required: true, message: '请输入成本价' }]}>
                <InputNumber min={0.01} step={0.01} style={{ width: '100%' }} precision={2} />
              </Form.Item>
            </Col>
          </Row>
          <Form.Item name="buyDate" label="买入日期">
            <Input type="date" />
          </Form.Item>
          <Form.Item name="notes" label="备注">
            <Input.TextArea rows={2} placeholder="投资逻辑..." />
          </Form.Item>
        </Form>
      </Modal>

      {/* 编辑持仓弹窗 */}
      <Modal
        title="编辑持仓"
        okText="保存持仓"
        open={editModalOpen}
        onOk={handleEdit}
        onCancel={() => { setEditModalOpen(false); setEditingPosition(null); editForm.resetFields(); }}
        destroyOnClose
      >
        <Form form={editForm} layout="vertical">
          <Form.Item label="股票">
            <Input value={editingPosition?.name} disabled />
          </Form.Item>
          <Row gutter={16}>
            <Col span={12}>
              <Form.Item name="quantity" label="持有数量">
                <InputNumber min={100} step={100} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
            <Col span={12}>
              <Form.Item name="costPrice" label="成本价">
                <InputNumber min={0.01} step={0.01} style={{ width: '100%' }} precision={2} />
              </Form.Item>
            </Col>
          </Row>
          <Form.Item name="notes" label="备注">
            <Input.TextArea rows={2} />
          </Form.Item>
        </Form>
      </Modal>
    </div>
  );
}

export default PortfolioPage;
