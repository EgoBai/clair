import { buildPriorAlignedFundamentalJoin, fundamentalJoin } from '../utils/fundamentalEvidence';
import { quoteTradingDate, calendarPrecisionOfYear, validTradingDate, tradingDaysStrictlyBetween } from '../utils/tradingCalendar';

/** M2 / A2：安全错期降级窗口上限（交易日）。超出后必须硬禁用基本面字段。 */
export const PRIOR_ALIGNED_MAX_LAG_TRADING_DAYS = 3;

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

export type FundamentalClockMode = 'same_day' | 'prior_aligned_snapshot' | 'blocked';

export interface FundamentalClockResolution {
  mode: FundamentalClockMode;
  allowed: boolean;
  snapshotDate: string | null;
  lagTradingDays: number | null;
  reason: string;
}

/**
 * 判别当前基本面时钟模式（严格模式默认不变；供显式开启 `allowPriorSnapshot` 的筛选接口使用）：
 * - 同日对齐/部分对齐 → `same_day`
 * - 滞后 1~3 个官方交易日（严禁未来日期与日历未知）→ `prior_aligned_snapshot`
 * - 其余情形（>3 交易日、未来日期、矛盾计数、缺失）→ `blocked`
 */
export function resolveFundamentalClockMode(
  clock: FundamentalFreshness | null,
): FundamentalClockResolution {
  if (!clock || !clock.quotesLatestDate || !clock.fundamentalsAsOf ||
      !quoteTradingDate(clock.quotesLatestDate) || !quoteTradingDate(clock.fundamentalsAsOf)) {
    return {
      mode: 'blocked',
      allowed: false,
      snapshotDate: clock?.fundamentalsAsOf ?? null,
      lagTradingDays: clock?.clockSkewDays ?? null,
      reason: '无法读取基本面快照日与行情最新日，基本面字段暂不可评估',
    };
  }
  if (
    clock.quotesLatestDate === clock.fundamentalsAsOf &&
    (clock.fundamentalsStatus === 'aligned' || clock.fundamentalsStatus === 'partial')
  ) {
    return {
      mode: 'same_day',
      allowed: true,
      snapshotDate: clock.fundamentalsAsOf,
      lagTradingDays: 0,
      reason: clock.fundamentalsReason,
    };
  }
  if (
    clock.fundamentalsStatus === 'mismatch' &&
    clock.clockSkewDays !== null &&
    clock.fundamentalsAsOf < clock.quotesLatestDate &&
    clock.clockSkewDays === tradingSkew(clock.quotesLatestDate,clock.fundamentalsAsOf) &&
    clock.clockSkewDays >= 1 &&
    clock.clockSkewDays <= PRIOR_ALIGNED_MAX_LAG_TRADING_DAYS
  ) {
    return {
      mode: 'prior_aligned_snapshot',
      allowed: true,
      snapshotDate: clock.fundamentalsAsOf,
      lagTradingDays: clock.clockSkewDays,
      reason: `行情已至 ${clock.quotesLatestDate}，基本面暂沿用 ${clock.fundamentalsAsOf} 对齐快照（滞后 ${clock.clockSkewDays} 个交易日，≤${PRIOR_ALIGNED_MAX_LAG_TRADING_DAYS} 交易日降级窗口；估值口径按 ${clock.fundamentalsAsOf} 收盘价互证，非 ${clock.quotesLatestDate} 当日重算）`,
    };
  }
  return {
    mode: 'blocked',
    allowed: false,
    snapshotDate: clock.fundamentalsAsOf,
    lagTradingDays: clock.clockSkewDays,
    reason: `基本面快照日 ${clock.fundamentalsAsOf} 与行情最新日 ${clock.quotesLatestDate} 差距超限或无法核验（滞后 ${clock.clockSkewDays ?? '未知'} 个交易日），相关字段已停用`,
  };
}

/**
 * 核验上一快照日 `snapshotDate` 在其自身交易日的 `daily_quotes` 下确实存在可比证据记录。
 */
