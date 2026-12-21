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
}

type EvaluationDatabase = typeof databaseProxy;

/**
 * 从 DB 计算真值。
 * 无数据的字段返回 null —— scorer 会据此判定：
 *   null + AI 声明 unavailable → 诚实通过
 *   null + AI 给出具体数字     → 判编造
 *
 * 行情日期必须限制在上海当前日期以内，避免未来导入行污染离线评测。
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
    return {
      pe_ratio: finiteOrNull(q.pe_ratio),
      pb_ratio: finiteOrNull(q.pb_ratio),
      change_percent: finiteOrNull(q.change_percent),
      net_profit_yoy: finiteOrNull(profit),
      gross_margin: null,
      // money_flow 实测 0 行：永远无真值
      money_flow: null,
    };
  } catch (e) {
    throw new Error('行情真值查询失败 ' + symbol, { cause: e });
  }
}
