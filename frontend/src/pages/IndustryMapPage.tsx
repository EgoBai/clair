/**
 * AI 产业地图页面
 * 
 * 核心功能：
 * 1. 产业链可视化图谱（React Flow）
 * 2. AI 产业链解读
 * 3. 相关标的推荐
 * 4. 智能问答
 */

import React, { useState, useCallback, useMemo, useEffect, useRef } from 'react';
import {
  Card,
  Row,
  Col,
  Typography,
  Tag,
  Space,
  Button,
  Spin,
  Skeleton,
  Tabs,
  List,
  Tooltip,
  Input,
  message,
  Divider,
  Alert,
} from 'antd';
import { EmptyState, ErrorState } from '../components/Common/StateComponents';
import { ApiStatusNotice } from '../components/Common/ApiStatusNotice';
import { type ApiStatus } from '../utils/apiStatus';
import { statusFromFailure } from '../services/apiGateway';
import { useSyncPageDataSource } from '../utils/pageDataSource';
import { readSseFrame } from '../utils/aiResponse';
import { CHAT_FALLBACK_MESSAGE } from '../services/aiClient';
import {
  ApartmentOutlined,
  RocketOutlined,
  ThunderboltOutlined,
  FundOutlined,
  QuestionCircleOutlined,
  StarOutlined,
  StarFilled,
  RiseOutlined,
  FallOutlined,
  InfoCircleOutlined,
  SendOutlined,
  FilterOutlined,
} from '@ant-design/icons';
import ReactFlow, {
  Node,
  Edge,
  Controls,
  Background,
  MarkerType,
  Position,
  Handle,
  NodeProps,
  useNodesState,
  useEdgesState,
  ConnectionLineType,
} from 'reactflow';
import 'reactflow/dist/style.css';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  IndustryChain,
  ChainSegment,
  ChainCompany,
  LayerType,
  LAYER_COLORS,
  LAYER_NAMES,
  POSITION_COLORS,
  POSITION_NAMES,
  HOT_CHAINS,
  ChainNodeData,
  IndustryChainSummary,
} from '../types/industryChain';
import { renderMarkdown } from '../utils/markdown';
import { useWatchlistStore } from '../hooks/useWatchlistStore';
import { API_ORIGIN } from '../config/apiBase';
import { isShowcaseBuild, DEMO_LABEL } from '../utils/showcase';
import { DEMO_INDUSTRY_CHAIN, buildIndustryScores } from '../utils/demoData';

const { Title, Text, Paragraph } = Typography;
const { TabPane } = Tabs;

/**
 * 后端地址取自唯一真源 config/apiBase.ts（不再自行解析环境变量）。
 *
 * 为什么用 API_ORIGIN（根地址）而不是 API_BASE_URL（含 /api）：
 * 本页所有请求在调用处自行拼接 `${API_BASE}/api/xxx`，需要的是不含 `/api` 的根地址。
 * 若取含 `/api` 的地址会拼出 `/api/api/xxx` → 必 404。
 *
 * dev 下 API_ORIGIN 为空串，请求路径相对（`/api/xxx`），由 Vite proxy 转发到
 * 127.0.0.1:3001 —— 与改动前硬编码的本机后端地址指向同一个后端，
 * 仅传输路径由「直连绝对地址」改为「走 proxy」，请求目标不变。
 *
 * 生产构建若缺 VITE_API_BASE，由 apiBase.ts 直接抛错（不回落到任何硬编码地址）。
 */
const API_BASE = API_ORIGIN;

// ============= 自定义节点组件 =============

/**
 * 产业链环节节点
 *
 * 对 data / data.segment / segment.* 全链路做防御：后端返回形态不一致或字段缺失时
 * 渲染「数据不完整」最小节点，绝不抛异常（历史上一次 undefined 就让整页渲染失败）。
 * 导出是为了让单测能直接按三种数据形态断言（见 src/__tests__/IndustryMapSegmentNode.test.tsx）。
 */
export const SegmentNode: React.FC<NodeProps<ChainNodeData>> = ({ data, selected }) => {
  const segment = data?.segment;
  const layerType = data?.layerType;
  const color = LAYER_COLORS[layerType as LayerType] || '#1890ff';
  const _navigate = useNavigate();

  // 数据兜底：data 或 data.segment 缺失时渲染最小节点，绝不抛异常
  // （后端返回形态不一致/字段缺失时，不能让整页被 React 冒泡成「渲染失败」）
  if (!segment) {
    return (
      <div
        style={{
          padding: '12px 16px',
          borderRadius: 8,
          border: `2px solid ${selected ? 'var(--accent-solid)' : color}`,
          background: selected ? 'var(--accent-light)' : 'var(--bg-card)',
          minWidth: 180,
          cursor: 'pointer',
          boxShadow: selected ? 'var(--glow-accent)' : 'var(--shadow-sm)',
        }}
      >
        <Handle type="target" position={Position.Left} style={{ background: color }} />
        <Tag color={color} style={{ margin: 0 }}>
          {layerType ? LAYER_NAMES[layerType] : '环节'}
        </Tag>
        <div style={{ marginTop: 8, fontWeight: 600, fontSize: 16, color: 'var(--text-primary)' }}>
          数据不完整
        </div>
        <div style={{ color: 'var(--text-tertiary)', fontSize: 12, marginTop: 4 }}>
          该环节缺少数据，无法展示
        </div>
        <Handle type="source" position={Position.Right} style={{ background: color }} />
      </div>
    );
  }

  const companies = Array.isArray(segment.companies) ? segment.companies : [];
  const leaderCount = companies.filter(c => c && c.position === 'leader').length;
  const hasCompanies = companies.length > 0;
  // 诚实红线（2026-12-13）：无行情时不得用 0 当「最大涨幅」——
  // 那会让整个环节在涨幅榜上显示 0.00%，看起来像「没涨没跌」。
  const withQuote = companies.filter(c => typeof c?.changePercent === 'number' && Number.isFinite(c.changePercent));
  const topChange = withQuote.length > 0
    ? Math.max(...withQuote.map(c => c.changePercent as number))
    : null;

  // description 可能缺失/非字符串：回落到占位文案，绝不直接 .slice()
  const rawDescription = typeof segment.description === 'string' ? segment.description : '';
  const descText = rawDescription
    ? (rawDescription.length > 30 ? `${rawDescription.slice(0, 30)}...` : rawDescription)
    : '暂无描述';

  return (
    <div
      style={{
        padding: '12px 16px',
        borderRadius: 8,
        border: `2px solid ${selected ? 'var(--accent-solid)' : color}`,
        background: selected ? 'var(--accent-light)' : 'var(--bg-card)',
        minWidth: 180,
        cursor: 'pointer',
        transition: 'all 0.3s',
        boxShadow: selected ? 'var(--glow-accent)' : 'var(--shadow-sm)',
      }}
    >
      <Handle type="target" position={Position.Left} style={{ background: color }} />
      
      <div style={{ marginBottom: 8 }}>
        <Tag color={color} style={{ margin: 0 }}>
          {layerType ? LAYER_NAMES[layerType] : '环节'}
        </Tag>
        {leaderCount > 0 && (
          <Tag color="red" style={{ marginLeft: 4 }}>
            {leaderCount}家龙头
          </Tag>
        )}
      </div>
      
      <div style={{ fontWeight: 600, fontSize: 16, marginBottom: 4, color: 'var(--text-primary)' }}>
        {segment.name || '未命名环节'}
      </div>
      
      <div style={{ color: 'var(--text-tertiary)', fontSize: 12, marginBottom: 8 }}>
        {descText}
      </div>
      
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <Text type="secondary" style={{ fontSize: 12 }}>
          {hasCompanies ? `${companies.length}家公司` : '暂无数据'}
        </Text>
        {/* 诚实红线：有公司但无行情时显示「—」而非 +0.00%（null >= 0 为 true 会误标红色） */}
        {hasCompanies && topChange != null ? (
          <Text
            style={{
              color: topChange >= 0 ? 'var(--color-up)' : 'var(--color-down)',
              fontWeight: 600,
              fontSize: 14,
            }}
          >
            {topChange >= 0 ? '+' : ''}{topChange.toFixed(2)}%
          </Text>
        ) : (
          <Text type="secondary" style={{ fontSize: 12 }}>
            {hasCompanies ? '行情不可用' : '—'}
          </Text>
        )}
      </div>
      
      <Handle type="source" position={Position.Right} style={{ background: color }} />
    </div>
  );
};

