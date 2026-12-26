import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import router from '../api/topTraders';
import request from './helpers/localRequest';

const app = express();
app.use('/api', router);

const date = '2026-12-25';
const code = '000001';
const detail = {
  SECURITY_CODE: code, TRADE_DATE: date + ' 00:00:00', SECURITY_NAME_ABBR: '合成甲',
  EXPLANATION: '原因甲', CLOSE_PRICE: 10, CHANGE_RATE: 0, TURNOVERRATE: 1,
  BILLBOARD_BUY_AMT: 300, BILLBOARD_SELL_AMT: 100, BILLBOARD_NET_AMT: 200,
};
const twoMillion = {
  ...detail, BILLBOARD_BUY_AMT: 3_000_000, BILLBOARD_SELL_AMT: 1_000_000, BILLBOARD_NET_AMT: 2_000_000,
};
const overview = 'overview?date=' + date;
const page = (data: unknown, meta = {}) => ({ data, ...meta });
const buy = page([{ OPERATEDEPT_NAME: '合成席位', BUY: 120 }]);
const sell = page([{ OPERATEDEPT_NAME: '合成席位', SELL: '120' }]);

type Report = ReturnType<typeof page> | null;
type Side = Report | ((filter: string) => Report);

async function query(path: string, details: Report, buys: Side = buy, sells: Side = sell) {
  vi.stubGlobal('fetch', vi.fn(async (input: string) => {
    const params = new URL(input).searchParams;
    const filter = params.get('filter') ?? '';
    const report = params.get('reportName');
    const side = report === 'RPT_BILLBOARD_DAILYDETAILSBUY' ? buys : sells;
    const result = params.get('columns') === 'TRADE_DATE' ? page([{ TRADE_DATE: date }])
      : report === 'RPT_DAILYBILLBOARD_DETAILSNEW' ? details
      : typeof side === 'function' ? side(filter) : side;
    return { ok: true, json: async () => ({ success: true, result }) };
  }));
  const res = await request(app).get('/api/top-traders/' + path);
  expect(res.status).toBe(200);
  expect(res.body.success).toBe(true);
  return res.body.data;
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('概览完整性', () => {
  it.each([
    { why: '截页', report: page([detail], { pages: 2, count: 520 }), note: /未取全/ },
    { why: '满页无总数', report: page(Array(500).fill(detail)), note: /完整/ },
    { why: '虚报总数', report: page([detail], { count: false }), note: /分页/ },
    { why: '跨日混入', report: page([detail, { ...detail, TRADE_DATE: '2026-12-24' }]), note: /交易日/ },
    { why: '缺日期', report: page([{ ...detail, TRADE_DATE: null }]), note: /交易日/ },
    { why: '缺代码', report: page([{ ...detail, SECURITY_CODE: null }]), note: /代码/ },
    { why: '非法代码', report: page([detail, { ...detail, SECURITY_CODE: 'NaN' }]), note: /代码/ },
    { why: '坏表', report: page({}), note: /明细/ },
    { why: '坏行', report: page([null]), note: /交易日|明细/ },
  ])('$why 不发布不完整概览，席位两侧仍独立可查', async ({ report, note }) => {
    const data = await query('overview', report);
    expect(data).toMatchObject({
      dataSource: 'unavailable', totalStocks: null, totalBuyAmount: null, totalSellAmount: null,
      totalNetAmount: null, topBuyStocks: [], topSellStocks: [],
    });
    expect(data.notes).toMatch(note);
    expect(await query('seat/rank', report)).toMatchObject({
      tradeDate: date, dataSource: 'eastmoney', rank: [{ netAmount: 0 }],
    });
  });

  it('显式日期无效不悄悄取最新一天，返回错日也不回填请求日', async () => {
    for (const path of ['overview?date=2026-02-29', 'overview?date=abc', 'overview?date=2026-12-24']) {
      expect(await query(path, page([detail]))).toMatchObject({ dataSource: 'unavailable', tradeDate: '' });
    }
  });

  it.each([undefined, null, '', ' ', '--', false, [], '0x20', '1e999'])('净额异常 %j 保留独立总额、不补净额或排序', async value => {
    const data = await query(overview, page([detail, { ...detail, SECURITY_CODE: '600000', BILLBOARD_NET_AMT: value }]));
    expect(data).toMatchObject({
      dataSource: 'partial', tradeDate: date, totalStocks: 2, totalBuyAmount: 600, totalSellAmount: 200,
      totalNetAmount: null, buyDominantCount: null, sellDominantCount: null, topBuyStocks: [], topSellStocks: [],
    });
    expect(data.notes).toContain('净');
  });

  it.each(['n/a', -1, null])('卖出额异常 %j，独立披露的净额可读', async value => {
    const data = await query(overview, page([{ ...detail, BILLBOARD_SELL_AMT: value }]));
    expect(data).toMatchObject({
      dataSource: 'partial', totalStocks: 1, totalBuyAmount: 300, totalSellAmount: null, totalNetAmount: 200,
      topBuyStocks: [{ symbol: code, netAmount: 200 }],
    });
    expect(data.notes).toContain('卖');
  });

  it('买卖和净额矛盾时不自行挑选金额', async () => {
    const data = await query(overview, page([{ ...detail, BILLBOARD_NET_AMT: 0 }]));
    expect(data).toMatchObject({ dataSource: 'partial', totalStocks: 1, totalNetAmount: null, topBuyStocks: [] });
    expect(data.notes).toMatch(/不符|矛盾/);
  });

  it('完全重复的两行不能把 200 万净额叠为 400 万，也不发布名次', async () => {
    const data = await query(overview, page([twoMillion, { ...twoMillion }], { count: 2, pages: 1 }));
    expect(data).toMatchObject({
      dataSource: 'partial', totalStocks: 1, totalBuyAmount: null, totalSellAmount: null,
      totalNetAmount: null, topBuyStocks: [], topSellStocks: [],
    });
    expect(data.notes).toMatch(/重复|重叠/);
  });

  it('同股票因不同原因上榜，即使两行金额相同也各计一次', async () => {
    const other = { ...twoMillion, EXPLANATION: '原因乙' };
    const data = await query(overview, page([twoMillion, other], { count: 2, pages: 1 }));
    expect(data).toMatchObject({
      dataSource: 'eastmoney', totalStocks: 1, totalBuyAmount: 6_000_000, totalSellAmount: 2_000_000,
      totalNetAmount: 4_000_000, buyDominantCount: 1, sellDominantCount: 0,
      topBuyStocks: [{ symbol: code, reason: '原因甲', netAmount: 4_000_000 }],
    });
  });

  it('不同原因不同金额按原约定累加，股票去重，保留相抵后的零', async () => {
    const second = { ...detail, EXPLANATION: '原因乙', BILLBOARD_BUY_AMT: '0', BILLBOARD_SELL_AMT: 200, BILLBOARD_NET_AMT: -200 };
    expect(await query(overview, page([detail, second], { count: '2' }))).toMatchObject({
      dataSource: 'eastmoney', totalStocks: 1, totalBuyAmount: 300, totalSellAmount: 300,
      totalNetAmount: 0, buyDominantCount: 0, sellDominantCount: 0, topBuyStocks: [{ symbol: code, netAmount: 0 }],
    });
  });
});

const empty = page([], { pages: 0, count: 0 });
const seat = { OPERATEDEPT_NAME: '合成席位', SELL: '120', TRADE_DATE: date, SECURITY_CODE: code };
const day = page([detail]);

describe.each([code + '.SZ', 'history/' + code])('个股及历史 %s', path => {
  const record = (data: any) => path.startsWith('history') ? data.records[0] : data.record;

  it.each([
    { why: '买表失败', buys: null, sells: sell, issue: /买入席位/ },
    { why: '卖表失败', buys: buy, sells: page(null), issue: /卖出席位/ },
    { why: '双表失败', buys: null, sells: null, issue: /买入席位.*卖出席位/ },
    { why: '缺买入额', buys: page([{ ...seat, BUY: false }]), sells: sell, issue: /买入席位/ },
    { why: '缺卖出额', buys: buy, sells: page([{ ...seat, SELL: null }]), issue: /卖出席位/ },
    { why: '卖出负数', buys: buy, sells: page([{ ...seat, SELL: -10 }]), issue: /卖出席位/ },
    { why: '席位无名', buys: buy, sells: page([{ ...seat, OPERATEDEPT_NAME: ' ' }]), issue: /卖出席位/ },
    { why: '跨日', buys: buy, sells: page([{ ...seat, TRADE_DATE: '2026-12-24' }]), issue: /卖出席位.*交易日/ },
    { why: '串股', buys: buy, sells: page([{ ...seat, SECURITY_CODE: '600000' }]), issue: /卖出席位.*代码/ },
    { why: '截页', buys: buy, sells: page([seat], { pages: 2, count: 580 }), issue: /卖出席位.*未取全/ },
    { why: '行数矛盾', buys: buy, sells: page([seat], { count: 0 }), issue: /卖出席位.*分页/ },
    { why: '满 200 行', buys: buy, sells: page(Array(200).fill(seat)), issue: /卖出席位.*完整/ },
    { why: '同侧重复', buys: buy, sells: page([seat, { ...seat }]), issue: /卖出席位.*重复/ },
  ])('$why 时保留可信个股明细，停止发布席位净额和排名', async ({ buys, sells, issue }) => {
    const data = await query(path, day, buys, sells);
    expect(data.dataSource).toBe('partial');
    expect(data.notes).toMatch(issue);
    expect(record(data)).toMatchObject({
      symbol: code, tradeDate: date, entries: [], buyTotal: 300, sellTotal: 100, netTotal: 200,
      closePrice: 10, changePercent: 0, turnover: 1,
    });
    expect(record(data).notes).toMatch(issue);
  });

  it.each([
    { buys: buy, sells: sell, net: 0 },
    { buys: page([{ ...seat, BUY: '0' }]), sells: empty, net: 0 },
    { buys: empty, sells: sell, net: -120 },
  ])('允许缺省可选席位标识以及明确的空侧，保留净额 $net', async ({ buys, sells, net }) => {
    const data = await query(path, day, buys, sells);
    expect(data.dataSource).toBe('eastmoney');
    expect(record(data).entries).toMatchObject([{ rank: 1, seatName: '合成席位', netAmount: net }]);
  });

  it('双空席位不冒充上游失败，明细真实零保留', async () => {
    const data = await query(path, page([{ ...detail, BILLBOARD_BUY_AMT: '0', BILLBOARD_SELL_AMT: 0, BILLBOARD_NET_AMT: 0 }]), empty, empty);
    expect(data.dataSource).toBe('eastmoney');
    expect(record(data)).toMatchObject({ buyTotal: 0, sellTotal: 0, netTotal: 0, entries: [] });
  });

  it('明细缺失的数字保持 null，不用买卖差重算缺失的净额，席位正常可读', async () => {
    const data = await query(path, page([{ ...detail, BILLBOARD_NET_AMT: null, CLOSE_PRICE: null, TURNOVERRATE: '--' }]));
    expect(data.dataSource).toBe('partial');
    expect(data.notes).toContain('净');
    expect(record(data)).toMatchObject({
      closePrice: null, changePercent: 0, turnover: null, buyTotal: 300, sellTotal: 100, netTotal: null,
      entries: [{ buyAmount: 120, sellAmount: 120, netAmount: 0 }],
    });
  });

  it('排除其他证券，保留原多原因契约', async () => {
    const data = await query(path, page([
      { ...detail, SECURITY_CODE: '600000' }, detail,
      { ...detail, EXPLANATION: '原因乙', BILLBOARD_BUY_AMT: 0, BILLBOARD_NET_AMT: -100 },
    ]));
    expect(data.dataSource).toBe('eastmoney');
    expect(record(data)).toMatchObject({ symbol: code, buyTotal: 300, sellTotal: 200, netTotal: 100 });
  });

  it('同日不同原因上榜时分别计入 200 万，不影响席位自己的净额', async () => {
    const data = await query(path, page([twoMillion, { ...twoMillion, EXPLANATION: '原因乙' }]));
    expect(data.dataSource).toBe('eastmoney');
    expect(record(data)).toMatchObject({
      buyTotal: 6_000_000, sellTotal: 2_000_000, netTotal: 4_000_000, entries: [{ netAmount: 0 }],
    });
  });

  it('完全重复的 200 万明细不重复累加，不牵连独立披露的席位', async () => {
    const data = await query(path, page([twoMillion, { ...twoMillion }]));
    expect(data.dataSource).toBe('partial');
    expect(data.notes).toContain('重复');
    expect(record(data)).toMatchObject({ netTotal: null, buyTotal: null, sellTotal: null, entries: [{ netAmount: 0 }] });
  });

  it.each([
    { why: '短页缺行', report: page([detail], { count: 520, pages: 2 }), issue: /未取全/ },
    { why: '分页无效', report: page([detail], { pages: false }), issue: /分页/ },
    { why: '代码不符', report: page([{ ...detail, SECURITY_CODE: '600000' }]), issue: /代码/ },
    { why: '交易日非法', report: page([{ ...detail, TRADE_DATE: '2026-02-29' }]), issue: /交易日/ },
  ])('个股明细$why，不展示无归属或可能截断的交易日', async ({ report, issue }) => {
    const data = await query(path, report);
    expect(data.dataSource).toBe('unavailable');
    expect(data.notes).toMatch(issue);
    expect(record(data) ?? null).toBeNull();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('有证据的无上榜记录与失败分开', async () => {
    const data = await query(path, empty);
    expect(data.dataSource).toBe('eastmoney');
    expect(path.startsWith('history') ? data.records : data.record).toEqual(path.startsWith('history') ? [] : null);
    expect((await query(path, null)).dataSource).toBe('unavailable');
  });
});

it('历史按日期隔离席位缺口，记录说明标出受影响日', async () => {
  const yesterday = '2026-12-24';
  const data = await query('history/' + code, page([detail, { ...detail, TRADE_DATE: yesterday }]),
    buy, filter => filter.includes(yesterday) ? null : sell);
  expect(data.dataSource).toBe('partial');
  expect(data.notes).toContain(yesterday);
  expect(data.notes).not.toContain(date);
  expect(data.records).toMatchObject([
    { tradeDate: date, entries: [{ netAmount: 0 }] },
    { tradeDate: yesterday, entries: [], netTotal: 200 },
  ]);
});

it('历史页有更早日期证明所需的前两日完整，可使用这两天', async () => {
  const rows = Array.from({ length: 8 }, (_, i) => ({ ...detail, TRADE_DATE: '2026-12-' + (25 - i) }));
  const data = await query('history/' + code + '?days=2', page(rows, { pages: 2, count: 16 }));
  expect(data).toMatchObject({ dataSource: 'eastmoney', records: [{ tradeDate: date }, { tradeDate: '2026-12-24' }] });
});

it('分位金额相抵，浮点尾差不能改变净额和买卖方向', async () => {
  const details = page([0.1, 0.2, -0.3].map((net, index) => ({
    ...detail, EXPLANATION: '原因' + index, BILLBOARD_BUY_AMT: Math.max(0, net),
    BILLBOARD_SELL_AMT: Math.max(0, -net), BILLBOARD_NET_AMT: net,
  })));
  const buys = page([0.1, 0.2].map((BUY, index) => ({ ...seat, TRADE_ID: String(index), BUY })));
  const sells = page([{ ...seat, SELL: 0.3 }]);
  expect(await query(overview, details)).toMatchObject({
    dataSource: 'eastmoney', totalNetAmount: 0, buyDominantCount: 0, sellDominantCount: 0,
  });
  expect((await query(code, details, buys, sells)).record).toMatchObject({
    buyTotal: 0.3, sellTotal: 0.3, netTotal: 0, entries: [{ netAmount: 0 }],
  });
});

it('降序满页只能保留有更早记录佐证的日子，截断日不查席位', async () => {
  const rows = [detail, ...Array(7).fill({ ...detail, TRADE_DATE: '2026-12-24' })];
  const data = await query('history/' + code + '?days=2', page(rows, { pages: 2 }));
  expect(data).toMatchObject({ dataSource: 'partial', records: [{ tradeDate: date, netTotal: 200 }] });
  expect(data.notes).toMatch(/未取全.*2026-12-24/);
  expect(fetch).toHaveBeenCalledTimes(3);
});
