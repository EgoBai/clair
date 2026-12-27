/**
 * 大宗交易页面 (BlockTradesPage)
 *
 * 数据来源：后端 `/api/block-trades`（真实源=东方财富大宗交易接口），已实测返回真实成交记录。
 *
 * ## 从 `_archived/BlockTradesPage.tsx` 迁移时修正的失效契约
 *
 * 归档版不能照抄，它有 4 处与现役后端/工程约定不符（缺任何一处都会编译失败或静默空表）：
 *
 * 1. **logger 相对路径**（归档版 :7 `import logger from '../utils/logger'`）
 *    归档版位于 `pages/_archived/`，`../utils` 解析到 `pages/utils`（不存在）。
 *    移出到 `pages/` 后必须写成 `'../utils/logger'`。
 *
 * 2. **`id` 类型 number → string**（归档版 :21 `id: number`）
 *    后端 `withStableId`（backend/src/api/block-trades.ts:29-34）产出的是**字符串**
 *    `` `${symbol}-${tradeDate}-${i+1}` ``。用 number 声明会让 rowKey 与实际数据不符。
 *
 * 3. **「今日」视图不能传 `date=今天`**（归档版 :66）
 *    休市日按今天查真实源必然返回空数组，会被用户误读成「当天零成交」。
 *    后端已支持**不传 date 自动回退到最近一个有成交的交易日**（`getLatestBlockTrades`），
 *    所以本页默认视图**不传 date**，并展示后端返回的 `dataDateNote` 说明数据实际截至哪天。
 *
 * 4. **必须消费诚实契约字段**（归档版完全没有）
 *    后端会返回 `dataSource` / `dataDateNote` / `message`：
 *    - `dataSource:'unavailable'` → 上游真实源不可达。此时**渲染可解释文案，绝不渲染空表**
 *      （空表会被读成「今天没有大宗交易」，是失真）。
 *    - `dataSource:'realtime'` + `message` → 源可达但当日无成交，两者含义完全不同，不能混为一谈。
 *
 * ## 为什么不用 `services/api.ts` 的 `fetchBlockTrades*`
 *
 * 那三个封装（api.ts:623-638）内部是 `rawGet('/api/block-trades?...')`，而 `rawGet` 走
 * axios 实例，其 baseURL 来自 `config/apiBase.ts`，dev 下**已经是 `/api`** —— 拼出来是
 * `/api/api/block-trades`，实测 404（`{"code":"NOT_FOUND"}`）。
 * 正确写法是**不带 `/api` 前缀**（对齐 `breadthService` 的 `apiService.get('/breadth/current')`）。
 * 由于 `services/api.ts` 不在本工单的允许改动范围内，这里复用**同一个 axios 实例**
 * （`apiService.get`），继承其重试/缓存/拦截器，不另建第二套数据层、也不是裸写 fetch。
 * 待 `api.ts` 的 `rawGet('/api/...')` 前缀被修正后，可一行切回 `fetchBlockTrades`。
 *
 * ## 本单不展示 industryDistribution
 *
 * 后端诚实返回 `[]`（真实大宗交易接口不含行业字段，且无可靠 symbol→行业映射），
 * 绝不用随机行业填充，故本页不渲染该模块。
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { Link } from 'react-router-dom';
import {
  Table, Tag, Space, Typography, Button, Tooltip, Progress, Spin,
} from 'antd';
import type { ColumnsType } from 'antd/es/table';
import {
  SwapOutlined, RiseOutlined, FallOutlined, DollarOutlined,
  ReloadOutlined, InfoCircleOutlined, WarningOutlined,
} from '@ant-design/icons';
import { apiService } from '../services/api';
import logger from '../utils/logger';
import { statusFromFailure } from '../services/apiGateway';
import { type ApiStatus } from '../utils/apiStatus';
import { ApiStatusNotice } from '../components/Common/ApiStatusNotice';

// ===== 类型（与 backend/src/api/block-trades.ts 的响应契约对齐） =====

interface BlockTrade {
  /** 后端 withStableId 产出的稳定 id，**字符串**形如 `601088-2026-09-30-1` */
  id: string;
  symbol: string;
  name: string;
  tradeDate: string;
  price: number;
  closePrice: number;
  volume: number;
  amount: number;
  /** 折溢价率，单位 %。>0 溢价、<0 折价 */
  discount: number;
  buyer: string;
  seller: string;
}

