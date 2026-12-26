/**
 * 📊📈 自选组合 Hub — WatchlistHubPage
 * 
 * 合并原「自选追踪」和「复盘研究」两个独立页面为统一的 Tab 页面。
 * 
 * Tab 1: 📊 自选追踪 — 分组管理 + 实时行情表 + AI总结 + 异动提醒 + 推荐发现
 * Tab 2: 📈 AI复盘   — 区间表现复盘 + 涨跌分布 + AI分析 + 快速回测
 * 
 * 共享数据: 通过 useWatchlistData hook 一次加载行情/异动/信号，
 *          然后通过 WatchlistDataProvider Context 分发给两个 Tab。
 *
 * ── 展示窗口（VITE_SHOWCASE=1）──
 * 无后端时，本页探测后端不可达后改渲染**演示自选 / 演示复盘**，
 * 并在标题与表格上显式标注「演示数据」（诚实红线：绝不冒充真实行情）。
 * 注意：演示分组**只用于渲染，不写入 localStorage**，不会污染用户真实自选。
 */

import React, { useMemo, useCallback, useState, useEffect } from 'react';
import { useSearchParams, useNavigate } from 'react-router-dom';
import { Tabs, Typography, Space, Table, Tag, Card } from 'antd';
import {
  StarFilled,
  RobotOutlined,
  LoadingOutlined,
} from '@ant-design/icons';
import { THEME } from '../styles/theme-constants';
import { useWatchlistData } from '../hooks/useWatchlistData';
import { WatchlistDataProvider } from '../contexts/WatchlistDataContext';
import { isShowcaseBuild, isBackendReachable, DEMO_LABEL } from '../utils/showcase';
import { useSyncPageDataSource } from '../utils/pageDataSource';
import {
  DEMO_WATCHLIST,
  DEMO_WATCHLIST_GROUPS,
  DEMO_REVIEWS,
} from '../utils/demoData';
import WatchlistPage from './WatchlistPage';
import ReviewPage from './ReviewPage';

const { Text } = Typography;

/* ------------------------------------------------------------------ */
/*  Tab 配置                                                           */
/* ------------------------------------------------------------------ */

type HubTab = 'tracking' | 'review';

const TAB_ITEMS = [
  {
    key: 'tracking' as HubTab,
    label: (
      <Space size={6}>
        <StarFilled style={{ color: '#f59e0b', fontSize: 14 }} />
        <span>自选追踪</span>
      </Space>
    ),
    icon: null as React.ReactNode,
  },
  {
    key: 'review' as HubTab,
    label: (
      <Space size={6}>
        <RobotOutlined style={{ color: THEME.accent, fontSize: 14 }} />
        <span>AI复盘</span>
      </Space>
    ),
    icon: null as React.ReactNode,
  },
];

/* ------------------------------------------------------------------ */
/*  演示数据（展示模式专用，只读、不落盘）                                */
/* ------------------------------------------------------------------ */

interface DemoRow {
  key: string;
  group: string;
  symbol: string;
  name: string;
  price: number;
  changePercent: number;
  peRatio: number | null;
  notes: string;
}

/** 由 demoData 的演示自选 + 演示行情拼出表格行（全部为固定演示值） */
function buildDemoRows(): DemoRow[] {
  const groupName = new Map(DEMO_WATCHLIST_GROUPS.map(g => [g.id, g.name]));
  return DEMO_WATCHLIST.map((item) => {
    const q = item.stock.latestQuote;
    return {
      key: `${item.groupId}-${item.symbol}`,
      group: groupName.get(item.groupId) ?? item.groupId,
      symbol: item.symbol,
      name: item.name,
      price: q?.closePrice ?? 0,
      changePercent: q?.changePercent ?? 0,
      peRatio: q?.peRatio ?? null,
      notes: item.notes,
    };
  });
}

const DemoTrackingPanel: React.FC = () => {
  const rows = useMemo(buildDemoRows, []);
  const columns = useMemo(() => [
    { title: '分组', dataIndex: 'group', key: 'group', width: 110,
      render: (v: string) => <Tag color="blue">{v}</Tag> },
    { title: '代码', dataIndex: 'symbol', key: 'symbol', width: 120,
      render: (v: string) => <span style={{ fontFamily: 'monospace' }}>{v}</span> },
    { title: '名称', dataIndex: 'name', key: 'name', width: 110 },
    { title: '最新价', dataIndex: 'price', key: 'price', width: 100,
      render: (v: number) => <span style={{ fontFamily: 'monospace' }}>{v.toFixed(2)}</span> },
    { title: '涨跌幅', dataIndex: 'changePercent', key: 'changePercent', width: 100,
      render: (v: number) => (
        <span style={{ color: v >= 0 ? THEME.up : THEME.down, fontWeight: 600, fontFamily: 'monospace' }}>
          {v >= 0 ? '+' : ''}{v.toFixed(2)}%
        </span>
      ) },
    { title: 'PE', dataIndex: 'peRatio', key: 'peRatio', width: 90,
      render: (v: number | null) => <span style={{ fontFamily: 'monospace' }}>{v == null ? '—' : v.toFixed(1)}</span> },
    { title: '备注', dataIndex: 'notes', key: 'notes' },
  ], []);

  return (
    <Card
      size="small"
      style={{ background: THEME.cardBg, border: `1px solid ${THEME.border}`, marginTop: 12 }}
      title={
        <Space size={8}>
          <span style={{ color: THEME.text }}>演示自选组合</span>
          <Tag color="gold">{DEMO_LABEL}</Tag>
        </Space>
      }
    >
      <Text style={{ color: THEME.textSec, fontSize: 12, display: 'block', marginBottom: 8 }}>
        展示模式：当前站点没有后端，以下为固定演示数据，非真实行情，请勿据此决策。
      </Text>
      <Table
        dataSource={rows}
        columns={columns}
        size="small"
        pagination={false}
        scroll={{ x: 'max-content' }}
      />
    </Card>
  );
};

