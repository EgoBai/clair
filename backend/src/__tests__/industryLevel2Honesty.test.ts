/**
 * 二级行业 API 的真实空值契约。
 *
 * 路由只负责透传数据库已经判断过的行情可用性，合法 0 与缺失 null 都必须保留。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from './helpers/localRequest';

const dbMock = {
  getStocksBySubIndustry: vi.fn(),
  getSubIndustryPerformance: vi.fn(),
};

vi.mock('../db/dbFactory', () => ({
  getDb: vi.fn(() => dbMock),
}));

import industriesRouter from '../api/industries';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api', industriesRouter);
  return app;
}

describe('二级行业接口的空值与合法零值', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('保留成分股身份、合法零值和缺失行情 null', async () => {
    dbMock.getStocksBySubIndustry.mockResolvedValue([
      {
        symbol: '000001',
        name: '宁波银行',
        l1: '银行',
        l2: '城商行',
        price: 10.5,
        changePercent: 0,
        peRatio: null,
        turnoverRate: 0,
        marketCap: 1_234_500,
      },
      {
        symbol: '000002',
        name: '空行情银行',
        l1: '银行',
        l2: '城商行',
        price: null,
        changePercent: null,
        peRatio: null,
        turnoverRate: null,
        marketCap: null,
      },
    ]);

    const response = await request(buildApp()).get('/api/industries/level2/stocks?name=城商行');

    expect(response.status).toBe(200);
    expect(response.body.dataSource).toBe('real');
    expect(response.body.data.meta.source).toBe('live');
    expect(response.body.data.stocks).toEqual([
      expect.objectContaining({
        symbol: '000001',
        price: 10.5,
        changePercent: 0,
        turnoverRate: 0,
        marketCap: 1_234_500,
      }),
      expect.objectContaining({
        symbol: '000002',
        price: null,
        changePercent: null,
        turnoverRate: null,
        marketCap: null,
      }),
    ]);
  });

  it('二级行业聚合保留合法零值并格式化真实市值，空结果标 unavailable', async () => {
    dbMock.getSubIndustryPerformance.mockResolvedValue([
      {
        parent: '银行',
        name: '城商行',
        stock_count: 1,
        avg_change_percent: 0,
        avg_turnover_percent: 0,
        total_market_cap: 1_234_500,
      },
    ]);

    const response = await request(buildApp()).get('/api/industries?level=2');

    expect(response.status).toBe(200);
    expect(response.body.dataSource).toBe('real');
    expect(response.body.data.meta.source).toBe('live');
    expect(response.body.data.industries).toEqual([
      expect.objectContaining({
        avg_change: '+0.00',
        avg_turnover: '0.00',
        total_cap: '123.45万',
      }),
    ]);

    dbMock.getSubIndustryPerformance.mockResolvedValue([]);
    const empty = await request(buildApp()).get('/api/industries?level=2');

    expect(empty.status).toBe(200);
    expect(empty.body.dataSource).toBe('unavailable');
    expect(empty.body.data.meta.source).toBe('unavailable');
    expect(empty.body.data.meta.error).toContain('无二级行业聚合数据');
  });
});
