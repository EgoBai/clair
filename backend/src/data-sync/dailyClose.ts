import { createHash } from 'node:crypto';
import {
  addDays,
  calendarPrecisionOfYear,
  dateInMarketTz,
  isTradingDay,
  latestTradingDay,
  MARKET_TZ,
  prevTradingDay,
} from '../utils/tradingCalendar';
import { WAN_TO_YUAN } from '../utils/turnoverUnit';
import { normalizeVolumeToLots, parseExDividend } from './quoteUnits';

// 本地股票表也收录指数。只接受确定的沪深 A 股，不从裸码推断交易所。
export function symbolKey(symbol: string): string | null {
  if (!/^(?:(?:60|68)\d{4}\.SH|(?:00|30)\d{4}\.SZ)$/.test(symbol)) return null;
  return symbol.slice(-2).toLowerCase() + symbol.slice(0, 6);
}
export function closedWindow(size: number, now = new Date()): string[] {
  if (!Number.isInteger(size) || size < 1 || size > 60) throw Error('窗口为 1 至 60 个交易日');
  const today = dateInMarketTz(now);
  const hour = Number(
    new Intl.DateTimeFormat('en-GB', {
      timeZone: MARKET_TZ,
      hourCycle: 'h23',
      hour: '2-digit',
    }).format(now),
  );
  const days: string[] = [];
  let day = latestTradingDay(hour >= 19 ? today : addDays(today, -1));
  while (days.length < size) {
    if (calendarPrecisionOfYear(Number(day.slice(0, 4))) !== 'official')
      throw Error('交易日历尚未确认 ' + day);
    days.unshift(day);
    day = prevTradingDay(day);
  }
  return days;
}
export function coverage(universe: number[], observed: number[], exempt: ReadonlySet<number>) {
  const eligible = new Set(universe.filter((id) => !exempt.has(id)));
  const seen = new Set(observed);
  const missing = [...eligible].filter((id) => !seen.has(id));
  const extra = [...seen].filter((id) => !eligible.has(id));
  const duplicate = observed.length - seen.size;
  return {
    missing,
    extra,
    duplicate,
    ok: eligible.size > 0 && !duplicate && !missing.length && !extra.length,
  };
}
export function fingerprint(ids: number[]) {
  return createHash('sha256')
    .update([...ids].sort((a, b) => a - b).join(','))
    .digest('hex');
}
function numberOrNull(value: unknown) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
export type CloseBar = {
  trade_date: string;
  open_price: number;
  close_price: number;
  high_price: number;
  low_price: number;
  volume: number;
  turnover: number;
  change_amount: number | null;
  change_percent: number | null;
  amplitude: number | null;
  turnover_rate: number | null;
  market_cap: number | null;
  pe_ratio: number | null;
  pb_ratio: number | null;
};
function round2(value: number) {
  return Math.round((value + Number.EPSILON) * 100) / 100;
}
export function decodeBars(
  key: string,
  input: unknown[],
  window: ReadonlySet<string>,
  qt: unknown[] = [],
): CloseBar[] {
  const rows: CloseBar[] = [];
  let prev: number | null = null;
  let last = '';
  for (const item of input) {
    if (!Array.isArray(item) || item.length < 9) throw Error('行情列不全 ' + key);
    const d = String(item[0]);
    if (
      !/^\d{4}-\d\d-\d\d$/.test(d) ||
      !Number.isFinite(Date.parse(d)) ||
      new Date(d).toISOString().slice(0, 10) !== d ||
      d <= last
    )
      throw Error('重复或非法日期 ' + key + ' ' + d);
    const contiguous = last !== '' && window.has(d) && prevTradingDay(d) === last;
    last = d;
    const close = numberOrNull(item[2]);
    if (!window.has(d)) {
      prev = close !== null && close > 0 && isTradingDay(d) ? close : null;
      continue;
    }
    if (!isTradingDay(d) || calendarPrecisionOfYear(Number(d.slice(0, 4))) !== 'official')
      throw Error('非确认交易日 ' + d);
    const [open, high, low, raw, wan] = [1, 3, 4, 5, 8].map((i) => numberOrNull(item[i]));
    if (
      open === null ||
      high === null ||
      low === null ||
      raw === null ||
      wan === null ||
      close === null ||
      low <= 0 ||
      Math.min(open, close) < low ||
      Math.max(open, close) > high ||
      raw <= 0 ||
      wan <= 0
    ) {
      throw Error('OHLCV 或成交额非法 ' + key + ' ' + d);
    }
    const volume = normalizeVolumeToLots(raw, key);
    const turnover = Math.round(wan) * WAN_TO_YUAN;
    // 成交均价必须落在日内范围内。上游普通股手数与万元均有舍入。
    const shares = key.startsWith('sh68') ? raw : raw * 100;
    const amt = wan * WAN_TO_YUAN;
    if (
      !Number.isSafeInteger(volume) ||
      volume <= 0 ||
      turnover <= 0 ||
      amt < (shares - 100) * low - 100 ||
      amt > (shares + 100) * high + 100
    ) {
      throw Error('量额单位或价格不一致 ' + key + ' ' + d);
    }
    const rate = numberOrNull(item[7]);
    if (rate !== null && rate < 0) throw Error('负换手率 ' + key + ' ' + d);
    let base = contiguous ? prev : null;
    const action = parseExDividend(item[6]);
    if (action && contiguous && prev !== null)
      base = round2((prev - action.cashPerShare) / (1 + action.shareRatio));
    // 对不识别的除权方式不推算涨跌幅。仅同一证券、同日、同一收盘价的收盘快照能提供估值。
    if (
      item[6] &&
      typeof item[6] === 'object' &&
      Object.keys(item[6]).length &&
      (!action || (item[6].cqr && item[6].cqr !== d) || /配股/.test(action.raw))
    )
      base = null;
    const snapshot =
      String(qt[2]) === key.slice(2) &&
      String(qt[30]).slice(0, 8) === d.replaceAll('-', '') &&
      Number(String(qt[30]).slice(8, 12)) >= 1500 &&
      numberOrNull(qt[3]) === close &&
      numberOrNull(qt[6]) === raw;
    if (snapshot && Number(qt[4]) > 0) base = numberOrNull(qt[4]);
    const change = base !== null && base > 0 ? round2(close - base) : null;
    const cap = snapshot ? numberOrNull(qt[45]) : null;
    rows.push({
      trade_date: d,
      open_price: open,
      close_price: close,
      high_price: high,
      low_price: low,
      volume,
      turnover,
      turnover_rate: rate,
      change_amount: change,
      change_percent:
        change !== null && base !== null && base > 0 ? round2((change / base) * 100) : null,
      amplitude: base !== null && base > 0 ? round2(((high - low) / base) * 100) : null,
      market_cap: cap !== null && cap > 0 ? round2(cap * WAN_TO_YUAN) : null,
      pe_ratio: snapshot ? numberOrNull(qt[39]) : null,
      pb_ratio: snapshot ? numberOrNull(qt[46]) : null,
    });
    prev = close;
  }
  return rows;
}
