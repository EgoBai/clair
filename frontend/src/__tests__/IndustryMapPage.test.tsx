// @vitest-environment jsdom
/**
 * 产业地图页（IndustryMapPage）页面级渲染回归测试
 *
 * 用户报的现象：切到「产业地图」整页显示
 *   "产业地图 渲染失败 / Cannot read properties of undefined (reading 'description')"
 *
 * 实测根因（非推测）：
 *   - 本地后端  GET {API}/api/industry-chains/:id → { success, data: { chain: {...} } }
 *   - 线上 worker GET 同一路径                    → { success, data: { ...chain } }（**无 chain 包裹层**）
 *   旧代码只认第一种：`data.data.chain` 在线上是 undefined → selectedChain 为 undefined
 *   → 页面 `chain.description`（第 750 行）抛错 → 整页渲染失败。
 *
 * 本测试用**线上真实响应原文**（见 ONLINE_DETAIL_RESP，拷贝自
 *   curl --noproxy '*' https://clair-api.pages.dev/api/industry-chains/ai-computing
 * 2026-10-27 抓取）驱动页面，锁定两种返回形态都必须渲染出真实环节，且不出现「渲染失败」。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor, fireEvent } from '@testing-library/react';
import { Link, MemoryRouter } from 'react-router-dom';

import { getPageDataSource } from '../utils/pageDataSource';
import IndustryMapPage from '../pages/IndustryMapPage';

/** 线上真实响应原文（data 下没有 chain 包裹层） */
const ONLINE_DETAIL_RESP = {
  success: true,
  data: {
    id: 'ai-computing',
    name: 'AI算力产业链',
    description: '从芯片到应用的AI算力全链条',
    theme: 'AI',
    hotLevel: 95,
    layers: [
      {
        id: 'upstream',
        name: '上游',
        type: 'upstream',
        description: '核心硬件和基础组件',
        order: 1,
        segments: [
          {
            id: 'optical-chip',
            name: '光芯片',
            description: '光通信核心器件',
            layerId: 'upstream',
            companies: [],
            downstreamTo: ['optical-module'],
          },
          {
            id: 'pcb',
            name: 'PCB/载板',
            description: '电子元器件基础',
            layerId: 'upstream',
            companies: [{ symbol: '002916', name: '深南电路', position: 'leader' }],
            downstreamTo: ['server'],
          },
        ],
      },
      {
        id: 'midstream',
        name: '中游',
        type: 'midstream',
        description: '核心设备和系统集成',
        order: 2,
        segments: [
          {
            id: 'optical-module',
            name: '光模块',
            description: '光电转换核心器件',
            layerId: 'midstream',
            companies: [
              { symbol: '300308', name: '中际旭创', position: 'leader' },
              { symbol: '300502', name: '新易盛', position: 'challenger' },
            ],
            upstreamTo: ['optical-chip'],
            downstreamTo: ['switch'],
          },
          {
            id: 'switch',
            name: '交换机',
            description: '网络核心设备',
            layerId: 'midstream',
            companies: [{ symbol: '000063', name: '中兴通讯', position: 'leader' }],
            upstreamTo: ['optical-module'],
            downstreamTo: ['data-center'],
          },
          {
            id: 'server',
            name: '服务器',
            description: '算力载体',
            layerId: 'midstream',
            companies: [
              { symbol: '000977', name: '浪潮信息', position: 'leader' },
              { symbol: '603019', name: '中科曙光', position: 'challenger' },
            ],
            upstreamTo: ['pcb'],
            downstreamTo: ['data-center'],
          },
        ],
      },
      {
        id: 'downstream',
        name: '下游',
        type: 'downstream',
        description: '应用场景',
        order: 3,
        segments: [
          {
            id: 'data-center',
            name: '数据中心',
            description: '算力基础设施',
            layerId: 'downstream',
            companies: [{ symbol: '603881', name: '数据港', position: 'leader' }],
            upstreamTo: ['switch', 'server'],
            downstreamTo: ['ai-application'],
          },
          {
            id: 'ai-application',
            name: 'AI应用',
            description: 'AI技术落地',
            layerId: 'downstream',
            companies: [{ symbol: '688111', name: '金山办公', position: 'leader' }],
            upstreamTo: ['data-center'],
            downstreamTo: [],
          },
        ],
      },
    ],
  },
};

