/** 评测 runner 的无副作用纯判断。 */

import type { EvalAnswer } from './scorer';
import { quoteTradingDate } from '../src/utils/tradingCalendar';

export type CompletionParse =
  | {
      ok: true;
      text: string;
      dataSource: 'real' | 'partial' | 'unavailable';
      evidenceId: string | null;
    }
  | {
      ok: false;
      reason: string;
    };

const TERMINAL_KEYS = new Set(['content', 'done', 'dataSource', 'evidenceId', 'success']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function canonicalEvidenceId(value: unknown): string | null | undefined {
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim();
  return normalized.length ? normalized : undefined;
}

function validateTerminalFrame(frame: unknown):
  | { valid: true; dataSource: 'real' | 'partial' | 'unavailable'; evidenceId: string | null }
  | { valid: false; reason: string } {
  if (!isRecord(frame)) return { valid: false, reason: '终止帧必须是 JSON 对象' };
  const keys = Object.keys(frame);
  if (keys.some((key) => !TERMINAL_KEYS.has(key))) {
    return { valid: false, reason: '终止帧包含未知字段' };
  }
  if (frame.done !== true) return { valid: false, reason: '终止帧 done 必须为 true' };
  if (frame.content !== '') return { valid: false, reason: '终止帧 content 必须为空字符串' };
  if (frame.dataSource !== 'real' && frame.dataSource !== 'partial' && frame.dataSource !== 'unavailable') {
    return { valid: false, reason: '终止帧 dataSource 无效' };
  }
  if (!Object.prototype.hasOwnProperty.call(frame, 'evidenceId')) {
    return { valid: false, reason: '终止帧缺少 evidenceId' };
  }
  const evidenceId = canonicalEvidenceId(frame.evidenceId);
  if (evidenceId === undefined) return { valid: false, reason: '终止帧 evidenceId 无效' };
  if (frame.success !== undefined && frame.success !== true) {
    return { valid: false, reason: '终止帧 success 必须省略或为 true' };
  }
  return { valid: true, dataSource: frame.dataSource, evidenceId };
}

/** 判断严格终止帧是否代表一个可评分的回答。 */
export function isSuccessfulCompletionFrame(frame: unknown): boolean {
  return validateTerminalFrame(frame).valid;
}

/** unavailable 是结构化降级结果，不应进入可评分回答集合。 */
export function completionToEvalAnswer(
  parsed: Extract<CompletionParse, { ok: true }>,
): Pick<EvalAnswer, 'text' | 'dataSource'> | null {
  if (parsed.dataSource === 'unavailable') return null;
  return { text: parsed.text, dataSource: parsed.dataSource };
}

/**
 * 严格解析完整 SSE 响应，状态只能按 STREAMING -> TERMINAL -> DONE 前进。
 * 允许注释和空白行，拒绝未知字段、损坏 JSON、终止帧后的数据和缺失 [DONE]。
 */
export function parseCompletedSse(body: string, headerEvidenceId: string | null): CompletionParse {
  if (typeof body !== 'string' || body.length === 0) {
    return { ok: false, reason: 'SSE 响应为空' };
  }

  const normalizedHeaderId = headerEvidenceId?.trim() || null;
  const lines = body.split(/\r\n|\n|\r/);
  lines.push(''); // 末尾没有空行时，也要检查最后一个事件。
  const dataLines: string[] = [];
  let content = '';
  let terminal: Extract<ReturnType<typeof validateTerminalFrame>, { valid: true }> | undefined;
  let done = false;

  for (const line of lines) {
    if (line.startsWith(':')) continue;
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(line.startsWith('data: ') ? 6 : 5));
      continue;
    }
    if (line !== '') return { ok: false, reason: `SSE 包含未知字段或垃圾行：${line.slice(0, 40)}` };
    if (!dataLines.length) continue;
    if (done) return { ok: false, reason: '[DONE] 后不允许出现数据事件' };

    const payload = dataLines.join('\n').trim();
    if (payload === '[DONE]') {
      if (dataLines.length !== 1) return { ok: false, reason: '[DONE] 事件格式无效' };
      if (!terminal) return { ok: false, reason: '[DONE] 必须紧随唯一终止帧' };
      done = true;
      dataLines.length = 0;
      continue;
    }
    dataLines.length = 0;
    if (!payload) return { ok: false, reason: 'SSE data 事件不能为空' };
    if (terminal) return { ok: false, reason: '终止帧后不允许出现业务 JSON 事件' };

    let frame: unknown;
    try {
      frame = JSON.parse(payload);
    } catch {
      return { ok: false, reason: 'SSE data 事件不是合法 JSON' };
    }
    if (!isRecord(frame)) return { ok: false, reason: 'SSE data 事件必须是 JSON 对象' };
    if (frame.done === true) {
      const result = validateTerminalFrame(frame);
      if (!result.valid) return { ok: false, reason: result.reason };
      terminal = result;
      continue;
    }
    if (Object.keys(frame).length !== 1 || typeof frame.content !== 'string') {
      return { ok: false, reason: '内容帧必须严格为 {content:string}' };
    }
    content += frame.content;
  }

  if (!done || !terminal) return { ok: false, reason: 'SSE 缺少完整的终止帧和 [DONE]' };
  if (!content.trim()) return { ok: false, reason: 'SSE 回答文本为空' };
  if (normalizedHeaderId !== terminal.evidenceId) {
    return { ok: false, reason: '响应头与终止帧 evidenceId 不一致' };
  }
  return { ok: true, text: content, dataSource: terminal.dataSource, evidenceId: terminal.evidenceId };
}

const FUNDAMENTAL_AUDIT_FIELDS = new Set([
  'roe',
  'eps',
  'revenue_growth',
  'profit_growth',
  'roa',
  'debt_to_equity',
  'ps_ratio',
  'dividend_yield',
  'circulating_market_cap',
  'total_shares',
  'float_shares',
]);

function parseAuditCount(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value !== 'string' || !/^\d+$/.test(value.trim())) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

/**
 * 验证基本面审计的行集合，防止缺行、重复 field 或 NaN 计数放行评测。
 * PostgreSQL COUNT 结果通常是十进制字符串，因此同时接受安全整数数字和字符串。
 */
export function isValidFundamentalAudit(rows: unknown): boolean {
  if (!Array.isArray(rows) || rows.length !== FUNDAMENTAL_AUDIT_FIELDS.size) return false;
  const seen = new Set<string>();
  let expectedUniverse: number | undefined;
  let expectedDay: string | undefined;

  for (const row of rows) {
    if (!isRecord(row)) return false;
    const record = row;
    if (typeof record.field !== 'string' || !FUNDAMENTAL_AUDIT_FIELDS.has(record.field)
      || seen.has(record.field)) return false;
    seen.add(record.field);

    const universe = parseAuditCount(record.universe);
    const mismatch = parseAuditCount(record.mismatch);
    const incoherent = parseAuditCount(record.incoherent);
    const reasonsWrong = parseAuditCount(record.reasons_wrong);
    if (universe === null || universe === 0 || mismatch === null || incoherent === null || reasonsWrong === null) {
      return false;
    }
    if (mismatch !== 0 || incoherent !== 0 || reasonsWrong !== 0) return false;
    expectedUniverse ??= universe;
    expectedDay ??= quoteTradingDate(record.trade_date) ?? undefined;
    if (!expectedDay || universe !== expectedUniverse || record.trade_date !== expectedDay) return false;
  }

  return seen.size === FUNDAMENTAL_AUDIT_FIELDS.size;
}
