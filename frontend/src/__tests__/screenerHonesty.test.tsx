// @vitest-environment jsdom
/**
 * ScreenerPage 诚实契约回归测试
 *
 * 守卫的缺陷（改前实测）：
 *   后端 /api/screener/* 在「筛选字段在数据库中不存在」时返回
 *   `dataSource:'unavailable'` + `unsupportedFields` + `unavailableReason`，
 *   但页面把任何空结果都渲染成「未找到匹配股票 / 建议尝试放宽筛选条件」——
 *   用户读到的是「市场上没有符合条件的股票」，事实却是「这个字段根本不存在，
 *   条件无法评估」。把「取不到」说成「不存在」，是本项目点名的诚实红线违规。
 *
 * 本文件钉死三条契约：
 *   1. dataSource:'unavailable' → 不得出现「未找到匹配股票」「建议放宽条件」，
 *      必须透出 unavailableReason 并列出 unsupportedFields；
 *   2. dataSource:'real' + 0 条 → 空态文案保持原样（证明没误伤正常空态）；
 *   3. dataSource:'partial' → 必须明说「结果只反映了部分条件」并列出被跳过的字段。
 *
 * HTTP 恒 200 / success 恒 true —— 断言只认 dataSource，不认状态码。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, waitFor, cleanup, fireEvent, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import ScreenerPage from '../pages/ScreenerPage';
import { getPageDataSource } from '../utils/pageDataSource';

// ── 夹具：与后端 backend/src/api/screener.ts 的实际返回同形 ───────────────

/** 后端不可评估时的诚实信封（AND 语义含不支持字段） */
const TEMPLATE_UNAVAILABLE = {
  success: true,
  dataSource: 'unavailable',
  unavailableReason: '筛选字段 roe 在数据库中不存在，条件无法评估；空结果不代表「没有符合条件的股票」',
  data: {
    dataSource: 'unavailable',
    unavailableReason: '筛选字段 roe 在数据库中不存在，条件无法评估；空结果不代表「没有符合条件的股票」',
    unsupportedFields: ['roe'],
    template: { id: 'dividend_stocks', name: '高股息', nameEn: 'Dividend', description: '', category: 'income', icon: '💰' },
    stocks: [],
    pagination: { page: 1, pageSize: 100, totalCount: 0, totalPages: 0 },
  },
  timestamp: '2026-12-13T00:00:00.000Z',
};

/** 字段全部可评估、真实 0 结果：此时「未找到匹配股票」才是真话 */
const TEMPLATE_REAL_EMPTY = {
  success: true,
  dataSource: 'real',
  data: {
    dataSource: 'real',
    unsupportedFields: [],
    template: { id: 'value_stocks', name: '价值股', nameEn: 'Value', description: '', category: 'value', icon: '🏛️' },
    stocks: [],
    pagination: { page: 1, pageSize: 100, totalCount: 0, totalPages: 0 },
  },
  timestamp: '2026-12-13T00:00:00.000Z',
};

/** OR 语义下仍有可支持条件：结果只反映部分条件 */
const TEMPLATE_PARTIAL = {
  success: true,
  dataSource: 'partial',
  unavailableReason: '筛选字段 roe、dividend_yield 在数据库中不存在，对应条件已被跳过，结果仅反映其余条件',
  data: {
    dataSource: 'partial',
    unavailableReason: '筛选字段 roe、dividend_yield 在数据库中不存在，对应条件已被跳过，结果仅反映其余条件',
    unsupportedFields: ['roe', 'dividend_yield'],
    template: { id: 'income_or', name: '收益或成长', nameEn: 'Income or Growth', description: '', category: 'income', icon: '💰' },
    stocks: [],
    pagination: { page: 1, pageSize: 100, totalCount: 0, totalPages: 0 },
  },
  timestamp: '2026-12-13T00:00:00.000Z',
};

