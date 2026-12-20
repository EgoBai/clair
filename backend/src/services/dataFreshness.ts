/**
 * 数据新鲜度（E5 同口径）—— 接口层可观测模块（N1-5 / N0-3 接口侧）
 *
 * ## 为什么要有它
 * `scripts/guard/data-freshness.ts`（`npm run data:validate`）是收盘数据的验收真源，
 * 但页面与 `/api/data/freshness` 长期只暴露 `latestTradeDate`（且存在时区回退一天缺陷）：
 * 用户与前端无法知道「应到哪一天、缺了哪几天、收盘回执是否核验通过」。
 * 本模块把同一套判据（19:00 上海分界、12 交易日窗口、证券集合摘要与回执核对）
 * 迁到可被 HTTP 接口消费的位置，逐字段对齐 E5 的输出语义。
 *
 * ## 诚实红线
 * - 判据用交易日历（`tradingCalendar`），不从「库内最大日期」反推应到日；
 * - PG 未连接 / 查询失败时返回 `null` 字段与中文原因，**不得**用 0 或空数组冒充「无缺口」；
 * - 日期一律按交易所时区（Asia/Shanghai）处理；PG DATE 列经 node-postgres 解析为本地零点
 *   Date，不能再经 `toISOString()`（UTC）切片，否则 UTC+8 下会回退一天。
 */

import { createHash } from 'node:crypto';
import type { Knex } from 'knex';
import { readCount } from './fundamentalFreshness';
import {
  MARKET_TZ,
  addDays,
  calendarPrecisionOfYear,
  dateInMarketTz,
  latestTradingDay,
  prevTradingDay,
  tradingDaysStrictlyBetween,
  unexpectedQuoteDays,
} from '../utils/tradingCalendar';

/** 与 `npm run data:validate` 相同的观察窗口 */
export const FRESHNESS_WINDOW_TRADING_DAYS = 12;
/** 与 `--max-lag 0 --require-coverage` 相同 */
export const FRESHNESS_MAX_LAG = 0;

export type CalendarPrecision = 'official' | 'provisional' | 'unavailable';
export type FreshnessVerdict = 'PASS' | 'WARN' | 'FAIL';

export interface FreshnessCalendarContext {
  /** 按 19:00 上海分界的最近应到交易日 */
  expectedTradeDate: string;
  windowTradingDays: number;
  /** 窗口内应到交易日（升序，含 expectedTradeDate） */
  expectedDays: string[];
  calendarPrecision: CalendarPrecision;
  /** 例如 2026-12-19 13:00（交易所时区） */
  nowInMarketTz: string;
  marketTz: typeof MARKET_TZ;
}

export function freshnessCacheKey(now: Date, calendar = freshnessCalendar(now)): string {
  return `data:freshness:${dateInMarketTz(now)}:${calendar.expectedTradeDate}`;
}

export interface FreshnessRawData {
  /** max(trade_date)，YYYY-MM-DD；空表为 null */
  latestTradeDate: string | null;
  /** 窗口内有行的交易日集合 */
  seenDays: string[];
  /** 窗口内每个交易日的证券集合摘要与重复/空值计数 */
  actualCoverage: Array<{ day: string; fingerprint: string; duplicateOrNull: number }>;
  /** 最近成功收盘回执中的逐日摘要（与 E5 的 verified CTE 同义） */
  verifiedReceipts: Array<{ day: string; sha256: string | null }>;
}

export interface FreshnessEvaluation extends Omit<FreshnessCalendarContext, 'expectedDays'> {
  latestTradeDate: string | null;
  lagTradingDays: number | null;
  /** 允许的最大滞后交易日数（本门禁为 0） */
  maxLag: number;
  missingTradingDays: string[];
  unexpectedTradingDays: string[];
  /** 缺口交易日数（窗口内应到但库里没有行的天数） */
  gapTradingDays: number;
  coverageMismatch: string[];
  unverifiedDays: string[];
  /** 无法判定时为 null（例如 PG 未连接） */
  verdict: FreshnessVerdict | null;
  reason: string;
  gate: { windowTradingDays: number; maxLag: number; requireCoverage: boolean };
  evaluatedAt: string;
}

/** 交易所时区下的当前小时（0-23） */
function hourInMarketTz(now: Date): number {
  return Number(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: MARKET_TZ,
      hour: '2-digit',
      hour12: false,
    }).format(now),
  );
}

/**
 * 计算应到交易日与 12 日观察窗口。
 * 判据逐条对齐 `scripts/guard/data-freshness.ts`：
 *   19:00 前 → 今日之前最近交易日；19:00 后 → 今日（若开市）及之前最近交易日。
 */