/** 本地后端形态：同一个 chain 体，但多一层 chain 包裹（本地 3001 实测结构） */
const LOCAL_DETAIL_RESP = {
  success: true,
  data: { chain: ONLINE_DETAIL_RESP.data },
};

const DUPLICATE_DETAIL_RESP = {
  success: true,
  data: {
    ...ONLINE_DETAIL_RESP.data,
    layers: ONLINE_DETAIL_RESP.data.layers.map((layer) => ({
      ...layer,
      segments: layer.segments.map((segment) => segment.id === 'optical-chip'
        ? {
            ...segment,
            companies: [
              { symbol: '300308', name: '中际旭创', position: 'challenger' as const, changePercent: 3.5, marketCap: 120 },
              ...segment.companies,
            ],
          }
        : segment),
    })),
  },
};

const CHAINS_LIST_RESP = {
  success: true,
  data: {
    chains: [
      {
        id: 'ai-computing',
        name: 'AI算力产业链',
        description: '从芯片到应用的AI算力全链条',
        theme: 'AI',
        hotLevel: 95,
        segmentCount: 7,
      },
    ],
  },
};

const CUSTOM_CHAINS_LIST_RESP = {
  success: true,
  data: {
    chains: [
      ...CHAINS_LIST_RESP.data.chains,
      {
        id: 'quantum-research',
        name: 'Quantum Research Chain',
        description: '自定义研究链',
        theme: 'research',
        hotLevel: 50,
        segmentCount: 1,
      },
    ],
  },
};

const AI_UNAVAILABLE_FRAME = {
  content: '\n\n⚠️ AI服务暂时不可用',
  done: true,
  success: false,
  dataSource: 'unavailable',
  code: 'UPSTREAM_UNAVAILABLE',
  error: 'AI服务暂时不可用',
  message: 'LLM 网关不可用（余额不足/超时/模型错误），未生成任何对话内容',
};

function sseResponse(frames: unknown[]): Response {
  const payload = `${frames.map(frame => `data: ${JSON.stringify(frame)}\n`).join('')}data: [DONE]\n`;
  const bytes = new TextEncoder().encode(payload);
  let sent = false;
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'text/event-stream' },
    body: {
      getReader: () => ({
        read: async () => {
          if (sent) return { done: true, value: undefined };
          sent = true;
          return { done: false, value: bytes };
        },
      }),
    },
  } as unknown as Response;
}

const renderPage = (initialEntry = '/industry-map') =>
  render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <IndustryMapPage />
    </MemoryRouter>
  );

/** 按 URL 分派真实响应；未命中的路径返回 200 空成功（不编造业务数据） */
const installFetchMock = (
  detailResp: unknown,
  chatResponse?: Response,
  chainsResp: unknown = CHAINS_LIST_RESP,
  momentum: unknown = { success: true, data: [] },
) => {
  const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
    const u = String(url);
    if (u.includes('/api/ai/chat')) {
      return chatResponse ?? sseResponse([]);
    }
    const body =
      u.includes('/api/industry-chains/') ? detailResp
      : u.includes('/api/industry-chains') ? chainsResp
      : u.includes('/api/sectors/momentum') ? momentum
      : { success: true, data: null };
    return {
      ok: true,
      status: 200,
      json: async () => body,
      body: null,
    } as unknown as Response;
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};