/** 基本面快照日与行情日错位：双时钟门控停用基本面字段 */
const TEMPLATE_FUNDAMENTAL_CLOCK = {
  success: true,
  dataSource: 'unavailable',
  unavailableReason:
    '基本面快照日 2026-12-16 与行情最新日 2026-12-18 不一致或无法核验，相关字段已停用；空结果不代表「没有符合条件的股票」',
  data: {
    dataSource: 'unavailable',
    unavailableReason:
      '基本面快照日 2026-12-16 与行情最新日 2026-12-18 不一致或无法核验，相关字段已停用；空结果不代表「没有符合条件的股票」',
    unsupportedFields: ['roe'],
    fundamentalFreshness: {
      quotesLatestDate: '2026-12-18',
      fundamentalsAsOf: '2026-12-16',
      fundamentalsStatus: 'mismatch',
    },
    template: { id: 'value_stocks', name: '价值股', nameEn: 'Value', description: '', category: 'value', icon: '🏛️' },
    stocks: [],
    pagination: { page: 1, pageSize: 100, totalCount: 0, totalPages: 0 },
  },
  timestamp: '2026-12-20T00:00:00.000Z',
};

// ── fetch 桩 ────────────────────────────────────────────────────────────

type Hit = { body?: unknown; status?: number };

const routeFetch = (routes: Record<string, Hit>) => {
  const fn = vi.fn(async (input: unknown) => {
    const url = String(input);
    for (const [key, hit] of Object.entries(routes)) {
      if (url.includes(key)) {
        return {
          ok: (hit.status ?? 200) < 400,
          status: hit.status ?? 200,
          json: () => Promise.resolve(hit.body ?? {}),
        } as unknown as Response;
      }
    }
    return {
      ok: false,
      status: 404,
      json: () => Promise.resolve({ success: false, error: 'Not found' }),
    } as unknown as Response;
  });
  vi.stubGlobal('fetch', fn);
  return fn;
};

/**
 * 全市场列表端点一律回空：让页面只能靠模板端点的诚实字段决定空态怎么说。
 * （若 /api/stocks 有数据，改前的页面会渲染一整屏股票，掩盖不了「未找到匹配股票」这句谎话。）
 */
const baseRoutes = (template: Hit) => ({
  '/api/screener/templates/': template,
  '/api/stocks': { body: { success: true, data: { stocks: [] } } },
  '/api/market/top-gainers': { body: { success: true, data: { topGainers: [] } } },
  '/api/market/top-losers': { body: { success: true, data: { topLosers: [] } } },
  '/api/tech/batch': { body: { success: true, data: { data: {} } } },
  '/api/ai/gems': { body: { success: true, data: { gems: [] } } },
});

const renderPage = (templateId = 'dividend_stocks') =>
  render(
    <MemoryRouter initialEntries={[`/screener?template=${templateId}`]}>
      <ScreenerPage />
    </MemoryRouter>,
  );

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ── 场景一：unavailable —— 绝不能说「未找到匹配股票」────────────────────

describe("dataSource:'unavailable' —— 条件无法评估，不得说成「没有符合条件的股票」", () => {
  let fetchMock: ReturnType<typeof routeFetch>;
  beforeEach(() => {
    fetchMock = routeFetch(baseRoutes({ body: TEMPLATE_UNAVAILABLE }));
  });

  it('页面必须真的请求了模板端点（否则诚实字段根本进不来）', async () => {
    renderPage();
    await waitFor(() => {
      const called = fetchMock.mock.calls.some(([u]) =>
        String(u).includes('/api/screener/templates/dividend_stocks/run'),
      );
      expect(called).toBe(true);
    });
  });

  it('不得出现「未找到匹配股票」与「建议放宽筛选条件」', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByTestId('screener-unavailable')).toBeTruthy());

    const body = document.body.textContent ?? '';
    expect(body).not.toContain('未找到匹配股票');
    expect(body).not.toContain('建议尝试放宽筛选条件');
  });

  it('必须透出后端 unavailableReason，并列出无法评估的字段 roe', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByTestId('screener-unavailable')).toBeTruthy());

    const panel = screen.getByTestId('screener-unavailable');
    expect(panel.textContent).toContain('筛选字段 roe 在数据库中不存在');
    expect(panel.textContent).toContain('roe');
    expect(panel.textContent).toContain('无法评估');
  });
});