export function freshnessCalendar(
  now: Date,
  windowTradingDays: number = FRESHNESS_WINDOW_TRADING_DAYS,
): FreshnessCalendarContext {
  if (!Number.isInteger(windowTradingDays) || windowTradingDays < 1) {
    throw new Error('windowTradingDays 必须为正整数');
  }
  const today = dateInMarketTz(now);
  const hour = hourInMarketTz(now);
  const expectedTradeDate = hour >= 19 ? latestTradingDay(today) : latestTradingDay(addDays(today, -1));
  const expectedDays: string[] = [];
  for (let date = expectedTradeDate; expectedDays.length < windowTradingDays; date = prevTradingDay(date)) {
    expectedDays.unshift(date);
  }
  const precisions = expectedDays.map((day) => calendarPrecisionOfYear(Number(day.slice(0, 4))));
  const calendarPrecision: CalendarPrecision = precisions.includes('unavailable')
    ? 'unavailable'
    : precisions.includes('provisional')
      ? 'provisional'
      : 'official';
  return {
    expectedTradeDate,
    windowTradingDays,
    expectedDays,
    calendarPrecision,
    nowInMarketTz: `${today} ${String(hour).padStart(2, '0')}:00`,
    marketTz: MARKET_TZ,
  };
}

/**
 * 把数据库返回的日期值归一成 `YYYY-MM-DD`。
 *
 * ⚠️ 不要对 pg 的 DATE 值做 `new Date(value).toISOString().slice(0,10)`：
 * node-postgres 把 DATE 解析为**本地零点**，UTC+8 下 toISOString 会退回前一天
 * （实测本机 `/api/data/freshness` 曾把 2026-12-18 报成 2026-12-17）。
 */
export function toTradeDateKey(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    // pg DATE → 本地零点；取本地日历日即原始日期
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, '0');
    const d = String(value.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(value).trim());
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

/** 与 E5 的 `sha256(convert_to(string_agg(stock_id::text, ',' ORDER BY stock_id),'UTF8'))` 同口径 */
export function coverageFingerprint(stockIds: number[]): string {
  const sorted = [...stockIds].sort((a, b) => a - b);
  return createHash('sha256').update(sorted.join(','), 'utf8').digest('hex');
}

const uniqueSorted = (values: Array<string | null | undefined>): string[] =>
  [...new Set(values.filter((v): v is string => typeof v === 'string' && v.length > 0))].sort();

/**
 * 纯函数评估：输入窗口原始事实，输出与 E5 同语义的判定。
 * 不改库、不读时钟以外的外部状态，便于用固定时间做回归。
 */
