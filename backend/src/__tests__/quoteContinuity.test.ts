import { describe, expect, it } from 'vitest';
import { analyzeQuoteContinuity, splitQuoteSeriesByTradingGap } from '../utils/quoteContinuity';

describe('analyzeQuoteContinuity', () => {
  const tradingDays = ['2026-10-08', '2026-10-09', '2026-10-12', '2026-10-13'];
  const symbols = ['AAA', 'BBB'];

  it('保留合法 0，并按交易日历切断缺口', () => {
    const result = analyzeQuoteContinuity({ symbols, tradingDays, points: [
      { symbol: 'AAA', date: '2026-10-08', value: 10 },
      { symbol: 'BBB', date: '2026-10-08', value: 0 },
      { symbol: 'AAA', date: '2026-10-09', value: 11 },
      { symbol: 'BBB', date: '2026-10-09', value: 1 },
      { symbol: 'AAA', date: '2026-10-13', value: 12 },
      { symbol: 'BBB', date: '2026-10-13', value: 2 },
    ] });

    expect(result.days).toEqual(['2026-10-08', '2026-10-09', '2026-10-13']);
    expect(result.segments).toEqual([
      { start: '2026-10-08', end: '2026-10-09', dates: ['2026-10-08', '2026-10-09'] },
      { start: '2026-10-13', end: '2026-10-13', dates: ['2026-10-13'] },
    ]);
    expect(result.gaps).toEqual([{ date: '2026-10-12', reason: 'missing-day', affectedSymbols: symbols }]);
  });

  it('按交易日缺口切单标的序列并保留 OHLCV 字段', () => {
    const result = splitQuoteSeriesByTradingGap([
      { tradeDate: '2026-10-08', open: 0, close: 0 },
      { tradeDate: '2026-10-09', open: 1, close: 0 },
      { tradeDate: '2026-10-09', open: 1, close: 0 },
      { tradeDate: '2026-10-13', open: 2, close: 2 },
    ], tradingDays);

    expect(result.segments).toHaveLength(2);
    expect(result.segments[0]).toHaveLength(2);
    expect(result.segments[0][0].close).toBe(0);
    expect(result.gaps).toEqual([
      { date: '2026-10-09', reason: 'duplicate-date' },
      { date: '2026-10-12', reason: 'missing-day' },
    ]);
  });

  it('周末、休市日、空日历不会制造错误缺口', () => {
    const result = splitQuoteSeriesByTradingGap([
      { tradeDate: '2026-10-09', close: 1 },
      { tradeDate: '2026-10-12', close: 2 },
    ], ['2026-10-09', '2026-10-12']);
    expect(result.gaps).toEqual([]);
    expect(splitQuoteSeriesByTradingGap([{ tradeDate: '2026-10-09', close: 1 }], [])).toEqual({ segments: [], gaps: [] });
  });

  it('部分缺价和停牌会给出原因且不进入连续段', () => {
    const result = analyzeQuoteContinuity({ symbols, tradingDays, points: [
      { symbol: 'AAA', date: '2026-10-08', value: 10 },
      { symbol: 'BBB', date: '2026-10-08', value: 1 },
      { symbol: 'AAA', date: '2026-10-09', value: 11 },
      { symbol: 'BBB', date: '2026-10-09', value: null },
      { symbol: 'AAA', date: '2026-10-12', value: 12, status: 'suspended' },
      { symbol: 'BBB', date: '2026-10-12', value: 2 },
      { symbol: 'AAA', date: '2026-10-13', value: 13 },
      { symbol: 'BBB', date: '2026-10-13', value: 3 },
    ] });

    expect(result.days).toEqual(['2026-10-08', '2026-10-13']);
    expect(result.gaps).toEqual([
      { date: '2026-10-09', reason: 'partial-quote', affectedSymbols: ['BBB'] },
      { date: '2026-10-12', reason: 'suspended', affectedSymbols: ['AAA'] },
    ]);
  });
});
