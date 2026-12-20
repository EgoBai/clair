import { describe, expect, it } from 'vitest';
import { computeIndicatorSeries } from '../indicatorCalc';

const bar = (date: string, close: number) => ({ date, open: close, high: close + 1, low: close - 1, close, volume: 100 });

function series(start: string, count: number, close = 10) {
  const result = [];
  const cursor = new Date(`${start}T00:00:00Z`);
  while (result.length < count) {
    const day = cursor.getUTCDay();
    if (day !== 0 && day !== 6) result.push(bar(cursor.toISOString().slice(0, 10), close + result.length));
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return result;
}

describe('computeIndicatorSeries continuity', () => {
  it('resets rolling windows after a missing trading day instead of carrying values across it', () => {
    const input = [
      ...series('2025-03-03', 25),
      ...series('2025-04-10', 25, 100),
    ];

    const result = computeIndicatorSeries(input);

    expect(result[24].bollMiddle).toBeDefined();
    expect(result[25].bollMiddle).toBeUndefined();
    expect(result[25].rsi6).toBeUndefined();
    expect(result[25].continuity?.reason).toBe('missing-day');
    expect(result[49].bollMiddle).toBeDefined();
  });

  it('does not report weekend or a known legal holiday as a gap', () => {
    const result = computeIndicatorSeries([
      ...series('2025-03-03', 25),
      ...series('2025-04-07', 25, 100),
    ]);

    expect(result.some((point) => point.continuity?.reason === 'missing-day')).toBe(false);
    expect(result[25].bollMiddle).toBeDefined();
  });

  it('preserves legitimate zero indicator values', () => {
    const result = computeIndicatorSeries(Array.from({ length: 30 }, (_, i) => bar(`2025-03-${String(i + 1).padStart(2, '0')}`, 10)));
    expect(result[19].bollMiddle).toBe(10);
    expect(result[19].cci).toBe(0);
  });
});
