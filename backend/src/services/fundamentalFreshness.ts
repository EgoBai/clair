import { fundamentalJoin } from '../utils/fundamentalEvidence';
import { calendarPrecisionOfYear, validTradingDate, tradingDaysStrictlyBetween } from '../utils/tradingCalendar';

// 最新快照日只描述时点。可比数量复用筛选的逐证券匹配，不能拿全表最大日期替代。
export const fundamentalFreshnessSql = `
  WITH latest AS (SELECT max(trade_date) AS day FROM daily_quotes)
  SELECT (SELECT day::text FROM latest) AS quote_day,
    (SELECT max(evidence->>'date') FROM stock_fundamentals
      WHERE evidence_id IS NOT NULL AND evidence->>'version'='3'
        AND evidence->>'date' <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date::text
        AND (evidence->>'fetchedAt')::timestamptz <= CURRENT_TIMESTAMP) AS snapshot_day,
    count(*) AS universe, count(f.evidence_id) AS matched
  FROM daily_quotes dq JOIN stocks s ON s.id=dq.stock_id AND s.is_active
  ${fundamentalJoin}
  WHERE dq.trade_date=(SELECT day FROM latest)`;

export function readCount(value: unknown): number | null {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^\d+$/.test(value))) return null;
  const count = Number(value);
  return Number.isSafeInteger(count) && count >= 0 ? count : null;
}

// 正值为基本面落后行情，负值为领先。缺少正式日历时只报告日期，不猜相差天数。
function tradingSkew(quote: string, snapshot: string): number | null {
  if (quote === snapshot) return 0;
  const [start, end] = [quote, snapshot].sort();
  for (let year = Number(start.slice(0, 4)); year <= Number(end.slice(0, 4)); year++) {
    if (calendarPrecisionOfYear(year) !== 'official') return null;
  }
  return (quote > snapshot ? 1 : -1) * (tradingDaysStrictlyBetween(start, end) + 1);
}

export function fundamentalFreshness(quotesLatestDate: string | null, row?: readonly unknown[]) {
  const [day, asOf, total, matched] = row ?? [];
  const comparable = validTradingDate(quotesLatestDate) && day === quotesLatestDate;
  const fundamentalsAsOf = comparable && validTradingDate(asOf) ? asOf : null;
  const clockSkewDays = fundamentalsAsOf && quotesLatestDate ? tradingSkew(quotesLatestDate, fundamentalsAsOf) : null;
  const universe = comparable ? readCount(total) : null;
  const count = comparable ? readCount(matched) : null;
  const validCounts = universe !== null && count !== null && count <= universe;
  const facts = { quotesLatestDate, fundamentalsAsOf, clockSkewDays,
    fundamentalsUniverse: validCounts ? universe : null, fundamentalsMatched: validCounts ? count : null };
  if (!fundamentalsAsOf || !validCounts || !universe) {
    return { ...facts, fundamentalsStatus: 'unavailable', fundamentalsReason: '无法核对基本面快照日期或可比证券范围' };
  }
  if (count > 0 && quotesLatestDate && (fundamentalsAsOf < quotesLatestDate ||
      (count === universe && fundamentalsAsOf !== quotesLatestDate))) {
    return { ...facts, fundamentalsStatus: 'unavailable', fundamentalsReason: '基本面快照日期与逐证券匹配数矛盾，请重新核验' };
  }
  if (count === universe) {
    return { ...facts, fundamentalsStatus: 'aligned', fundamentalsReason: '最新行情所含活跃证券均有同日证据，字段仍按实际披露判断' };
  }
  if (count > 0) {
    return { ...facts, fundamentalsStatus: 'partial', fundamentalsReason: `仅 ${count}/${universe} 只活跃证券匹配同日基本面证据` };
  }
  const mismatch = fundamentalsAsOf !== quotesLatestDate;
  return { ...facts, fundamentalsStatus: mismatch ? 'mismatch' : 'unavailable',
    fundamentalsReason: mismatch ? '行情与基本面日期不同，缺少同日证据的字段已停用' : '同日快照均未通过逐证券核对' };
}

export type FundamentalFreshness = ReturnType<typeof fundamentalFreshness>;

type FreshnessConnection = {
  raw?: (sql: string) => Promise<unknown>;
};

/**
 * 在同一只读连接内读取行情日与基本面快照日。
 * 没有 raw 的测试桩返回 null，生产连接查询失败则返回 unavailable，避免把未知当成同日。
 */
export async function readFundamentalFreshness(connection: FreshnessConnection): Promise<FundamentalFreshness | null> {
  if (typeof connection.raw !== 'function') return null;
  try {
    const result = await connection.raw(fundamentalFreshnessSql);
    const rows = (result as { rows?: unknown[] })?.rows;
    const first = rows?.[0] ?? (Array.isArray(result) ? result[0] : undefined);
    const get = (name: string, index: number): unknown => {
      if (first && typeof first === 'object' && !Array.isArray(first)) {
        return (first as Record<string, unknown>)[name];
      }
      return Array.isArray(first) ? first[index] : undefined;
    };
    const quoteDay = String(get('quote_day', 0) ?? '').slice(0, 10) || null;
    return fundamentalFreshness(quoteDay, [
      quoteDay,
      String(get('snapshot_day', 1) ?? '').slice(0, 10),
      get('universe', 2),
      get('matched', 3),
    ]);
  } catch {
    return fundamentalFreshness(null);
  }
}
