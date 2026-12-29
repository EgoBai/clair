import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { AxiosInstance, InternalAxiosRequestConfig } from 'axios';
import TopTradersPage from '../pages/TopTradersPage';
import { apiService, fetchTopTraderOverviewTyped, fetchTopTraderSeatRank } from '../services/api';
import { clearNotDeployed, recordNotDeployed, wasEndpointNotDeployed } from '../services/apiGateway';
import { getPageDataSource, setPageDataSource } from '../utils/pageDataSource';

const stock = { symbol: '000001.SZ', name: '合成甲', netAmount: 0, reason: '合成事件' };
const overview = {
  tradeDate: '2026-12-25', dataSource: 'eastmoney', totalStocks: 1,
  buyDominantCount: 0, sellDominantCount: 0, totalNetAmount: 0,
  totalBuyAmount: 120000, totalSellAmount: 120000,
  topBuyStocks: [stock], topSellStocks: [stock], industryDistribution: {},
};
const seat = {
  rank: 1, seatName: '合成席位', totalBuyAmount: 120000, totalSellAmount: 120000,
  netAmount: 0, appearCount: 1, isOrganizational: false,
};
const seats = { tradeDate: overview.tradeDate, dataSource: 'eastmoney', rank: [seat] };
const noOverview = {
  ...overview, tradeDate: '', dataSource: 'unavailable', notes: '当日尚未出榜',
  totalStocks: 0, totalBuyAmount: 0, totalSellAmount: 0, topBuyStocks: [], topSellStocks: [],
};
const noSeats = { rank: [], dataSource: 'unavailable', notes: '席位报表暂不可取' };
const legacySell = '龙虎榜：卖出席位报表（RPT_BILLBOARD_DAILYDETAILSSELL）本次不可达，卖出金额仅缺失、不做任何估算填充';
const rankPath = '/api/top-traders/seat/rank';

const failure = (status: number, error: string) => Object.assign(new Error('HTTP ' + status), {
  isAxiosError: true, response: { status, data: { success: false, error } },
});

// 仅替换传输，真实经过龙虎榜 API 包装、页面、统一状态提示与 H7 广播。
function respond(summary: unknown, ranking: unknown) {
  return vi.spyOn(apiService, 'get').mockImplementation(async (url: string) => {
    const value = url.startsWith('/top-traders/overview') ? summary
      : url.startsWith('/top-traders/seat/rank?count=') ? ranking
        : new Error('意外的接口 ' + url);
    if (value instanceof Error) throw value;
    return { success: true, data: await value };
  });
}

const mount = () => render(<MemoryRouter><TopTradersPage /></MemoryRouter>);
async function settle() {
  await waitFor(() => expect(getPageDataSource()).not.toBeNull());
  return getPageDataSource();
}

beforeEach(() => {
  clearNotDeployed();
  setPageDataSource(null);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  clearNotDeployed();
  setPageDataSource(null);
});

