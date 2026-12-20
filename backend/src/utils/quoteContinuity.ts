/**
 * 按上海交易日历检查多标的行情是否可连续计算。
 * 该模块只做纯数据判定，调用方负责提供官方交易日集合。
 */

export type QuotePoint = {
  symbol: string;
  date: string;
  value: number | null;
  status?: 'quote' | 'suspended';
};

export type ContinuityGapReason = 'missing-day' | 'partial-quote' | 'suspended';

export type ContinuityGap = {
  date: string;
  reason: ContinuityGapReason;
  affectedSymbols: string[];
};

export type ContinuitySegment = {
  start: string;
  end: string;
  dates: string[];
};

export type QuoteContinuityResult = {
  days: string[];
  segments: ContinuitySegment[];
  gaps: ContinuityGap[];
};

export type QuoteSeriesSplitResult<T> = {
  segments: T[][];
  gaps: { date: string; reason: 'missing-day' | 'duplicate-date' }[];
};

/**
 * 将单标的完整行情序列按交易日缺口切段，保留每个交易日首条行情的全部字段。
 * 周末和休市日应从 tradingDays 中排除，因此不会制造缺口。重复日期保留首条并报告
 * duplicate-date，避免同一交易日的重复行情被指标重复输入。
 */
export function splitQuoteSeriesByTradingGap<T extends { tradeDate: string }>(
  points: readonly T[],
  tradingDays: readonly string[],
): QuoteSeriesSplitResult<T> {
  const calendar = [...new Set(tradingDays)].sort();
  const calendarIndex = new Map(calendar.map((date, index) => [date, index]));
  const byDate = new Map<string, T>();
  const duplicateDates = new Set<string>();
  for (const point of points) {
    if (!calendarIndex.has(point.tradeDate)) continue;
    if (byDate.has(point.tradeDate)) duplicateDates.add(point.tradeDate);
    else byDate.set(point.tradeDate, point);
  }

  const observedDates = [...byDate.keys()].sort();
  const segments: T[][] = [];
  const gaps: { date: string; reason: 'missing-day' | 'duplicate-date' }[] = [...duplicateDates]
    .sort()
    .map((date) => ({ date, reason: 'duplicate-date' }));
  let current: T[] = [];
  let previousIndex: number | null = null;
  for (const date of observedDates) {
    const index = calendarIndex.get(date)!;
    if (previousIndex !== null && index !== previousIndex + 1) {
      for (let missingIndex = previousIndex + 1; missingIndex < index; missingIndex += 1) {
        gaps.push({ date: calendar[missingIndex], reason: 'missing-day' });
      }
      if (current.length) segments.push(current);
      current = [];
    }
    current.push(byDate.get(date)!);
    previousIndex = index;
  }
  if (current.length) segments.push(current);
  return { segments, gaps };
}

/**
 * 只把完整共同报价的交易日纳入 days，并在交易日历序列中保留缺口原因。
 * value=0 是合法报价。缺少行、null/非有限值和停牌标记都会阻止该日进入连续段。
 */
export function analyzeQuoteContinuity(input: {
  symbols: readonly string[];
  points: readonly QuotePoint[];
  tradingDays: readonly string[];
}): QuoteContinuityResult {
  const symbols = [...new Set(input.symbols)];
  const required = new Set(symbols);
  const calendar = [...new Set(input.tradingDays)].sort();
  const calendarSet = new Set(calendar);
  const byDay = new Map<string, Map<string, QuotePoint>>();

  for (const point of input.points) {
    if (!calendarSet.has(point.date) || !required.has(point.symbol)) continue;
    const day = byDay.get(point.date) ?? new Map<string, QuotePoint>();
    day.set(point.symbol, point);
    byDay.set(point.date, day);
  }

  const days: string[] = [];
  const gaps: ContinuityGap[] = [];
  for (const date of calendar) {
    const quotes = byDay.get(date);
    if (!quotes) {
      gaps.push({ date, reason: 'missing-day', affectedSymbols: [...symbols] });
      continue;
    }
    const affectedSymbols = symbols.filter((symbol) => {
      const point = quotes.get(symbol);
      return !point || point.status === 'suspended' || point.value === null || !Number.isFinite(point.value) || point.value < 0;
    });
    if (affectedSymbols.length === 0) {
      days.push(date);
      continue;
    }
    const suspended = affectedSymbols.filter((symbol) => quotes.get(symbol)?.status === 'suspended');
    gaps.push({
      date,
      reason: suspended.length > 0 ? 'suspended' : 'partial-quote',
      affectedSymbols,
    });
  }

  const segments: ContinuitySegment[] = [];
  for (const date of days) {
    const previous = segments[segments.length - 1];
    const calendarIndex = calendar.indexOf(date);
    const previousIndex = previous ? calendar.indexOf(previous.end) : -2;
    if (!previous || calendarIndex !== previousIndex + 1) {
      segments.push({ start: date, end: date, dates: [date] });
    } else {
      previous.end = date;
      previous.dates.push(date);
    }
  }

  return { days, segments, gaps };
}