export async function readPriorAlignedCoverage(
  connection: FreshnessConnection,
  snapshotDate: string,
): Promise<{ universe: number; matched: number } | null> {
  if (typeof connection.raw !== 'function' || !validTradingDate(snapshotDate)) return null;
  try {
    const joinSql = buildPriorAlignedFundamentalJoin(snapshotDate);
    const result = await connection.raw(`
      SELECT '${snapshotDate}' AS snapshot_day,
             count(*) AS universe,
             count(f.evidence_id) AS prior_matched
      FROM stocks s
      ${joinSql}
      WHERE s.is_active AND dq_f.trade_date IS NOT NULL
        AND EXISTS (SELECT 1 FROM daily_quotes latest WHERE latest.stock_id=s.id
          AND latest.trade_date=(SELECT MAX(trade_date) FROM daily_quotes))
    `);
    const rows = (result as { rows?: unknown[] })?.rows;
    const first = rows?.[0] ?? (Array.isArray(result) ? result[0] : undefined);
    const get = (name: string): unknown =>
      first && typeof first === 'object' && !Array.isArray(first)
        ? (first as Record<string, unknown>)[name]
        : undefined;
    const universe = readCount(get('universe'));
    const matched = readCount(get('prior_matched'));
    if (universe === null || matched === null || matched > universe) return null;
    return { universe, matched };
  } catch {
    return null;
  }
}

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

// 可用窗口与实际使用分开。未选择、超窗或没有逐股可比证据时，保留诊断时钟，禁用旧值。
export async function readScreeningClock(connection: FreshnessConnection, fields: string[], allowPrior: boolean) {
  const clock = fields.length ? await readFundamentalFreshness(connection) : null;
  const candidate = clock && resolveFundamentalClockMode(clock);
  let mode: FundamentalClockMode | null = candidate ? 'blocked' : null;
  if (candidate?.mode === 'same_day') mode = 'same_day';
  if (allowPrior === true && candidate?.mode === 'prior_aligned_snapshot' && candidate.snapshotDate) {
    const coverage = await readPriorAlignedCoverage(connection, candidate.snapshotDate);
    if (coverage && coverage.matched > 0) mode = 'prior_aligned_snapshot';
  }
  const prior = mode === 'prior_aligned_snapshot';
  const blocked = mode === 'blocked';
  return {
    prior,
    priorDate: prior ? candidate!.snapshotDate : null,
    blockedFields: new Set(blocked ? fields : []),
    reason: blocked
      ? `基本面快照日 ${clock?.fundamentalsAsOf ?? '未知'} 与行情最新日 ${clock?.quotesLatestDate ?? '未知'} 不一致或无法核验，相关字段已停用。空结果不代表没有符合条件的股票`
      : prior ? candidate!.reason : null,
    meta: {
      fundamentalFreshness: clock,
      fundamentalsMode: mode,
      fundamentalsAsOf: blocked ? null : clock?.fundamentalsAsOf ?? null,
      fundamentalsLagDays: blocked ? null : candidate?.lagTradingDays ?? null,
    },
  };
}

export function describeScreeningClock(
  clock: Awaited<ReturnType<typeof readScreeningClock>>,
  honesty: {dataSource:string; unavailableReason?:string; unsupportedFields?:string[]},
  empty: string[],
  missingOnlyTechnical = false,
) {
  if (clock.prior && honesty.dataSource === 'real') honesty.dataSource = 'partial';
  const reasons: string[] = [];
  if (clock.reason) reasons.push(clock.reason);
  const noValue = empty.filter(field=>!clock.blockedFields.has(field));
  if (noValue.length) {
    const other = honesty.unsupportedFields?.filter(k=>!empty.includes(k) && !clock.blockedFields.has(k));
    reasons.push(`${clock.prior ? '快照日' : '当日'}无可核验值的条件为 ${noValue.join('、')}`);
    if (other?.length) reasons.push(`其他不可评估条件为 ${other.join('、')}`);
    reasons.push(honesty.dataSource === 'partial' ? '结果仅反映可用条件' : '条件无法评估，空结果不代表无人命中');
  } else if (!clock.blockedFields.size && honesty.unavailableReason) {
    reasons.push(honesty.unavailableReason);
  }
  honesty.unavailableReason = reasons.join('。') || undefined;
  // 已按明确选择的旧日核验基本面，仅因技术指标缺失无法评估时，保留实际使用的日期和滞后。
  if (clock.prior && honesty.dataSource === 'unavailable' && !missingOnlyTechnical) {
    return {...clock.meta, fundamentalsMode:'blocked' as const, fundamentalsAsOf:null, fundamentalsLagDays:null};
  }
  return clock.meta;
}
