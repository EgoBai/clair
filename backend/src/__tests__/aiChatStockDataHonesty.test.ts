/**
 * 台账 #33 · ai-chat 个股诊断/策略：有股票行、无最新行情时不得标 dataSource:'real'
 *
 * 缺陷（2026-11-04 复核）：
 *   resolveStockData() 只要 getStockWithLatestQuote() 返回了股票行就无条件
 *   return dataSource:'real'，但该方法的契约是「股票行 + latestQuote 可选」
 *   （Database.getStockWithLatestQuote: latestQuote = 查不到 ? undefined）；
 *   于是 latestQuote 缺失时 price/change/pe/pb/marketCap 全是 null，
 *   诊断/策略却仍以 'real' 背书——用空值冒充真实个股行情。
 *
 * 本测试锁定：
 *   - 股票行存在 + 行情缺失 → 'partial'（个股身份真实、行情不可用），且 AI 入参里
 *     price/change 确为 null（证明 partial 不是随便标的）
 *   - 股票行 + 行情都在 → 'real'
 *   - 股票行不存在 → unavailable 且不调用模型
 *
 * 只 mock 上游（DB / LLM），路由模块 import 真身（../api/ai-chat）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { readEvidence } from '../utils/fundamentalEvidence';

vi.mock('../utils/fundamentalEvidence', async (importOriginal) => ({
  ...await importOriginal<typeof import('../utils/fundamentalEvidence')>(),
  readEvidence: vi.fn().mockResolvedValue(null),
}));

vi.mock('../services/aiService', () => ({
  default: {
    chat: vi.fn(),
    chatStream: vi.fn(),
    analyzeMarket: vi.fn(),
    diagnoseStock: vi.fn(),
    generateStrategy: vi.fn(),
    healthCheck: vi.fn(),
    chatWithAI: vi.fn(),
  },
}));

vi.mock('../services/realMarketData', () => ({
  getRealMarketData: vi.fn(),
}));

vi.mock('../db/dbFactory', () => {
  const db = {
    getStockWithLatestQuote: vi.fn(async () => null as unknown),
    getStockBySymbol: vi.fn(async () => ({ id: 1, symbol: '600519.SH', name: '贵州茅台' })),
    getSectorMomentumScore: vi.fn(async () => []),
    connection: vi.fn(),
  };
  return { getDb: vi.fn(() => db) };
});

import express from 'express';
import request from './helpers/localRequest';
import aiService from '../services/aiService';
import { getDb } from '../db/dbFactory';
import aiChatRouter from '../api/ai-chat';

const db = (getDb as unknown as () => { getStockWithLatestQuote: ReturnType<typeof vi.fn> })();

function buildApp() {
  const app = express();
  app.use(express.json());
  // 与 app.ts:245 一致：ai-chat 挂在 /api
  app.use('/api', aiChatRouter);
  return app;
}

/** 数据库返回的股票行（真实结构；latestQuote 缺失即「有行无行情」） */
const stockRowWithoutQuote = {
  id: 1,
  symbol: '600519.SH',
  name: '贵州茅台',
  industry: '白酒',
  latestQuote: undefined,
  technicalIndicators: [],
  financialIndicators: [],
};

const latestQuote = {
  tradeDate: new Date('2026-12-09T00:00:00.000Z'),
  closePrice: 1688.5,
  changePercent: 1.23,
  peRatio: 28.5,
  pbRatio: 8.2,
  marketCap: 2120000000000,
};

const latestQuoteWithoutTradeDate = {
  closePrice: 1688.5,
  changePercent: 1.23,
  peRatio: 28.5,
  pbRatio: 8.2,
  marketCap: 2120000000000,
};

