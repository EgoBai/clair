import type { Knex } from 'knex';
import { quoteTradingDate } from './tradingCalendar';
import { fundamentalKeys, fundamentalDates, fundamentals, type FundamentalEvidence } from '@shared/fundamentals';

// 缺元数据时不可用。缺某个数值列只停用该列。所有读取都从同一条已归档、可比的记录出发。
export const evidenceColumns=['stock_id','evidence_id','evidence','report_date','balance_date','updated_at','source'];
export const fundamentalJoin=`
  LEFT JOIN stock_fundamentals f ON f.stock_id = s.id
    AND f.evidence->>'version'='3' AND f.evidence->>'symbol'=s.symbol
    AND f.evidence->>'date'=dq.trade_date::text
    AND (f.evidence->>'close')::numeric=dq.close_price
    AND (f.evidence->>'cap')::numeric IS NOT DISTINCT FROM dq.market_cap
    AND f.report_date = f.balance_date
    AND (f.evidence->'report'->>'REPORTDATE')::date = f.report_date
    AND (f.evidence->'balance'->>'REPORT_DATE')::date = f.balance_date
    AND (f.evidence->'report'->>'NOTICE_DATE')::date >= f.report_date
    AND (f.evidence->'report'->>'NOTICE_DATE')::date <= dq.trade_date
    AND (f.evidence->'balance'->>'NOTICE_DATE')::date >= f.balance_date
    AND (f.evidence->'balance'->>'NOTICE_DATE')::date <= dq.trade_date
    AND (f.evidence->'report'->>'UPDATE_DATE' IS NULL
      OR (f.evidence->'report'->>'UPDATE_DATE')::date <= dq.trade_date)
    AND (f.evidence->'balance'->>'UPDATE_DATE' IS NULL
      OR (f.evidence->'balance'->>'UPDATE_DATE')::date <= dq.trade_date)
    AND (f.evidence->>'fetchedAt')::timestamptz<=CURRENT_TIMESTAMP
    AND dq.trade_date <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date
    AND f.evidence_id IS NOT NULL
`;

type Raw = {
  date:string; close:number; cap:number|null; fetchedAt:string; missing:FundamentalEvidence['missing'];
  report:Record<string,unknown> & {NOTICE_DATE?:string;UPDATE_DATE?:string} | null;
  balance:{NOTICE_DATE?:string;TOTAL_ASSETS?:number;TOTAL_LIABILITIES?:number}|null;
  quote:{30?:string;44?:string}|null;
  ttm:FundamentalEvidence['revenuePeriods'];
  dividends:Array<{EX_DIVIDEND_DATE:string;NOTICE_DATE:string|null;PRETAX_BONUS_RMB:number|null}>;
};
export function asEvidence(row:Record<string,unknown>,reportDate:string|null,balanceDate:string|null):FundamentalEvidence|null {
  const e=row.evidence as Raw | null;
  if (!e || typeof row.evidence_id!=='string') return null;
  const missing={...e.missing};
  const values={} as FundamentalEvidence['values'];
  for (const key of fundamentalKeys) {
    const v=row[key];
    values[key]=v!=null && String(v).trim() && Number.isFinite(Number(v)) ? Number(v) : null;
    if (values[key]===null && !missing[key]) missing[key]='当前列不可用';
  }
  const inputs:FundamentalEvidence['inputs']={};
  for (const k of fundamentalKeys) {
    if (values[k]==null) continue;
    const period=e.report, b=e.balance;
    switch (k) {
      case 'roa':inputs[k]=`${period?.PARENT_NETPROFIT} 元 ÷ ${b?.TOTAL_ASSETS} 元 × 100`;break;
      case 'debt_to_equity':inputs[k]=`${b?.TOTAL_LIABILITIES} 元 ÷ ${b?.TOTAL_ASSETS} 元 × 100`;break;
      case 'ps_ratio': {
        const sales=e.ttm.map(r=>r?.sales);
        const ttm=sales.length===1 ? sales[0] : `${sales[0]} + ${sales[1]} − ${sales[2]}`;
        inputs[k]=`${e.cap} 万元 × 10000 ÷（${ttm}）元`;break;
      }
      case 'dividend_yield':inputs[k]=`（${e.dividends.map(r=>r.PRETAX_BONUS_RMB).join(' + ')}）元 ÷ 10 ÷ ${e.close} 元 × 100`;break;
      case 'circulating_market_cap':inputs[k]=`${e.quote?.[44]} 亿元 × 100000000`;break;
      case 'total_shares':case 'float_shares':inputs[k]=`${values[k]} 股，核对价 ${e.close} 元`;break;
      default:{
        const field=fundamentals[k][4].split('.')[1];
        const raw=period?.[field];
        if (raw!=null) inputs[k]=String(raw)+fundamentals[k][1];
      }
    }
  }
  return {
    inputs,id:row.evidence_id,tradeDate:e.date,close:e.close,capWan:e.cap,reportDate,balanceDate,values,missing,
    disclosedOn:e.report?.NOTICE_DATE?.slice(0,10) || null,
    balanceDisclosedOn:e.balance?.NOTICE_DATE?.slice(0,10) || null,
    revisedOn:e.report?.UPDATE_DATE?.slice(0,10) || null,
    quotedAt:e.quote?.[30] || null, fetchedAt:e.fetchedAt, revenuePeriods:e.ttm,
    distributions:e.dividends.map(r=>({date:r.EX_DIVIDEND_DATE.slice(0,10),
      notice:r.NOTICE_DATE?.slice(0,10) || '未知',cashPerTen:r.PRETAX_BONUS_RMB})),
  };
}