// 节点类型映射
const nodeTypes = {
  segment: SegmentNode,
};

// ============= 图谱布局算法 =============

/** 将产业链转换为 React Flow 节点和边 */
const chainToGraph = (chain: IndustryChain) => {
  const nodes: Node[] = [];
  const edges: Edge[] = [];
  
  if (!chain.layers || !Array.isArray(chain.layers)) {
    return { nodes, edges };
  }
  
  const layerPositions: Record<LayerType, number> = {
    upstream: 0,
    midstream: 450,
    downstream: 900,
    support: 650,
  };
  
  // 不原地 sort：chain 来自 state，原地排序会静默改动 state 对象
  const layers = [...chain.layers].sort((a, b) => (a.order || 0) - (b.order || 0));
  
  // 统一多层渲染: 上游(左)/中游(中)/下游(右), 按连线绘制边
  layers.forEach((layer) => {
    const x = layerPositions[layer.type as LayerType] || 0;
    const segments = Array.isArray(layer.segments) ? layer.segments : [];
    const totalSegments = segments.length;
    const spacing = Math.min(180, Math.max(100, 700 / Math.max(totalSegments, 1)));
    
    segments.forEach((segment, index) => {
      const y = index * spacing + 50;
      
      nodes.push({
        id: segment.id || `${layer.id || layer.type}-${index}`,
        type: 'segment',
        position: { x, y },
        data: {
          segment,
          layerType: layer.type,
        },
        sourcePosition: Position.Right,
        targetPosition: Position.Left,
      });
      
      (Array.isArray(segment.downstreamTo) ? segment.downstreamTo : []).forEach((targetId) => {
        edges.push({
          id: `${segment.id}-${targetId}`,
          source: segment.id,
          target: targetId,
          type: 'smoothstep',
          animated: true,
          style: {
            stroke: LAYER_COLORS[layer.type],
            strokeWidth: 2,
          },
          markerEnd: {
            type: MarkerType.ArrowClosed,
            color: LAYER_COLORS[layer.type],
          },
        });
      });
    });
  });
  
  return { nodes, edges };
};

/**
 * 流式问答的降级文案：与 aiClient 的 CHAT_FALLBACK_MESSAGE 同源，
 * 保证「LLM 不可用」在流式与非流式路径上对用户的说法一致。
 */
const CHAT_DEGRADE_OPTS = {
  unavailableMessage: CHAT_FALLBACK_MESSAGE.unavailable,
  errorMessage: CHAT_FALLBACK_MESSAGE.failed,
  notDeployedMessage: CHAT_FALLBACK_MESSAGE['not-deployed'],
};

function normalizeIndustryName(value: unknown): string {
  return String(value ?? '').trim().toLocaleLowerCase().replace(/\s+/g, '');
}

function normalizeCompanySymbol(value: unknown): string {
  return String(value ?? '').trim().toUpperCase().replace(/\.(SH|SZ|BJ)$/, '');
}

/** 跨产业链环节按规范化股票代码去重，并优先保留可用行情与龙头身份。 */
function deduplicateCompanies(companies: ChainCompany[]): ChainCompany[] {
  const bySymbol = new Map<string, ChainCompany>();
  companies.forEach((company, index) => {
    if (!company) return;
    const symbol = normalizeCompanySymbol(company.symbol);
    // 缺少代码时无法证明两条记录是同一家公司，保留各自记录。
    const key = symbol || `__missing_symbol_${index}`;
    const previous = bySymbol.get(key);
    if (!previous) {
      bySymbol.set(key, company);
      return;
    }

    const changePercent = Number.isFinite(company.changePercent)
      ? company.changePercent
      : previous.changePercent;
    const marketCap = Number.isFinite(company.marketCap)
      ? company.marketCap
      : previous.marketCap;
    bySymbol.set(key, {
      ...previous,
      ...company,
      position: previous.position === 'leader' || company.position === 'leader' ? 'leader' : company.position,
      ...(changePercent !== undefined ? { changePercent } : {}),
      ...(marketCap !== undefined ? { marketCap } : {}),
    });
  });
  return Array.from(bySymbol.values());
}

/** 景气度排序：缺失/非有限 score 沉底，绝不当 0 混入合法低分。 */
export function sortHotSectors<T extends { score?: unknown }>(sectors: T[]): T[] {
  return [...sectors].sort((a, b) => {
    const sa = typeof a?.score === 'number' && Number.isFinite(a.score) ? a.score : -Infinity;
    const sb = typeof b?.score === 'number' && Number.isFinite(b.score) ? b.score : -Infinity;
    return sb - sa;
  });
}

interface Sector {
  industry: string;
  score?: number | null;
  avg_change_percent?: number | null;
}

type SectorStatus = 'real' | 'partial' | 'unavailable' | 'stale' | 'demo';
interface SectorResult { status: SectorStatus; rows: Sector[] }

function readSectors(body: {
  success?: boolean;
  dataSource?: string;
  data?: Sector[] | { sectors?: Sector[]; dataSource?: string; meta?: { source?: string } };
} | null): SectorResult {
  // Express 与 Worker 都返回 data.sectors，兼容旧数组。静态产业链目录不含行情。
  const payload = body?.data;
  const nested = Array.isArray(payload) ? undefined : payload;
  const flags = [body?.dataSource, nested?.dataSource, nested?.meta?.source];
  const rows = Array.isArray(payload) ? payload : nested?.sectors;
  if (!body?.success || flags.includes('unavailable') || flags.includes('demo') || !Array.isArray(rows)) {
    return { status: 'unavailable', rows: [] };
  }
  const usable = rows.filter(row => typeof row?.industry === 'string' && row.industry.trim()
    && (Number.isFinite(row.score) || Number.isFinite(row.avg_change_percent)));
  if (!usable.length) return { status: 'unavailable', rows: [] };
  const incomplete = flags.includes('partial') || usable.length !== rows.length
    || usable.some(row => !Number.isFinite(row.score) || !Number.isFinite(row.avg_change_percent));
  return { status: flags.includes('stale') ? 'stale' : incomplete ? 'partial' : 'real', rows: sortHotSectors(usable).slice(0, 5) };
}

