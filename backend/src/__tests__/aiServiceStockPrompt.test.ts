import { afterEach, describe, expect, it, vi } from 'vitest';
import { gatewayFetch } from '../services/llmGateway';

vi.mock('../services/llmGateway', () => ({
  gatewayFetch: vi.fn(), reportGatewayUsage: vi.fn(),
}));

afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

describe('真实诊断和策略提示（隔离模型网关）', () => {
  it.each(['diagnoseStock', 'generateStrategy'] as const)('%s 标明行情日期，保留零值并说明缺项', async (method) => {
    vi.stubEnv('AI_PROVIDER', 'deepseek');
    const service = await import('../services/aiService');
    const gateway = vi.mocked(gatewayFetch);
    gateway.mockResolvedValueOnce(new Response(JSON.stringify({ choices: [{ message: { content: '测试' } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })));
    await service[method]({
      name: '样本', symbol: '000088.SZ', industry: '样本行业', asOf: '2025-12-18', price: '20.00',
      change: null, pe: '0.0', pb: null, marketCap: null, ma5: '0.00', technicalIndicators: { ma5: '0.00', rsi: null },
    });
    const { messages } = JSON.parse(String(gateway.mock.calls[0][2]?.body));
    const text = messages.at(-1).content;
    expect(text).toContain('2025-12-18');
    expect(text).toContain('20.00');
    expect(text).toMatch(/ma5\D+0\.00/i);
    expect(text).toContain('不可用');
    expect(text).not.toMatch(/null|undefined|当前价|买入时机和价格区间/);
  });
});
