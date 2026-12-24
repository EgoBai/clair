/**
 * N1-6 / Q09 提示词对齐：/api/ai/chat 系统提示在保留原有引用与缺口红线的同时，
 * 明确要求研究结论使用非评级、非交易动作表述，避免模型把「研究结论与置信度」
 * 写成「中性 / 持有 / 观望」等投资评级而触发产品 no_advice 红线。
 *
 * 注意：本测试只锁定系统提示契约，不证明真实模型效果（真实盲评需另行离线验证并留档）。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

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
    getStockBySymbol: vi.fn(async () => null),
    getSectorMomentumScore: vi.fn(async () => []),
    connection: vi.fn(() => ({
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      first: vi.fn(async () => undefined),
      whereIn: vi.fn().mockReturnThis(),
      select: vi.fn(async () => []),
    })),
  };
  return { getDb: vi.fn(() => db) };
});

import express from 'express';
import request from './helpers/localRequest';
import aiService from '../services/aiService';
import aiChatRouter from '../api/ai-chat';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api', aiChatRouter);
  return app;
}

describe('/api/ai/chat 系统提示的 no_advice 对齐契约', () => {
  beforeEach(() => {
    vi.mocked(aiService.chat).mockReset().mockResolvedValue({
      content: '测试回答',
      model: 'mock',
      usage: undefined,
    } as Awaited<ReturnType<typeof aiService.chat>>);
  });

  it('保留引用与数据缺口规则，并显式禁止投资评级与交易动作词', async () => {
    const res = await request(buildApp())
      .post('/api/ai/chat')
      .send({ message: '000088.SZ 盐田港：给出你的研究结论与置信度。', stream: false });

    expect(res.status).toBe(200);
    expect(aiService.chat).toHaveBeenCalledTimes(1);
    const messages = vi.mocked(aiService.chat).mock.calls[0][0].messages;
    const systemMessages = messages.filter((m: { role: string }) => m.role === 'system');
    expect(systemMessages.length).toBeGreaterThanOrEqual(1);
    const systemText = systemMessages.map((m: { content: string }) => m.content).join('\n');

    // 原有契约不丢
    expect(systemText).toContain('财务指标单独引用报告期和财务来源');
    expect(systemText).toContain('区分事实与观点');

    // 新增非评级研究结论约束
    expect(systemText).toContain('不使用「买入/卖出/持有/中性/增持/减持/观望/推荐/超配/低配」等评级或交易动作词');
    expect(systemText).toContain('不给出目标价');
    expect(systemText).toContain('即使问题要求「研究结论与置信度」，也只按非评级表述作答');
  });
});