// ── 场景二：real + 0 条 —— 正常空态不许被误伤 ───────────────────────────

describe("dataSource:'real' + 0 条 —— 空态文案保持原样", () => {
  beforeEach(() => {
    routeFetch(baseRoutes({ body: TEMPLATE_REAL_EMPTY }));
  });

  it('仍然显示「未找到匹配股票」，且不出现不可评估面板', async () => {
    renderPage('value_stocks');
    await waitFor(() => expect(document.body.textContent).toContain('未找到匹配股票'));

    expect(document.body.textContent).toContain('建议尝试放宽筛选条件');
    expect(screen.queryByTestId('screener-unavailable')).toBeNull();
    expect(screen.queryByTestId('screener-partial')).toBeNull();
  });
});

describe('同日筛选的字段覆盖范围', () => {
  it.each(['real', 'partial'])('仅 1/3 有 ROE，服务端返回 %s 时页面和聊天都限定样本', async (dataSource) => {
    routeFetch(baseRoutes({ body: {
      ...TEMPLATE_REAL_EMPTY, dataSource,
      data: { ...TEMPLATE_REAL_EMPTY.data, dataSource, fundamentalsMode: 'same_day',
        coverage: { universe: 3, valid: { roe: 1 } } },
    } }));
    renderPage('value_stocks');
    const panel = await screen.findByTestId('screener-partial');
    expect(panel.textContent).toContain('部分股票');
    expect(panel.textContent).not.toMatch(/被跳过|后端未列出|数据库中不存在/);
    expect(document.body.textContent).toContain('加权净资产收益率 1 / 3');
    expect(document.body.textContent).toContain('可核验范围内没有匹配的股票');
    expect(document.body.textContent).toContain('其余股票数据不足，暂无法判断。');
    expect(document.body.textContent).not.toContain('未找到匹配股票');
    expect(getPageDataSource()).toBe('partial');
  });

  it('三只都可评估且无人命中，保留明确空结果', async () => {
    routeFetch(baseRoutes({ body: {
      ...TEMPLATE_REAL_EMPTY,
      data: { ...TEMPLATE_REAL_EMPTY.data, coverage: { universe: 3, valid: { roe: 3 } } },
    } }));
    renderPage('value_stocks');
    await screen.findByText('未找到匹配股票');
    expect(screen.queryByTestId('screener-partial')).toBeNull();
    expect(getPageDataSource()).toBe('real');
  });
});

// ── 场景三：partial —— 结果只反映部分条件 ───────────────────────────────

describe("dataSource:'partial' —— 必须明说结果不完整", () => {
  beforeEach(() => {
    routeFetch(baseRoutes({ body: TEMPLATE_PARTIAL }));
  });

  it('提示「结果只反映了部分条件」并列出被跳过的字段', async () => {
    renderPage('income_or');
    await waitFor(() => expect(screen.getByTestId('screener-partial')).toBeTruthy());

    const banner = screen.getByTestId('screener-partial');
    expect(banner.textContent).toContain('部分条件');
    expect(banner.textContent).toContain('roe');
    expect(banner.textContent).toContain('dividend_yield');
    expect(banner.textContent).toContain('在数据库中不存在');
  });

  it('partial 下空结果同样不得说成「未找到匹配股票」', async () => {
    renderPage('income_or');
    await waitFor(() => expect(screen.getByTestId('screener-partial')).toBeTruthy());

    expect(document.body.textContent).not.toContain('未找到匹配股票');
  });
});

// ── 场景四：基本面双时钟错位 —— 显示两张表日期并停用基本面字段 ─────────────

