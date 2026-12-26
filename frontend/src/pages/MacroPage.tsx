/**
 * 宏观仪表盘页面（S2-2）
 * 核心指标卡片 / 宏观趋势图(CPI vs PPI) / 利率与流动性 / 宏观日历
 *
 * 后端 /api/macro/* 暂未就绪：接口不可用时如实保持空态，不注入演示数据。
 *
 * 引擎复用：
 *  - macroEconomicEngine.analyzeMacroTrend —— 计算核心卡片环比方向与变化
 *  - macroCalendarEngine.EconomicEvent    —— 宏观日历事件数据模型
 */

import React, { useState, useEffect } from 'react';
import logger from '../utils/logger';
import {
  Card, Row, Col, Table, Tag, Typography,
} from 'antd';
import { LoadingStateDetail } from '../components/Common/StateComponents';
import { ApiStatusNotice } from '../components/Common/ApiStatusNotice';
import { statusFromFailure } from '../services/apiGateway';
import { readDataSource, type ApiStatus } from '../utils/apiStatus';
import { statusToDataSource, useSyncPageDataSource } from '../utils/pageDataSource';
import {
  ArrowUpOutlined, ArrowDownOutlined, LineChartOutlined,
  CalendarOutlined, FundOutlined, BankOutlined,
} from '@ant-design/icons';
import {
  LineChart, Line, XAxis, YAxis, Tooltip, ResponsiveContainer, Legend, CartesianGrid,
} from 'recharts';
import type { EconomicEvent } from '../utils/macroCalendarEngine';

const { Title, Text } = Typography;

/** 取数失败时用于状态判别的端点，与 MacroHubPage.macro.endpoint 保持一致 */
const MACRO_ENDPOINT = '/api/macro/overview';

/** 中国股市配色：涨/正向=红，跌/负向=绿；主色金融蓝 */
const UP = '#cf1322';
const DOWN = '#3f8600';
const BLUE = '#2962FF';

