import { describe, expect, it } from 'vitest';
import {
  evaluateThesis,
  getThesisReviewStatus,
  shanghaiDateKey,
  THESIS_STALE_DAYS,
} from '../utils/thesisCheck';

const now = new Date('2026-11-07T00:00:00.000Z');
const base = {
  stance: 'bullish' as const,
  valuation: { buy: 1200, fair: 1500, sell: 1800 },
  updatedAt: '2026-11-06T00:00:00.000Z',
};

describe('观点检查', () => {
  it('缺行情时必须是待验证，不得默认有效', () => {
    const result = evaluateThesis(base, null, now);
    expect(result.verdict).toBe('unknown');
    expect(result.label).toBe('待验证');
    expect(result.reasons[0]).toContain('缺少最新行情');
  });

  it('非法价格按缺行情处理', () => {
    expect(evaluateThesis(base, Number.NaN, now).verdict).toBe('unknown');
    expect(evaluateThesis(base, 0, now).verdict).toBe('unknown');
  });

  it('看多：买入区间内有效，高于合理价存疑，触及卖出价证伪', () => {
    expect(evaluateThesis(base, 1100, now).verdict).toBe('valid');
    expect(evaluateThesis(base, 1600, now).verdict).toBe('warning');
    expect(evaluateThesis(base, 1800, now).verdict).toBe('invalid');
    expect(evaluateThesis(base, 1800, now).reasons[0]).toContain('卖出价');
  });

  it('看空：跌到买入价说明赔率消失', () => {
    const result = evaluateThesis({ ...base, stance: 'bearish' }, 1100, now);
    expect(result.verdict).toBe('invalid');
  });

  it('未填估值区间时不给结论', () => {
    const result = evaluateThesis(
      { ...base, valuation: { buy: null, fair: null, sell: null } },
      1500,
      now,
    );
    expect(result.verdict).toBe('unknown');
    expect(result.reasons[0]).toContain('未填写估值区间');
  });

  it('超过 ' + THESIS_STALE_DAYS + ' 天未复核：有效降为存疑', () => {
    const stale = { ...base, updatedAt: '2026-06-01T00:00:00.000Z' };
    const result = evaluateThesis(stale, 1100, now);
    expect(result.staleDays).toBeGreaterThanOrEqual(THESIS_STALE_DAYS);
    expect(result.verdict).toBe('warning');
    expect(result.reasons.join('；')).toContain('未复核');
  });
});

