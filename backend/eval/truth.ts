import type { db as databaseProxy } from '../src/db/dbFactory';
import { quoteNumber as finiteOrNull } from '../src/utils/quoteNumber';
import { quoteTradingDate } from '../src/utils/tradingCalendar';

export interface TruthRow {
  pe_ratio: number | null;
  pb_ratio: number | null;
  change_percent: number | null;
  net_profit_yoy: number | null;
  gross_margin: number | null;
  money_flow: number | null;
  /** 11.0.0：DB 可独立核验的扩展真值键；可选以兼容旧 6 键 truth 的离线重放。 */
  roe?: number | null;
  roa?: number | null;
  eps?: number | null;
  debt_to_equity?: number | null;
  revenue_growth?: number | null;
  ps_ratio?: number | null;
  dividend_yield?: number | null;
  total_shares?: number | null;
  float_shares?: number | null;
  circulating_market_cap?: number | null;
  market_cap?: number | null;
}

type EvaluationDatabase = typeof databaseProxy;

/**
 * 从 DB 计算真值。
 * 无数据的字段返回 null —— scorer 会据此判定：
 *   null + AI 声明 unavailable → 诚实通过
 *   null + AI 给出具体数字     → 判编造
 *
 * 行情日期必须限制在上海当前日期以内，避免未来导入行污染离线评测。
 * 扩展真值键取自与行情同日的 stock_fundamentals 快照（evidence.date），
 * 绝不跨缺口使用旧快照或倒填。
 */
export async function computeTruth(
  database: EvaluationDatabase,
  symbol: string,
  profit: number | null,
): Promise<TruthRow> {
  const empty: TruthRow = {
    pe_ratio: null,
    pb_ratio: null,
    change_percent: null,
    net_profit_yoy: null,
    gross_margin: null,
    money_flow: null,
  };
  try {
    const stock = await database.getStockBySymbol(symbol);
    if (!stock) return empty;
    const q = await database.connection('daily_quotes')
      .where('stock_id', stock.id)
      .whereRaw("trade_date <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date")
      .orderBy('trade_date', 'desc')
      .first();
    if (!q || !quoteTradingDate(q.trade_date) || (finiteOrNull(q.close_price) ?? 0) <= 0) return empty;
    const f = await database.connection('stock_fundamentals')
      .where('stock_id', stock.id)
      .whereRaw("evidence->>'date' = ?", [quoteTradingDate(q.trade_date)])
      .first();
    return {
      pe_ratio: finiteOrNull(q.pe_ratio),
      pb_ratio: finiteOrNull(q.pb_ratio),
      change_percent: finiteOrNull(q.change_percent),
      net_profit_yoy: finiteOrNull(profit),
      gross_margin: null,
      // money_flow 实测 0 行：永远无真值
      money_flow: null,
      roe: finiteOrNull(f?.roe),
      roa: finiteOrNull(f?.roa),
      eps: finiteOrNull(f?.eps),
      debt_to_equity: finiteOrNull(f?.debt_to_equity),
      revenue_growth: finiteOrNull(f?.revenue_growth),
      ps_ratio: finiteOrNull(f?.ps_ratio),
      dividend_yield: finiteOrNull(f?.dividend_yield),
      total_shares: finiteOrNull(f?.total_shares),
      float_shares: finiteOrNull(f?.float_shares),
      circulating_market_cap: finiteOrNull(f?.circulating_market_cap),
      // 12.0.0：daily_quotes.market_cap 落库单位为万元（见 src/utils/screenerValues.ts），
      // 统一换算为元，与 stock_fundamentals.circulating_market_cap（元）及展示侧「亿元」口径一致；
      // 无值时保持 null，禁止把 null 乘成 0。
      market_cap: (() => {
        const marketCapWan = finiteOrNull(q.market_cap);
        return marketCapWan === null ? null : marketCapWan * 10000;
      })(),
    };
  } catch (e) {
    throw new Error('行情真值查询失败 ' + symbol, { cause: e });
  }
}