describe('#33 · ai-chat 个股诊断/策略：无行情不得标 real', () => {
  afterEach(() => { vi.useRealTimers(); });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-20T16:01:00Z')); // 上海周一 00:01
    vi.clearAllMocks();
    (aiService.diagnoseStock as any).mockResolvedValue('（真实 LLM 诊断文本）');
    (aiService.generateStrategy as any).mockResolvedValue('（真实 LLM 策略文本）');
  });

  it('股票行存在但 latestQuote 缺失 → diagnose dataSource 必须是 partial（不是 real）', async () => {
    (db.getStockWithLatestQuote as any).mockResolvedValue(stockRowWithoutQuote);

    const res = await request(buildApp()).get('/api/ai/diagnose-llm/600519');

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    // 核心断言：无行情不得以 real 背书
    expect(res.body.dataSource).not.toBe('real');
    expect(res.body.dataSource).toBe('partial');
    expect(res.body.data.dataSource).toBe('partial');
    // 证明「partial」不是随手标的：AI 实际拿到的 price/change 是 null
    const passed = (aiService.diagnoseStock as any).mock.calls[0][0];
    expect(passed.price).toBeNull();
    expect(passed.change).toBeNull();
  });

  it('股票行存在但 latestQuote 缺失 → POST /ai/strategy 同样必须是 partial', async () => {
    (db.getStockWithLatestQuote as any).mockResolvedValue(stockRowWithoutQuote);

    const res = await request(buildApp())
      .post('/api/ai/strategy')
      .send({ symbol: '600519', riskLevel: '中等', horizon: '1-2周', position: '轻仓' });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.dataSource).toBe('partial');
    expect(res.body.data.dataSource).toBe('partial');
    const passed = (aiService.generateStrategy as any).mock.calls[0][0];
    expect(passed.price).toBeNull();
  });

  it('股票行 + 最新行情都在 → dataSource:real（防过度修复）', async () => {
    (db.getStockWithLatestQuote as any).mockResolvedValue({
      ...stockRowWithoutQuote,
      latestQuote,
      technicalIndicators: [{ ma5: 1700, ma20: 1650, ma60: 1600, macd: 12.5, rsi: 58 }],
      financialIndicators: [{ roe: 31.2 }],
    });

    const res = await request(buildApp()).get('/api/ai/diagnose-llm/600519');

    expect(res.status).toBe(200);
    expect(res.body.dataSource).toBe('real');
    expect(res.body.data.dataSource).toBe('real');
    const passed = (aiService.diagnoseStock as any).mock.calls[0][0];
    expect(passed.price).toBe('1688.50');
    expect(passed.change).toBe('1.23');
  });

  it('行情有数值但缺少 tradeDate → partial 且不把无日期行情传给 AI', async () => {
    (db.getStockWithLatestQuote as any).mockResolvedValue({
      ...stockRowWithoutQuote,
      latestQuote: latestQuoteWithoutTradeDate,
    });

    const res = await request(buildApp()).get('/api/ai/diagnose-llm/600519');

    expect(res.status).toBe(200);
    expect(res.body.dataSource).toBe('partial');
    expect(res.body.data.dataSource).toBe('partial');
    const passed = (aiService.diagnoseStock as any).mock.calls[0][0];
    expect(passed.price).toBeNull();
    expect(passed.change).toBeNull();
    expect(passed.pe).toBeNull();
    expect(passed.pb).toBeNull();
    expect(passed.marketCap).toBeNull();
    expect(readEvidence).not.toHaveBeenCalled();
  });

  it.each(['2026-12-22', '2026-02-30', '2026-12-20', '2026-10-01', new Date(NaN)])(
    '诊断保留个股身份并隔离不可用的行情日 %s', async (tradeDate) => {
      db.getStockWithLatestQuote.mockResolvedValue({
        ...stockRowWithoutQuote, latestQuote: { ...latestQuote, tradeDate },
      });
      const res = await request(buildApp()).get('/api/ai/diagnose-llm/600519');
      expect(res.body.dataSource).toBe('partial');
      expect(res.body.unavailableReason).toContain('行情');
      expect(vi.mocked(aiService.diagnoseStock).mock.calls[0][0]).toMatchObject({
        symbol: '600519.SH', price: null, change: null, pe: null, pb: null, marketCap: null, roe: null,
      });
      expect(readEvidence).not.toHaveBeenCalled();
    },
  );

  it('策略不能向模型传入未来行情', async () => {
    db.getStockWithLatestQuote.mockResolvedValue({
      ...stockRowWithoutQuote, latestQuote: { ...latestQuote, tradeDate: '2026-12-22' },
    });
    const res = await request(buildApp()).post('/api/ai/strategy').send({ symbol: '600519' });
    expect(res.body.dataSource).toBe('partial');
    expect(res.body.unavailableReason).toContain('行情');
    expect(vi.mocked(aiService.generateStrategy).mock.calls[0][0].price).toBeNull();
    expect(readEvidence).not.toHaveBeenCalled();
  });

  it.each([[0, '0.00'], [null, null]] as const)('上海当日取同日证据，涨跌幅 %s 原样区分零和缺失', async (changePercent, change) => {
    db.getStockWithLatestQuote.mockResolvedValue({ ...stockRowWithoutQuote, latestQuote: {
      ...latestQuote, tradeDate: new Date('2026-12-20T16:00:00Z'), changePercent, peRatio: 0, pbRatio: 0,
    } });
    const res = await request(buildApp()).get('/api/ai/diagnose-llm/600519');
    expect(res.body.dataSource).toBe('real');
    expect(res.body.data.asOf).toBe('2026-12-21');
    expect(readEvidence).toHaveBeenCalledWith(getDb().connection, 1, '2026-12-21');
    expect(vi.mocked(aiService.diagnoseStock).mock.calls[0][0]).toMatchObject({
      price: '1688.50', change, pe: '0.0', pb: '0.0',
    });
  });

  it.each([null, NaN, Infinity, 0, -3])('缺少有效价格 %s 时停用关联指标和证据', async (closePrice) => {
    db.getStockWithLatestQuote.mockResolvedValue({
      ...stockRowWithoutQuote, latestQuote: { ...latestQuote, closePrice },
      technicalIndicators: [{ calcDate: latestQuote.tradeDate, ma5: 1 }],
    });
    const res = await request(buildApp()).post('/api/ai/strategy').send({ symbol: '600519' });
    expect(res.body.dataSource).toBe('partial');
    expect(res.body.data.unavailableReason).toContain('行情');
    expect(vi.mocked(aiService.generateStrategy).mock.calls[0][0]).toMatchObject({
      asOf: null, price: null, technicalIndicators: { ma5: null },
    });
    expect(readEvidence).not.toHaveBeenCalled();
  });

  it.each([
    ['2026-12-20', '999', false], ['2026-10-01', '999', false], ['2026-12-22', '999', false],
    ['2026-12-18', ' ', false], ['2026-12-18', '20.00', true],
  ] as const)('聊天按交易日和价格核对 %s %s', async (trade_date, close_price, usable) => {
    const query = {
      where: () => query, whereRaw: () => query, orderBy: () => query,
      first: async () => ({ trade_date, close_price, change_percent: '0', pe_ratio: '0', market_cap: null }),
    };
    vi.mocked(getDb().connection).mockReturnValueOnce(query as never);
    vi.mocked(aiService.chat).mockResolvedValueOnce({ content: '测试' } as never);
    const res = await request(buildApp()).post('/api/ai/chat').send({ message: '600519.SH 价格', stream: false });
    expect(res.status).toBe(200);
    const context = vi.mocked(aiService.chat).mock.calls[0][0].messages[0].content;
    if (usable) {
      expect(context).toContain('asOf 2026-12-18');
      expect(context).toContain('涨跌幅 0%');
      expect(readEvidence).toHaveBeenCalledWith(getDb().connection, 1, trade_date);
    } else {
      expect(context).toContain('无该股可核对的报价');
      expect(context).not.toContain('999');
      expect(readEvidence).not.toHaveBeenCalled();
    }
  });

  it('股票行不存在 → 不允许生成伪造数据或调用模型', async () => {
    (db.getStockWithLatestQuote as any).mockResolvedValue(null);

    const res = await request(buildApp()).get('/api/ai/diagnose-llm/000001');

    expect(res.status).toBe(200);
    expect(res.body.dataSource).toBe('unavailable');
    expect(aiService.diagnoseStock).not.toHaveBeenCalled();
  });
});