export function evaluateDataFreshness(input: {
  now: Date;
  raw: FreshnessRawData;
  windowTradingDays?: number;
  maxLag?: number;
  /** 技术指标只需要验证交易日连续性，历史回执覆盖由 E5 另行核验。 */
  requireCoverage?: boolean;
}): FreshnessEvaluation {
  const windowTradingDays = input.windowTradingDays ?? FRESHNESS_WINDOW_TRADING_DAYS;
  const maxLag = input.maxLag ?? FRESHNESS_MAX_LAG;
  const requireCoverage = input.requireCoverage ?? true;
  const cal = freshnessCalendar(input.now, windowTradingDays);
  const { expectedDays, expectedTradeDate } = cal;

  const latestTradeDate = toTradeDateKey(input.raw.latestTradeDate);
  const seen = new Set(uniqueSorted(input.raw.seenDays.map((d) => toTradeDateKey(d))));
  const unexpectedTradingDays = unexpectedQuoteDays([
    ...input.raw.seenDays, ...(input.raw.latestTradeDate === null ? [] : [input.raw.latestTradeDate]),
  ], input.now);
  const missingTradingDays = expectedDays.filter((day) => !seen.has(day));

  const verified = new Map<string, string | null>();
  for (const receipt of input.raw.verifiedReceipts) {
    const day = toTradeDateKey(receipt.day);
    if (day) verified.set(day, receipt.sha256 ?? null);
  }
  const actual = new Map<string, { fingerprint: string; duplicateOrNull: number }>();
  for (const row of input.raw.actualCoverage) {
    const day = toTradeDateKey(row.day);
    if (day) actual.set(day, { fingerprint: row.fingerprint, duplicateOrNull: row.duplicateOrNull });
  }

  const coverageMismatch: string[] = [];
  const unverifiedDays: string[] = [];
  if (requireCoverage) {
    for (const day of expectedDays) {
      if (!seen.has(day)) continue;
      const row = actual.get(day);
      if (!verified.has(day)) {
        unverifiedDays.push(day);
      } else if (!row || !row.fingerprint || row.fingerprint !== verified.get(day) || row.duplicateOrNull !== 0) {
        coverageMismatch.push(day);
      }
    }
  }

  let lagTradingDays: number | null = null;
  if (latestTradeDate && !unexpectedTradingDays.includes(latestTradeDate)) {
    lagTradingDays =
      latestTradeDate >= expectedTradeDate
        ? 0
        : tradingDaysStrictlyBetween(latestTradeDate, expectedTradeDate) + 1;
  }

  let verdict: FreshnessVerdict;
  let reason: string;
  if (unexpectedTradingDays.length) {
    verdict = 'FAIL';
    reason = `行情包含未来、休市或非法日期 ${unexpectedTradingDays.join(', ')}`;
  } else if (!latestTradeDate) {
    verdict = 'FAIL';
    reason = 'daily_quotes 无任何 trade_date（空表），无法判定数据新鲜度';
  } else if (missingTradingDays.length > 0) {
    verdict = 'FAIL';
    reason = `最近 ${windowTradingDays} 个应到交易日缺 ${missingTradingDays.join(', ')}`;
  } else if (coverageMismatch.length > 0 || unverifiedDays.length > 0) {
    verdict = 'FAIL';
    reason = `证券集合不符 ${coverageMismatch.join(',') || '无'}，缺收盘核验 ${unverifiedDays.join(',') || '无'}`;
  } else if (lagTradingDays !== null && lagTradingDays > maxLag) {
    verdict = 'FAIL';
    reason = `lagTradingDays=${lagTradingDays} 超过 maxLag=${maxLag}`;
  } else if (cal.calendarPrecision === 'provisional') {
    verdict = 'WARN';
    reason = `当年日历为 provisional（${expectedTradeDate} 来源待官方公告确认），按规范降级 WARN`;
  } else if (cal.calendarPrecision === 'unavailable') {
    verdict = 'WARN';
    reason = `缺少 ${expectedTradeDate.slice(0, 4)} 年内置交易日历，仅按周末规则推算`;
  } else {
    verdict = 'PASS';
    reason = `lagTradingDays=${lagTradingDays} <= maxLag=${maxLag}`;
  }

  return {
    expectedTradeDate,
    windowTradingDays,
    maxLag,
    calendarPrecision: cal.calendarPrecision,
    nowInMarketTz: cal.nowInMarketTz,
    marketTz: cal.marketTz,
    latestTradeDate,
    lagTradingDays,
    missingTradingDays,
    unexpectedTradingDays,
    gapTradingDays: missingTradingDays.length,
    coverageMismatch,
    unverifiedDays,
    verdict,
    reason,
    gate: { windowTradingDays, maxLag, requireCoverage },
    evaluatedAt: input.now.toISOString(),
  };
}

/** 窗口、最新日和核验回执一次读取。旧库没有 details 时保留缺回执事实。 */
export async function loadFreshnessRaw(pg: Knex, calendar: FreshnessCalendarContext): Promise<FreshnessRawData> {
  const { rows } = await pg.raw(`
    WITH actual AS (
      SELECT trade_date::text AS day,
        encode(sha256(convert_to(string_agg(stock_id::text, ',' ORDER BY stock_id),'UTF8')),'hex') AS fingerprint,
        count(*)-count(DISTINCT stock_id) AS duplicate_or_null
      FROM daily_quotes WHERE trade_date >= ?::date GROUP BY trade_date
    ), verified AS (
      SELECT DISTINCT ON (d->>'day') d->>'day' AS day, d->>'sha256' AS sha256
      FROM collection_logs l CROSS JOIN LATERAL jsonb_array_elements(to_jsonb(l)->'details'->'days') AS d
      WHERE l.source='tencent_close' AND l.status='success' ORDER BY d->>'day', l.id DESC
    )
    SELECT latest, a.*, v.day AS receipt_day, v.sha256
    FROM (SELECT max(trade_date)::text AS latest FROM daily_quotes) q
    LEFT JOIN actual a ON true LEFT JOIN verified v ON a.day=v.day ORDER BY a.day`,
    [calendar.expectedDays[0]]);
  const raw: FreshnessRawData = {
    latestTradeDate: rows[0]?.latest ?? null, seenDays: [], actualCoverage: [], verifiedReceipts: [],
  };
  for (const row of rows) {
    if (!row.day) continue;
    raw.seenDays.push(row.day);
    raw.actualCoverage.push({day: row.day, fingerprint: row.fingerprint,
      duplicateOrNull: readCount(row.duplicate_or_null) ?? NaN});
    if (row.receipt_day) raw.verifiedReceipts.push({day: row.receipt_day, sha256: row.sha256});
  }
  return raw;
}