describe('IndustryMapPage 渲染防御', () => {
  beforeEach(() => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('线上返回形态（data 下无 chain 包裹层）：渲染真实环节，不崩溃', async () => {
    installFetchMock(ONLINE_DETAIL_RESP);
    renderPage();

    await waitFor(() => expect(screen.getByText('AI 产业地图')).toBeTruthy());
    // 等详情响应真正落到 DOM（光芯片也可能来自链条列表，不能作为就绪信号）
    await waitFor(() => expect(screen.getAllByText('算力基础设施').length).toBeGreaterThan(0));
    // 真实环节名称与描述必须出现在 DOM 里
    expect(screen.getAllByText('光芯片').length).toBeGreaterThan(0);
    expect(screen.getAllByText('数据中心').length).toBeGreaterThan(0);
    expect(screen.getAllByText('AI应用').length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain('渲染失败');
  });

  it('本地返回形态（data.chain）：同样渲染真实环节，不崩溃', async () => {
    installFetchMock(LOCAL_DETAIL_RESP);
    renderPage();

    await waitFor(() => expect(screen.getAllByText('光芯片').length).toBeGreaterThan(0));
    expect(screen.getAllByText('服务器').length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain('渲染失败');
  });

  it('详情接口返回无法识别的形态：给出错误态与重试，不用空态或硬编码链条冒充', async () => {
    installFetchMock({ success: true, data: {} });
    renderPage();

    await waitFor(() => {
      expect(screen.queryByText('暂无产业链数据')).toBeNull();
      expect(screen.getByText('产业链详情加载失败：接口返回数据不完整')).toBeTruthy();
    });
    // 失败后不得回退到硬编码链条，也不得停留在空态文案
    expect(screen.queryByText('暂无产业链数据')).toBeNull();
    expect(screen.queryByText('光芯片')).toBeNull();
    expect(screen.getByRole('button', { name: /重试/ })).toBeTruthy();
    expect(document.body.textContent).not.toContain('渲染失败');
  });

  it('AI SSE 结构化降级：显示后端中文原因，不把 content 当解读正文', async () => {
    installFetchMock(ONLINE_DETAIL_RESP, sseResponse([AI_UNAVAILABLE_FRAME]));
    renderPage();

    const input = await screen.findByPlaceholderText('询问产业链相关问题...');
    fireEvent.change(input, { target: { value: '当前景气度如何？' } });
    fireEvent.click(screen.getByRole('button', { name: /提问/ }));

    await screen.findByText(AI_UNAVAILABLE_FRAME.message);
    expect(screen.getByText('AI 解读不可用')).toBeTruthy();
    expect(document.body.textContent).not.toContain('⚠️ AI服务暂时不可用');
  });

  it('AI SSE success:true：正常渲染真实解读正文', async () => {
    installFetchMock(ONLINE_DETAIL_RESP, sseResponse([{
      content: '真实 AI 产业链解读',
      done: true,
      success: true,
      dataSource: 'real',
    }]));
    renderPage();

    const input = await screen.findByPlaceholderText('询问产业链相关问题...');
    fireEvent.change(input, { target: { value: '当前景气度如何？' } });
    fireEvent.click(screen.getByRole('button', { name: /提问/ }));

    await screen.findByText('真实 AI 产业链解读');
    expect(screen.queryByText('AI 解读不可用')).toBeNull();
  });

  it('显式未知 industry 参数进入错误态，且不请求默认 AI 算力详情', async () => {
    const fetchMock = installFetchMock(ONLINE_DETAIL_RESP);
    renderPage('/industry-map?industry=不存在的产业链');

    await screen.findByText(/未找到匹配的产业链/);
    const detailUrls = fetchMock.mock.calls
      .map(([url]) => String(url))
      .filter((url) => url.includes('/api/industry-chains/'));
    expect(detailUrls).toEqual([]);
  });

  it('缺少 industry 参数仍默认请求 ai-computing', async () => {
    const fetchMock = installFetchMock(ONLINE_DETAIL_RESP);
    renderPage();

    await waitFor(() => {
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/api/industry-chains/ai-computing'))).toBe(true);
    });
  });

  it('industry 参数会去除空白并按大小写归一后匹配已返回的产业链', async () => {
    const fetchMock = installFetchMock({
      ...ONLINE_DETAIL_RESP,
      data: { ...ONLINE_DETAIL_RESP.data, id: 'quantum-research', name: 'Quantum Research Chain' },
    }, undefined, CUSTOM_CHAINS_LIST_RESP);
    renderPage('/industry-map?industry=%20quantum%20research%20chain%20');

    await waitFor(() => {
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/api/industry-chains/quantum-research'))).toBe(true);
    });
  });

  it('全局统计按规范化 symbol 去重，分段计数仍保留重复归属', async () => {
    const fetchMock = installFetchMock(DUPLICATE_DETAIL_RESP, sseResponse([]));
    renderPage();

    await screen.findByPlaceholderText('询问产业链相关问题...');
    await waitFor(() => {
      const involvedCard = screen.getByText('涉及公司').closest('.ant-card');
      expect(involvedCard?.textContent).toContain('8家');
      const leaderCard = screen.getAllByText('龙头企业')[0].closest('.ant-card');
      expect(leaderCard?.textContent).toContain('6家');
    });
    expect(document.body.textContent).toContain('1家公司 · 龙头0家');
    expect(document.body.textContent).toContain('2家公司 · 龙头1家');

    const input = screen.getByPlaceholderText('询问产业链相关问题...');
    fireEvent.change(input, { target: { value: '请统计产业链公司' } });
    fireEvent.click(screen.getByRole('button', { name: /提问/ }));

    await waitFor(() => {
      expect(fetchMock.mock.calls.some(([url]) => String(url).includes('/api/ai/chat'))).toBe(true);
    });
    const chatCall = fetchMock.mock.calls.find(([url]) => String(url).includes('/api/ai/chat'));
    const requestBody = JSON.parse(String(chatCall?.[1]?.body));
    expect(requestBody.message).toContain('总计 8 家公司，其中龙头 6 家');
    expect(requestBody.message).toContain('有行情数据 1/8');
  });
});

describe('产业地图数据覆盖与页面广播', () => {
  const quote = { symbol: '600000', name: '合成甲', position: 'leader', changePercent: 0, marketCap: 0 };
  const sector = { industry: '合成板块', avg_change_percent: 0, score: 0 };
  const scores = { success: true, dataSource: 'real', data: { dataSource: 'real', sectors: [sector], meta: { source: 'live' } } };
  function detail(companies: object[]) {
    return { success: true, data: { chain: {
      id: 'ai-computing', name: '合成产业链', description: '合成结构说明', hotLevel: 95,
      layers: [{ id: 'upstream', type: 'upstream', name: '上游', order: 1, segments: [{
        id: 'part', name: '合成环节', description: '合成描述', companies,
        characteristics: { marketSize: '预计999亿元', growthRate: 'CAGR 88%', barriers: ['工艺'] },
      }] }],
    } } };
  }
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('板块及公司均缺失时保留结构导航，不显示静态分数、预测值或零家公司', async () => {
    installFetchMock(detail([]), undefined, CHAINS_LIST_RESP, {
      success: true, dataSource: 'unavailable', data: { sectors: [sector], meta: { source: 'unavailable' } },
    });
    renderPage();
    await screen.findByText('合成结构说明');
    expect(getPageDataSource()).toBe('unavailable');
    expect(screen.getByText('AI算力产业链')).toBeTruthy();
    expect(screen.getByText(/板块景气度暂不可用/)).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/实时热门板块|资金流向 Top5|95|合成板块|0家/);
    const node = await screen.findByText('合成描述');
    fireEvent.click(node);
    await screen.findByText('工艺');
    expect(document.body.textContent).not.toMatch(/999亿元|88%/);
  });

  it('嵌套 sectors 保留零分与零涨幅，有板块无公司时只报部分', async () => {
    installFetchMock(detail([]), undefined, CHAINS_LIST_RESP, scores);
    renderPage();
    await screen.findByText('合成结构说明');
    expect(getPageDataSource()).toBe('partial');
    expect(screen.getByText('景气0分')).toBeTruthy();
    expect(screen.getByText('+0.0%')).toBeTruthy();
    expect(screen.getByText(/暂无成分公司数据/)).toBeTruthy();
    expect(document.body.textContent).not.toContain('95');
  });

  it('完整零值可用，点到无匹配行业时清除上一次 real，能返回产业地图', async () => {
    installFetchMock(detail([quote]), undefined, CHAINS_LIST_RESP, scores);
    const page = renderPage();
    await screen.findByText('合成结构说明');
    expect(getPageDataSource()).toBe('real');
    expect(screen.getByText('平均涨幅').closest('.ant-card')?.textContent).toContain('0.00%');
    expect(screen.getByText('总市值').closest('.ant-card')?.textContent).toContain('0亿');
    fireEvent.click(screen.getByText('合成板块'));
    await screen.findByText(/未找到匹配的产业链/);
    expect(getPageDataSource()).toBe('unavailable');
    expect(screen.queryByText('合成结构说明')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '返回产业地图' }));
    await screen.findByText('合成结构说明');
    expect(getPageDataSource()).toBe('real');
    page.unmount();
    expect(getPageDataSource()).toBeNull();
  });

  it('缺板块时保留公司行情，不显示静态热度或实时排名', async () => {
    installFetchMock(detail([quote]));
    renderPage();
    await screen.findByText('合成结构说明');
    expect(getPageDataSource()).toBe('partial');
    expect(screen.getByText('平均涨幅').closest('.ant-card')?.textContent).toContain('0.00%');
    expect(document.body.textContent).not.toMatch(/实时热门板块|95/);
  });

  it('公司行情覆盖不全只统计已取得的字段，缺分不补零', async () => {
    const companies = [quote, { ...quote, symbol: '600001', name: '合成乙', marketCap: 10, changePercent: null }];
    installFetchMock(detail(companies), undefined, CHAINS_LIST_RESP, {
      success: true, data: [{ ...sector, score: null, avg_change_percent: -2 }],
    });
    renderPage();
    await screen.findByText('合成结构说明');
    expect(getPageDataSource()).toBe('partial');
    expect(screen.getByText('平均涨幅').closest('.ant-card')?.textContent).toContain('1/2家');
    expect(screen.getByText('总市值').closest('.ant-card')?.textContent).toContain('10亿');
    expect(screen.getByText('景气—')).toBeTruthy();
    expect(screen.getByText('-2.0%')).toBeTruthy();
  });

  it('Worker 部分板块保留真实值，空涨幅不当作零', async () => {
    installFetchMock({ success: true, data: detail([quote]).data.chain }, undefined, CHAINS_LIST_RESP, {
      success: true, dataSource: 'partial', data: { sectors: [{ ...sector, avg_change_percent: '' }] },
    });
    renderPage();
    await screen.findByText('合成结构说明');
    expect(getPageDataSource()).toBe('partial');
    expect(screen.getByText('景气0分')).toBeTruthy();
    expect(screen.queryByText('+0.0%')).toBeNull();
  });

  it('仅详情自报 partial 时也不报 real', async () => {
    const resp = detail([quote]);
    installFetchMock({ ...resp, data: { ...resp.data, dataSource: 'partial' } }, undefined, CHAINS_LIST_RESP, scores);
    renderPage();
    await screen.findByText('合成结构说明');
    expect(getPageDataSource()).toBe('partial');
  });
  it('切到无匹配行业时，前一个详情迟到不恢复旧图谱或 real', async () => {
    let finish!: (result: unknown) => void;
    const pending = new Promise(resolve => { finish = resolve; });
    const requests = installFetchMock(pending, undefined, CHAINS_LIST_RESP, scores);
    render(<MemoryRouter initialEntries={['/industry-map']}>
      <Link to="/industry-map?industry=无此行业">切换行业</Link>
      <IndustryMapPage />
    </MemoryRouter>);
    await waitFor(() => expect(requests.mock.calls.some(([url]) => url.endsWith('/ai-computing'))).toBe(true));
    expect(getPageDataSource()).toBeNull();
    fireEvent.click(screen.getByText('切换行业'));
    await screen.findByText(/未找到匹配的产业链/);
    await act(async () => { finish(detail([quote])); await pending; });
    expect(getPageDataSource()).toBe('unavailable');
    expect(screen.queryByText('合成结构说明')).toBeNull();
  });

  it('无对应链条或详情标明不可用时，不能用其他板块的真实数据代替', async () => {
    const wrong = detail([quote]);
    wrong.data.chain.id = 'wrong';
    const mock = installFetchMock(wrong, undefined, CHAINS_LIST_RESP, scores);
    renderPage();
    const retry = await screen.findByRole('button', { name: /重试/ });
    expect(getPageDataSource()).toBe('unavailable');
    mock.mockResolvedValueOnce({
      ok: true, json: async () => ({ success: true, data: { ...detail([quote]).data, dataSource: 'unavailable' } }),
    } as Response);
    fireEvent.click(retry);
    await screen.findByText('产业链数据源暂不可用');
    expect(getPageDataSource()).toBe('unavailable');
    expect(screen.queryByText('合成结构说明')).toBeNull();
  });

  it('板块自报 partial，链条及板块的数值完整，也只显示部分可用', async () => {
    installFetchMock(detail([quote]), undefined, CHAINS_LIST_RESP, { ...scores, dataSource: 'partial' });
    renderPage();
    await screen.findByText('合成结构说明');
    expect(screen.getByText('景气0分')).toBeTruthy();
    expect(getPageDataSource()).toBe('partial');
  });

  it('目录预置的公司数和热度不用于仅有产业链摘要的统计', async () => {
    installFetchMock({ success: true, data: { chain: { ...CHAINS_LIST_RESP.data.chains[0], companyCount: 123 } } });
    renderPage();
    await screen.findByText('暂无详细产业链图谱数据');
    expect(getPageDataSource()).toBe('unavailable');
    expect(document.body.textContent).not.toMatch(/95|123家|0家|加载中/);
  });

  it('同一环节只有一家有行情时不同时评为最热和最冷，静态文字不冒充市场结论', async () => {
    installFetchMock(detail([quote]), undefined, CHAINS_LIST_RESP, scores);
    const page = renderPage();
    await screen.findByText('合成结构说明');
    fireEvent.click(screen.getByRole('tab', { name: '热度排行' }));
    await screen.findByText('有行情的环节不足两个，暂无排名');
    expect(document.body.textContent).not.toMatch(/最热环节|最冷环节/);
    page.unmount();
    const data = detail([quote]).data;
    installFetchMock({ success: true, data: { chain: {
      ...data.chain, aiAnalysis: { overview: '当前市场最热门' },
    } } }, undefined, CHAINS_LIST_RESP, scores);
    renderPage();
    await screen.findByText('产业链背景资料（静态）');
    expect(screen.queryByText('当前市场最热门')).toBeNull();
    expect(screen.getByText('合成结构说明')).toBeTruthy();
  });

  it('旧版数组完整数据按分数排序，保留合法零分', async () => {
    installFetchMock(detail([quote]), undefined, CHAINS_LIST_RESP, {
      success: true, data: [sector, { ...sector, industry: '高分板块', score: 80 }],
    });
    renderPage();
    await screen.findByText('合成结构说明');
    expect(getPageDataSource()).toBe('real');
    expect(screen.getAllByText(/^景气\d+分$/).map(el => el.textContent)).toEqual(['景气80分', '景气0分']);
  });

  it('展示模式的演示板块有明确标签并禁止当成真实行情', async () => {
    vi.stubEnv('VITE_SHOWCASE', '1');
    installFetchMock(detail([quote]));
    renderPage();
    await screen.findByText('合成结构说明');
    expect(screen.getByText('演示数据')).toBeTruthy();
    expect(getPageDataSource()).toBe('unavailable');
  });
});