describe('待复查状态判定（N2-2）', () => {
  it('按上海时区计算当日，跨 UTC 午夜不滞后一天', () => {
    // 2026-12-25T16:30:00Z = 上海 2026-12-26 00:30
    expect(shanghaiDateKey(new Date('2026-12-25T16:30:00.000Z'))).toBe('2026-12-26');
    const crossMidnight = new Date('2026-12-25T16:30:00.000Z');
    const status = getThesisReviewStatus(
      { reviewOn: '2026-12-25', updatedAt: '2026-12-20T00:00:00.000Z' },
      null,
      crossMidnight,
    );
    expect(status.needsReview).toBe(true);
    expect(status.kind).toBe('overdue');
    expect(status.overdueDays).toBe(1);
    expect(status.reasons[0]).toContain('已逾期 1 天');
  });

  it('识别今日到期、逾期、未来未到期及非法日期', () => {
    const today = new Date('2026-12-25T08:00:00.000Z');
    const due = getThesisReviewStatus(
      { reviewOn: '2026-12-25', updatedAt: '2026-12-20T00:00:00.000Z' },
      null,
      today,
    );
    expect(due.needsReview).toBe(true);
    expect(due.kind).toBe('due_today');
    expect(due.label).toBe('今日到期');

    const future = getThesisReviewStatus(
      { reviewOn: '2027-01-15', updatedAt: '2026-12-20T00:00:00.000Z' },
      evaluateThesis({ ...base, updatedAt: '2026-12-20T00:00:00.000Z' }, null, today),
      today,
    );
    expect(future.needsReview).toBe(false);
    expect(future.kind).toBe('upcoming');

    for (const invalid of ['', '2026-02-30', 'not-a-date', '2026-13-01']) {
      const result = getThesisReviewStatus(
        { reviewOn: invalid, updatedAt: '2026-12-20T00:00:00.000Z' },
        null,
        today,
      );
      expect(result.needsReview).toBe(false);
      expect(result.kind).toBe('unscheduled');
    }

    // 闰日是合法日期，不应被误判为 unscheduled
    const leap = getThesisReviewStatus(
      { reviewOn: '2024-02-29', updatedAt: '2024-02-01T00:00:00.000Z' },
      null,
      new Date('2024-02-29T08:00:00.000Z'),
    );
    expect(leap.needsReview).toBe(true);
    expect(leap.kind).toBe('due_today');
    expect(leap.reasons).toEqual(['复查日 2024-02-29 到期']);
  });

  it('THESIS_STALE_DAYS 精确边界：89 天不触发，90 天触发久未复核', () => {
    const today = new Date('2026-12-25T00:00:00.000Z');
    const day89 = new Date(today.getTime() - (THESIS_STALE_DAYS - 1) * 86400000).toISOString();
    const day90 = new Date(today.getTime() - THESIS_STALE_DAYS * 86400000).toISOString();
    expect(getThesisReviewStatus({ reviewOn: '2027-01-15', updatedAt: day89 }, null, today).needsReview).toBe(false);
    const hit90 = getThesisReviewStatus({ reviewOn: '2027-01-15', updatedAt: day90 }, null, today);
    expect(hit90.needsReview).toBe(true);
    expect(hit90.kind).toBe('stale');
  });

  it('未来复查日但价格越界时触发复核，缺失行情不误触发', () => {
    const today = new Date('2026-12-25T08:00:00.000Z');
    const triggeredInvalid = evaluateThesis(
      { ...base, updatedAt: '2026-12-20T00:00:00.000Z' },
      1800,
      today,
    );
    const sInvalid = getThesisReviewStatus(
      { reviewOn: '2027-01-15', updatedAt: '2026-12-20T00:00:00.000Z' },
      triggeredInvalid,
      today,
    );
    expect(sInvalid.needsReview).toBe(true);
    expect(sInvalid.kind).toBe('price_triggered');
    expect(sInvalid.reasons.join('；')).toContain('卖出价');

    const triggeredWarning = evaluateThesis(
      { ...base, updatedAt: '2026-12-20T00:00:00.000Z' },
      1600,
      today,
    );
    const sWarning = getThesisReviewStatus(
      { reviewOn: '2027-01-15', updatedAt: '2026-12-20T00:00:00.000Z' },
      triggeredWarning,
      today,
    );
    expect(sWarning.needsReview).toBe(true);
    expect(sWarning.kind).toBe('price_triggered');
    expect(sWarning.priority).toBeGreaterThan(sInvalid.priority);

    const missingPrice = evaluateThesis(
      { ...base, updatedAt: '2026-12-20T00:00:00.000Z' },
      null,
      today,
    );
    expect(
      getThesisReviewStatus(
        { reviewOn: '2027-01-15', updatedAt: '2026-12-20T00:00:00.000Z' },
        missingPrice,
        today,
      ).needsReview,
    ).toBe(false);
  });

  it('久未复核但现价仍在买入区间内时标为「久未复核」，不误标价格越界', () => {
    const today = new Date('2026-12-25T08:00:00.000Z');
    const staleValidPrice = evaluateThesis(
      { ...base, updatedAt: '2026-09-01T00:00:00.000Z' },
      1100,
      today,
    );
    expect(staleValidPrice.verdict).toBe('warning');
    expect(staleValidPrice.priceTriggered).toBe(false);
    const status = getThesisReviewStatus(
      { reviewOn: '2027-01-15', updatedAt: '2026-09-01T00:00:00.000Z' },
      staleValidPrice,
      today,
    );
    expect(status.needsReview).toBe(true);
    expect(status.kind).toBe('stale');
    expect(status.label).toBe('久未复核');
    expect(status.reasons.join('；')).not.toContain('买入区间');
  });

  it('超过 90 天未复核且缺自动判定时仍进入待复查', () => {
    const today = new Date('2026-12-25T08:00:00.000Z');
    const stale = getThesisReviewStatus(
      { reviewOn: '2027-01-15', updatedAt: '2026-09-01T00:00:00.000Z' },
      null,
      today,
    );
    expect(stale.needsReview).toBe(true);
    expect(stale.kind).toBe('stale');
    expect(stale.reasons[0]).toContain('未复核');
  });
});