describe('龙虎榜双来源与 H7', () => {
  it('概览 unavailable 时不显示占位零，保留可用的席位与日期', async () => {
    respond(noOverview, seats);
    const page = mount();
    expect(await settle()).toBe('partial');
    expect(screen.queryByText('上榜股票数')).toBeNull();
    expect(screen.getByText('合成席位')).toBeTruthy();
    expect(page.container.textContent).toContain('当日尚未出榜');
    expect(page.container.textContent).toContain('部分');
    expect(page.container.textContent).toContain(seats.tradeDate);
    page.unmount();
    expect(getPageDataSource()).toBeNull();
  });

  it.each([
    legacySell, '买入席位表暂不可取', '买方数据缺失', '卖方席位查询失败', '仅返回买入席位',
    '未能获取卖出席位报表', '买入席位报表未取全', '卖出席位报表交易日不符', '仅买方席位可取',
  ])(
    '旧版仍带排行但单侧不可取时隐藏净额及排行，保留概览（%s）', async notes => {
      respond(overview, {
        ...seats, notes, rank: [{ ...seat, totalSellAmount: 0, netAmount: 120000 }],
      });
      const page = mount();
      expect(await settle()).toBe('partial');
      expect(page.container.textContent).toContain(notes);
      expect(screen.queryByText('合成席位')).toBeNull();
      expect(screen.queryByText('营业部/机构排行')).toBeNull();
      expect(page.container.textContent).not.toContain('+12.00万');
      expect(screen.getByText('上榜股票数')).toBeTruthy();
    },
  );

  it.each([
    noSeats,
    { ...noSeats, rank: [seat] },
    { rank: [], notes: '席位榜为空，未确认来源' },
    { ...seats, rank: [{ ...seat, totalSellAmount: null }], notes: '卖出额无数值' },
  ])('席位缺失或不可信时只保留概览 %#', async response => {
    respond(overview, response);
    const page = mount();
    expect(await settle()).toBe('partial');
    expect(screen.getByText('上榜股票数')).toBeTruthy();
    expect(screen.queryByText('合成席位')).toBeNull();
    expect(page.container.textContent).toContain(response.notes);
    expect(screen.getByRole('button', { name: /重\s*试/ })).toBeTruthy();
  });

  it.each([noSeats, { ...seats, notes: legacySell }])('两块均不可用，分别保留缺口原因 %#', async rank => {
    respond(noOverview, rank);
    const page = mount();
    expect(await settle()).toBe('unavailable');
    expect(screen.queryByText('上榜股票数')).toBeNull();
    expect(screen.queryByText('合成席位')).toBeNull();
    expect(page.container.textContent).toContain(noOverview.notes);
    expect(page.container.textContent).toContain(rank.notes);
    expect(screen.getAllByTestId('api-status-notice').map(n => n.dataset.status))
      .toEqual(['unavailable', 'unavailable']);
  });

  it('同日完整数据允许净额、席位单边金额和统计为零，正常说明不误报', async () => {
    respond(overview, { ...seats, notes: '买入和卖出席位均已更新，仅提供前二十名。行业分类缺失。', rank: [
      seat, { ...seat, rank: 2, seatName: '合成乙席', totalBuyAmount: 0, netAmount: -120000 },
    ] });
    const page = mount();
    expect(await settle()).toBe('real');
    expect(screen.getByText('上榜股票数')).toBeTruthy();
    expect(screen.getByText('合成乙席')).toBeTruthy();
    expect(page.container.textContent).toContain('0.00');
    expect(page.container.textContent).toContain(overview.tradeDate);
    expect(screen.queryByTestId('api-status-notice')).toBeNull();
  });

  it('响应外层的不可用声明和原因不被 data 中的占位值冲掉', async () => {
    vi.spyOn(apiService, 'get').mockImplementation(async url => url.includes('/overview')
      ? { success: true, data: overview, dataSource: 'unavailable', unavailableReason: '概览明细拉取失败' }
      : { success: true, data: seats });
    const page = mount();
    expect(await settle()).toBe('partial');
    expect(screen.queryByText('上榜股票数')).toBeNull();
    expect(screen.getByText('合成席位')).toBeTruthy();
    expect(page.container.textContent).toContain('概览明细拉取失败');
  });

  it('外层标明来源时不覆盖内层的部分数据声明', async () => {
    vi.spyOn(apiService, 'get').mockImplementation(async url => ({
      success: true, dataSource: 'eastmoney',
      data: url.includes('/overview') ? overview : { ...seats, dataSource: 'partial', notes: '仅覆盖部分营业部' },
    }));
    const page = mount();
    expect(await settle()).toBe('partial');
    expect(page.container.textContent).toContain('仅覆盖部分营业部');
    expect(screen.getByText('合成席位')).toBeTruthy();
  });

  it('内外层均有说明时仍识别外层单侧缺口，保留原始原因', async () => {
    vi.spyOn(apiService, 'get').mockImplementation(async url => url.includes('/overview')
      ? { success: true, data: overview }
      : { success: true, notes: legacySell, data: { ...seats, notes: '按营业部汇总' } });
    const page = mount();
    expect(await settle()).toBe('partial');
    expect(screen.queryByText('合成席位')).toBeNull();
    expect(page.container.textContent).toContain(legacySell);
    expect(page.container.textContent).toContain('按营业部汇总');
  });

  it('外层降级状态和原因不能被内层来源或普通说明覆盖', async () => {
    vi.spyOn(apiService, 'get').mockImplementation(async url => url.includes('/overview')
      ? { success: true, dataSource: 'degraded', unavailableReason: '当日统计尚未齐全',
        data: { ...overview, notes: '仅统计已披露股票' } }
      : { success: true, data: seats });
    const page = mount();
    expect(await settle()).toBe('partial');
    expect(page.container.textContent).toContain('当日统计尚未齐全');
    expect(page.container.textContent).toContain('仅统计已披露股票');
    expect(screen.getByText('上榜股票数')).toBeTruthy();
  });

  it('概览金额缺失不作零处理，另一块可独立使用', async () => {
    respond({ ...overview, totalNetAmount: null }, seats);
    mount();
    expect(await settle()).toBe('partial');
    expect(screen.queryByText('净买入总额')).toBeNull();
    expect(screen.getByText('合成席位')).toBeTruthy();
  });

  it('同日明确返回的零只、零额可以展示', async () => {
    respond({ ...noOverview, tradeDate: overview.tradeDate, dataSource: 'eastmoney', notes: undefined }, seats);
    const page = mount();
    expect(await settle()).toBe('real');
    expect(screen.getByText('上榜股票数')).toBeTruthy();
    expect(page.container.textContent).toContain('0只');
    expect(page.container.textContent).toContain('0.00');
  });

  it('双侧报告成功且同日的空榜保留日期和空结果，不当作接口缺失', async () => {
    respond(overview, { ...seats, rank: [] });
    const page = mount();
    expect(await settle()).toBe('real');
    expect(page.container.textContent).toContain('席位交易日 ' + seats.tradeDate);
    expect(screen.getByText('该交易日没有席位排行记录')).toBeTruthy();
    expect(screen.getByText('上榜股票数')).toBeTruthy();
    expect(screen.queryByTestId('api-status-notice')).toBeNull();
  });

  it.each(['买入', '卖出'])('新响应明确标注%s侧不可得，保留后端说明', async side => {
    const notes = side + '席位报表不可得，无法计算席位排名';
    respond(overview, { dataSource: 'unavailable', rank: [], notes });
    const page = mount();
    expect(await settle()).toBe('partial');
    expect(page.container.textContent).toContain(notes);
    expect(screen.getByText('上榜股票数')).toBeTruthy();
    expect(screen.queryByText('该交易日没有席位排行记录')).toBeNull();
  });

  it('明确的部分概览不提升为完整，保留可用数据和说明', async () => {
    respond({ ...overview, dataSource: 'partial', notes: '部分股票缺失' }, seats);
    const page = mount();
    expect(await settle()).toBe('partial');
    expect(page.container.textContent).toContain('部分股票缺失');
    expect(screen.getByText('上榜股票数')).toBeTruthy();
    expect(screen.getByText('合成席位')).toBeTruthy();
  });

  it('交易日不同，分别标明日期，不合称同日完整', async () => {
    respond(overview, { ...seats, tradeDate: '2026-12-24' });
    const page = mount();
    expect(await settle()).toBe('partial');
    expect(page.container.textContent).toMatch(/交易日不一致|交易日不同/);
    expect(page.container.textContent).toContain('2026-12-25');
    expect(page.container.textContent).toContain('2026-12-24');
    expect(screen.getByText('上榜股票数')).toBeTruthy();
    expect(screen.getByText('合成席位')).toBeTruthy();
  });

  it('缺交易日时不填今天，也不宣称同日', async () => {
    respond(overview, { ...seats, tradeDate: '' });
    const page = mount();
    expect(await settle()).toBe('partial');
    expect(page.container.textContent).toMatch(/交易日.*(缺失|未提供|未确认)/);
    expect(screen.getByText('合成席位')).toBeTruthy();
  });

  it('区分席位端点未部署和概览服务异常，分别指明原因和端点', async () => {
    respond(failure(503, '概览服务维护'), failure(404, 'Not found'));
    mount();
    expect(await settle()).toBe('unavailable');
    const notices = screen.getAllByTestId('api-status-notice');
    expect(notices.map(n => n.dataset.status)).toEqual(['failed', 'not-deployed']);
    expect(notices[0].textContent).toContain('概览服务维护');
    expect(notices[0].textContent).toContain('/api/top-traders/overview');
    expect(notices[1].textContent).toContain(rankPath);
    expect(notices[1].textContent).toContain('404');
  });

  it('业务 404 不冒充未部署，保留席位', async () => {
    respond(failure(404, '指定日期无记录'), seats);
    mount();
    expect(await settle()).toBe('partial');
    expect(screen.getByText('合成席位')).toBeTruthy();
    const notice = screen.getByTestId('api-status-notice');
    expect(notice.dataset.status).toBe('failed');
    expect(notice.textContent).toContain('指定日期无记录');
  });

  it('重试重取两块、移除已恢复的 404 登记，加载和卸载时清空广播', async () => {
    recordNotDeployed(rankPath, 404, 'Not found');
    recordNotDeployed('/api/other', 404, 'Not found');
    const get = respond(overview, failure(404, 'Not found'));
    const page = mount();
    expect(await settle()).toBe('partial');
    let complete!: (result: typeof seats) => void;
    const pending = new Promise<typeof seats>(resolve => { complete = resolve; });
    get.mockImplementation(async url => ({
      success: true, data: url.startsWith('/top-traders/overview') ? overview : await pending,
    }));
    fireEvent.click(screen.getByRole('button', { name: /重\s*试/ }));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(4));
    expect(getPageDataSource()).toBeNull();
    await act(async () => complete(seats));
    expect(await settle()).toBe('real');
    expect(wasEndpointNotDeployed(rankPath)).toBe(false);
    expect(wasEndpointNotDeployed('/api/other')).toBe(true);
    expect(screen.queryByTestId('api-status-notice')).toBeNull();
    page.unmount();
    expect(getPageDataSource()).toBeNull();
  });

  it('迟到响应不污染下一页广播', async () => {
    let complete!: (result: typeof seats) => void;
    const pending = new Promise<typeof seats>(resolve => { complete = resolve; });
    respond(overview, pending);
    const page = mount();
    expect(getPageDataSource()).toBeNull();
    page.unmount();
    setPageDataSource('partial');
    await act(async () => complete(seats));
    expect(getPageDataSource()).toBe('partial');
  });

  it('兼容既有日期与 count 参数及席位数组返回值', async () => {
    const get = respond(overview, seats);
    expect(await fetchTopTraderOverviewTyped(overview.tradeDate)).toEqual(overview);
    expect(await fetchTopTraderSeatRank(5)).toEqual(seats.rank);
    expect(get.mock.calls.map(([url]) => url)).toEqual([
      '/top-traders/overview?date=2026-12-25', '/top-traders/seat/rank?count=5',
    ]);
    get.mockResolvedValue({ success: true, data: {} });
    expect(await fetchTopTraderSeatRank()).toBeUndefined();
  });
});

it.each([true, false])('真实 axios 拦截器区分 Worker 200 不可用与业务失败（声明不可用 %s）', async unavailable => {
  const client = (apiService as unknown as { client: AxiosInstance }).client;
  const saved = client.defaults.adapter;
  const adapter = vi.fn(async (config: InternalAxiosRequestConfig) => ({
    config, status: 200, statusText: 'OK', headers: {},
    data: unavailable
      ? { success: false, dataSource: 'unavailable', code: 'DATA_UNAVAILABLE', data: { ...seats, notes: '席位报表等待发布' } }
      : { success: false, error: '业务处理失败' },
  }));
  client.defaults.adapter = adapter;
  try {
    const page = mount();
    expect(await settle()).toBe('unavailable');
    expect(adapter).toHaveBeenCalledTimes(2);
    expect(screen.queryByText('合成席位')).toBeNull();
    expect(page.container.querySelectorAll(unavailable ? '[data-status="unavailable"]' : '[data-status="failed"]')).toHaveLength(2);
    if (unavailable) {
      expect(page.container.textContent).toContain('席位报表等待发布');
      expect(page.container.textContent).not.toContain('请求失败');
    }
  } finally {
    client.defaults.adapter = saved;
  }
});
