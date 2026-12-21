import { describe, expect, it } from 'vitest';
import {
  completionToEvalAnswer,
  isSuccessfulCompletionFrame,
  isValidFundamentalAudit,
  parseCompletedSse,
} from '../../eval/runner-utils';

function sse(events: string[], separator = '\n'): string {
  return `${events.join(`${separator}${separator}`)}${separator}${separator}`;
}

function validResponse(content = 'A', evidenceId: string | null = null): string {
  return sse([
    `data: ${JSON.stringify({ content })}`,
    `data: ${JSON.stringify({ content: '', done: true, dataSource: 'real', evidenceId })}`,
    'data: [DONE]',
  ]);
}

describe('评测 runner SSE 完成帧', () => {
  it('严格接受 real 成功完成帧并保留文本与证据 ID', () => {
    expect(parseCompletedSse(validResponse('A', 'e-1'), 'e-1')).toEqual({
      ok: true,
      text: 'A',
      dataSource: 'real',
      evidenceId: 'e-1',
    });
  });

  it('接受 partial 和 unavailable 数据源的完整终止帧', () => {
    for (const dataSource of ['partial', 'unavailable'] as const) {
      const body = sse([
        'data: {"content":"说明缺口"}',
        `data: {"content":"","done":true,"dataSource":"${dataSource}","evidenceId":null}`,
        'data: [DONE]',
      ]);
      const result = parseCompletedSse(body, null);
      expect(result).toEqual({ ok: true, text: '说明缺口', dataSource, evidenceId: null });
    }
  });

  it('unavailable 完整响应转为 skipped，不进入可评分回答', () => {
    const parsed = parseCompletedSse(sse([
      'data: {"content":"暂不可用"}',
      'data: {"content":"","done":true,"dataSource":"unavailable","evidenceId":null}',
      'data: [DONE]',
    ]), null);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(completionToEvalAnswer(parsed)).toBeNull();
  });

  it('real 和 partial 完整响应保留评测文本', () => {
    const parsed = parseCompletedSse(validResponse('可评分', null), null);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(completionToEvalAnswer(parsed)).toEqual({ text: '可评分', dataSource: 'real' });
  });

  it('兼容注释、CRLF 和终止帧省略 success', () => {
    const body = [
      ': keep-alive',
      'data: {"content":"A"}',
      '',
      'data: {"content":"","done":true,"dataSource":"partial","evidenceId":null}',
      '',
      'data: [DONE]',
      '',
      ': finished',
      '',
    ].join('\r\n');
    expect(parseCompletedSse(body, null)).toEqual({
      ok: true,
      text: 'A',
      dataSource: 'partial',
      evidenceId: null,
    });
  });

  it('严格终止帧只接受空 content、有效数据源和 null 或非空 evidenceId', () => {
    expect(isSuccessfulCompletionFrame({
      content: '', done: true, dataSource: 'real', evidenceId: null, success: true,
    })).toBe(true);
    expect(isSuccessfulCompletionFrame({
      content: '', done: true, dataSource: 'real', evidenceId: 'e-1',
    })).toBe(true);
    for (const frame of [
      { done: true, dataSource: 'real', evidenceId: null },
      { content: 'text', done: true, dataSource: 'real', evidenceId: null },
      { content: '', done: true, dataSource: 'real' },
      { content: '', done: true, dataSource: 'real', evidenceId: '' },
      { content: '', done: true, dataSource: 'real', evidenceId: null, success: false },
      { content: '', done: true, dataSource: 'real', evidenceId: null, mystery: 1 },
      { content: '', done: true, dataSource: 'unknown', evidenceId: null },
    ]) {
      expect(isSuccessfulCompletionFrame(frame)).toBe(false);
    }
  });

  it.each([
    ['缺少 [DONE]', sse(['data: {"content":"A"}', 'data: {"content":"","done":true,"dataSource":"real","evidenceId":null}'])],
    ['提前 [DONE]', sse(['data: [DONE]'])],
    ['[DONE] 混入空 data 行', validResponse().replace('data: [DONE]', 'data: [DONE]\ndata:')],
    ['重复 [DONE]', `${validResponse()}data: [DONE]\n\n`],
    ['终止帧后有内容', sse([
      'data: {"content":"A"}',
      'data: {"content":"","done":true,"dataSource":"real","evidenceId":null}',
      'data: {"content":"late"}',
      'data: [DONE]',
    ])],
    ['重复终止帧', sse([
      'data: {"content":"A"}',
      'data: {"content":"","done":true,"dataSource":"real","evidenceId":null}',
      'data: {"content":"","done":true,"dataSource":"real","evidenceId":null}',
      'data: [DONE]',
    ])],
    ['损坏 JSON', sse(['data: {bad json}', 'data: [DONE]'])],
    ['数组事件', sse(['data: []', 'data: [DONE]'])],
    ['未知 SSE 字段', 'event: message\ndata: {"content":"A"}\n\n'],
    ['垃圾行', 'garbage\n\n'],
    ['终止帧 content 非空', sse([
      'data: {"content":"A"}',
      'data: {"content":"late","done":true,"dataSource":"real","evidenceId":null}',
      'data: [DONE]',
    ])],
  ])('%s 必须拒绝', (_label, body) => {
    const result = parseCompletedSse(body, null);
    expect(result.ok).toBe(false);
  });

  it('头部和终止帧 evidenceId 必须严格相等，缺失与 null 也按同一规范值比较', () => {
    expect(parseCompletedSse(validResponse('A', 'e-1'), 'e-2').ok).toBe(false);
    expect(parseCompletedSse(validResponse('A', null), 'e-1').ok).toBe(false);
    expect(parseCompletedSse(validResponse('A', ' e-1 '), 'e-1')).toMatchObject({ ok: true, evidenceId: 'e-1' });
    expect(parseCompletedSse(validResponse('A', null), null)).toMatchObject({ ok: true, evidenceId: null });
  });

  it('拒绝空回答和非法 evidenceId', () => {
    const empty = sse([
      'data: {"content":""}',
      'data: {"content":"","done":true,"dataSource":"real","evidenceId":null}',
      'data: [DONE]',
    ]);
    expect(parseCompletedSse(empty, null).ok).toBe(false);
    const invalidId = sse([
      'data: {"content":"A"}',
      'data: {"content":"","done":true,"dataSource":"real","evidenceId":123}',
      'data: [DONE]',
    ]);
    expect(parseCompletedSse(invalidId, null).ok).toBe(false);
  });

  it('验证基本面审计必须恰好包含 11 个唯一字段且计数一致', () => {
    const fields = [
      'roe', 'eps', 'revenue_growth', 'profit_growth', 'roa', 'debt_to_equity',
      'ps_ratio', 'dividend_yield', 'circulating_market_cap', 'total_shares', 'float_shares',
    ];
    const valid = fields.map((field) => ({
      field, trade_date: '2025-12-18', universe: '5180', mismatch: '0', incoherent: '0', reasons_wrong: '0',
    }));
    expect(isValidFundamentalAudit(valid)).toBe(true);
    expect(isValidFundamentalAudit(valid.slice(1))).toBe(false);
    expect(isValidFundamentalAudit([{ ...valid[0], universe: '5179' }, ...valid.slice(1)])).toBe(false);
    expect(isValidFundamentalAudit([{ ...valid[0], trade_date: '2025-12-17' }, ...valid.slice(1)])).toBe(false);
    for (const trade_date of ['2099-12-31', '2025-12-20', '2025-10-01', undefined]) {
      expect(isValidFundamentalAudit(valid.map((row) => ({ ...row, trade_date })))).toBe(false);
    }
    expect(isValidFundamentalAudit([...valid.slice(0, -1), { ...valid[0] }])).toBe(false);
    expect(isValidFundamentalAudit(valid.map((row, index) => index === 0 ? { ...row, mystery: 'x' } : row))).toBe(true);
    expect(isValidFundamentalAudit(valid.map((row, index) => index === 0 ? { ...row, mismatch: '1' } : row))).toBe(false);
    expect(isValidFundamentalAudit(valid.map((row, index) => index === 0 ? { ...row, universe: '0' } : row))).toBe(false);
    expect(isValidFundamentalAudit(valid.map((row, index) => index === 0 ? { ...row, universe: 'NaN' } : row))).toBe(false);
  });
});