const fmtDate = (d: Date): string => {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

// ===================== 类型定义 =====================

interface CoreCard {
  label: string;
  unit: string;
  valueText: string;
  direction: 'up' | 'down' | 'flat';
  deltaText: string;
  series: number[];
}

interface RateRow {
  name: string;
  current: number;
  change: number;
  unit: string;
}

// ===================== 小组件 =====================

const Sparkline: React.FC<{ data: number[]; color: string; width?: number; height?: number }> = ({
  data, color, width = 130, height = 34,
}) => {
  if (data.length < 2) return null;
  const min = Math.min(...data);
  const max = Math.max(...data);
  const range = max - min || 1;
  const step = width / (data.length - 1);
  const points = data
    .map((v, i) => `${(i * step).toFixed(1)},${(height - ((v - min) / range) * (height - 6) - 3).toFixed(1)}`)
    .join(' ');
  return (
    <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`}>
      <polyline points={points} fill="none" stroke={color} strokeWidth={1.5} strokeLinejoin="round" />
    </svg>
  );
};

const DirArrow: React.FC<{ dir: 'up' | 'down' | 'flat' }> = ({ dir }) => {
  if (dir === 'up') return <ArrowUpOutlined style={{ color: UP }} />;
  if (dir === 'down') return <ArrowDownOutlined style={{ color: DOWN }} />;
  return <span style={{ color: '#8c8c8c' }}>—</span>;
};

const Stars: React.FC<{ level: EconomicEvent['importance'] }> = ({ level }) => {
  const n = level === 'high' ? 3 : level === 'medium' ? 2 : 1;
  return <span style={{ color: '#faad14', letterSpacing: 1 }}>{'★'.repeat(n)}{'☆'.repeat(3 - n)}</span>;
};

// ===================== 页面 =====================

const MacroPage: React.FC = () => {
  const [core, setCore] = useState<CoreCard[]>([]);
  const [trend24, setTrend24] = useState<Array<{ month: string; cpi: number; ppi: number }>>([]);
  const [rates, setRates] = useState<RateRow[]>([]);
  const [calendar, setCalendar] = useState<EconomicEvent[]>([]);
  const [loading, setLoading] = useState(true);
  /**
   * 取数失败的可解释状态。「真实无数据」保持 null —— 两者必须可分辨：
   * 前者显示失败原因，后者只显示空态，绝不互相冒充，也不注入演示数据。
   */
  const [apiStatus, setApiStatus] = useState<ApiStatus | null>(null);
  useSyncPageDataSource(statusToDataSource(apiStatus));

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    fetch(MACRO_ENDPOINT)
      .then((res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json();
      })
      .then((json) => {
        if (cancelled) return;
        if (readDataSource(json) === 'unavailable') {
          setApiStatus({ kind: 'unavailable', reason: json?.message });
          return;
        }
        setApiStatus(json?.success && json?.data ? { kind: 'ok' } : null);
        if (json?.success && json?.data) {
          setCore(json.data.core ?? []);
          setTrend24(json.data.trend24 ?? []);
          setRates(json.data.rates ?? []);
          setCalendar(json.data.calendar ?? []);
        }
        // 无数据则保持空态，不注入演示数据
      })
      .catch((err) => {
        if (cancelled) return;
        logger.warn('宏观接口不可用，已如实置空:', err);
        // 不注入演示数据，但必须把「没取到」说清楚 —— logger 在生产构建会被
        // drop_console 删除，只留日志等于用户看到整页空白却零提示。
        setApiStatus(statusFromFailure(err, MACRO_ENDPOINT));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const rateColumns = [
    { title: '指标', dataIndex: 'name', key: 'name' },
    {
      title: '当前值',
      key: 'current',
      render: (_: unknown, r: RateRow) => (
        <Text strong style={{ color: BLUE }}>{r.current.toFixed(2)}{r.unit}</Text>
      ),
    },
    {
      title: '近期变化',
      key: 'change',
      render: (_: unknown, r: RateRow) => {
        const up = r.change >= 0;
        return (
          <span style={{ color: up ? UP : DOWN }}>
            {up ? <ArrowUpOutlined /> : <ArrowDownOutlined />}
            {Math.abs(r.change).toFixed(2)}{r.unit}
          </span>
        );
      },
    },
  ];

  const calColumns = [
    { title: '日期', dataIndex: 'date', key: 'date', width: 110 },
    {
      title: '事件',
      dataIndex: 'name',
      key: 'name',
      render: (val: string) => <Text strong>{val}</Text>,
    },
    {
      title: '重要度',
      dataIndex: 'importance',
      key: 'importance',
      width: 90,
      render: (val: EconomicEvent['importance']) => <Stars level={val} />,
    },
    {
      title: '前值',
      key: 'previous',
      width: 90,
      render: (_: unknown, e: EconomicEvent) =>
        `${e.previous}${e.unit ? ' ' + e.unit : ''}`,
    },
    {
      title: '预期',
      key: 'forecast',
      width: 90,
      render: (_: unknown, e: EconomicEvent) =>
        `${e.forecast}${e.unit ? ' ' + e.unit : ''}`,
    },
  ];

  return (
    <div style={{ padding: 24 }}>
      <Row justify="space-between" align="middle" style={{ marginBottom: 16 }}>
        <Col>
          <Title level={3} style={{ margin: 0 }}>
            <FundOutlined /> 宏观仪表盘
            {core.length === 0 && (
              <Tag color={apiStatus?.kind === 'failed' ? 'error' : 'default'} style={{ marginLeft: 12 }}>
                {apiStatus?.kind === 'failed' ? '获取数据失败' : '数据未接入'}
              </Tag>
            )}
          </Title>
          <Text type="secondary">中国宏观经济核心指标 · 利率与流动性 · 数据发布日历</Text>
        </Col>
      </Row>

      {loading ? <LoadingStateDetail /> : apiStatus ? (
        // 取数失败与「真无数据」分开呈现：失败给明确原因，不拿空卡片冒充无数据
        <ApiStatusNotice
          status={apiStatus}
          moduleName="宏观数据"
          extra={
            apiStatus.kind === 'failed'
              ? '宏观数据获取失败：未能取到任何宏观指标，此处保持空态，未使用任何模拟值或演示数据填充。'
              : undefined
          }
          style={{ marginTop: 16 }}
        />
      ) : (
        <>
          {/* 1. 核心指标卡片区 */}
          <Row gutter={[16, 16]} style={{ marginBottom: 24 }}>
          {core.map((c) => {
            const color = c.direction === 'up' ? UP : c.direction === 'down' ? DOWN : BLUE;
            return (
              <Col xs={12} sm={8} lg={4} key={c.label}>
                <Card size="small" styles={{ body: { padding: 14 } }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <Text type="secondary" style={{ fontSize: 13 }}>{c.label}</Text>
                    <Tag style={{ marginRight: 0, fontSize: 11 }}>{c.unit || '—'}</Tag>
                  </div>
                  <div style={{ fontSize: 22, fontWeight: 600, margin: '6px 0 2px' }}>{c.valueText}</div>
                  <div style={{ fontSize: 12, color, marginBottom: 6 }}>
                    <DirArrow dir={c.direction} /> {c.deltaText}
                    <Text type="secondary" style={{ marginLeft: 4 }}>环比</Text>
                  </div>
                  <Sparkline data={c.series} color={color} />
                </Card>
              </Col>
            );
          })}
        </Row>

        {/* 2. 宏观趋势图：CPI vs PPI 近24个月 */}
        <Card
          title={<span><LineChartOutlined /> CPI vs PPI 同比走势（近24个月）</span>}
          style={{ marginBottom: 24 }}
        >
          <div style={{ width: '100%', height: 320 }}>
            <ResponsiveContainer>
              <LineChart data={trend24} margin={{ top: 8, right: 24, left: 8, bottom: 8 }}>
                <CartesianGrid strokeDasharray="3 3" />
                <XAxis dataKey="month" tick={{ fontSize: 12 }} />
                <YAxis tick={{ fontSize: 12 }} tickFormatter={(v: number) => `${v}%`} />
                <Tooltip formatter={(value: unknown) => `${value}%`} />
                <Legend />
                <Line type="monotone" dataKey="cpi" name="CPI 同比" stroke={UP} dot={false} />
                <Line type="monotone" dataKey="ppi" name="PPI 同比" stroke={BLUE} dot={false} />
              </LineChart>
            </ResponsiveContainer>
          </div>
        </Card>

        {/* 3. 利率与流动性 + 4. 宏观日历 */}
        <Row gutter={[16, 16]}>
          <Col xs={24} lg={10}>
            <Card
              title={<span><BankOutlined /> 利率与流动性</span>}
              style={{ marginBottom: 24 }}
            >
              <Table
                dataSource={rates}
                columns={rateColumns}
                rowKey="name"
                pagination={false}
                size="small"
              />
            </Card>
          </Col>
          <Col xs={24} lg={14}>
            <Card
              title={<span><CalendarOutlined /> 宏观日历（未来30天）</span>}
              style={{ marginBottom: 24 }}
            >
              <Table
                dataSource={calendar}
                columns={calColumns}
                rowKey="id"
                pagination={false}
                size="small"
                scroll={{ x: 480 }}
              />
            </Card>
          </Col>
        </Row>
        </>
      )}
    </div>
  );
};

export default MacroPage;
