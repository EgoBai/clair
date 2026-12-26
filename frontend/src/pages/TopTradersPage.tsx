/** 龙虎榜概览与营业部排行分别取数，按各自的真实交易日展示。 */
import React, { useEffect, useState } from 'react';
import {
  Button, Card, Row, Col, Statistic, Table, Tag, Typography, Space,
} from 'antd';
import { Tooltip, ResponsiveContainer, PieChart, Pie, Cell } from 'recharts';
import {
  TrophyOutlined, ArrowUpOutlined, ArrowDownOutlined, BankOutlined,
} from '@ant-design/icons';
import {
  fetchTopTraderOverviewTyped, fetchTopTraderSeatRankWithMeta,
  type TopTraderSource, type TopTraderSeatRank,
} from '../services/api';
import {
  classifyAxiosError, clearNotDeployed, recordNotDeployed, snapshotNotDeployed, statusFromFailure,
} from '../services/apiGateway';
import type { ApiStatus } from '../utils/apiStatus';
import { normalizeDataSource } from '../utils/aiDataAvailability';
import { useSyncPageDataSource } from '../utils/pageDataSource';
import { ApiStatusNotice } from '../components/Common/ApiStatusNotice';
import { LoadingStateDetail } from '../components/Common/StateComponents';
import type { TopTraderOverview, SeatRankEntry } from '../../../shared/types';

const { Title, Text } = Typography;
const COLORS = ['#cf1322', '#3f8600', '#1890ff', '#fa8c16', '#722ed1', '#13c2c2'];
const OVERVIEW = '/api/top-traders/overview';
const SEATS = '/api/top-traders/seat/rank';

type Section<T> =
  | { data: T; status?: never; warning?: string }
  | { data: null; status: ApiStatus; warning?: never };

function overviewProblem(data: TopTraderOverview) {
  const totals = [data.totalStocks, data.buyDominantCount, data.sellDominantCount, data.totalNetAmount];
  const lists = [data.topBuyStocks, data.topSellStocks];
  if (!totals.every(Number.isFinite) || !lists.every(list =>
    Array.isArray(list) && list.every(row => row?.symbol && Number.isFinite(row.netAmount)))) {
    return '上榜统计或明细缺失';
  }
  return undefined;
}

function rankProblem(data: TopTraderSeatRank, note: string) {
  // 旧接口即使一侧报表失败也返回 eastmoney 和非空 rank，缺的一侧已被填成 0。
  // 要求同一句提到买卖侧及缺口，不根据单笔金额为 0 或无关字段缺失推断。
  const side = /买入|卖出|[买卖][方侧]|单侧|单边|DAILYDETAILS(BUY|SELL)/i;
  const missing = /不可|缺失|缺少|失败|未取[得到全]|未获取|未能|无法|不全|不完整|未返回|暂缺|无数据|交易日不符/;
  const oneSide = /[仅只](?:[有含用剩]|返回|提供|取到)?了?(?:买入|卖出|[买卖][方侧]|单侧|单边)/;
  if (oneSide.test(note) || note.split(/[。；;\n]/).some(part => side.test(part) && missing.test(part))) {
    return '买卖席位数据不全，无法按净买入额排名';
  }
  if (!Array.isArray(data.rank)) return '未返回席位排行';
  if (data.rank.length === 0) {
    // 两侧报表均成功但当天没有记录，同样是有来源、有交易日的查询结果。
    const confirmed = data.dataSource === 'eastmoney' || normalizeDataSource(data.dataSource) === 'real';
    return confirmed && data.tradeDate ? undefined : '无法确认席位排行';
  }
  if (!data.rank.every(row => row?.seatName && [
    row.rank, row.totalBuyAmount, row.totalSellAmount, row.netAmount, row.appearCount,
  ].every(Number.isFinite))) return '席位金额或排名信息缺失，无法核实净买入额';
  return undefined;
}

function readSection<T extends TopTraderSource & { tradeDate?: string }>(
  result: PromiseSettledResult<T>, endpoint: string, label: string, problem: (data: T, note: string) => string | undefined,
): Section<T> {
  if (result.status === 'rejected') {
    const http = classifyAxiosError(result.reason);
    const status = http && http.kind !== 'ok' ? http : statusFromFailure(result.reason, endpoint);
    return { data: null, status: { ...status, endpoint } };
  }

  const data = result.value;
  const source = normalizeDataSource(data?.dataSource);
  const note = [...new Set([data?.notes, data?.unavailableReason].filter(Boolean))].join('。');
  const issue = !data || source === 'unavailable' ? '数据不可用' : problem(data, note);
  if (issue) {
    const reason = [`${label} · ${issue}`, note].filter(Boolean).join('。');
    return { data: null, status: { kind: 'unavailable', endpoint, reason } };
  }
  if (source === 'partial' || data.dataSource === 'stale') {
    return { data, warning: label + ' · ' + (note || '仅有部分数据可用') };
  }
  return { data };
}