interface BlockTradeSummary {
  totalAmount: number;
  totalVolume: number;
  avgDiscount: number;
  premiumCount: number;
  discountCount: number;
  tradeCount: number;
}

interface BlockTradesResp {
  /** 'realtime' = 真实源可达（可能含 0 条）；'unavailable' = 上游不可达 */
  dataSource: 'realtime' | 'unavailable' | string;
  date?: string;
  /** 休市日/无成交时说明数据实际截至哪个交易日 */
  dataDateNote?: string;
  /** 诚实降级说明（中文），可直接展示 */
  message?: string;
  trades: BlockTrade[];
  pagination: { page: number; pageSize: number; total: number; totalPages: number };
  summary: BlockTradeSummary;
}

// ===== 主题（深色） =====

const BG = '#0f172a';
const CARD_BG = '#1a2332';
const BORDER = '#2a3547';
const TEXT = '#e2e8f0';
const TEXT_SEC = '#94a3b8';
/** 涨红跌绿（A 股口径） */
const COLOR_UP = 'var(--color-up)';
const COLOR_DOWN = 'var(--color-down)';
const WARN = '#f59e0b';

const PAGE_SIZE = 20;

type BlockTradesState =
  | { kind: 'loading'; page: number; recovering?: boolean }
  | { kind: 'failed'; status: ApiStatus }
  | { kind: 'unavailable'; message?: string }
  | { kind: 'inconsistent' }
  | { kind: 'ready'; data: BlockTradesResp };

// 页内明细和全日汇总口径不同。只有来源、笔数和明细一致时，空页才可能表示全日为零。
function checkPage(data: BlockTradesResp, page: number): 'ready' | 'out-of-range' | 'inconsistent' {
  const { pagination, summary, trades } = data;
  const total = pagination?.total;
  if (data.dataSource !== 'realtime' || !Array.isArray(trades) || !pagination || !summary ||
      !Number.isSafeInteger(total) || total < 0 || summary.tradeCount !== total ||
      pagination.page !== page || pagination.pageSize !== PAGE_SIZE ||
      pagination.totalPages !== Math.ceil(total / PAGE_SIZE)) {
    return 'inconsistent';
  }

  if (total === 0) {
    const contradictory = [summary.premiumCount, summary.discountCount, summary.totalAmount, summary.totalVolume, summary.avgDiscount]
      .some(value => value != null && value !== 0);
    return trades.length === 0 && !contradictory ? 'ready' : 'inconsistent';
  }
  if (!data.date) return 'inconsistent';
  if (page > pagination.totalPages) return trades.length === 0 ? 'out-of-range' : 'inconsistent';
  // 后端定长切页，末页应恰好返回当天剩余的笔数。
  const expectedRows = Math.min(PAGE_SIZE, total - (page - 1) * PAGE_SIZE);
  if (trades.length !== expectedRows ||
      trades.some(row => row.tradeDate !== data.date ||
        ![row.price, row.closePrice, row.volume, row.amount, row.discount].every(Number.isFinite))) return 'inconsistent';
  if (![summary.totalAmount, summary.totalVolume, summary.avgDiscount].every(Number.isFinite) ||
      ![summary.premiumCount, summary.discountCount].every(n => Number.isSafeInteger(n) && n >= 0) ||
      summary.premiumCount + summary.discountCount > total) return 'inconsistent';
  return 'ready';
}

const formatAmount = (val: number): string => {
  if (val >= 1e8) return `${(val / 1e8).toFixed(2)} 亿`;
  if (val >= 1e4) return `${(val / 1e4).toFixed(2)} 万`;
  return val.toFixed(0);
};

const formatVolume = (val: number): string => {
  if (val >= 1e8) return `${(val / 1e8).toFixed(2)} 亿股`;
  if (val >= 1e4) return `${(val / 1e4).toFixed(0)} 万股`;
  return `${val} 股`;
};

const cardStyle: React.CSSProperties = {
  background: CARD_BG,
  border: `1px solid ${BORDER}`,
  borderRadius: 10,
  padding: '14px 16px',
};

