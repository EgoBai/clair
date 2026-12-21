-- 审计 v3，独立地使用 PostgreSQL NUMERIC 和归档输入。适用于 psql 或只读事务。
WITH src AS MATERIALIZED (
  SELECT s.symbol, q.trade_date, q.close_price, q.market_cap, f.*, h.snapshot->'evidence' AS e,
    h.snapshot=to_jsonb(f) AS intact
  FROM stocks s JOIN daily_quotes q ON q.stock_id=s.id
  LEFT JOIN stock_fundamentals f ON f.stock_id=s.id
  LEFT JOIN stock_fundamental_history h ON h.stock_id=s.id AND h.evidence_id=f.evidence_id
  WHERE q.trade_date=(
    SELECT max(dq_latest.trade_date)
    FROM daily_quotes dq_latest
    WHERE dq_latest.trade_date <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date
  ) AND s.is_active
), x AS MATERIALIZED (
  SELECT *, e->'report' AS r, e->'balance' AS b, e->'quote' AS t,
    (e#>>'{ttm,0,sales}')::numeric + CASE WHEN right(report_date::text,5)='12-31' THEN 0
      ELSE (e#>>'{ttm,1,sales}')::numeric-(e#>>'{ttm,2,sales}')::numeric END AS sales,
    (SELECT CASE WHEN bool_and(ev->>'ASSIGN_PROGRESS'='实施分配'
      AND (ev->>'EX_DIVIDEND_DATE')::date>trade_date-interval '1 year'
      AND (ev->>'EX_DIVIDEND_DATE')::date<=trade_date
      AND (ev->>'NOTICE_DATE')::date<=(ev->>'EX_DIVIDEND_DATE')::date
      AND ev->>'NOTICE_DATE' IS NOT NULL AND ev->>'PRETAX_BONUS_RMB' IS NOT NULL
      AND (ev->>'PRETAX_BONUS_RMB')::numeric>=0 AND coalesce((ev->>'BONUS_IT_RATIO')::numeric,0)=0)
      THEN sum((ev->>'PRETAX_BONUS_RMB')::numeric)/10 END
      FROM jsonb_array_elements(e->'dividends') ev) AS dps
  FROM src
), inputs AS (
  SELECT *, (b->>'TOTAL_ASSETS')::numeric AS assets, (b->>'TOTAL_LIABILITIES')::numeric AS liabilities,
    (t->>'73')::numeric AS total, (t->>'72')::numeric AS floated, (t->>'44')::numeric*100000000 AS circ,
    (t->>'45')::numeric*100000000 AS cap,
    (intact AND e->>'version'='3' AND e->>'symbol'=symbol AND e->>'date'=trade_date::text
      AND close_price>0 AND extract(isodow FROM trade_date) BETWEEN 1 AND 5
      AND (e->>'fetchedAt')::timestamptz<=now()
      AND (e->>'close')::numeric=close_price AND (e->>'cap')::numeric IS NOT DISTINCT FROM market_cap
      AND (t->>'3')::numeric=close_price AND left(t->>'30',8)=to_char(trade_date,'YYYYMMDD')
      AND substring(t->>'30',9,2)::int>=15 AND t->>'82'='CNY'
      AND (r->>'REPORTDATE')::date=report_date AND (b->>'REPORT_DATE')::date=report_date AND balance_date=report_date
      AND (r->>'NOTICE_DATE')::date BETWEEN report_date AND trade_date
      AND (b->>'NOTICE_DATE')::date BETWEEN report_date AND trade_date
      AND coalesce((r->>'UPDATE_DATE')::date,report_date)<=trade_date
      AND coalesce((b->>'UPDATE_DATE')::date,balance_date)<=trade_date
      AND (sales IS NULL OR right(report_date::text,5)='12-31' OR
        ((e#>>'{ttm,1,date}')::date=date_trunc('year',report_date)-interval '1 day'
        AND (e#>>'{ttm,2,date}')::date=report_date-interval '1 year'))
    ) AS coherent
  FROM x
), per_value AS (
  SELECT symbol, trade_date, field, observed, round(expectation,4) AS expected,
    (coherent AND total>=floated AND floated>0 AND abs(total*close_price-cap)<=500000
      AND abs(floated*close_price-circ)<=500000 AND cap=market_cap*10000) AS coherent,
    (e->'missing'->>field IS NOT NULL) AS explained
  FROM inputs CROSS JOIN LATERAL (VALUES
    ('roe',roe,(r->>'WEIGHTAVG_ROE')::numeric),
    ('eps',eps,(r->>'BASIC_EPS')::numeric),
    ('revenue_growth',revenue_growth,(r->>'YSTZ')::numeric),
    ('profit_growth',profit_growth,(r->>'SJLTZ')::numeric),
    ('roa',roa,CASE WHEN assets>0 THEN (r->>'PARENT_NETPROFIT')::numeric/assets*100 END),
    ('debt_to_equity',debt_to_equity,CASE WHEN assets>0 THEN liabilities/assets*100 END),
    ('ps_ratio',ps_ratio,CASE WHEN sales>0 THEN cap/sales END),
    ('dividend_yield',dividend_yield,dps/nullif(close_price,0)*100),
    ('circulating_market_cap',circulating_market_cap,circ),
    ('total_shares',total_shares,total), ('float_shares',float_shares,floated)
  ) AS audit(field,observed,expectation)
)
SELECT field,trade_date::text AS trade_date,count(*) AS universe,count(observed) AS available,
  count(*) FILTER(WHERE observed IS NULL) AS missing,
  count(*) FILTER(WHERE observed=0) AS zeros,count(*) FILTER(WHERE observed<0) AS negative,
  count(*) FILTER(WHERE observed IS DISTINCT FROM expected) AS mismatch,
  count(*) FILTER(WHERE coherent IS NOT TRUE) AS incoherent,
  count(*) FILTER(WHERE explained<>(observed IS NULL)) AS reasons_wrong
FROM per_value GROUP BY field, trade_date ORDER BY field;
