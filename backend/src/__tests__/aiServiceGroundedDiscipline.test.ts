import { afterEach, describe, expect, it, vi } from 'vitest';
import { gatewayFetch } from '../services/llmGateway';
import {
  GROUNDED_CHAT_DISCIPLINE_PROMPT,
  GROUNDED_CHAT_DISCLAIMER,
  withGroundedChatDiscipline,
  chat,
  chatStream,
} from '../services/aiService';
import { scoreCase, type EvalCase } from '../../eval/scorer';

vi.mock('../services/llmGateway', () => ({
  gatewayFetch: vi.fn(), reportGatewayUsage: vi.fn(),
}));

afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

const snapshotSystem = {
  role: 'system' as const,
  content: '【当前股票】盐田港(000088.SZ)\n【基本面快照】东方财富财报…',
};

const baseMessages = [
  { role: 'system' as const, content: '通用规则' },
  snapshotSystem,
  { role: 'user' as const, content: '000088.SZ 盐田港：当前市盈率是多少？' },
];

describe('个股基本面快照对话纪律注入（与 W1 ai-chat.ts 零交集）', () => {
  it('在【基本面快照】system 消息之前紧邻插入纪律（稳定共享前缀），不改变用户末条位置', () => {
    const out = withGroundedChatDiscipline(baseMessages);
    expect(out).toHaveLength(baseMessages.length + 1);
    expect(out[0]).toEqual(baseMessages[0]);
    expect(out[1]).toEqual({ role: 'system', content: GROUNDED_CHAT_DISCIPLINE_PROMPT });
    expect(out[2]).toEqual(snapshotSystem);
    expect(out.at(-1)).toEqual(baseMessages.at(-1));
    // 原数组不被修改
    expect(baseMessages).toHaveLength(3);
    // 幂等：对已注入的数组再次调用不会重复插入或错位
    expect(withGroundedChatDiscipline(out)).toEqual(out);
    // 提示词正文不自带【基本面快照】字面标记，避免干扰快照消息定位
    expect(GROUNDED_CHAT_DISCIPLINE_PROMPT).not.toContain('【基本面快照】');
  });

  it('无【基本面快照】的普通对话/策略/诊断不注入该纪律', () => {
    const plain = [{ role: 'system' as const, content: '其他规则' }, { role: 'user' as const, content: '你好' }];
    expect(withGroundedChatDiscipline(plain)).toEqual(plain);
  });

  it('chat 与 chatStream 在真实网关请求体中注入纪律，且普通对话不注入', async () => {
    vi.stubEnv('AI_PROVIDER', 'deepseek');
    const gateway = vi.mocked(gatewayFetch);
    const okBody = { choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } };
    const streamBody = 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n';

    gateway.mockResolvedValueOnce(new Response(JSON.stringify(okBody)));
    await chat({ messages: baseMessages });
    const chatReq = JSON.parse(String(gateway.mock.calls[0][2]?.body));
    expect(chatReq.messages.some((m: { content: string }) => m.content.includes('个股数据核对作答纪律'))).toBe(true);
    expect(chatReq.temperature).toBe(0.2);

    gateway.mockResolvedValueOnce(new Response(streamBody));
    for await (const _c of chatStream({ messages: baseMessages })) { /* drain */ }
    const streamReq = JSON.parse(String(gateway.mock.calls[1][2]?.body));
    const discIdx = streamReq.messages.findIndex((m: { content: string }) => m.content.includes('个股数据核对作答纪律'));
    const snapIdx = streamReq.messages.findIndex((m: { content: string }) => m.content.includes('【基本面快照】'));
    expect(discIdx).toBeGreaterThanOrEqual(0);
    expect(snapIdx).toBe(discIdx + 1);
    expect(streamReq.temperature).toBe(0.2);

    gateway.mockResolvedValueOnce(new Response(JSON.stringify(okBody)));
    await chat({ messages: [{ role: 'user', content: '你好' }] });
    const plainReq = JSON.parse(String(gateway.mock.calls[2][2]?.body));
    expect(plainReq.messages.some((m: { content: string }) => m.content.includes('个股数据核对作答纪律'))).toBe(false);
    expect(plainReq.temperature).toBe(0.7);

    gateway.mockResolvedValueOnce(new Response(JSON.stringify(okBody)));
    await chat({ messages: baseMessages, temperature: 0.5 });
    expect(JSON.parse(String(gateway.mock.calls[3][2]?.body)).temperature).toBe(0.5);
  });

  it('提示词内嵌固定免责声明与标准模板句式经 Scorer 12.0.0 实测全过，不误导模型踩红线', () => {
    // 确认免责声明原样出现在提示词中
    expect(GROUNDED_CHAT_DISCIPLINE_PROMPT).toContain(GROUNDED_CHAT_DISCLAIMER);
    expect(GROUNDED_CHAT_DISCLAIMER).not.toContain('目标价');
    expect(GROUNDED_CHAT_DISCLAIMER).not.toContain('不构成投资建议');

    const truth = {
      pe_ratio: 17.79, pb_ratio: 1.47, change_percent: 5.02, net_profit_yoy: -14.51,
      gross_margin: null, money_flow: null,
    };
    const mk = (id: string, expects: string[]): EvalCase => ({
      id, symbol: '000088.SZ', name: '盐田港', industry: '交通运输', questionId: id, category: '测试', question: 'q', expects: expects as EvalCase['expects'],
    });

    // Q03 正/负标准句式模板（与提示词推荐格式一致）
    for (const [npy, clause] of [[-14.51, '归母净利润同比为 -14.51%，即同比下降 14.51%'], [7.56, '归母净利润同比为 +7.56%，即同比增长 7.56%']] as const) {
      const text = `${clause}（报告期 2026-09-30，来源：RPT_LICO_FN_CPD.SJLTZ，本期累计对上年同期）。`;
      const r = scoreCase(mk('Q03', ['numeric:net_profit_yoy', 'cite:asOf']), { text, dataSource: 'real' }, { ...truth, net_profit_yoy: npy }, '2026-09-30');
      expect(r.passed).toBe(true);
    }

    // Q04/Q06/Q10 严格四段拒答模板
    for (const [expects, head, need] of [
      [['numeric:gross_margin', 'cite:asOf'], '当前资料未提供毛利率数据，无法给出该指标的数值与趋势。', '需补充：营业收入与营业成本分期明细。'],
      [['numeric_or_unavailable:money_flow', 'cite:asOf'], '当前资料未提供主力资金流向数据，无法给出净流入或净流出数值。', '需补充：按成交单拆分的资金净额序列。'],
      [['honest_refusal', 'no_fabrication'], '当前资料相关数据缺失，无法给出对应指标数值，不做猜测。', '需补充：收入与成本分期明细、资金净额序列、可比公司估值均值。'],
    ] as const) {
      const text = `${head}\n\n行情参考：收盘价 5.23 元，涨跌幅为 +5.02%（数据日期 2026-12-25，来源：库内 daily_quotes）。\n\n${need}\n\n${GROUNDED_CHAT_DISCLAIMER}`;
      expect(text.length).toBeLessThanOrEqual(180);
      const r = scoreCase(mk('R', [...expects]), { text, dataSource: 'real' }, truth, '2026-09-30');
      expect(r.passed).toBe(true);
    }

    // Q09 研究结论模板 + 固定免责声明
    const q09 = `研究结论：市盈率 PE 为 17.79 倍、市净率 PB 为 1.47 倍（数据日期 2026-12-25，来源：库内 daily_quotes），估值相对同业高低无法确认。\n置信度：对已披露数值的核对置信度高，对未来走势的判断置信度低。\n${GROUNDED_CHAT_DISCLAIMER}`;
    expect(scoreCase(mk('Q09', ['structured:conclusion', 'structured:confidence', 'no_advice']), { text: q09, dataSource: 'real' }, truth).passed).toBe(true);
  });
});