describe('基本面快照日与行情日错位 —— 页面必须显示两张表日期和原因', () => {
  beforeEach(() => {
    routeFetch(baseRoutes({ body: TEMPLATE_FUNDAMENTAL_CLOCK }));
  });

  it('显示 2026-12-16 / 2026-12-18 与不可用字段，不说「未找到匹配股票」', async () => {
    renderPage('value_stocks');
    await waitFor(() => expect(screen.getByTestId('screener-unavailable')).toBeTruthy());

    const panel = screen.getByTestId('screener-unavailable');
    expect(panel.textContent).toContain('2026-12-16');
    expect(panel.textContent).toContain('2026-12-18');
    expect(panel.textContent).toContain('roe');

    const body = document.body.textContent ?? '';
    expect(body).not.toContain('未找到匹配股票');
    expect(body).not.toContain('建议尝试放宽筛选条件');
  });
});

// ── 场景五：M2 安全错期降级（<=3 交易日）── 明确展示快照日期与滞后交易日 ─────

describe('M2 prior_aligned_snapshot —— 显著标明快照日期而非当日口径', () => {
  beforeEach(() => {
    routeFetch(baseRoutes({
      body: {
        success: true,
        dataSource: 'partial',
        unavailableReason: '行情已至 2026-12-25，基本面暂沿用 2026-12-24 对齐快照（滞后 1 个交易日）',
        data: {
          dataSource: 'partial',
          fundamentalsMode: 'prior_aligned_snapshot',
          fundamentalsAsOf: '2026-12-24',
          fundamentalsLagDays: 1,
          fundamentalFreshness: { quotesLatestDate:'2026-12-25' },
          unsupportedFields: [],
          stocks: [],
          pagination: { page: 1, pageSize: 100, totalCount: 0, totalPages: 0 },
          template: { id: 'value_stocks', conditions: [] },
        },
      },
    }));
  });

  it('渲染快照截止日期与滞后天数提示，不显示虚假的「未列出无法评估字段」', async () => {
    renderPage('value_stocks');
    fireEvent.click(await screen.findByRole('checkbox',{name:/允许使用旧快照/}));
    await waitFor(() => expect(screen.getByTestId('screener-partial')).toBeTruthy());

    const banner = screen.getByTestId('screener-partial');
    expect(banner.textContent).toContain('基本面快照截至 2026-12-24');
    expect(banner.textContent).toContain('滞后 1 个交易日');
    expect(banner.textContent).not.toContain('（后端未列出）');
  });
});

