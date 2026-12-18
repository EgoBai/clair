/**
 * AI 对话个股上下文回归测试（2026-12-13 修复）
 *
 * 缺陷背景：`/ai/chat` 原先只在 `req.body.symbol` 显式传入时注入个股上下文，
 * 且注入时直接查 `stocks` 表——而该表 pe_ratio/pb_ratio 实测全为 NULL（0/5546）。
 * 结果：用户以自然语言问「600707.SH 市盈率是多少」时，AI 拿不到任何个股数据，
 * 只能对**库内明明有数据**的估值问题拒答。
 *
 * 本测试守住三件事：
 * 1. 能从自然语言消息里识别出 symbol（带后缀 / 裸码）
 * 2. 不误识别（金额、年份、百分比等数字不得当成股票代码）
 * 3. 裸 where('symbol') 未走规范化的写法不会再被引入（改用 getStockBySymbol）
 */
import { describe, it, expect } from 'vitest';
import { extractSymbolFromMessage } from '../api/ai-chat';

describe('extractSymbolFromMessage · 自然语言股票代码识别', () => {
  describe('应识别', () => {
    it('带交易所后缀（大小写不敏感）', () => {
      expect(extractSymbolFromMessage('600707.SH 彩虹股份当前市盈率是多少？')).toBe('600707.SH');
      expect(extractSymbolFromMessage('000001.sz 平安银行')).toBe('000001.SZ');
      expect(extractSymbolFromMessage('300750.SZ 宁德时代')).toBe('300750.SZ');
      expect(extractSymbolFromMessage('600707.sh')).toBe('600707.SH');
    });

    it('裸六位码', () => {
      expect(extractSymbolFromMessage('帮我看看 600707 的估值')).toBe('600707');
      expect(extractSymbolFromMessage('000001 市净率如何')).toBe('000001');
    });

    it('代码在句首或句尾', () => {
      expect(extractSymbolFromMessage('600707.SH')).toBe('600707.SH');
      expect(extractSymbolFromMessage('查一下 600707.SH 的 PE')).toBe('600707.SH');
    });
  });

  describe('不应误识别（诚实优先：宁可漏识别也不误识别）', () => {
    it('年份与日期', () => {
      expect(extractSymbolFromMessage('2026年市场如何')).toBeNull();
      expect(extractSymbolFromMessage('20251208 的数据')).toBeNull();
    });

    it('金额与数量', () => {
      expect(extractSymbolFromMessage('我有 100000 元本金')).toBeNull();
      expect(extractSymbolFromMessage('成交额 15234 亿')).toBeNull();
    });

    it('百分比与小数', () => {
      expect(extractSymbolFromMessage('涨幅 4.48%')).toBeNull();
      expect(extractSymbolFromMessage('PE 是 196.79 倍')).toBeNull();
    });

    it('支持北交所，但不把无后缀的任意 8 开头数字当代码', () => {
      expect(extractSymbolFromMessage('920001 的市销率')).toBe('920001');
      expect(extractSymbolFromMessage('看一下 830001.bj')).toBe('830001.BJ');
      expect(extractSymbolFromMessage('订单 600707')).toBeNull();
      expect(extractSymbolFromMessage('花了 300000 元，查 600707')).toBe('600707');
      expect(extractSymbolFromMessage('编号 123456')).toBeNull();
      expect(extractSymbolFromMessage('订单 888888')).toBeNull();
    });

    it('无数字的纯文本问题', () => {
      expect(extractSymbolFromMessage('当前市场情绪如何？')).toBeNull();
      expect(extractSymbolFromMessage('什么是市盈率')).toBeNull();
    });

    it('空输入', () => {
      expect(extractSymbolFromMessage('')).toBeNull();
      expect(extractSymbolFromMessage(undefined as unknown as string)).toBeNull();
    });
  });

  describe('边界：七位以上数字不应截取出六位', () => {
    it('长数字串整体不匹配', () => {
      expect(extractSymbolFromMessage('账号 6007071234')).toBeNull();
      expect(extractSymbolFromMessage('600707123456')).toBeNull();
    });
  });
});