const DemoReviewPanel: React.FC = () => (
  <Card
    size="small"
    style={{ background: THEME.cardBg, border: `1px solid ${THEME.border}`, marginTop: 12 }}
    title={
      <Space size={8}>
        <span style={{ color: THEME.text }}>演示复盘记录</span>
        <Tag color="gold">{DEMO_LABEL}</Tag>
      </Space>
    }
  >
    <Text style={{ color: THEME.textSec, fontSize: 12, display: 'block', marginBottom: 8 }}>
      展示模式：当前站点没有后端，以下为固定演示数据，非真实复盘结论。
    </Text>
    {DEMO_REVIEWS.map((r) => (
      <div key={r.id} style={{ marginBottom: 16 }}>
        <Space size={8} wrap>
          <Text strong style={{ color: THEME.text }}>{r.title}</Text>
          <Text style={{ color: THEME.textSec, fontSize: 12 }}>{r.date}</Text>
          {r.tags.map(t => <Tag key={t}>{t}</Tag>)}
        </Space>
        <div style={{ color: THEME.textSec, fontSize: 13, marginTop: 4, lineHeight: 1.7 }}>{r.summary}</div>
      </div>
    ))}
  </Card>
);

/* ------------------------------------------------------------------ */
/*  Hub Page                                                           */
/* ------------------------------------------------------------------ */

const WatchlistHubPage: React.FC = () => {
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();

  // Read active tab from URL: /watchlist?tab=review → review tab
  const rawTab = searchParams.get('tab') || '';
  const activeTab: HubTab = rawTab === 'review' ? 'review' : 'tracking';

  // ---- 共享数据加载 (一次性) ----
  const watchlistData = useWatchlistData(30_000); // 30s auto-refresh

  // ---- 展示模式：探测后端，不可达则走演示分支 ----
  const [demoMode, setDemoMode] = useState(false);
  const [probing, setProbing] = useState(() => isShowcaseBuild());
  // 非演示模式交给子面板（WatchlistPage / ReviewPage）自己广播，避免父 effect 覆盖子状态
  useSyncPageDataSource(probing ? null : demoMode ? 'unavailable' : undefined);

  useEffect(() => {
    if (!isShowcaseBuild()) return;
    let cancelled = false;
    (async () => {
      const reachable = await isBackendReachable();
      if (cancelled) return;
      setDemoMode(!reachable);
      setProbing(false);
    })();
    return () => { cancelled = true; };
  }, []);

  // Handle tab change — update URL search param
  const handleTabChange = useCallback((key: string) => {
    setSearchParams(key === 'review' ? { tab: 'review' } : {}, { replace: true });
  }, [setSearchParams]);

  // ---- 页面标题 ----
  const pageTitle = useMemo(() => {
    return activeTab === 'review' ? '自选组合 · AI复盘' : '自选组合 · 追踪中心';
  }, [activeTab]);

  return (
    <WatchlistDataProvider value={watchlistData}>
      <div
        className="watchlist-hub-page"
        style={{
          minHeight: '100vh',
          background: THEME.bg,
        }}
      >
        {/* ---- Hub-level Header ---- */}
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            padding: '20px 32px 0',
            flexWrap: 'wrap',
            gap: 12,
          }}
        >
          <Space align="center" size={12}>
            <span style={{ fontSize: 26 }}>📊</span>
            <div>
              <Text
                strong
                style={{
                  color: THEME.text,
                  fontSize: 20,
                  display: 'block',
                  lineHeight: 1.3,
                }}
              >
                {pageTitle}
                {/* 诚实红线：演示数据必须显式标注 */}
                {demoMode && <Tag color="gold" style={{ marginLeft: 10, fontSize: 12 }}>{DEMO_LABEL}</Tag>}
              </Text>
              <Text style={{ color: THEME.textSec, fontSize: 12 }}>
                {demoMode
                  ? `演示数据 · ${DEMO_WATCHLIST.length} 只股票（非真实行情）`
                  : watchlistData.totalCount > 0
                  ? `追踪 ${watchlistData.totalCount} 只股票 · ${watchlistData.lastRefresh.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })} 更新`
                  : '暂无自选股，请先添加'}
              </Text>
            </div>
            {!demoMode && watchlistData.quotesLoading && (
              <LoadingOutlined style={{ color: THEME.accent, fontSize: 14 }} spin />
            )}
          </Space>
        </div>

        {/* ---- Tabs ---- */}
        <div style={{ padding: '0 32px' }}>
          <Tabs
            activeKey={activeTab}
            onChange={handleTabChange}
            destroyInactiveTabPane
            size="large"
            style={{ marginTop: 8 }}
            tabBarStyle={{
              borderBottom: `1px solid ${THEME.border}`,
              marginBottom: 0,
            }}
            items={TAB_ITEMS.map(item => ({
              key: item.key,
              label: item.label,
              children: null,
            }))}
          />

          {/* Tab content — conditionally rendered for performance */}
          <div style={{ marginTop: 0 }}>
            {probing ? (
              <div style={{ padding: 24, color: THEME.textSec }}>正在检测数据来源…</div>
            ) : demoMode ? (
              activeTab === 'tracking' ? <DemoTrackingPanel /> : <DemoReviewPanel />
            ) : (
              activeTab === 'tracking' ? (
                <WatchlistPage />
              ) : (
                <ReviewPage />
              )
            )}
          </div>
        </div>
      </div>
    </WatchlistDataProvider>
  );
};

export default WatchlistHubPage;