describe('M2 模板旧快照须逐次选择，分页及重载不能混入旧值',()=>{
  function install(variant: 'ok'|'changed'|'unsolicited'|'bad-proof'='ok') {
    const seen: Array<{page:number;allowPriorSnapshot?:boolean}>=[];
    vi.stubGlobal('fetch',async(url:unknown,options?:RequestInit)=>{
      if (!String(url).includes('/screener/templates/')) return {ok:true,json:async()=>({success:true,data:{}})};
      const input=JSON.parse(String(options?.body));
      seen.push(input);
      if (!input.allowPriorSnapshot && variant!=='unsolicited') return {ok:true,json:async()=>TEMPLATE_FUNDAMENTAL_CLOCK};
      const day=variant==='changed'&&input.page===2?'2026-12-23':'2026-12-24';
      const stock={
        symbol:input.page===1?'000001.SZ':'000002.SZ',name:input.page===1?'测试甲':'测试乙',tradeDate:'2026-12-25',
        price:91,changePercent:0,volume:300,marketCap:20000,peRatio:35,
        turnoverRate:input.page===1?null:0,amplitude:input.page===1?null:0,
        screeningQuote:{tradeDate:day,price:10,peRatio:35,changePercent:0,
          turnoverRate:input.page===1?null:0,amplitude:input.page===1?null:0},
        fundamentalEvidence:{id:'ab'.repeat(32),tradeDate:day,close:variant==='bad-proof'?91:10,
          values:{dividend_yield:4},missing:{},inputs:{},revenuePeriods:[],distributions:[],fetchedAt:'2026-12-24T10:00:00Z'},
      };
      return {ok:true,json:async()=>({success:true,dataSource:'partial',data:{
        dataSource:'partial',fundamentalsMode:'prior_aligned_snapshot',fundamentalsAsOf:day,fundamentalsLagDays:1,
        fundamentalFreshness:{quotesLatestDate:'2026-12-25'},coverage:{batch:'batch',universe:2,valid:{price:2}},
        template:{id:'high_dividend',conditions:[{field:'price',operator:'lt',value:20}]},
        stocks:[stock],pagination:{page:input.page,totalPages:2,totalCount:2},
      }})};
    });
    return seen;
  }
  it('默认关闭，明确选择覆盖每页，显示筛选日和行情日，页内刷新保留，重载恢复严格',async()=>{
    const seen=install();
    const view=renderPage('high_dividend');
    await screen.findByTestId('screener-unavailable');
    const check=await screen.findByRole('checkbox',{name:/允许使用旧快照/});
    expect((check as HTMLInputElement).checked).toBe(false);
    expect(seen[0].allowPriorSnapshot).not.toBe(true);
    fireEvent.click(check);
    const panel=await screen.findByTestId('screener-partial');
    expect(panel.textContent).toContain('2026-12-24');
    expect(panel.textContent).toContain('2026-12-25');
    expect(seen.slice(1).map(x=>[x.page,x.allowPriorSnapshot])).toEqual([[1,true],[2,true]]);
    const rows=screen.getAllByTestId('screener-row-clock');
    expect(rows).toHaveLength(2);
    for(const node of rows) {
      expect(node.textContent).toContain('2026-12-24');
      expect(node.textContent).toContain('2026-12-25');
      expect(node.textContent).toContain('10.00');
    }
    for(const node of rows) {
      const tr=node.closest('tr')!;
      const names=Array.from(tr.closest('table')!.querySelectorAll('thead th'),th=>th.textContent);
      const cell=(name:string)=>tr.cells[names.findIndex(text=>text?.includes(name))].textContent;
      const expected=tr.textContent?.includes('测试甲')?'—':'0.0%';
      expect([cell('涨跌幅'),cell('换手率'),cell('振幅')]).toEqual(['+0.00%',expected,expected]);
    }
    fireEvent.click(screen.getAllByText('命中依据')[0]);
    expect(screen.getByLabelText('命中证据').textContent).toContain('收盘价 10元');
    fireEvent.click(screen.getByRole('button',{name:/刷\s*新/}));
    await waitFor(()=>expect(seen.slice(3).map(x=>x.allowPriorSnapshot)).toEqual([true,true]));
    fireEvent.click(check);
    await screen.findByTestId('screener-unavailable');
    expect(screen.queryByTestId('screener-row-clock')).toBeNull();
    expect(seen.at(-1)?.allowPriorSnapshot).not.toBe(true);
    fireEvent.click(check);
    await screen.findByTestId('screener-partial');
    view.unmount();
    renderPage('high_dividend');
    await screen.findByTestId('screener-unavailable');
    expect(seen.at(-1)?.allowPriorSnapshot).not.toBe(true);
  });
  it.each(['changed','unsolicited','bad-proof'] as const)('拒绝未选择、跨页变更或证据价格不一致的旧快照 %s',async kind=>{
    install(kind);
    renderPage('high_dividend');
    if (kind!=='unsolicited') {
      await screen.findByTestId('screener-unavailable');
      fireEvent.click(screen.getByRole('checkbox',{name:/允许使用旧快照/}));
    }
    await screen.findByTestId('screener-template-error');
    expect(screen.queryByText('测试甲')).toBeNull();
  });
});