export async function readEvidence(connection:Knex,stockId?:number,pinnedTradeDate?:string) {
  if (stockId==null || (pinnedTradeDate !== undefined && !quoteTradingDate(pinnedTradeDate))) return null;
  // 默认取当前股票自己的最新合法交易日。调用方已有报价时可传入同一日期，
  // 让行情与基本面快照共享一个 pin，避免全库最新日期或查询间竞态污染证据链。
  const quoteJoin = pinnedTradeDate
    ? 'JOIN daily_quotes dq ON dq.stock_id=s.id AND dq.trade_date = ?'
    : `JOIN daily_quotes dq ON dq.stock_id=s.id AND dq.trade_date=(
        SELECT max(dq_latest.trade_date)
        FROM daily_quotes dq_latest
        WHERE dq_latest.stock_id=s.id
          AND dq_latest.trade_date <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date
      )`;
  const bindings = pinnedTradeDate ? [pinnedTradeDate] : [];
  const row=await connection.from('stocks as s')
    .joinRaw(quoteJoin, bindings)
    .joinRaw(fundamentalJoin).where('s.id',stockId).where('s.is_active',true)
    .first('f.*',connection.raw('f.report_date::text AS period, f.balance_date::text AS balance_period'));
  return row && quoteTradingDate(row.evidence?.date) ? asEvidence(row,row.period,row.balance_period) : null;
}

export const noEvidence='无可核验的同日基本面快照，归母净利润同比等字段不可用。请说明证据不足，不可反推或编造。';
export function evidenceText(e:FundamentalEvidence|null) {
  if (!e) return noEvidence;
  return [
    `东方财富财报和分红、腾讯行情。证据 ${e.id}，行情日 ${e.tradeDate}，获取 ${e.fetchedAt}。仅用于本次快照，禁止历史回测。`,
    ...fundamentalKeys.map(k=>{
      const [name,unit,,,source,definition]=fundamentals[k];
      const value=e.values[k];
      return value==null ? `${name}不可用（${e.missing[k]}），禁止补算。` :
        `${name} ${value}${unit}，${fundamentalDates(e,k)}，来源：${source}。${definition}。`;
    }),
    '仅引用上述可用值并写明期次和字段来源，禁止由市盈率或总市值推算利润或其他缺失量。',
  ].join('\n');
}

export async function withSnapshot<T>(db:Knex,read:(conn:Knex)=>Promise<T>) {
  if (typeof db.transaction!=='function') return read(db);
  return db.transaction((trx:Knex.Transaction)=>read(trx),{isolationLevel:'repeatable read',readOnly:true});
}

// 基准日全体活跃报价为分母，条件应用前按列计数，避免把没有任何可用值误作无人命中。
export async function coverageFor<T extends {f:Set<string>;dq:Set<string>}>(
  query:Knex.QueryBuilder, schema:T, mapping:Record<string,string>, conditions:{field:string}[],
) {
  const fields=[...new Set(conditions.map(c=>c.field))].filter(k=>{
    const c=mapping[k];
    if (c?.startsWith('dq.')) return schema.dq.has(c.slice(3));
    return c?.startsWith('f.') && evidenceColumns.every(col=>schema.f.has(col)) && schema.f.has(c.slice(2));
  });
  const counts:Record<string,string>={universe:'*'};
  for (const k of fields) counts[k]=mapping[k];
  const aggregate=query.clone().clearSelect().clearOrder().count(counts);
  if (aggregate.client) {
    const version=evidenceColumns.every(k=>schema.f.has(k)) ? " || coalesce(f.evidence_id,'-')" : '';
    aggregate.select(aggregate.client.raw(`md5(string_agg(s.id::text || '/' || dq.xmin::text ${version}, ',' ORDER BY s.id)) AS batch`));
  }
  const row=await aggregate.first();
  const valid:Record<string,number>={};
  const available={...schema,dq:new Set(schema.dq),f:new Set(schema.f)};
  for (const k of fields) {
    if (row?.[k]===undefined) continue;
    valid[k]=Number(row[k]);
    if (valid[k]===0) {
      const [table,col]=mapping[k].split('.');
      (table==='dq'?available.dq:available.f).delete(col);
    }
  }
  const empty=Object.keys(valid).filter(k=>valid[k]===0);
  return {available,empty,coverage:{batch:row?.batch,universe:Number(row?.universe || 0),valid}};
}
