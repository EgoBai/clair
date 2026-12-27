import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from './helpers/localRequest';

import topTradersRouter from '../api/topTraders';

/**
 * 龙虎榜 API 测试（真实源诚实契约）
 *
 * 说明：本文件替换了原先基于 Math.random 的「伪数据生成器」测试。
 *   原测试只是对本地假函数做自证（与真实实现无任何关系），已随 IP-18 死链清偿一并移除。
 *
 * 本测试**直接挂载 topTraders router**（不 import app.ts），mock `global.fetch`
 * 后校验四条端点与诚实降级契约。
 */

const app = express();
app.use('/api', topTradersRouter);

const ORIGINAL_FETCH = global.fetch;

function jsonResponse(body: unknown) {
  return { ok: true, json: async () => body } as unknown as Response;
}

/** 单只股票因「不同上榜原因」出现多行（东财真实行为），用于校验 totalStocks 去重 */
const DETAIL_ROWS = [
  {
    SECURITY_CODE: '000560',
    SECURITY_NAME_ABBR: '我爱我家',
    SECUCODE: '000560.SZ',
    CLOSE_PRICE: 3.0,
    CHANGE_RATE: 5.1,
    TURNOVERRATE: 20.3,
    BILLBOARD_BUY_AMT: 1.0e8,
    BILLBOARD_SELL_AMT: 4.0e7,
    BILLBOARD_NET_AMT: 6.0e7,
    EXPLANATION: '日涨幅偏离值达7%的前5只证券',
    TRADE_DATE: '2026-09-22 00:00:00',
    TRADE_MARKET: '深交所主板',
  },
  {
    SECURITY_CODE: '000560',
    SECURITY_NAME_ABBR: '我爱我家',
    SECUCODE: '000560.SZ',
    CLOSE_PRICE: 3.0,
    CHANGE_RATE: 5.1,
    TURNOVERRATE: 20.3,
    BILLBOARD_BUY_AMT: 5.0e7,
    BILLBOARD_SELL_AMT: 2.0e7,
    BILLBOARD_NET_AMT: 3.0e7,
    EXPLANATION: '日换手率达20%的前5只证券',
    TRADE_DATE: '2026-09-22 00:00:00',
    TRADE_MARKET: '深交所主板',
  },
  {
    SECURITY_CODE: '600664',
    SECURITY_NAME_ABBR: '哈药股份',
    SECUCODE: '600664.SH',
    CLOSE_PRICE: 5.2,
    CHANGE_RATE: -3.4,
    TURNOVERRATE: 11.2,
    BILLBOARD_BUY_AMT: 2.0e7,
    BILLBOARD_SELL_AMT: 9.0e7,
    BILLBOARD_NET_AMT: -7.0e7,
    EXPLANATION: '日跌幅偏离值达7%的前5只证券',
    TRADE_DATE: '2026-09-22 00:00:00',
    TRADE_MARKET: '上交所主板',
  },
];

const BUY_SEAT_ROWS = [
  {
    SECURITY_CODE: '000560',
    TRADE_DATE: '2026-09-22 00:00:00',
    TRADE_ID: '100416565',
    OPERATEDEPT_CODE: '0',
    OPERATEDEPT_NAME: '机构专用',
    BUY: 9.0e7,
    SELL: 1.0e7,
    NET: 8.0e7,
  },
  {
    SECURITY_CODE: '000560',
    TRADE_DATE: '2026-09-22 00:00:00',
    TRADE_ID: '100416565',
    OPERATEDEPT_CODE: '80032599',
    OPERATEDEPT_NAME: '华泰证券股份有限公司深圳益田路荣超商务中心证券营业部',
    BUY: 2.0e7,
    SELL: 0,
    NET: 2.0e7,
  },
];

const SELL_SEAT_ROWS = [
  {
    SECURITY_CODE: '000560',
    TRADE_DATE: '2026-09-22 00:00:00',
    TRADE_ID: '100416565',
    OPERATEDEPT_CODE: '0',
    OPERATEDEPT_NAME: '机构专用',
    BUY: 0,
    SELL: 3.0e7,
    NET: -3.0e7,
  },
];

afterEach(() => {
  global.fetch = ORIGINAL_FETCH;
  vi.restoreAllMocks();
});