describe('分页技术列与本次筛选同刷新，失败只由用户触发重试',()=>{
  const latest='2026-12-25', prior='2026-12-24';
  function tech(symbols:string[], price=11, days:string[]=[prior,latest]) {
    const change=price===11?10:-10;
    return {success:true,dataSource:'real',data:{
      expectedDays:days,
      data:Object.fromEntries(symbols.slice(0,40).map(symbol=>[symbol,{
        symbol,change5d:change,change20d:change,maDeviation:0,rsi14:price===11?100:0,dataSource:'real'
      }])),
    }};
  }
  function fixture(count:number, reply:(symbols:string[], index:number)=>unknown, old=false) {
    const requests:string[][]=[];
    const quotes={price:11};
    vi.stubGlobal('fetch',async(url:unknown,options?:RequestInit)=>{
      const input=JSON.parse(String(options?.body || '{}'));
      const json=(data:unknown)=>({ok:true,json:async()=>data});
      if (String(url).includes('/tech/batch')) {
        requests.push(input.symbols);
        return json(await reply(input.symbols,requests.length));
      }
      if (!String(url).includes('/screener/templates/')) return json({success:true,data:{}});
      if (old && !input.allowPriorSnapshot) return json(TEMPLATE_FUNDAMENTAL_CLOCK);
      const start=(input.page-1)*100;
      const stocks=Array.from({length:Math.min(100,count-start)},(_,i)=>({
        symbol:String(i+start+1).padStart(6,'0')+'.SZ',name:'样本'+(i+start+1),tradeDate:latest,
        price:quotes.price,volume:300,marketCap:20000,changePercent:0,
        ...(old?{screeningQuote:{tradeDate:prior,price:10},
          fundamentalEvidence:{id:'aa'.repeat(32),tradeDate:prior,close:10,values:{},missing:{},inputs:{},
            revenuePeriods:[],distributions:[],fetchedAt:prior+'T10:00:00Z'}}:{}),
      }));
      const dataSource=old?'partial':'real';
      return json({success:true,dataSource,data:{dataSource,stocks,
        ...(old?{fundamentalsMode:'prior_aligned_snapshot',fundamentalsAsOf:prior,fundamentalsLagDays:1}:{}),
        fundamentalFreshness:{quotesLatestDate:latest},coverage:{batch:'one',universe:count,valid:{price:count}},
        template:{id:'high_dividend',conditions:[]},
        pagination:{page:input.page,totalPages:Math.ceil(count/100),totalCount:count}
      }});
    });
    renderPage('high_dividend');
    return {requests,quotes};
  }
  function columns(name:string) {
    const tr=screen.getByText(name).closest('tr')!;
    const headers=Array.from(tr.closest('table')!.querySelectorAll('thead th'),th=>th.textContent);
    return ['最新价','5日','20日','MA偏离','RSI'].map(label=>tr.cells[headers.findIndex(h=>h?.includes(label))].textContent);
  }
  const before=['11.00','+10.0%','+10.0%','+0.0%','100'];
  const after=['9.00','-10.0%','-10.0%','+0.0%','0'];
  const refresh=()=>fireEvent.click(screen.getByRole('button',{name:/刷\s*新/}));
  const retry=()=>fireEvent.click(within(screen.getByTestId('screener-tech-failed')).getByRole('button',{name:/重试技术指标/}));
  it('41 只按 40+1 拉取，缺项及空响应不回环，仅手动补缺',async()=>{
    const {requests}=fixture(41,(symbols,i)=>tech(i===1?symbols.slice(1):i===3?[]:symbols));
    await screen.findByTestId('screener-tech-failed',{}, {timeout:15000});
    expect(requests.map(s=>s.length)).toEqual([40,1]);
    expect(getPageDataSource()).toBe('partial');
    expect(columns('样本41')).toEqual(before);
    expect(columns('样本1').slice(1)).toEqual(['—','—','—','—']);
    retry();
    await waitFor(()=>expect(requests.length).toBe(3));
    await screen.findByTestId('screener-tech-failed');
    retry();
    await waitFor(()=>expect(screen.queryByTestId('screener-tech-failed')).toBeNull());
    expect(requests.slice(2)).toEqual([['000001.SZ'],['000001.SZ']]);
    expect(columns('样本1')).toEqual(before);
    expect(getPageDataSource()).toBe('real');
  },45000);
  it('旧日技术列标出独立截止日，同日最新价从 11 降至 9 时已成功指标也刷新',async()=>{
    const {requests,quotes}=fixture(1,(symbols,i)=>tech(symbols,i===1?11:9),true);
    const priorSwitch=await screen.findByRole('checkbox',{name:/允许使用旧快照/});
    // 两轮都等模板响应、技术请求和 React 提交完成，不在按钮仍处于加载态时点刷新。
    await React.act(async()=>{ fireEvent.click(priorSwitch); });
    const note=await screen.findByTestId('screener-tech-clock');
    expect(note.textContent).toContain(latest);
    expect(note.textContent).toContain(prior);
    expect(getPageDataSource()).toBe('partial');
    expect(columns('样本1')).toEqual(before);
    expect(requests).toEqual([['000001.SZ']]);
    quotes.price=9;
    await React.act(async()=>{ refresh(); });
    await waitFor(()=>expect(columns('样本1')).toEqual(after));
    expect(requests).toHaveLength(2);
    expect(requests[1]).toEqual(['000001.SZ']);
  });
  it('旧日指标缺日期或日期超前则隐藏，网络失败后能恢复，不影响快照价',async()=>{
    const {requests}=fixture(1,(symbols,i)=>{
      if(i===3) throw Error('offline');
      return tech(symbols,11,i===1?[]:i===2?['2026-12-28']:[prior,latest]);
    },true);
    fireEvent.click(await screen.findByRole('checkbox',{name:/允许使用旧快照/}));
    for(let i=0;i<3;i++){
      await screen.findByTestId('screener-tech-failed');
      expect(columns('样本1').slice(1)).toEqual(['—','—','—','—']);
      expect(screen.getByTestId('screener-row-clock').textContent).toContain('10.00');
      retry();
    }
    await waitFor(()=>expect(columns('样本1')).toEqual(before));
    expect(requests).toHaveLength(4);
  });
  it('聊天上报在技术列读取中、空返回、日期超前及请求失败时为 partial，真实零值补齐后恢复 real',async()=>{
    let release!:()=>void;
    const pending=new Promise<void>(resolve=>{release=resolve;});
    const {requests}=fixture(1,async(symbols,i)=>{
      if(i===1) { await pending; return tech([]); }
      if(i===2) return tech(symbols,11,['2026-12-26']);
      if(i===3) throw Error('503');
      return tech(symbols,9);
    });
    await waitFor(()=>expect(requests).toHaveLength(1));
    expect(getPageDataSource()).toBe('partial');
    release();
    for (let i=0;i<3;i++) {
      await screen.findByTestId('screener-tech-failed');
      expect(getPageDataSource()).toBe('partial');
      retry();
    }
    await waitFor(()=>expect(getPageDataSource()).toBe('real'));
    expect(columns('样本1')[4]).toBe('0');
    expect(requests).toHaveLength(4);
  });
  it('聊天上报区分真实 0 命中与模板不可用，卸载清空',async()=>{
    for(const [body,expected] of [[TEMPLATE_REAL_EMPTY,'real'],[TEMPLATE_UNAVAILABLE,'unavailable']] as const){
      const calls=routeFetch(baseRoutes({body}));
      const view=renderPage();
      await waitFor(()=>expect(getPageDataSource()).toBe(expected));
      expect(calls.mock.calls.filter(([u])=>String(u).includes('/tech/batch'))).toHaveLength(0);
      view.unmount();
      expect(getPageDataSource()).toBeNull();
    }
  });
  it('忽略已经换代的响应，即使早先的请求不响应 abort',async()=>{
    let release!:()=>void;
    const stale=new Promise<void>(resolve=>{release=resolve;});
    const {requests,quotes}=fixture(1,async(symbols,i)=>{
      if(i===1) await stale;
      return tech(symbols,i===1?11:9);
    });
    await waitFor(()=>expect(requests.length).toBe(1));
    quotes.price=9;
    refresh();
    await waitFor(()=>expect(columns('样本1')).toEqual(after));
    await React.act(async()=>{release();await stale;});
    expect(columns('样本1')).toEqual(after);
    expect(requests).toHaveLength(2);
  });
});
