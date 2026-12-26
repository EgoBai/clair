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
const overview = 'overview?date=' + date;
const page = (data: unknown, meta = {}) => ({ data, ...meta });
const buy = page([{ OPERATEDEPT_NAME: '合成席位', BUY: 120 }]);
const sell = page([{ OPERATEDEPT_NAME: '合成席位', SELL: '120' }]);

type Report = ReturnType<typeof page> | null;
type Side = Report | ((filter: string) => Report);

async function query(path: string, details: Report, buys: Side = buy, sells: Side = sell) {
  vi.stubGlobal('fetch', async (input: string) => {
    const params = new URL(input).searchParams;
    const filter = params.get('filter') ?? '';
    const report = params.get('reportName');
    const side = report === 'RPT_BILLBOARD_DAILYDETAILSBUY' ? buys : sells;
    const result = params.get('columns') === 'TRADE_DATE' ? page([{ TRADE_DATE: date }])
      : report === 'RPT_DAILYBILLBOARD_DETAILSNEW' ? details
      : typeof side === 'function' ? side(filter) : side;
    return { ok: true, json: async () => ({ success: true, result }) };
  });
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

  it.each([detail, { ...detail, EXPLANATION: '另一原因' }])('相同金额重复，无法排除重叠时不重复累加', async row => {
    const data = await query(overview, page([detail, row]));
    expect(data).toMatchObject({
      dataSource: 'partial', totalStocks: 1, totalBuyAmount: null, totalSellAmount: null,
      totalNetAmount: null, topBuyStocks: [], topSellStocks: [],
    });
    expect(data.notes).toMatch(/重复|重叠/);
  });

  it('不同原因不同金额按原约定累加，股票去重，保留相抵后的零', async () => {
    const second = { ...detail, EXPLANATION: '原因乙', BILLBOARD_BUY_AMT: '0', BILLBOARD_SELL_AMT: 200, BILLBOARD_NET_AMT: -200 };
    expect(await query(overview, page([detail, second], { count: '2' }))).toMatchObject({
      dataSource: 'eastmoney', totalStocks: 1, totalBuyAmount: 300, totalSellAmount: 300,
      totalNetAmount: 0, buyDominantCount: 0, sellDominantCount: 0, topBuyStocks: [{ symbol: code, netAmount: 0 }],
    });
  });
});
