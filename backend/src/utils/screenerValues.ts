import { toDateString } from './tradingCalendar';
import { asEvidence } from './fundamentalEvidence';
import type { Knex } from 'knex';

type Filter = {operator:string; value: number | string | [number, number] | string[]};
const comparisons = {gt:'>', gte:'>=', lt:'<', lte:'<=', eq:'=', neq:'!='} as const;

// 仅 daily_quotes.market_cap 存万元。筛选接口、模板和流通市值统一用元。
export function marketCapYuan(raw: unknown) {
  if (raw == null || String(raw).trim() === '') return null;
  const amount = Number(raw) * 10_000;
  return Number.isFinite(amount) ? Math.round(amount) : null;
}

export function filterBy(query: Knex.QueryBuilder, column: string, condition: Filter, or = false) {
  const scale = column === 'dq.market_cap' ? 10_000 : 1;
  const {operator, value} = condition;
  const convert = (v: number | string) => {
    if (String(v).trim() === '' || !Number.isFinite(Number(v))) throw Error('条件值无效');
    return Number(v) / scale;
  };
  if (Array.isArray(value)) {
    const values = value.map(convert);
    if (operator === 'between' && values.length === 2) {
      // OR 中上下界是同一项，不能拆成 x >= lower OR x <= upper。
      return query[or ? 'orWhereBetween' : 'whereBetween'](column,[values[0],values[1]]);
    }
    if (operator === 'in') return query[or ? 'orWhereIn' : 'whereIn'](column,values);
    if (operator === 'not_in') return query[or ? 'orWhereNotIn' : 'whereNotIn'](column,values);
  } else if (Object.prototype.hasOwnProperty.call(comparisons,operator)) {
    return query[or ? 'orWhere' : 'where'](column,comparisons[operator as keyof typeof comparisons],convert(value));
  }
  throw Error('筛选条件与值不匹配');
}

function dateOnly(value:unknown) {
  if (value == null) return null;
  try { return toDateString(value as Date | string); } catch { return null; }
}

export function screeningEvidence(row:Record<string,unknown>) {
  return {
    fundamentalEvidence: asEvidence(row,dateOnly(row.report_date),dateOnly(row.balance_date)),
    tradeDate: dateOnly(row.trade_date),
    marketCapUnit: 'yuan' as const,
    reportDate: dateOnly(row.report_date),
    balanceDate: dateOnly(row.balance_date),
    fundamentalSource: typeof row.source === 'string' ? row.source : null,
    snapshotUpdatedAt: row.updated_at ?? null,
  };
}
