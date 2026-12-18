import type { Knex } from 'knex';

// 评测只读归档的原始 SJLTZ，独立于聊天拼装和筛选列的数值。行情日与报告可见性单独核对。
export async function profitTruth(pg: Knex, symbol: string) {
  const {rows} = await pg.raw(`
    WITH raw AS (
      SELECT h.evidence_id, h.snapshot->'evidence' AS e, q.trade_date,
        q.close_price, q.market_cap, s.symbol
      FROM stocks s JOIN stock_fundamentals f ON s.id=f.stock_id
      JOIN stock_fundamental_history h ON h.evidence_id=f.evidence_id AND h.stock_id=s.id
      JOIN daily_quotes q ON q.stock_id=s.id AND q.trade_date=(SELECT max(trade_date) FROM daily_quotes)
      WHERE s.symbol=? AND s.is_active
    )
    SELECT evidence_id, trade_date::text AS day,
      round((e#>>'{report,SJLTZ}')::numeric,4) AS pct,
      left(e#>>'{report,REPORTDATE}',10) AS period,
      left(e#>>'{report,NOTICE_DATE}',10) AS disclosed, e->>'fetchedAt' AS recorded
    FROM raw WHERE e->>'symbol'=symbol AND e->>'version'='3'
      AND e->>'date'=trade_date::text AND (e->>'close')::numeric=close_price
      AND (e->>'cap')::numeric IS NOT DISTINCT FROM market_cap
      AND trade_date<=(CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date
      AND (e->>'fetchedAt')::timestamptz<=CURRENT_TIMESTAMP
      AND (e#>>'{report,NOTICE_DATE}')::date BETWEEN (e#>>'{report,REPORTDATE}')::date AND trade_date
      AND COALESCE((e#>>'{report,UPDATE_DATE}')::date,trade_date)<=trade_date
      AND e#>>'{report,SJLTZ}' IS NOT NULL`,[symbol]);
  if (rows.length !== 1 || !Number.isFinite(Number(rows[0].pct))) return null;
  const r=rows[0];
  return {pct:Number(r.pct),period:String(r.period),recorded:String(r.recorded),
    disclosed:r.disclosed,tradeDate:r.day,id:String(r.evidence_id),source:'RPT_LICO_FN_CPD.SJLTZ'};
}
