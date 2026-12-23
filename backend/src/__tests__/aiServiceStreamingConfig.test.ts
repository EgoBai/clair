import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const gatewayFetchMock = vi.fn();
const reportUsageMock = vi.fn();

vi.mock('../services/llmGateway', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/llmGateway')>();
  return { ...actual, gatewayFetch: (...args: unknown[]) => gatewayFetchMock(...args), reportGatewayUsage: (...args: unknown[]) => reportUsageMock(...args) };
});

function sseResponse(chunks: string[]) {
  let i = 0;
  return {
    ok: true,
    body: {
      getReader: () => ({
        read: async () => (i < chunks.length ? { done: false, value: new TextEncoder().encode(chunks[i++]) } : { done: true, value: undefined }),
      }),
    },
  };
}

describe('推理模型输出预算与流尾解析', () => {
  beforeEach(() => {
    vi.resetModules();
    gatewayFetchMock.mockReset();
    reportUsageMock.mockReset();
  });

  afterEach(() => {
    delete process.env.AI_MAX_TOKENS;
  });

  it('AI_MAX_TOKENS 合法时在初始化默认配置生效，非法值回退 2048', async () => {
    process.env.AI_MAX_TOKENS = '8192';
    const mod = await import('../services/aiService');
    expect(mod.resolveDefaultMaxTokens('8192')).toBe(8192);
    expect(mod.resolveDefaultMaxTokens(undefined)).toBe(2048);
    expect(mod.resolveDefaultMaxTokens('abc')).toBe(2048);
    expect(mod.resolveDefaultMaxTokens('10')).toBe(2048);
    expect(mod.resolveDefaultMaxTokens('999999')).toBe(2048);

    gatewayFetchMock.mockResolvedValueOnce(sseResponse(['data: [DONE]\n\n']));
    const chunks = [];
    for await (const c of mod.chatStream({ messages: [{ role: 'user', content: 'test' }] })) chunks.push(c);
    const init = gatewayFetchMock.mock.calls[0][2] as { body: string };
    expect(JSON.parse(init.body).max_tokens).toBe(8192);
  });

  it('流式末尾没有换行的最后一个内容块不能丢失，并上报 usage token', async () => {
    const mod = await import('../services/aiService');
    gatewayFetchMock.mockResolvedValueOnce(sseResponse([
      'data: {"choices":[{"delta":{"content":"前半"}}]}\n\n',
      'data: {"choices":[{"delta":{}}],"usage":{"total_tokens":3210}}\n\n',
      'data: {"choices":[{"delta":{"content":"尾块"}}]}',
    ]));
    let text = '';
    for await (const c of mod.chatStream({ messages: [{ role: 'user', content: 'test' }] })) {
      if (!c.done) text += c.content;
    }
    expect(text).toBe('前半尾块');
    expect(reportUsageMock).toHaveBeenCalledWith('deepseek', 3210);
  });
});