describe('龙虎榜 API（诚实契约）', () => {
  describe('a) 真实源可用 → dataSource=eastmoney，且 totalStocks 按代码去重', () => {
    beforeEach(() => {
      global.fetch = vi.fn(async () =>
        jsonResponse({ success: true, result: { pages: 1, data: DETAIL_ROWS } }),
      ) as unknown as typeof fetch;
    });

    it('GET /api/top-traders/overview?date= 返回 200 且为真实源数据', async () => {
      const res = await request(app).get('/api/top-traders/overview?date=2026-09-22');

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);

      const data = res.body.data;
      expect(data.dataSource).toBe('eastmoney');
      // 3 行明细归属 2 只股票（000560 占 2 行）→ 去重后应为 2
      expect(data.totalStocks).toBe(2);
      expect(data.tradeDate).toBe('2026-09-22');

      // 合计金额 = 全部行求和（去重不影响总额）
      expect(data.totalBuyAmount).toBeCloseTo(1.7e8, 0);
      expect(data.totalSellAmount).toBeCloseTo(1.5e8, 0);
      expect(data.totalNetAmount).toBeCloseTo(2.0e7, 0);

      // 000560 净额 +9e7、600664 净额 -7e7
      expect(data.buyDominantCount).toBe(1);
      expect(data.sellDominantCount).toBe(1);

      expect(Array.isArray(data.topBuyStocks)).toBe(true);
      expect(data.topBuyStocks.length).toBeGreaterThan(0);
      expect(data.topBuyStocks[0].symbol).toBe('000560');
      expect(data.topBuyStocks[0].reason).toBe('日涨幅偏离值达7%的前5只证券');

      // 真实源不提供行业字段 → 恒空对象（前端据此隐藏行业卡片）
      expect(data.industryDistribution).toEqual({});
    });
  });

  describe('b) 网络失败（fetch reject）→ 诚实降级', () => {
    beforeEach(() => {
      global.fetch = vi.fn(async () => {
        throw new Error('network down');
      }) as unknown as typeof fetch;
    });

    it('GET overview 返回 200 + unavailable + 空数组 + 非空 notes', async () => {
      const res = await request(app).get('/api/top-traders/overview?date=2026-09-22');

      expect(res.status).toBe(200);
      const data = res.body.data;
      expect(data.dataSource).toBe('unavailable');
      expect(typeof data.notes).toBe('string');
      expect(data.notes.length).toBeGreaterThan(0);
      expect(data.totalStocks).toBe(0);
      expect(data.totalBuyAmount).toBe(0);
      expect(data.topBuyStocks).toEqual([]);
      expect(data.topSellStocks).toEqual([]);
      expect(data.industryDistribution).toEqual({});
    });

    it('GET seat/rank 返回 200 + unavailable + 空 rank', async () => {
      const res = await request(app).get('/api/top-traders/seat/rank?count=20');

      expect(res.status).toBe(200);
      const data = res.body.data;
      expect(data.dataSource).toBe('unavailable');
      expect(Array.isArray(data.rank)).toBe(true);
      expect(data.rank).toEqual([]);
      expect(typeof data.notes).toBe('string');
      expect(data.notes.length).toBeGreaterThan(0);
    });
  });

  describe('c) 东财错误态（success:false / result:null）→ 同样降级', () => {
    beforeEach(() => {
      global.fetch = vi.fn(async () =>
        jsonResponse({ success: false, result: null }),
      ) as unknown as typeof fetch;
    });

    it('GET overview 返回 unavailable', async () => {
      const res = await request(app).get('/api/top-traders/overview?date=2026-09-22');

      expect(res.status).toBe(200);
      const data = res.body.data;
      expect(data.dataSource).toBe('unavailable');
      expect(data.topBuyStocks).toEqual([]);
      expect(data.notes.length).toBeGreaterThan(0);
    });
  });

  describe('d) 路由注册顺序：seat/rank 命中 seat 端点，未被 :symbol 吞掉', () => {
    beforeEach(() => {
      global.fetch = vi.fn(async (url: string | URL) => {
        const s = String(url);
        if (s.includes('RPT_DAILYBILLBOARD_DETAILSNEW')) {
          return jsonResponse({ success: true, result: { pages: 1, data: DETAIL_ROWS } });
        }
        if (s.includes('RPT_BILLBOARD_DAILYDETAILSSELL')) {
          return jsonResponse({ success: true, result: { pages: 1, data: SELL_SEAT_ROWS } });
        }
        if (s.includes('RPT_BILLBOARD_DAILYDETAILSBUY')) {
          return jsonResponse({ success: true, result: { pages: 1, data: BUY_SEAT_ROWS } });
        }
        return jsonResponse({ success: false, result: null });
      }) as unknown as typeof fetch;
    });

    it('GET /api/top-traders/seat/rank 返回 rank 数组（非 record）', async () => {
      const res = await request(app).get('/api/top-traders/seat/rank?count=20');

      expect(res.status).toBe(200);
      const data = res.body.data;
      expect(Array.isArray(data.rank)).toBe(true);
      expect(data.rank.length).toBeGreaterThan(0);
      // 若被 :symbol 吞掉，返回体会是 { record: null, ... } 而没有 rank
      expect(data.record).toBeUndefined();

      const first = data.rank[0];
      expect(typeof first.seatName).toBe('string');
      expect(first.seatName.length).toBeGreaterThan(0);
      expect(typeof first.netAmount).toBe('number');
      // 机构专用席位聚合：buy 9e7 - sell 3e7 = 6e7，且被识别为机构席位
      expect(first.seatName).toBe('机构专用');
      expect(first.isOrganizational).toBe(true);
      expect(first.totalBuyAmount).toBeCloseTo(9.0e7, 0);
      expect(first.totalSellAmount).toBeCloseTo(3.0e7, 0);
      expect(first.netAmount).toBeCloseTo(6.0e7, 0);
      // 同一 (股票_交易ID) 在买卖两侧各现一次 → 去重后上榜次数为 1
      expect(first.appearCount).toBe(1);
      expect(data.dataSource).toBe('eastmoney');
    });

    it('GET /api/top-traders/:symbol 仍可达（顺序正确）', async () => {
      const res = await request(app).get(
        `/api/top-traders/000560?name=${encodeURIComponent('我爱我家')}`,
      );

      expect(res.status).toBe(200);
      const data = res.body.data;
      expect(data.dataSource).toBe('eastmoney');
      expect(data.record).toBeTruthy();
      expect(data.record.symbol).toBe('000560');
      expect(data.record.tradeDate).toBe('2026-09-22');
      expect(data.record.entries.length).toBeGreaterThan(0);
      expect(data.record.netTotal).toBeCloseTo(
        data.record.buyTotal - data.record.sellTotal,
        2,
      );
    });
  });

  describe('席位排行只使用买卖两侧都完整的报表', () => {
    const seat = {
      ...BUY_SEAT_ROWS[0], OPERATEDEPT_NAME: '合成席位', BUY: 120000, SELL: 120000,
    };
    const report = (data: unknown, meta = {}) => jsonResponse({ success: true, result: { data, ...meta } });
    const full = report([seat], { pages: 1, count: 1 });
    const empty = report([], { pages: 0, count: 0 });
    const missing = report(null);

    async function rank(buy: Response | Error, sell: Response | Error) {
      const requests: string[] = [];
      global.fetch = async input => {
        const params = new URL(String(input)).searchParams;
        const name = params.get('reportName');
        if (name === 'RPT_DAILYBILLBOARD_DETAILSNEW') return report(DETAIL_ROWS);
        requests.push(`${name}:${params.get('filter')}`);
        const result = name === 'RPT_BILLBOARD_DAILYDETAILSBUY' ? buy : sell;
        if (result instanceof Error) throw result;
        return result;
      };
      const res = await request(app).get('/api/top-traders/seat/rank?count=1');
      expect(requests.sort()).toEqual([
        "RPT_BILLBOARD_DAILYDETAILSBUY:(TRADE_DATE='2026-09-22')",
        "RPT_BILLBOARD_DAILYDETAILSSELL:(TRADE_DATE='2026-09-22')",
      ]);
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      return res.body.data;
    }

    it.each([
      { name: '卖表 data 为 null', buy: full, sell: missing, sides: '卖' },
      { name: '买表 data 为 null', buy: missing, sell: full, sides: '买' },
      { name: '双表均失败', buy: new Error('network down'), sell: missing, sides: '买卖' },
      { name: '买表返回失败，卖表有效空', buy: jsonResponse({ success: false, result: null }), sell: empty, sides: '买' },
      { name: '买表有效空，卖表 HTTP 503', buy: empty, sell: { ok: false, status: 503 } as Response, sides: '卖' },
      { name: '卖表 data 非数组', buy: full, sell: report({}), sides: '卖' },
      { name: '卖表响应体被截断', buy: full, sell: new Response('{"success":true,"result":'), sides: '卖' },
    ])('$name 时不生成净额或排名，原因只标出故障侧', async ({ buy, sell, sides }) => {
      const data = await rank(buy, sell);
      expect(data).toMatchObject({ dataSource: 'unavailable', rank: [] });
      expect(data.notes).toMatch(/不可得|不可用/);
      expect(data.notes.includes('买入席位')).toBe(sides.includes('买'));
      expect(data.notes.includes('卖出席位')).toBe(sides.includes('卖'));
    });

    it.each([
      { name: '还有下一页', buy: full, sell: report([seat], { pages: 2 }), side: '卖出' },
      { name: '行数小于声明总数', buy: report([seat], { count: 2 }), sell: full, side: '买入' },
      { name: '声明有记录却给出空页', buy: full, sell: report([], { count: 1 }), side: '卖出' },
      { name: '买入金额为空', buy: report([{ ...seat, BUY: null }]), sell: full, side: '买入' },
      { name: '卖出金额缺失', buy: full, sell: report([{ ...seat, SELL: '--' }]), side: '卖出' },
      { name: '买表有一行缺少席位名', buy: report([seat, { ...seat, OPERATEDEPT_NAME: ' ' }]), sell: full, side: '买入' },
    ])('$name 时不能用不完整数据排名', async ({ buy, sell, side }) => {
      const data = await rank(buy, sell);
      expect(data).toMatchObject({ dataSource: 'unavailable', rank: [] });
      expect(data.notes).toContain(side + '席位');
      expect(data.notes).toMatch(/未取全|不完整/);
    });

    it('满页缺乏总数和页数时，说明无法确认完整性，不断言还有下一页', async () => {
      const data = await rank(report(Array(500).fill(seat)), full);
      expect(data).toMatchObject({ dataSource: 'unavailable', rank: [] });
      expect(data.notes).toMatch(/买入席位.*无法确认.*完整/);
    });

    it.each([{ count: true }, { count: 0 }, { pages: 0 }])('分页信息无效或与记录矛盾时拒绝排名 %j', async meta => {
      const data = await rank(full, report([seat], meta));
      expect(data).toMatchObject({ dataSource: 'unavailable', rank: [] });
      expect(data.notes).toMatch(/卖出席位.*分页/);
    });

    it('卖表明示的交易日不同时不跨日生成净额', async () => {
      const data = await rank(full, report([{ ...seat, TRADE_DATE: '2026-09-21' }]));
      expect(data).toMatchObject({ dataSource: 'unavailable', rank: [] });
      expect(data.notes).toMatch(/卖出席位.*交易日/);
    });

    it('恰好 500 行且总数吻合时仍先汇总完整报表，再截取排行', async () => {
      const rows = Array.from({ length: 500 }, (_, i) => ({ ...seat, TRADE_ID: String(i), BUY: 240 }));
      const data = await rank(report(rows, { count: '500' }), full);
      expect(data).toMatchObject({
        dataSource: 'eastmoney', rank: [{ totalBuyAmount: 120000, netAmount: 0, appearCount: 501 }],
      });
    });

    it.each([120000, 0])('两侧金额均为 %i 时保留真实零净额和成功结构', async amount => {
      const data = await rank(
        report([{ ...seat, BUY: amount, SELL: null }]),
        report([{ ...seat, BUY: null, SELL: String(amount) }]),
      );
      expect(data).toEqual({
        tradeDate: '2026-09-22', dataSource: 'eastmoney',
        rank: [{
          rank: 1, seatName: '合成席位', totalBuyAmount: amount, totalSellAmount: amount,
          netAmount: 0, appearCount: 1, isOrganizational: true,
        }],
      });
    });

    it('两侧都是有效空列表时返回有日期的空排行', async () => {
      expect(await rank(empty, report([], { pages: 1 }))).toEqual({
        tradeDate: '2026-09-22', dataSource: 'eastmoney', rank: [],
      });
    });

    it.each([
      { name: '买入', buy: full, sell: empty, net: 120000 },
      { name: '卖出', buy: empty, sell: full, net: -120000 },
    ])('只有$name侧有记录，另一侧有效空时仍按已披露席位排名', async ({ buy, sell, net }) => {
      const data = await rank(buy, sell);
      expect(data).toMatchObject({ dataSource: 'eastmoney', rank: [{ seatName: '合成席位', netAmount: net }] });
      expect(data.notes).toBeUndefined();
    });
  });

  describe('e) history 端点', () => {
    beforeEach(() => {
      global.fetch = vi.fn(async (url: string | URL) => {
        const s = String(url);
        if (s.includes('RPT_DAILYBILLBOARD_DETAILSNEW')) {
          return jsonResponse({ success: true, result: { pages: 1, data: DETAIL_ROWS } });
        }
        if (s.includes('RPT_BILLBOARD_DAILYDETAILSSELL') || s.includes('RPT_BILLBOARD_DAILYDETAILSBUY')) {
          return jsonResponse({ success: true, result: { pages: 1, data: BUY_SEAT_ROWS } });
        }
        return jsonResponse({ success: false, result: null });
      }) as unknown as typeof fetch;
    });

    it('GET /api/top-traders/history/:symbol?days= 返回 records 数组', async () => {
      const res = await request(app).get('/api/top-traders/history/000560?days=10');

      expect(res.status).toBe(200);
      const data = res.body.data;
      expect(data.dataSource).toBe('eastmoney');
      expect(Array.isArray(data.records)).toBe(true);
      // 明细 3 行同属 2026-09-22 → 归并为 1 个交易日
      expect(data.records.length).toBe(1);
      expect(data.records[0].tradeDate).toBe('2026-09-22');
      expect(data.records[0].entries.length).toBeGreaterThan(0);
    });
  });
});
