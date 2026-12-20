/**
 * PostgreSQL 二级行业读路径的诚实数据回归。
 *
 * 用最小 raw() 假实现隔离 SQL 结果，专门固定 LEFT JOIN 下的空行情语义。
 * 有效的 0 必须保留为 0，缺失行情必须保留为 null 或从聚合中排除。
 */
import { describe, expect, it, vi } from 'vitest';
import { Database } from '../db/Database';

function databaseWithRows(rows: Array<Record<string, unknown>>): Database {
  const database = Object.create(Database.prototype) as Database & {
    knexInstance: { raw: ReturnType<typeof vi.fn> };
  };
  database.knexInstance = {
    raw: vi.fn().mockResolvedValue({ rows }),
  };
  return database;
}

const rows = [
  {
    industry: '银行',
    symbol: '000001',
    name: '宁波银行',
    change_percent: '0',
    turnover_rate: '0',
    close_price: '10.50',
    pe_ratio: null,
    market_cap_wan: '123.45',
  },
  {
    industry: '银行',
    symbol: '000002',
    name: '空行情成都银行',
    change_percent: null,
    turnover_rate: null,
    close_price: null,
    pe_ratio: null,
    market_cap_wan: null,
  },
  {
    industry: '保险',
    symbol: '000003',
    name: '中国平安',
    change_percent: '1.25',
    turnover_rate: '2.5',
    close_price: '42.00',
    pe_ratio: '8.2',
    market_cap_wan: '1000',
  },
];

describe('Database 二级行业查询的空行情语义', () => {
  it('保留个股身份，区分真实零值与缺失行情，并完成市值单位换算', async () => {
    const database = databaseWithRows(rows);

    const stocks = await database.getStocksBySubIndustry('城商行');

    expect(stocks).toHaveLength(2);
    expect(stocks.map((stock) => stock.symbol)).toEqual(['000001', '000002']);

    const quoted = stocks.find((stock) => stock.symbol === '000001');
    expect(quoted).toMatchObject({
      price: 10.5,
      changePercent: 0,
      turnoverRate: 0,
      peRatio: null,
      marketCap: 1_234_500,
    });

    const unquoted = stocks.find((stock) => stock.symbol === '000002');
    expect(unquoted).toMatchObject({
      price: null,
      changePercent: null,
      peRatio: null,
      turnoverRate: null,
      marketCap: null,
    });
    expect(stocks.flatMap((stock) => Object.values(stock).filter((value) => typeof value === 'number')))
      .not.toContain(Infinity);
    expect(stocks.flatMap((stock) => Object.values(stock).filter((value) => typeof value === 'number')))
      .not.toContain(NaN);
  });

  it('聚合时排除没有完整最新行情的股票，且不把缺失列算成零', async () => {
    const database = databaseWithRows(rows);

    const performance = await database.getSubIndustryPerformance();
    const cityBanks = performance.find((item) => item.name === '城商行');

    expect(cityBanks).toMatchObject({
      parent: '银行',
      stock_count: 1,
      avg_change_percent: 0,
      avg_turnover_percent: 0,
      total_market_cap: 1_234_500,
    });
    expect(performance.every((item) =>
      Object.values(item).every((value) => typeof value !== 'number' || Number.isFinite(value)),
    )).toBe(true);
  });
});