async function loadTopTraders() {
  const [summary, ranking] = await Promise.allSettled([
    fetchTopTraderOverviewTyped(), fetchTopTraderSeatRankWithMeta(20),
  ]);
  const overview = readSection(summary, OVERVIEW, '龙虎榜概览', overviewProblem);
  const seats = readSection(ranking, SEATS, '席位排行', rankProblem);
  const warnings = [overview.warning, seats.warning].filter(Boolean);
  const overviewDate = overview.data?.tradeDate;
  const seatDate = seats.data?.tradeDate;
  if (overviewDate && seatDate && overviewDate !== seatDate) {
    warnings.push(`交易日不一致，概览为 ${overviewDate}，席位排行为 ${seatDate}。请分别查看。`);
  }
  if ((overview.data && !overviewDate) || (seats.data && !seatDate)) {
    warnings.push('部分交易日未提供，无法核对日期。');
  }
  const source = !overview.data && !seats.data ? 'unavailable'
    : !overview.data || !seats.data || warnings.length ? 'partial' : 'real';
  return { overview, seats, source, warnings };
}

// 网关的未部署登记跨请求保留。重试只撤销本页两个端点的旧判断。
function clearTopTraderFailures() {
  const records = snapshotNotDeployed();
  const others = records.filter(r => r.endpoint !== OVERVIEW && r.endpoint !== SEATS);
  if (records.length === others.length) return;
  clearNotDeployed();
  others.forEach(r => recordNotDeployed(r.endpoint, r.httpStatus, r.reason));
}

function failureDetail(status?: ApiStatus) {
  if (!status?.httpStatus) return;
  return ['HTTP ' + status.httpStatus, status.kind === 'not-deployed' && status.reason]
    .filter(Boolean).join(' · ');
}

function netColor(amount: number) {
  if (amount === 0) return 'var(--text-primary)';
  return amount > 0 ? 'var(--color-up)' : 'var(--color-down)';
}

