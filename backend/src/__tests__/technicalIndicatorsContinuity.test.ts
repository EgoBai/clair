import { describe, expect, it } from 'vitest';
import { calculateMA } from '../indicators/technical';
import { splitQuoteSeriesByTradingGap } from '../utils/quoteContinuity';

describe('技术指标多日行情连续性', () => {
  it('缺中间交易日时不跨段生成均线', () => {
    const points = [{ tradeDate: '2026-10-28', close: 10 }, { tradeDate: '2026-10-30', close: 12 }];
    const split = splitQuoteSeriesByTradingGap(points, ['2026-10-28', '2026-10-29', '2026-10-30']);
    expect(split.gaps).toEqual([{ date: '2026-10-29', reason: 'missing-day' }]);
    expect(split.segments.map(segment => segment.map(point => point.tradeDate))).toEqual([['2026-10-28'], ['2026-10-30']]);
    expect(split.segments.map(segment => calculateMA(segment.map(point => point.close), 2))).toEqual([[null], [null]]);
  });

  it('重复日期只保留首条并报告 duplicate-date，不重复输入指标', () => {
    const split = splitQuoteSeriesByTradingGap(
      [{ tradeDate: '2026-10-28', close: 10 }, { tradeDate: '2026-10-28', close: 99 }, { tradeDate: '2026-10-29', close: 12 }],
      ['2026-10-28', '2026-10-29'],
    );
    expect(split.segments[0]).toHaveLength(2);
    expect(split.segments[0][0].close).toBe(10);
    expect(split.gaps).toContainEqual({ date: '2026-10-28', reason: 'duplicate-date' });
  });

  it('休市日不制造缺口，合法零值保留并参与完整窗口', () => {
    const points = [
      { tradeDate: '2026-10-07', close: 10 },
      { tradeDate: '2026-10-08', close: 0 },
      { tradeDate: '2026-10-09', close: 12 },
    ];
    const split = splitQuoteSeriesByTradingGap(points, ['2026-10-07', '2026-10-08', '2026-10-09']);
    expect(split.gaps).toEqual([]);
    expect(split.segments[0][1].close).toBe(0);
    expect(calculateMA(split.segments[0].map(point => point.close), 2)[2]).toBe(6);
  });
});