/** 诚实契约提示条：dataDateNote（休市说明）/ message（降级原因） */
const NoticeBar: React.FC<{ tone: 'info' | 'warn' | 'empty'; children: React.ReactNode }> = ({ tone, children }) => (
  <div
    data-testid={tone === 'warn' ? 'block-trades-degraded' : tone === 'empty' ? 'block-trades-empty' : 'block-trades-datanote'}
    style={{
      display: 'flex', alignItems: 'flex-start', gap: 8,
      padding: '10px 14px', marginBottom: 16,
      borderRadius: 8,
      background: tone === 'warn' ? 'rgba(245,158,11,0.10)' : 'rgba(56,132,255,0.10)',
      border: `1px solid ${tone === 'warn' ? 'rgba(245,158,11,0.35)' : 'rgba(56,132,255,0.30)'}`,
      color: tone === 'warn' ? WARN : TEXT_SEC,
      fontSize: 13, lineHeight: 1.6,
    }}
  >
    {tone === 'warn'
      ? <WarningOutlined style={{ marginTop: 3, flexShrink: 0 }} />
      : <InfoCircleOutlined style={{ marginTop: 3, flexShrink: 0 }} />}
    <span>{children}</span>
  </div>
);

const BlockTradesPage: React.FC = () => {
  const [state, setState] = useState<BlockTradesState>({ kind: 'loading', page: 1 });
  const request = useRef<symbol | null>(null);

  const fetchPage = useCallback(async (page: number) => {
    const id = Symbol();
    request.current = id;
    setState({ kind: 'loading', page });
    // 不传今天的日期，休市时由后端给出最近有成交的交易日。
    const read = async (n: number) => {
      const response = await apiService.get<BlockTradesResp>('/block-trades', { page: n, pageSize: PAGE_SIZE });
      if (!response.success || !response.data) throw new Error('大宗交易接口未返回有效结果');
      return response.data;
    };
    try {
      let data = await read(page);
      if (request.current !== id) return;
      let result = checkPage(data, page);
      if (result === 'out-of-range') {
        // 日切后原页可能超界。只回首页一次，两个响应的交易日和全日笔数必须吻合。
        const { date, pagination } = data;
        setState({ kind: 'loading', page: 1, recovering: true });
        data = await read(1);
        if (request.current !== id) return;
        result = data.date === date && data.pagination?.total === pagination.total
          ? checkPage(data, 1) : 'inconsistent';
      }
      if (data.dataSource === 'unavailable') {
        setState({ kind: 'unavailable', message: data.message });
      } else {
        setState(result === 'ready' ? { kind: 'ready', data } : { kind: 'inconsistent' });
      }
    } catch (err) {
      if (request.current !== id) return;
      logger.error('加载大宗交易失败:', err);
      setState({ kind: 'failed', status: statusFromFailure(err, '/api/block-trades') });
    }
  }, []);

  useEffect(() => {
    void fetchPage(1);
    return () => { request.current = null; };
  }, [fetchPage]);

  const resp = state.kind === 'ready' ? state.data : null;
  const summary = resp?.summary;
  const page = resp?.pagination.page ?? 1;
  const refresh = () => { void fetchPage(page); };
  const fetchStatus = state.kind === 'failed' ? state.status : null;

  const columns: ColumnsType<BlockTrade> = [
    {
      title: '排名',
      key: 'rank',
      width: 64,
      render: (_: unknown, __: unknown, index: number) => {
        const rank = (page - 1) * PAGE_SIZE + index + 1;
        if (rank <= 3) {
          const color = rank === 1 ? 'gold' : rank === 2 ? 'silver' : 'bronze';
          return <Tag color={color} style={{ fontWeight: 700 }}>{rank}</Tag>;
        }
        return <span style={{ color: TEXT_SEC }}>{rank}</span>;
      },
    },
    {
      title: '股票',
      key: 'stock',
      width: 150,
      render: (_, record) => (
        <Space direction="vertical" size={0}>
          {/* 行内可点进个股详情（用 Link 而非归档版的 <a href>，避免整页刷新） */}
          <Link to={`/stocks/${record.symbol}`} style={{ fontWeight: 600 }}>{record.name}</Link>
          <span style={{ color: TEXT_SEC, fontSize: 12 }}>{record.symbol}</span>
        </Space>
      ),
    },
    {
      title: '成交价',
      dataIndex: 'price',
      width: 96,
      sorter: (a, b) => a.price - b.price,
      render: (v: number) => <span style={{ fontFamily: 'monospace', fontWeight: 600, color: TEXT }}>{v.toFixed(2)}</span>,
    },
    {
      title: '收盘价',
      dataIndex: 'closePrice',
      width: 96,
      render: (v: number) => <span style={{ fontFamily: 'monospace', color: TEXT_SEC }}>{v.toFixed(3)}</span>,
    },
    {
      title: '成交量',
      dataIndex: 'volume',
      width: 108,
      sorter: (a, b) => a.volume - b.volume,
      render: (v: number) => <span style={{ color: TEXT }}>{formatVolume(v)}</span>,
    },
    {
      title: '成交额',
      dataIndex: 'amount',
      width: 112,
      defaultSortOrder: 'descend',
      sorter: (a, b) => a.amount - b.amount,
      render: (v: number) => <span style={{ fontFamily: 'monospace', fontWeight: 600, color: COLOR_UP }}>{formatAmount(v)}</span>,
    },
    {
      title: '折溢价率',
      dataIndex: 'discount',
      width: 104,
      sorter: (a, b) => a.discount - b.discount,
      render: (v: number) => {
        const color = v > 0 ? COLOR_UP : v < 0 ? COLOR_DOWN : TEXT_SEC;
        return (
          <Tag color={v > 0 ? 'red' : v < 0 ? 'green' : 'default'} style={{ color, fontFamily: 'monospace' }}>
            {v > 0 ? '+' : ''}{v.toFixed(2)}%
          </Tag>
        );
      },
    },
    {
      title: '买方营业部',
      dataIndex: 'buyer',
      width: 180,
      ellipsis: true,
      render: (v: string) => (v ? <Tooltip title={v}><span style={{ color: TEXT }}>{v}</span></Tooltip> : <span style={{ color: TEXT_SEC }}>—</span>),
    },
    {
      title: '卖方营业部',
      dataIndex: 'seller',
      width: 180,
      ellipsis: true,
      render: (v: string) => (v ? <Tooltip title={v}><span style={{ color: TEXT }}>{v}</span></Tooltip> : <span style={{ color: TEXT_SEC }}>—</span>),
    },
  ];

  const statCards = summary && summary.tradeCount > 0 ? (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))', gap: 12, marginBottom: 16 }}>
      <div style={cardStyle}>
        <div style={{ color: TEXT_SEC, fontSize: 12 }}>成交笔数</div>
        <div style={{ fontSize: 22, fontWeight: 700, color: TEXT, fontFamily: 'monospace' }}>{summary.tradeCount}</div>
      </div>
      <div style={cardStyle}>
        <div style={{ color: TEXT_SEC, fontSize: 12 }}><DollarOutlined /> 总成交额</div>
        <div style={{ fontSize: 22, fontWeight: 700, color: COLOR_UP, fontFamily: 'monospace' }}>{formatAmount(summary.totalAmount)}</div>
      </div>
      <div style={cardStyle}>
        <div style={{ color: TEXT_SEC, fontSize: 12 }}>总成交量</div>
        <div style={{ fontSize: 22, fontWeight: 700, color: TEXT, fontFamily: 'monospace' }}>{formatVolume(summary.totalVolume)}</div>
      </div>
      <div style={cardStyle}>
        <div style={{ color: TEXT_SEC, fontSize: 12 }}>
          平均折溢价{summary.avgDiscount !== 0 && (summary.avgDiscount > 0 ? <RiseOutlined /> : <FallOutlined />)}
        </div>
        <div style={{
          fontSize: 22, fontWeight: 700, fontFamily: 'monospace',
          color: summary.avgDiscount > 0 ? COLOR_UP : summary.avgDiscount < 0 ? COLOR_DOWN : TEXT_SEC,
        }}>
          {summary.avgDiscount > 0 ? '+' : ''}{summary.avgDiscount.toFixed(2)}%
        </div>
      </div>
      <div style={cardStyle}>
        <div style={{ color: TEXT_SEC, fontSize: 12 }}>溢价成交</div>
        <div style={{ fontSize: 22, fontWeight: 700, color: COLOR_UP, fontFamily: 'monospace' }}>{summary.premiumCount}</div>
      </div>
      <div style={cardStyle}>
        <div style={{ color: TEXT_SEC, fontSize: 12 }}>折价成交</div>
        <div style={{ fontSize: 22, fontWeight: 700, color: COLOR_DOWN, fontFamily: 'monospace' }}>{summary.discountCount}</div>
      </div>
    </div>
  ) : null;

  return (
    <div style={{
      background: BG, color: TEXT, padding: 'clamp(12px, 4vw, 24px)',
      // 翻页时给将要出现的明细留位置。短提示按内容收起，避免刷新按钮留在固定顶栏后面。
      minHeight: state.kind === 'loading' ? '75vh' : undefined,
    }}>
      <div style={{ maxWidth: 1400, margin: '0 auto' }}>
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', alignItems: 'center', marginBottom: 16, gap: '4px 12px' }}>
          <Typography.Title level={3} style={{ color: TEXT, margin: 0 }}>
            <SwapOutlined /> 大宗交易
          </Typography.Title>
          <Button icon={<ReloadOutlined />} onClick={refresh}
            loading={state.kind === 'loading' && state.page === 1 && !state.recovering}>刷新</Button>
          <div style={{ gridColumn: '1 / -1', color: TEXT_SEC, fontSize: 12 }}>
            真实源：东方财富大宗交易接口 · 默认展示最近一个有成交的交易日
          </div>
        </div>

        {/* ---- 诚实契约消费区 ---- */}

        {/* (a) 取数失败 / 端点未部署 —— 形态由 ApiStatusNotice 判别渲染。
             仅 confirmed 的「真失败」才保留「这表示未能取到数据…」这句领域提示，
             「未部署」不能用它，否则等于把环境缺失说成了数据传输问题。 */}
        {fetchStatus && (
          <div data-testid="block-trades-degraded">
            <ApiStatusNotice
              status={fetchStatus}
              moduleName="大宗交易"
              onRetry={refresh}
              style={{ marginBottom: 12 }}
              extra={
                fetchStatus.kind === 'failed'
                  ? '这表示未能取到数据，不代表当天没有大宗交易。'
                  : undefined
              }
            />
          </div>
        )}

        {state.kind === 'loading' && (
          <div role="status" style={{ ...cardStyle, color: TEXT_SEC }}>
            <Space><Spin size="small" />
              {state.recovering ? '成交笔数已变化，正在返回第一页…' : '正在加载大宗交易…'}
            </Space>
          </div>
        )}

        {state.kind === 'unavailable' && (
          <NoticeBar tone="warn">
            上游大宗交易数据源暂不可用
            {state.message ? `：${state.message}` : '。'}
          </NoticeBar>
        )}

        {state.kind === 'inconsistent' && (
          <NoticeBar tone="warn">成交日期、笔数或明细无法核对，请刷新后重试。</NoticeBar>
        )}

        {/* 统计卡：仅在真实拿到数据时展示 */}
        {statCards}

        {/* 溢价/折价分布 */}
        {summary && summary.tradeCount > 0 && (
          <div style={{ ...cardStyle, marginBottom: 16 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
              <span style={{ color: TEXT_SEC, fontSize: 13, whiteSpace: 'nowrap' }}>溢价/折价分布</span>
              <div style={{ flex: 1, minWidth: 'min(240px, 100%)' }}>
                <Progress
                  percent={Math.round((summary.premiumCount / summary.tradeCount) * 100)}
                  success={{ percent: Math.round((summary.discountCount / summary.tradeCount) * 100) }}
                  strokeColor={COLOR_UP}
                  format={() => `溢价 ${summary.premiumCount} 笔 / 折价 ${summary.discountCount} 笔`}
                />
              </div>
            </div>
          </div>
        )}

        {/* 日期说明紧邻明细，窄屏查看首笔时也能核对交易日。 */}
        {resp?.dataDateNote && (
          <NoticeBar tone="info">{resp.dataDateNote}</NoticeBar>
        )}

        {resp?.pagination.total === 0 && (
          <NoticeBar tone="empty">
            {resp.message || '真实源在最近交易日无大宗交易记录。'}
          </NoticeBar>
        )}

        {resp && (
          <div style={{ ...cardStyle, padding: 0, overflow: 'hidden' }}>
            <Table<BlockTrade>
              columns={columns}
              dataSource={resp.trades}
              rowKey="id"
              size="small"
              pagination={{
                current: page,
                pageSize: PAGE_SIZE,
                total: resp.pagination.total,
                onChange: (next) => { void fetchPage(next); },
                showSizeChanger: false,
                showTotal: (t) => `共 ${t} 笔`,
                style: { background: CARD_BG },
              }}
              scroll={{ x: 1200 }}
              locale={{ emptyText: '暂无真实大宗交易记录' }}
            />
          </div>
        )}
      </div>
    </div>
  );
};

export default BlockTradesPage;
