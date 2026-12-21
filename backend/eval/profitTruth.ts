import type { Knex } from 'knex';
import { quoteTradingDate } from '../src/utils/tradingCalendar';
import { quoteNumber } from '../src/utils/quoteNumber';

// 评测只读归档的原始 SJLTZ，独立于聊天拼装和筛选列的数值。行情日与报告可见性单独核对。
export async function profitTruth(pg: Knex, symbol: string) {
  const {rows} = await pg.raw(`
    WITH raw AS (
      SELECT h.evidence_id, h.snapshot->'evidence' AS e, q.trade_date,
        q.close_price, q.market_cap, s.symbol, f.report_date, f.balance_date
      FROM stocks s JOIN stock_fundamentals f ON s.id=f.stock_id
      JOIN stock_fundamental_history h ON h.evidence_id=f.evidence_id AND h.stock_id=s.id
      JOIN daily_quotes q ON q.stock_id=s.id
        AND q.trade_date=(
          SELECT max(dq_latest.trade_date)
          FROM daily_quotes dq_latest
          WHERE dq_latest.stock_id=s.id
            AND dq_latest.trade_date <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date
        )
      WHERE s.symbol=? AND s.is_active AND h.snapshot=to_jsonb(f)
    )
    SELECT evidence_id, trade_date::text AS day,
      round(NULLIF(trim(e#>>'{report,SJLTZ}'),'')::numeric,4) AS pct,
      left(e#>>'{report,REPORTDATE}',10) AS period,
      left(e#>>'{report,NOTICE_DATE}',10) AS disclosed, e->>'fetchedAt' AS recorded
    FROM raw WHERE e->>'symbol'=symbol AND e->>'version'='3'
      AND e->>'date'=trade_date::text AND (e->>'close')::numeric=close_price
      AND (e->>'cap')::numeric IS NOT DISTINCT FROM market_cap
      AND trade_date<=(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date
      AND (e->>'fetchedAt')::timestamptz<=CURRENT_TIMESTAMP
      AND close_price>0 AND report_date=balance_date
      AND (e#>>'{report,REPORTDATE}')::date=report_date
      AND (e#>>'{balance,REPORT_DATE}')::date=balance_date
      AND (e#>>'{report,NOTICE_DATE}')::date BETWEEN report_date AND trade_date
      AND (e#>>'{balance,NOTICE_DATE}')::date BETWEEN balance_date AND trade_date
      AND COALESCE((e#>>'{report,UPDATE_DATE}')::date,trade_date)<=trade_date
      AND COALESCE((e#>>'{balance,UPDATE_DATE}')::date,trade_date)<=trade_date
      AND e#>>'{report,SJLTZ}' IS NOT NULL`,[symbol]);
  if (rows.length !== 1) return null;
  const r = rows[0];
  const pct = quoteNumber(r.pct);
  const tradeDate = quoteTradingDate(r.day);
  if (pct === null || !tradeDate) return null;
  return { pct, period: String(r.period), recorded: String(r.recorded),
    disclosed: r.disclosed, tradeDate, id: String(r.evidence_id), source: 'RPT_LICO_FN_CPD.SJLTZ' };
}