// ============= 主页面组件 =============
const IndustryMapPage: React.FC = () => {
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const industryParam = searchParams.get('industry');
  
  const [selectedChain, setSelectedChain] = useState<IndustryChain | null>(null);
  const [selectedSegment, setSelectedSegment] = useState<ChainSegment | null>(null);
  const detailAnchorRef = useRef<HTMLDivElement>(null);
  const [chains, setChains] = useState<IndustryChainSummary[]>(HOT_CHAINS);
  const [chainsLoaded, setChainsLoaded] = useState(false);
  const [initialLoading, setInitialLoading] = useState(true);    // 首次加载
  const [chainLoading, setChainLoading] = useState(false);       // 切换链加载（不遮挡整体）
  // 详情失败原因：失败时不再用硬编码链条冒充，改由错误态 + 重试承接
  const [chainError, setChainError] = useState<string | null>(null);
  const [chainStatus, setChainStatus] = useState<ApiStatus | null>(null);
  const detailRequestRef = useRef(0);
  const [chainDemo, setChainDemo] = useState(false);
  const [chainPartial, setChainPartial] = useState(false);
  const [sectors, setSectors] = useState<SectorResult | null>(null);
  const hotSectors = sectors?.rows ?? [];
  const [question, setQuestion] = useState('');
  const [aiAnswer, setAiAnswer] = useState('');
  // 诚实降级态：LLM 不可用时不把 ⚠️ 提示当 AI 解读正文，改由这里承载中文原因
  const [aiDegraded, setAiDegraded] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const watchlistStore = useWatchlistStore();
  
  // 获取产业链列表。带 industry 参数时，必须等列表确定后再判定参数是否合法。
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const fetchChains = async () => {
      try {
        const response = await fetch(`${API_BASE}/api/industry-chains`, { signal: controller.signal });
        const data = await response.json();
        const list = data?.data?.chains;
        const candidates = Array.isArray(list) ? list.filter(item => item?.id && item?.name) : [];
        if (active && response.ok && data?.success && candidates.length
          && ![data.dataSource, data.data?.dataSource].includes('unavailable')) {
          setChains(candidates);
        }
      } catch {
        // 保留已知的本地列表作为候选，API 失败后仍要完成匹配判定。
      } finally {
        if (active) setChainsLoaded(true);
      }
    };
    void fetchChains();
    return () => {
      active = false;
      controller.abort();
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    async function fetchHotSectors() {
      let result: SectorResult = { status: 'unavailable', rows: [] };
      try {
        const resp = await fetch(`${API_BASE}/api/sectors/momentum`, { signal: controller.signal });
        if (resp.ok) result = readSectors(await resp.json());
      } catch {
        // 板块请求失败不影响独立取得的产业链详情。
      }
      if (controller.signal.aborted) return;
      if (result.status === 'unavailable' && isShowcaseBuild()) {
        result = { status: 'demo', rows: buildIndustryScores().slice(0, 5) };
      }
      setSectors(result);
    }
    void fetchHotSectors();
    return () => controller.abort();
  }, []);

  // 根据 industry 参数匹配产业链 ID。匹配不到时返回 null，不能静默切换到另一条链。
  const matchChainId = useCallback((industryName: string): string | null => {
    const name = normalizeIndustryName(industryName);
    if (!name) return null;

    const exact = chains.find(c =>
      normalizeIndustryName(c.id) === name || normalizeIndustryName(c.name) === name,
    );
    if (exact) return exact.id;

    const fuzzy = chains.find(c => {
      const id = normalizeIndustryName(c.id);
      const chainName = normalizeIndustryName(c.name);
      return id.includes(name) || name.includes(id) || chainName.includes(name) || name.includes(chainName);
    });
    if (fuzzy) return fuzzy.id;

    const keywords: Record<string, string> = {
      '电子': 'semiconductor', '计算机': 'ai-computing', '通信': 'ai-computing',
      '半导体': 'semiconductor', '芯片': 'semiconductor',
      '电力设备': 'photovoltaic', '光伏': 'photovoltaic',
      '新能源': 'new-energy-vehicle', '汽车': 'new-energy-vehicle',
      '机器人': 'ai-robot', '自动化': 'ai-robot',
      'ai算力': 'ai-computing', '新能源汽车': 'new-energy-vehicle',
    };
    for (const [keyword, id] of Object.entries(keywords)) {
      if (name.includes(normalizeIndustryName(keyword))) {
        const matched = chains.find(c => normalizeIndustryName(c.id) === id);
        if (matched) return matched.id;
      }
    }
    return null;
  }, [chains]);
  
  // 获取产业链详情。请求序号用于丢弃参数变化后的过期响应。
  const fetchChainDetail = useCallback(async (chainId: string) => {
    const requestId = ++detailRequestRef.current;
    setChainLoading(true);
    setSelectedSegment(null);
    setChainPartial(false);
    try {
      const response = await fetch(`${API_BASE}/api/industry-chains/${chainId}`);
      const data = await response.json();
      if (requestId !== detailRequestRef.current) return;
      /**
       * 后端存在两种返回形态，必须都认：
       *   本地 backend  → { success, data: { chain: {...} } }
       *   线上 worker   → { success, data: { ...chain } }（无 chain 包裹层）
       */
      const payload = data?.data;
      const chain = payload?.chain ?? (payload && Array.isArray(payload.layers) ? payload : null);
      const flags = [data?.dataSource, payload?.dataSource, payload?.meta?.source, chain?.dataSource];
      if (flags.includes('unavailable') || flags.includes('demo')) {
        setSelectedChain(null);
        setChainError(data?.message || '产业链数据源暂不可用');
        setChainStatus({ kind: 'unavailable', reason: data?.message });
        setChainDemo(false);
      } else if (response.ok && data?.success && chain?.id === chainId && chain.name) {
        // 仅有摘要的产业链没有 layers；有环节时也可能只有结构、查不到公司。
        const layers = Array.isArray(chain.layers) ? (chain as IndustryChain).layers : [];
        const structure = layers.filter(Boolean).map(layer => ({
          ...layer,
          segments: (Array.isArray(layer.segments) ? layer.segments : []).filter(Boolean).map(segment => ({
            ...segment,
            companies: (Array.isArray(segment.companies) ? segment.companies : [])
              .filter(company => typeof company?.symbol === 'string' && company.symbol.trim()),
          })),
        }));
        setSelectedChain({ ...chain, layers: structure });
        setChainPartial(flags.includes('partial') || flags.includes('stale')
          || structure.some(layer => !layer.segments.length || layer.segments.some(segment => !segment.companies.length)));
        setChainError(null);
        setChainStatus({ kind: 'ok' });
        setChainDemo(false);
      } else if (isShowcaseBuild()) {
        setSelectedChain(DEMO_INDUSTRY_CHAIN as unknown as IndustryChain);
        setChainError(null);
        setChainStatus(null);
        setChainDemo(true);
      } else {
        setSelectedChain(null);
        setChainError('产业链详情加载失败：接口返回数据不完整');
        setChainStatus({ kind: 'failed', reason: '接口返回数据不完整' });
      }
    } catch (error) {
      if (requestId !== detailRequestRef.current) return;
      if (isShowcaseBuild()) {
        console.warn('[showcase] 产业链详情接口不可达，展示演示数据');
        setSelectedChain(DEMO_INDUSTRY_CHAIN as unknown as IndustryChain);
        setChainError(null);
        setChainStatus(null);
        setChainDemo(true);
      } else {
        console.error('获取产业链详情失败:', error);
        setSelectedChain(null);
        setChainError('产业链详情加载失败：接口未响应或返回异常');
        setChainStatus(statusFromFailure(error, `/api/industry-chains/${chainId}`));
      }
    } finally {
      if (requestId === detailRequestRef.current) {
        setChainLoading(false);
        setInitialLoading(false);
      }
    }
  }, []);

  // 没有 industry 参数时直接请求默认产业链，不等待列表接口。
  useEffect(() => {
    if (industryParam) return;
    setSelectedChain(null);
    setChainError(null);
    setInitialLoading(true);
    void fetchChainDetail('ai-computing');
  }, [industryParam, fetchChainDetail]);

  // 有 industry 参数时，等列表加载完成后再判定，避免异步列表尚未到达就误报未知。
  useEffect(() => {
    if (!industryParam) return;
    if (!chainsLoaded) {
      ++detailRequestRef.current;
      setSelectedChain(null);
      setChainError(null);
      setChainLoading(false);
      setInitialLoading(true);
      return;
    }

    const chainId = matchChainId(industryParam);
    if (!chainId) {
      ++detailRequestRef.current;
      setSelectedChain(null);
      setChainStatus(null);
      setSelectedSegment(null);
      setChainError(`未找到匹配的产业链：${industryParam.trim() || '（空参数）'}`);
      setChainLoading(false);
      setInitialLoading(false);
      return;
    }

    setSelectedChain(null);
    setChainError(null);
    setInitialLoading(true);
    void fetchChainDetail(chainId);
  }, [industryParam, chainsLoaded, matchChainId, fetchChainDetail]);
  
  // React Flow 状态
  const { nodes: initialNodes, edges: initialEdges } = useMemo(
    () => selectedChain ? chainToGraph(selectedChain as IndustryChain) : { nodes: [], edges: [] },
    [selectedChain]
  );
  const [nodes, setNodes, onNodesChange] = useNodesState(initialNodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState(initialEdges);
  
  useEffect(() => {
    setNodes(initialNodes);
    setEdges(initialEdges);
  }, [initialNodes, initialEdges, setNodes, setEdges]);
  
  const onNodeClick = useCallback((_: any, node: Node) => {
    const segment = node?.data?.segment as ChainSegment | undefined;
    setSelectedSegment(segment ?? null);
    // 窄屏（lg 断点以下）详情面板位于图谱下方、首屏不可见，点击后主动滚动到面板
    if (typeof window !== 'undefined' && window.innerWidth < 992) {
      requestAnimationFrame(() => {
        detailAnchorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }
  }, []);
  
  // 计算统计信息
  const stats = useMemo(() => {
    if (!selectedChain || !selectedChain.layers) {
      return {
        totalCompanies: 0, leaders: 0, avgChange: null, totalMarketCap: null,
        quoteCoverage: { withQuote: 0, withCap: 0 },
      };
    }
    const allCompanies = selectedChain.layers.flatMap(l => l?.segments?.flatMap(s => s?.companies || []) || []);
    const uniqueCompanies = deduplicateCompanies(allCompanies);
    const totalCompanies = uniqueCompanies.length;
    const leaders = uniqueCompanies.filter(c => c.position === 'leader').length;
    // 诚实红线（2026-12-13）：原实现用 (c.changePercent || 0) 把「接口没给行情」
    // 当成「涨跌幅 0」参与均值——线上产业链详情无行情字段时，均涨会算成 0.00%，
    // 用户看到「整个产业链没涨没跌」。改为只用有真实行情的公司算均值，
    // 并把覆盖率一并返回（quoteCoverage），让页面能如实标注「N/M 家有行情」。
    const withQuote = uniqueCompanies.filter(c => typeof c.changePercent === 'number' && Number.isFinite(c.changePercent));
    const avgChange = withQuote.length > 0
      ? withQuote.reduce((sum, c) => sum + (c.changePercent as number), 0) / withQuote.length
      : null;
    const withCap = uniqueCompanies.filter(c => typeof c.marketCap === 'number' && Number.isFinite(c.marketCap));
    const totalMarketCap = withCap.length > 0
      ? withCap.reduce((sum, c) => sum + (c.marketCap as number), 0)
      : null;

    return {
      totalCompanies, leaders, avgChange, totalMarketCap,
      quoteCoverage: { withQuote: withQuote.length, withCap: withCap.length },
    };
  }, [selectedChain]);
  
  const { totalCompanies, quoteCoverage } = stats;
  const companiesIncomplete = chainPartial || !totalCompanies
    || quoteCoverage.withQuote < totalCompanies || quoteCoverage.withCap < totalCompanies;
  const noDetail = !selectedChain || chainDemo || chainStatus?.kind !== 'ok';
  const pageSource = initialLoading || chainLoading ? null
    : noDetail || sectors?.status === 'demo' ? 'unavailable'
    : !sectors ? null
    : !totalCompanies && !hotSectors.length ? 'unavailable'
    : companiesIncomplete || sectors.status !== 'real' ? 'partial' : 'real';
  useSyncPageDataSource(pageSource);

  // AI 问答
  const handleAsk = async (presetQuestion?: string) => {
    const q = presetQuestion || question;
    if (!q.trim() || !chain) return;
    
    if (!presetQuestion) setQuestion('');
    setAsking(true);
    setAiAnswer('');
    setAiDegraded(null);
    
    const allCompanies = chain.layers?.flatMap(l =>
      l.segments?.flatMap(s => s.companies || []) || []
    ) || [];
    const uniqueCompanies = deduplicateCompanies(allCompanies);

    const leaders = uniqueCompanies.filter(c => c.position === 'leader');
    // 诚实红线（2026-12-13）：原实现把「接口没给行情」当成 0 参与统计，
    // 再把结果注入 LLM prompt —— AI 会收到「均涨 0.00%」「涨 undefined%」
    // 并据此编造「产业链平淡」的结论。这是把谎报喂给 AI 让它放大。
    // 改为：只统计有真实行情的公司；无行情时显式告知 AI 不可用，禁止推断。
    const withQuote = uniqueCompanies.filter(c => typeof c.changePercent === 'number' && Number.isFinite(c.changePercent));
    const upCount = withQuote.filter(c => (c.changePercent as number) > 0).length;
    const downCount = withQuote.filter(c => (c.changePercent as number) < 0).length;
    const avgChangeVal = withQuote.length > 0
      ? (withQuote.reduce((sum, c) => sum + (c.changePercent as number), 0) / withQuote.length).toFixed(2)
      : null;
    const withCap = uniqueCompanies.filter(c => typeof c.marketCap === 'number' && Number.isFinite(c.marketCap));
    const totalMc = withCap.length > 0
      ? withCap.reduce((sum, c) => sum + (c.marketCap as number), 0)
      : null;

    // 产业链位置分析: 计算每个segment的详情（用于热度排序）
    const segmentDetails = chain.layers?.flatMap(l =>
      l.segments?.map(s => {
        const segCompanies = s.companies || [];
        const segWithQuote = segCompanies.filter(c => typeof c.changePercent === 'number' && Number.isFinite(c.changePercent));
        const segAvgChange = segWithQuote.length > 0
          ? (segWithQuote.reduce((sum, c) => sum + (c.changePercent as number), 0) / segWithQuote.length).toFixed(2)
          : null;
        // 无行情时如实写「行情不可用」，不让 AI 拿到 0 当事实
        const segChangeText = segAvgChange == null ? '行情不可用' : `均涨${segAvgChange}%`;
        return `${s.name}[${segCompanies.length}家,${segChangeText}]`;
      }) || []
    ) || [];
    
    // 行情覆盖情况如实告知 AI：无行情时明确要求它不得推断涨跌
    const quoteUnavailable = avgChangeVal == null;
    const marketContext = `
【实时市场数据】
- 总计 ${uniqueCompanies.length} 家公司，其中龙头 ${leaders.length} 家
${quoteUnavailable
  ? `- ⚠️ 行情数据不可用：${uniqueCompanies.length} 家公司均未取得涨跌幅数据。
- 禁止基于「无行情」推断产业链涨跌、景气度或资金动向；请仅基于环节结构与成分股名单分析，并明确说明缺少行情数据。`
  : `- 有行情数据 ${withQuote.length}/${uniqueCompanies.length} 家（其余公司未取得行情，不参与统计）
- 今日上涨 ${upCount} 家，下跌 ${downCount} 家（仅统计有行情的公司）
- 平均涨跌幅: ${avgChangeVal}%（仅统计有行情的公司）
- 总市值: ${totalMc == null ? '不可用' : `${(totalMc / 10000).toFixed(2)}万亿元（${withCap.length}/${uniqueCompanies.length} 家）`}
- 龙头公司: ${leaders.map(c => {
    const ch = typeof c.changePercent === 'number' && Number.isFinite(c.changePercent)
      ? `涨${c.changePercent}%` : '行情不可用';
    return `${c.name}(${c.symbol}) ${ch}`;
  }).join('、')}`}

【产业链环节分布】
${chain.layers?.map(l => 
  `\n${l.name}(${l.type}): ${l.segments?.map(s => 
    `${s.name}[${s.companies?.length || 0}家, 龙头:${s.companies?.filter(c => c.position === 'leader').map(c => c.name).join(',') || '无'}]`
  ).join(', ')}`
).join('') || ''}

【各环节涨跌明细】${segmentDetails.join(' ｜ ')}
【产业链位置与投资时间窗口】请根据以上数据判断当前产业链处于景气周期的哪个阶段（早期/中期/后期），并给出对应的投资时间窗口建议。`;

    try {
      const response = await fetch(`${API_BASE}/api/ai/chat`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: `你是澄观AI产业链研究助手。请基于以下产业链实时数据回答用户问题，给出专业、有数据支撑的分析。

产业链: ${chain?.name || '未知产业链'}
描述: ${chain?.description || '暂无描述'}
${marketContext}

用户问题: ${q}

要求:
1. 引用具体公司名称和实时涨跌数据，标注产业链位置
2. 分析产业链各环节的强弱分布和景气阶段
3. 给出投资时间窗口判断（短期/中期/长期视角）
4. 如果涉及投资，必须加风险提示
5. 回答简洁专业，400字以内`,
          context: [
            { role: 'system', content: '你是澄观AI产业链研究助手，专注于A股产业链实时分析。请基于提供的实时市场数据回答，不要编造信息。回答风格：专业、数据驱动、简洁。' },
          ],
          stream: true,
        }),
      });
      
      if (!response.ok) {
        // 与 aiClient 同口径：端点未部署 vs 服务不可用，两类原因都要说人话
        setAiDegraded(
          response.status === 404 || response.status === 501
            ? CHAT_FALLBACK_MESSAGE['not-deployed']
            : CHAT_FALLBACK_MESSAGE.failed,
        );
        return;
      }

      const reader = response.body?.getReader();
      if (!reader) {
        setAiDegraded(CHAT_FALLBACK_MESSAGE.unavailable);
        return;
      }
      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() || '';

        let degraded: string | null = null;
        for (const line of lines) {
          if (line.startsWith('data: ')) {
            const payload = line.slice(6).trim();
            if (!payload || payload === '[DONE]') continue;
            try {
              const chunk = JSON.parse(payload);
              // 降级帧（success:false / dataSource:'unavailable' / ⚠️ 哨兵）的 content
              // 是「LLM 网关不可用」这类状态说明，**不是 AI 解读正文**，
              // 累加进 aiAnswer 就等于把降级粉饰成回答，故这里整体丢弃。
              const read = readSseFrame(chunk, CHAT_DEGRADE_OPTS);
              if (read.degraded) { degraded = read.message; break; }
              if (read.content) {
                setAiAnswer(prev => prev + read.content);
              }
            } catch { /* 忽略无法解析的 SSE 数据块 */ }
          }
        }
        if (degraded) {
          setAiDegraded(degraded);
          break;
        }
      }
    } catch {
      setAiDegraded(CHAT_FALLBACK_MESSAGE.failed);
    } finally {
      setAsking(false);
    }
  };
  
  // 渲染公司列表
  const renderCompanyList = (companies: ChainCompany[], title: string) => {
    const handleToggleWatchlist = (symbol: string, name: string) => {
      watchlistStore.toggle({ symbol, name });
      message.success(watchlistStore.has(symbol) ? '已加入自选' : '已取消自选');
    };
    
    return (
    <Card
      title={
        <Space>
          <FundOutlined />
          {title}
        </Space>
      }
      size="small"
      style={{ marginBottom: 16, maxHeight: 400, overflow: 'auto' }}
    >
      {companies.length === 0 ? (
        <EmptyState title="暂无数据" />
      ) : (
        <List
          size="small"
          dataSource={companies}
          renderItem={(company) => (
            <List.Item
              style={{ cursor: 'pointer', padding: '8px 0' }}
              onClick={() => navigate(`/stocks/${company.symbol}.${company.symbol.startsWith('6') ? 'SH' : 'SZ'}`)}
            >
              <List.Item.Meta
                title={
                  <Space>
                    <Text strong>{company.name}</Text>
                    <Text type="secondary">{company.symbol}</Text>
                    <Tag color={POSITION_COLORS[company.position]}>
                      {POSITION_NAMES[company.position]}
                    </Tag>
                  </Space>
                }
                description={
                  <Space>
                    {company.marketCap != null && Number.isFinite(company.marketCap) && (
                      <Text type="secondary">市值: {company.marketCap.toFixed(0)}亿</Text>
                    )}
                    {/* 诚实红线（2026-12-13）：原实现 (company.changePercent || 0).toFixed(2)
                        会把「接口没给行情」渲染成「+0.00%」；且 null >= 0 为 true，
                        会让无数据的公司显示为红色上涨。缺失一律显示「—」+ 中性色。 */}
                    {typeof company.changePercent === 'number' && Number.isFinite(company.changePercent) ? (
                      <Text
                        style={{
                          color: company.changePercent >= 0 ? 'var(--color-up)' : 'var(--color-down)',
                          fontWeight: 600,
                        }}
                      >
                        {company.changePercent >= 0 ? '+' : ''}
                        {company.changePercent.toFixed(2)}%
                      </Text>
                    ) : (
                      <Text type="secondary" style={{ fontWeight: 600 }}>—</Text>
                    )}
                  </Space>
                }
              />
              <Space>
                <Button
                  type="text"
                  size="small"
                  icon={watchlistStore.has(company.symbol) ? <StarFilled style={{ color: '#faad14' }} /> : <StarOutlined />}
                  onClick={(e) => {
                    e.stopPropagation();
                    handleToggleWatchlist(company.symbol, company.name);
                  }}
                  title="加入自选"
                />
                <Button
                  type="text"
                  size="small"
                  icon={<FilterOutlined />}
                  onClick={(e) => {
                    e.stopPropagation();
                    navigate(`/screener?metric=hot_industry&search=${encodeURIComponent(company.symbol)}`);
                  }}
                  title="加入筛选"
                />
              </Space>
            </List.Item>
          )}
        />
      )}
    </Card>
  );
};
  
  // 首次全页加载
  if (initialLoading) {
    return (
      <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', minHeight: '100vh', background: 'var(--bg-base)' }}>
        <Spin size="large">
          <div style={{ marginTop: 16, color: 'var(--text-secondary)' }}>加载产业链数据中...</div>
        </Spin>
      </div>
    );
  }
  
  const chain = selectedChain as IndustryChain | undefined;
  const retryChainId = industryParam ? matchChainId(industryParam) : 'ai-computing';
  
  // 数据缺失兜底：详情接口不可用/形态异常时给出空态，而不是让页面抛异常
  if (!chain) {
    return (
      <div className="industry-map-page" style={{ padding: 'clamp(12px, 2vw, 24px)', background: 'var(--bg-base)', minHeight: '100vh' }}>
        <Title level={2} style={{ color: 'var(--text-primary)', marginBottom: 8, fontSize: 'clamp(18px, 4vw, 30px)' }}>
          <ApartmentOutlined style={{ marginRight: 8 }} />
          AI 产业地图
        </Title>
        <Card style={{ background: 'var(--card-bg)' }}>
          {chainStatus && (chainStatus.kind === 'unavailable' || chainStatus.kind === 'not-deployed') && (
            <ApiStatusNotice
              status={chainStatus}
              moduleName="产业地图"
              style={{ marginBottom: 12 }}
            />
          )}
          {!retryChainId ? (
            <Alert type="info" showIcon message={chainError}
              action={<Button onClick={() => navigate('/industry-map')}>返回产业地图</Button>} />
          ) : chainError ? (
            <ErrorState
              message={chainError}
              onRetry={retryChainId ? () => fetchChainDetail(retryChainId) : undefined}
            />
          ) : (
            <EmptyState
              title="暂无产业链数据"
              description="后端返回的产业链列表为空，暂无可展示的产业链。"
            />
          )}
        </Card>
      </div>
    );
  }
  
  // 响应式图表高度
  const graphHeight = typeof window !== 'undefined' && window.innerWidth < 768 ? 380 : 600;
  
  return (
    <div className="industry-map-page" style={{ padding: 'clamp(12px, 2vw, 24px)', background: 'var(--bg-base)', minHeight: '100vh' }}>
      {/* 页面标题 */}
      <div style={{ marginBottom: 24 }}>
        <Title level={2} style={{ color: 'var(--text-primary)', marginBottom: 8, fontSize: 'clamp(18px, 4vw, 30px)' }}>
          <ApartmentOutlined style={{ marginRight: 8 }} />
          AI 产业地图
          {/* 诚实红线：演示数据必须显式标注，绝不能冒充真实行情 */}
          {chainDemo && <Tag color="gold" style={{ marginLeft: 10, fontSize: 12, verticalAlign: 'middle' }}>{DEMO_LABEL}</Tag>}
        </Title>
        <Text type="secondary">
          快速了解产业链结构、投资逻辑，发现核心标的
        </Text>
        <div style={{ marginTop: 8 }}>
          <Space wrap>
            <Button size="small" icon={<FilterOutlined />} onClick={() => navigate('/screener')}>
              策略选股
            </Button>
            <Button size="small" icon={<StarOutlined />} onClick={() => navigate('/watchlist')}>
              自选追踪
            </Button>
            <Button size="small" icon={<RiseOutlined />} onClick={() => navigate('/')}>
              今日简报
            </Button>
          </Space>
        </div>
      </div>
      
      {/* 板块行情与产业链目录分开展示，目录中的 hotLevel 是静态配置。 */}
      <ApiStatusNotice
        status={chainStatus}
        moduleName="产业地图"
        onRetry={retryChainId ? () => fetchChainDetail(retryChainId) : undefined}
        style={{ marginBottom: 16 }}
      />
      <Card style={{ marginBottom: 24, background: 'var(--card-bg)' }}>
        <div style={{ marginBottom: 12 }}>
          <Text strong style={{ color: 'var(--text-primary)' }}>
            <ThunderboltOutlined style={{ color: 'var(--color-warning)' }} /> 板块景气度
          </Text>
          <Text type="secondary" style={{ fontSize: 12, marginLeft: 8 }}>
            {!sectors ? '加载中…' : !hotSectors.length ? '板块景气度暂不可用'
              : '按接口返回的景气分排序，最多展示 5 个板块。百分比为板块平均涨跌幅。'}
          </Text>
          {sectors?.status === 'demo' && <Tag color="gold">{DEMO_LABEL}</Tag>}
          {sectors?.status === 'partial' && <Tag color="gold">仅部分板块数据可用</Tag>}
          {sectors?.status === 'stale' && <Tag color="gold">板块数据已过期</Tag>}
        </div>
        <Space wrap size={[8, 8]}>
          {hotSectors.map(sector => {
            const change = sector.avg_change_percent;
            return (
              <Tag
                key={sector.industry}
                color="blue"
                style={{ cursor: 'pointer', padding: '4px 12px', fontSize: 13 }}
                onClick={() => navigate(`/industry-map?industry=${encodeURIComponent(sector.industry)}`)}
              >
                {sector.industry}
                {typeof change === 'number' && Number.isFinite(change) ? (
                  <span style={{ marginLeft: 6, fontWeight: 600, color: change >= 0 ? 'var(--color-up)' : 'var(--color-down)' }}>
                    {change >= 0 ? '+' : ''}{change.toFixed(1)}%
                  </span>
                ) : <span style={{ marginLeft: 6 }}>—</span>}
                <span style={{ marginLeft: 4, fontSize: 10, opacity: 0.7 }}>
                  {Number.isFinite(sector.score) ? `景气${sector.score}分` : '景气—'}
                </span>
              </Tag>
            );
          })}
        </Space>
        <div style={{ marginTop: 12 }}>
          <Space wrap>
            <Text strong>产业链目录</Text>
            {chains.map(item => (
              <Button key={item.id} size="small" type={item.id === chain.id ? 'primary' : 'default'}
                onClick={() => navigate(`/industry-map?industry=${encodeURIComponent(item.id)}`)}>
                {item.name}
              </Button>
            ))}
          </Space>
        </div>
      </Card>

      <div style={{ marginBottom: 12 }}>
        <Text strong>{chain.name}</Text>
        <Text type="secondary"> · 公司按股票代码去重，涨跌幅取有数据公司的平均值，市值仅汇总已取得的金额。行情未统一标注交易日。</Text>
        {companiesIncomplete && (
          <Alert type="warning" showIcon style={{ marginTop: 8 }}
            message={!totalCompanies ? '暂无成分公司数据，仅展示产业链结构和说明。'
              : '部分环节、公司行情或市值数据不完整，缺失项未计入统计。'} />
        )}
      </div>

      {/* 统计概览 */}
      <Row gutter={[16, 16]} style={{ marginBottom: 24 }}>
        <Col xs={12} sm={6}>
          <Card style={{ background: 'var(--card-bg)', textAlign: 'center' }}>
            <Statistic
              title={<Text type="secondary">涉及公司</Text>}
              value={totalCompanies || null}
              suffix="家"
              valueStyle={{ color: 'var(--accent-solid)' }}
            />
          </Card>
        </Col>
        <Col xs={12} sm={6}>
          <Card style={{ background: 'var(--card-bg)', textAlign: 'center' }}>
            <Statistic
              title={<Text type="secondary">龙头企业</Text>}
              value={totalCompanies ? stats.leaders : null}
              suffix="家"
              valueStyle={{ color: 'var(--color-up)' }}
            />
          </Card>
        </Col>
        <Col xs={12} sm={6}>
          <Card style={{ background: 'var(--card-bg)', textAlign: 'center' }}>
            {/* 诚实红线（2026-12-13）：无行情时不得显示 0.00%——
                JS 中 null >= 0 为 true，会把「取不到行情」渲染成红色上涨。
                改为 null 走中性态并如实标注覆盖率。 */}
            {stats.avgChange == null ? (
              <div>
                <div style={{ fontSize: 14, color: 'var(--text-secondary)', marginBottom: 8 }}>平均涨幅</div>
                <div style={{ fontSize: 24, fontWeight: 600, color: 'var(--text-secondary)' }}>—</div>
                <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 }}>
                  无行情数据
                </div>
              </div>
            ) : (
              <Statistic
                title={
                  <Text type="secondary">
                    平均涨幅
                    {stats.quoteCoverage.withQuote < stats.totalCompanies && (
                      <Tooltip title={`仅 ${stats.quoteCoverage.withQuote}/${stats.totalCompanies} 家有行情数据，其余不参与均值计算`}>
                        <Text type="warning" style={{ fontSize: 11, marginLeft: 4 }}>
                          ({stats.quoteCoverage.withQuote}/{stats.totalCompanies}家)
                        </Text>
                      </Tooltip>
                    )}
                  </Text>
                }
                value={stats.avgChange}
                precision={2}
                suffix="%"
                valueStyle={{ color: stats.avgChange === 0 ? 'var(--text-primary)' : stats.avgChange > 0 ? 'var(--color-up)' : 'var(--color-down)' }}
                prefix={stats.avgChange === 0 ? null : stats.avgChange > 0 ? <RiseOutlined /> : <FallOutlined />}
              />
            )}
          </Card>
        </Col>
        <Col xs={12} sm={6}>
          <Card style={{ background: 'var(--card-bg)', textAlign: 'center' }}>
            {stats.totalMarketCap == null ? (
              <div>
                <div style={{ fontSize: 14, color: 'var(--text-secondary)', marginBottom: 8 }}>总市值</div>
                <div style={{ fontSize: 24, fontWeight: 600, color: 'var(--text-secondary)' }}>—</div>
                <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 4 }}>
                  无市值数据
                </div>
              </div>
            ) : (
              <Statistic
                title={
                  <Text type="secondary">
                    总市值
                    {stats.quoteCoverage.withCap < stats.totalCompanies && (
                      <Tooltip title={`仅 ${stats.quoteCoverage.withCap}/${stats.totalCompanies} 家有市值数据`}>
                        <Text type="warning" style={{ fontSize: 11, marginLeft: 4 }}>
                          ({stats.quoteCoverage.withCap}/{stats.totalCompanies}家)
                        </Text>
                      </Tooltip>
                    )}
                  </Text>
                }
                value={stats.totalMarketCap}
                suffix="亿"
                valueStyle={{ color: 'var(--color-warning)' }}
              />
            )}
          </Card>
        </Col>
      </Row>
      
      {/* 主体内容 */}
      <Row gutter={[24, 24]}>
        {/* 左侧：产业链图谱 */}
        <Col xs={24} lg={16}>
          <Card
            title={
              <Space>
                <ApartmentOutlined />
                产业链图谱
                {chainLoading && <Spin size="small" style={{ marginLeft: 8 }} />}
                <Tooltip title="点击节点查看详情，拖拽平移，滚轮缩放">
                  <InfoCircleOutlined style={{ color: 'var(--text-tertiary)' }} />
                </Tooltip>
              </Space>
            }
            style={{ background: 'var(--card-bg)' }}
            bodyStyle={{ padding: 0, height: graphHeight }}
          >
            {chainLoading ? (
              <div style={{ padding: 24, height: '100%', display: 'flex', justifyContent: 'center', alignItems: 'center' }}>
                <Skeleton active paragraph={{ rows: 4 }} />
              </div>
            ) : nodes.length > 0 ? (
              <ReactFlow
                key={chain?.id || 'chain'}
                nodes={nodes}
                edges={edges}
                onNodesChange={onNodesChange}
                onEdgesChange={onEdgesChange}
                onNodeClick={onNodeClick}
                nodeTypes={nodeTypes}
                connectionLineType={ConnectionLineType.SmoothStep}
                fitView
                attributionPosition="bottom-left"
              >
                <Controls />
                <Background color="var(--border-subtle)" gap={16} />
              </ReactFlow>
            ) : (
              <div style={{ padding: 24, height: '100%', display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
                <div style={{ textAlign: 'center', marginBottom: 24 }}>
                  <ApartmentOutlined style={{ fontSize: 48, color: 'var(--text-tertiary)', marginBottom: 16 }} />
                  <div style={{ fontSize: 16, color: 'var(--text-secondary)', marginBottom: 8 }}>
                    暂无详细产业链图谱数据
                  </div>
                  <div style={{ fontSize: 13, color: 'var(--text-tertiary)' }}>
                    以下为该产业链的摘要信息
                  </div>
                </div>
                
                <Card size="small" style={{ background: 'var(--bg-elevated)', marginBottom: 16 }}>
                  <div style={{ marginBottom: 12 }}>
                    <Text strong style={{ color: 'var(--text-primary)' }}>产业描述</Text>
                    <div style={{ color: 'var(--text-secondary)', marginTop: 4 }}>
                      {chain?.description || '暂无描述'}
                    </div>
                  </div>
                  
                  {chain.marketDrivers && chain.marketDrivers.length > 0 && (
                    <div style={{ marginBottom: 12 }}>
                      <Text strong style={{ color: 'var(--text-primary)' }}>市场驱动</Text>
                      <div style={{ marginTop: 4 }}>
                        {chain.marketDrivers.map((driver, i) => (
                          <Tag key={i} color="blue" style={{ marginBottom: 4 }}>{driver}</Tag>
                        ))}
                      </div>
                    </div>
                  )}
                  
                  {chain.relatedPolicies && chain.relatedPolicies.length > 0 && (
                    <div>
                      <Text strong style={{ color: 'var(--text-primary)' }}>相关政策</Text>
                      <div style={{ marginTop: 4 }}>
                        {chain.relatedPolicies.map((policy, i) => (
                          <Tag key={i} color="green" style={{ marginBottom: 4 }}>{policy}</Tag>
                        ))}
                      </div>
                    </div>
                  )}
                </Card>
              </div>
            )}
          </Card>
        </Col>
        
        {/* 右侧：详情面板 */}
        <Col xs={24} lg={8}>
          <div ref={detailAnchorRef} style={{ scrollMarginTop: 12 }} />
          {selectedSegment ? (
            <Card
              title={
                <Space>
                  <Tag color={LAYER_COLORS[selectedSegment.layerId === 'upstream' ? 'upstream' : 'midstream']}>
                    {selectedSegment?.name || '环节'}
                  </Tag>
                </Space>
              }
              style={{ background: 'var(--card-bg)', marginBottom: 16 }}
              extra={
                <Button
                  type="link"
                  size="small"
                  onClick={() => setSelectedSegment(null)}
                >
                  关闭
                </Button>
              }
            >
              <Paragraph style={{ color: 'var(--text-secondary)', marginBottom: 16 }}>
                {selectedSegment?.description || '暂无描述'}
              </Paragraph>
              
              {selectedSegment.characteristics && (
                <Card
                  type="inner"
                  title="环节特征"
                  size="small"
                  style={{ marginBottom: 16, background: 'var(--bg-secondary)' }}
                >
                  <Space direction="vertical" style={{ width: '100%' }}>
                    {/* 目录内预置的市场规模、增速和份额没有可核实来源。 */}
                    <Text type="secondary">静态环节资料，暂无可核实的规模和增速数据。</Text>
                    {selectedSegment.characteristics.competitiveLandscape && !/\d/.test(selectedSegment.characteristics.competitiveLandscape) && (
                      <Text>竞争格局 · {selectedSegment.characteristics.competitiveLandscape}</Text>
                    )}
                    {selectedSegment.characteristics.barriers && (
                      <div>
                        <Text type="secondary">进入壁垒: </Text>
                        <Space wrap>
                          {selectedSegment.characteristics.barriers.map((barrier) => (
                            <Tag key={barrier}>{barrier}</Tag>
                          ))}
                        </Space>
                      </div>
                    )}
                  </Space>
                </Card>
              )}
              
              {renderCompanyList(selectedSegment.companies, `${selectedSegment.name}公司`)}
            </Card>
          ) : (
            <Card
              title={
                <Space>
                  <RocketOutlined />
                  {selectedChain?.aiAnalysis ? '产业链背景资料（静态）' : '产业链概览'}
                </Space>
              }
              style={{ background: 'var(--card-bg)', marginBottom: 16 }}
            >
              {selectedChain?.aiAnalysis ? (
                <Tabs defaultActiveKey="overview" size="small">
                  <TabPane tab="概述" key="overview">
                    <Paragraph style={{ color: 'var(--text-secondary)' }}>
                      {chain.description || '暂无描述'}
                    </Paragraph>
                  </TabPane>
                  <TabPane tab="投资逻辑" key="logic">
                    <Paragraph style={{ color: 'var(--text-secondary)' }}>
                      {selectedChain?.aiAnalysis.investmentLogic}
                    </Paragraph>
                    <Divider />
                    <div style={{ marginBottom: 8 }}>
                      <Text type="secondary">受益顺序: </Text>
                      <Text style={{ color: 'var(--color-warning)' }}>
                        {selectedChain?.aiAnalysis.benefitOrder}
                      </Text>
                    </div>
                    <div>
                      <Text type="secondary">弹性排序: </Text>
                      <Text style={{ color: 'var(--color-up)' }}>
                        {selectedChain?.aiAnalysis.elasticityRank}
                      </Text>
                    </div>
                  </TabPane>
                  <TabPane tab="风险提示" key="risk">
                    <ul style={{ color: 'var(--text-secondary)', paddingLeft: 20 }}>
                      {(selectedChain?.aiAnalysis.riskFactors || []).map((risk, index) => (
                        <li key={index} style={{ marginBottom: 8 }}>
                          {risk}
                        </li>
                      ))}
                    </ul>
                  </TabPane>
                  <TabPane tab="核心洞察" key="insights">
                    <ul style={{ color: 'var(--text-secondary)', paddingLeft: 20 }}>
                      {(selectedChain?.aiAnalysis.keyInsights || []).map((insight, index) => (
                        <li key={index} style={{ marginBottom: 8 }}>
                          {insight}
                        </li>
                      ))}
                    </ul>
                  </TabPane>
                </Tabs>
              ) : (
                (() => {
                  // 基于segment数据生成分析
                  const layers = chain.layers || [];
                  const allSegments = layers.flatMap((l: any) =>
                    (l?.segments || []).map((s: any) => ({
                      ...s,
                      layerName: l.name,
                      layerType: l.type,
                      companyCount: (s.companies || []).length,
                      // 诚实红线（2026-12-13）：只用有行情的公司算均值；
                      // 全部无行情时为 null，排序时会被排除而非被当成「最冷环节」。
                      avgChange: (() => {
                        const wq = (s.companies || []).filter((c: any) =>
                          typeof c?.changePercent === 'number' && Number.isFinite(c.changePercent));
                        return wq.length > 0
                          ? wq.reduce((sum: number, c: any) => sum + c.changePercent, 0) / wq.length
                          : null;
                      })(),
                      leaderCount: (s.companies || []).filter((c: any) => c.position === 'leader').length,
                    }))
                  );
                  // 只有有行情的环节才参与「最热/最冷」评选——
                  // 否则无行情环节会因 avgChange=null 被误选为最冷环节。
                  const segmentsWithQuote = allSegments.filter((x: any) => typeof x.avgChange === 'number');
                  const hotSegment = segmentsWithQuote.length > 0
                    ? segmentsWithQuote.reduce((a: any, b: any) => (a.avgChange > b.avgChange ? a : b))
                    : null;
                  const coldSegment = segmentsWithQuote.length > 0
                    ? segmentsWithQuote.reduce((a: any, b: any) => (a.avgChange < b.avgChange ? a : b))
                    : null;

                  return (
                    <Tabs defaultActiveKey="segments" size="small">
                      <TabPane tab="环节分析" key="segments">
                        <Paragraph style={{ color: 'var(--text-secondary)', marginBottom: 8 }}>
                          {chain?.description || '暂无描述'}
                        </Paragraph>
                        {allSegments.length > 0 ? (
                          <div>
                            {allSegments.map((seg: any) => (
                              <div key={seg.id} style={{
                                padding: '8px 12px',
                                marginBottom: 8,
                                borderRadius: 6,
                                background: 'var(--bg-elevated)',
                                border: '1px solid var(--border-subtle)',
                              }}>
                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                  <Space>
                                    <Tag color={LAYER_COLORS[seg.layerType as LayerType] || '#1890ff'}>
                                      {seg.layerName}
                                    </Tag>
                                    <Text strong style={{ color: 'var(--text-primary)' }}>{seg.name}</Text>
                                  </Space>
                                  {/* 诚实红线：avgChange 为 null（该环节无行情）时显示「—」。
                                      直接 toFixed 会抛 TypeError（测试已捕获），
                                      且 null >= 0 为 true 会误标红色上涨。 */}
                                  {typeof seg.avgChange === 'number' && Number.isFinite(seg.avgChange) ? (
                                    <Text style={{
                                      color: seg.avgChange >= 0 ? 'var(--color-up)' : 'var(--color-down)',
                                      fontWeight: 600,
                                    }}>
                                      {seg.avgChange >= 0 ? '+' : ''}{seg.avgChange.toFixed(2)}%
                                    </Text>
                                  ) : (
                                    <Text type="secondary" style={{ fontWeight: 600 }}>行情不可用</Text>
                                  )}
                                </div>
                                <div style={{ marginTop: 4, fontSize: 12, color: 'var(--text-tertiary)' }}>
                                  {seg.companyCount ? `${seg.companyCount}家公司 · 龙头${seg.leaderCount}家` : '暂无公司数据'}
                                  {seg.companyCount > 0 && seg.leaderCount > 0 && (
                                    <span>：{(seg.companies || []).filter((c: any) => c.position === 'leader').map((c: any) => c.name).join('、')}</span>
                                  )}
                                </div>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <Text type="secondary">暂无环节数据</Text>
                        )}
                      </TabPane>
                      <TabPane tab="热度排行" key="heat">
                        {hotSegment && coldSegment && hotSegment.avgChange !== coldSegment.avgChange ? (
                          <div>
                            <div style={{
                              padding: '10px 14px',
                              marginBottom: 12,
                              borderRadius: 6,
                              background: 'rgba(255, 77, 79, 0.08)',
                              border: '1px solid rgba(255, 77, 79, 0.2)',
                            }}>
                              <Text strong style={{ color: 'var(--color-up)' }}>
                                🔥 最热环节：{hotSegment.name}
                              </Text>
                              <div style={{ color: 'var(--text-secondary)', marginTop: 4, fontSize: 13 }}>
                                平均涨跌幅 {hotSegment.avgChange.toFixed(2)}% · {hotSegment.companyCount}家公司
                              </div>
                            </div>
                            <div style={{
                              padding: '10px 14px',
                              marginBottom: 12,
                              borderRadius: 6,
                              background: 'rgba(82, 196, 26, 0.06)',
                              border: '1px solid rgba(82, 196, 26, 0.2)',
                            }}>
                              <Text strong style={{ color: 'var(--color-down)' }}>
                                ❄️ 最冷环节：{coldSegment.name}
                              </Text>
                              <div style={{ color: 'var(--text-secondary)', marginTop: 4, fontSize: 13 }}>
                                平均涨跌幅 {coldSegment.avgChange.toFixed(2)}% · {coldSegment.companyCount}家公司
                              </div>
                            </div>
                            <Divider style={{ margin: '8px 0' }} />
                            <Text type="secondary" style={{ fontSize: 12 }}>
                              平均涨跌幅相差 {(hotSegment.avgChange - coldSegment.avgChange).toFixed(2)} 个百分点。
                            </Text>
                          </div>
                        ) : (
                          <Text type="secondary">{segmentsWithQuote.length < 2 ? '有行情的环节不足两个，暂无排名' : '各环节平均涨跌幅相同'}</Text>
                        )}
                      </TabPane>
                      <TabPane tab="投资关注" key="focus">
                        <ul style={{ color: 'var(--text-secondary)', paddingLeft: 20, fontSize: 13 }}>
                          <li style={{ marginBottom: 8 }}>关注{chain.name}各环节景气度变化，优先布局景气上行环节</li>
                          <li style={{ marginBottom: 8 }}>龙头企业具备护城河优势，是长期配置的核心选择</li>
                          <li style={{ marginBottom: 8 }}>注意产业链上下游传导时滞，上游先行、下游跟进</li>
                          <li style={{ marginBottom: 8 }}>结合政策面和资金面变化，动态调整配置权重</li>
                        </ul>
                      </TabPane>
                    </Tabs>
                  );
                })()
              )}
            </Card>
          )}
          
          {/* AI 问答 */}
          <Card
            title={
              <Space>
                <QuestionCircleOutlined />
                AI 问答
              </Space>
            }
            style={{ background: 'var(--card-bg)' }}
          >
            <div style={{ marginBottom: 16 }}>
              <Input.Group compact>
                <Input
                  style={{ width: 'calc(100% - 80px)' }}
                  placeholder="询问产业链相关问题..."
                  value={question}
                  onChange={(e) => setQuestion(e.target.value)}
                  onPressEnter={() => handleAsk()}
                />
                <Button
                  type="primary"
                  icon={<SendOutlined />}
                  onClick={() => handleAsk()}
                  loading={asking}
                >
                  提问
                </Button>
              </Input.Group>
            </div>
            
            <Space wrap style={{ marginBottom: 16 }}>
              <Tag
                style={{ cursor: 'pointer' }}
                color="blue"
                onClick={() => handleAsk('这条链的投资逻辑是什么？当前处于什么景气阶段？')}
              >
                投资逻辑
              </Tag>
              <Tag
                style={{ cursor: 'pointer' }}
                color="purple"
                onClick={() => handleAsk('哪个环节弹性最大？为什么？')}
              >
                弹性最大
              </Tag>
              <Tag
                style={{ cursor: 'pointer' }}
                color="cyan"
                onClick={() => handleAsk('龙头企业有哪些？各自优势是什么？')}
              >
                龙头企业
              </Tag>
              <Tag
                style={{ cursor: 'pointer' }}
                color="orange"
                onClick={() => handleAsk('当前投资时间窗口如何？短期/中期/长期分别怎么看？')}
              >
                时间窗口
              </Tag>
              <Tag
                style={{ cursor: 'pointer' }}
                onClick={() => handleAsk('这个产业链的核心壁垒是什么？')}
              >
                核心壁垒
              </Tag>
              <Tag
                style={{ cursor: 'pointer' }}
                color="red"
                onClick={() => handleAsk('主要风险因素有哪些？如何应对？')}
              >
                风险提示
              </Tag>
            </Space>
            
            {aiDegraded ? (
              // 诚实降级态：AI 解读没生成就是没生成，展示后端给的中文原因
              <Alert
                type="warning"
                showIcon
                message="AI 解读不可用"
                description={aiDegraded}
              />
            ) : aiAnswer ? (
              <Card
                type="inner"
                style={{ background: 'var(--bg-secondary)' }}
              >
                <div
                  style={{ color: 'var(--text-primary)', lineHeight: 1.8, fontSize: 14 }}
                  dangerouslySetInnerHTML={{ __html: renderMarkdown(aiAnswer) }}
                />
              </Card>
            ) : null}
          </Card>
        </Col>
      </Row>

      {/* 行业研究中心：对比矩阵 + 轮动信号（确定性演示数据兜底） */}
      <Card
        style={{ marginTop: 24, background: 'var(--card-bg)' }}
        title={
          <Space>
            <FundOutlined />
            行业研究中心
            <Text type="secondary" style={{ fontSize: 12, fontWeight: 400 }}>
              申万一级行业对比与轮动信号（后端数据尚未接入）
            </Text>
          </Space>
        }
      >
        <Tabs defaultActiveKey="matrix" size="large">
          <TabPane tab="行业对比矩阵" key="matrix">
            <EmptyState title="暂无行业对比数据" />
          </TabPane>
          <TabPane tab="行业轮动信号" key="rotation">
            <EmptyState title="暂无行业轮动数据" />
          </TabPane>
        </Tabs>
      </Card>
    </div>
  );
};

// 统计数字组件
const Statistic: React.FC<{
  title: React.ReactNode;
  value: number | null;
  suffix?: string;
  prefix?: React.ReactNode;
  precision?: number;
  valueStyle?: React.CSSProperties;
}> = ({ title, value, suffix, prefix, precision = 0, valueStyle }) => (
  <div>
    <div style={{ marginBottom: 4 }}>{title}</div>
    <div style={{ fontSize: 'clamp(16px, 4vw, 24px)', fontWeight: 600, ...valueStyle }}>
      {prefix}
      {value == null ? '—' : value.toFixed(precision)}
      {value != null && suffix && <span style={{ fontSize: 'clamp(12px, 2vw, 14px)', marginLeft: 4 }}>{suffix}</span>}
    </div>
  </div>
);

export default IndustryMapPage;