const TopTradersPage: React.FC = () => {
  const [result, setResult] = useState<Awaited<ReturnType<typeof loadTopTraders>> | null>(null);
  const [attempt, setAttempt] = useState(0);
  useSyncPageDataSource(result?.source ?? null);

  useEffect(() => {
    let active = true;
    loadTopTraders().then(next => { if (active) setResult(next); });
    return () => { active = false; };
  }, [attempt]);

  const retry = () => {
    clearTopTraderFailures();
    setResult(null);
    setAttempt(value => value + 1);
  };

  const overview = result?.overview.data;
  const seats = result?.seats.data;

  const stockColumns = [
    { title: '代码', dataIndex: 'symbol', key: 'symbol' },
    { title: '名称', dataIndex: 'name', key: 'name', render: (v: string) => <Text strong>{v}</Text> },
    {
      title: '净买入',
      dataIndex: 'netAmount',
      key: 'netAmount',
      render: (val: number) => (
        <span style={{ color: netColor(val) }}>
          {val > 0 ? '+' : ''}{formatAmount(val)}
        </span>
      ),
      sorter: (a: Record<string, unknown>, b: Record<string, unknown>) => (a.netAmount as number) - (b.netAmount as number),
    },
    { title: '上榜原因', dataIndex: 'reason', key: 'reason',
      render: (v: string) => <Tag color="blue">{v}</Tag> },
  ];

  const seatColumns = [
    { title: '排名', dataIndex: 'rank', key: 'rank', width: 60,
      render: (val: number) => val <= 3
        ? <Tag color={['gold', 'silver', 'bronze'][val - 1]}>{val}</Tag>
        : val },
    { title: '营业部/机构', dataIndex: 'seatName', key: 'seatName',
      render: (v: string, r: SeatRankEntry) => (
        <Space>
          {r.isOrganizational && <BankOutlined style={{ color: '#722ed1' }} />}
          <Text>{v}</Text>
        </Space>
      ) },
    { title: '买入总额', dataIndex: 'totalBuyAmount', key: 'totalBuyAmount',
      render: (v: number) => <span style={{ color: 'var(--color-up)' }}>{formatAmount(v)}</span> },
    { title: '卖出总额', dataIndex: 'totalSellAmount', key: 'totalSellAmount',
      render: (v: number) => <span style={{ color: 'var(--color-down)' }}>{formatAmount(v)}</span> },
    { title: '净买入', dataIndex: 'netAmount', key: 'netAmount',
      render: (v: number) => (
        <span style={{ color: netColor(v), fontWeight: 500 }}>
          {v > 0 ? '+' : ''}{formatAmount(v)}
        </span>
      ),
      sorter: (a: SeatRankEntry, b: SeatRankEntry) => a.netAmount - b.netAmount },
    { title: '上榜次数', dataIndex: 'appearCount', key: 'appearCount',
      render: (v: number) => <Tag>{v}次</Tag> },
  ];

  // 行业分布饼图数据
  const industryData = overview?.industryDistribution
    ? Object.entries(overview.industryDistribution).map(([name, value]) => ({ name, value }))
    : [];

  // 加载态：早返回，保留页面标题避免加载时闪失
  if (!result) {
    return (
      <div style={{ padding: 24 }}>
        <Title level={3}>
          <TrophyOutlined /> 龙虎榜
        </Title>
        <LoadingStateDetail
          title="正在加载龙虎榜数据..."
          description="席位资金流向与上榜个股统计计算中"
        />
      </div>
    );
  }

  const { source, warnings } = result;
  return (
    <div style={{ padding: '20px clamp(8px, 2vw, 24px)' }}>
      <Title level={3}>
        <TrophyOutlined /> 龙虎榜
      </Title>
      {source !== 'real' && (
        <Space direction="vertical" role="status" style={{ width: '100%', marginBottom: 16, overflowWrap: 'anywhere' }}>
          <Space wrap>
            <Text strong>
              {source === 'partial' ? '部分数据可用' : '龙虎榜数据不可用'}
              {overview && !seats && ' · 暂缺席位排行'}
              {seats && !overview && ' · 暂缺概览'}
            </Text>
            <Button onClick={retry} style={{ minHeight: 44 }}>重试</Button>
          </Space>
          {warnings.map(message => <div key={message}>{message}</div>)}
          <ApiStatusNotice status={result.overview.status} moduleName="龙虎榜概览"
            extra={failureDetail(result.overview.status)} />
          <ApiStatusNotice status={result.seats.status} moduleName="席位排行"
            extra={failureDetail(result.seats.status)} />
        </Space>
      )}

      {overview && (
        <>
          <div style={{ marginBottom: 8 }}><Text type="secondary">概览交易日 {overview.tradeDate || '未提供'}</Text></div>
          <Row gutter={[16, 16]} style={{ marginBottom: 24 }}>
            <Col xs={12} md={6}>
              <Card size="small">
                <Statistic
                  title="上榜股票数"
                  value={overview.totalStocks}
                  suffix="只"
                  prefix={<TrophyOutlined />}
                />
              </Card>
            </Col>
            <Col xs={12} md={6}>
              <Card size="small">
                <Statistic
                  title="买入席位占优"
                  value={overview.buyDominantCount}
                  suffix="只"
                  valueStyle={{ color: 'var(--color-up)' }}
                  prefix={<ArrowUpOutlined />}
                />
              </Card>
            </Col>
            <Col xs={12} md={6}>
              <Card size="small">
                <Statistic
                  title="卖出席位占优"
                  value={overview.sellDominantCount}
                  suffix="只"
                  valueStyle={{ color: 'var(--color-down)' }}
                  prefix={<ArrowDownOutlined />}
                />
              </Card>
            </Col>
            <Col xs={12} md={6}>
              <Card size="small">
                <Statistic
                  title="净买入总额"
                  value={formatAmount(overview.totalNetAmount)}
                  valueStyle={{ color: netColor(overview.totalNetAmount) }}
                />
              </Card>
            </Col>
          </Row>

          <Row gutter={[16, 16]} style={{ marginBottom: 24 }}>
            <Col xs={24} lg={12}>
              <Card title="净买入 TOP" size="small">
                <Table
                  dataSource={overview.topBuyStocks}
                  columns={stockColumns}
                  rowKey="symbol"
                  scroll={{ x: 380 }}
                  pagination={false}
                  size="small"
                />
              </Card>
            </Col>
            <Col xs={24} lg={12}>
              <Card title="净卖出 TOP" size="small">
                <Table
                  dataSource={overview.topSellStocks}
                  columns={stockColumns}
                  rowKey="symbol"
                  scroll={{ x: 380 }}
                  pagination={false}
                  size="small"
                />
              </Card>
            </Col>
          </Row>
        </>
      )}

      {seats && (
        <Card
          title={<><BankOutlined /> 营业部/机构排行</>}
          size="small"
          style={{ marginBottom: 24 }}
        >
          <div style={{ marginBottom: 8 }}><Text type="secondary">席位交易日 {seats.tradeDate || '未提供'}</Text></div>
          {seats.rank.length ? (
            <Table
              dataSource={seats.rank}
              columns={seatColumns}
              rowKey="seatName"
              pagination={{ pageSize: 10 }}
              scroll={{ x: 600 }}
              size="small"
            />
          ) : <Text>该交易日没有席位排行记录</Text>}
        </Card>
      )}

      {/* 行业分布 */}
      {industryData.length > 0 && (
        <Card title="上榜行业分布" size="small">
          <ResponsiveContainer width="100%" height={300}>
            <PieChart>
              <Pie
                data={industryData}
                cx="50%"
                cy="50%"
                outerRadius={100}
                dataKey="value"
                label={({ name, percent }: { name?: string; percent?: number }) => `${name} ${((percent ?? 0) * 100).toFixed(0)}%`}
              >
                {industryData.map((_, i) => (
                  <Cell key={i} fill={COLORS[i % COLORS.length]} />
                ))}
              </Pie>
              <Tooltip />
            </PieChart>
          </ResponsiveContainer>
        </Card>
      )}
    </div>
  );
};

function formatAmount(val: number): string {
  const abs = Math.abs(val);
  if (abs >= 1e8) return (val / 1e8).toFixed(2) + '亿';
  if (abs >= 1e4) return (val / 1e4).toFixed(2) + '万';
  return val.toFixed(2);
}

export default TopTradersPage;
