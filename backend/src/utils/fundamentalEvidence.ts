import type { Knex } from 'knex';
import { quoteNumber } from './quoteNumber';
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

/**
 * <=3 交易日错期安全降级专用 JOIN（M2）：
 * 仅按目标快照日 `snapshotDate` 对应 `daily_quotes dq_f` 的收盘价与市值互证，
 * 严禁拿当日 `dq` 的最新股价去重算旧财报估值冒充同日口径。
 */
export function buildPriorAlignedFundamentalJoin(snapshotDate: string): string {
  if (!quoteTradingDate(snapshotDate)) {
    throw new Error(`非法快照日期: ${snapshotDate}`);
  }
  return `
  LEFT JOIN daily_quotes dq_f ON dq_f.stock_id = s.id AND dq_f.trade_date = '${snapshotDate}'::date
  ${fundamentalJoin.replace(/\bdq\./g, 'dq_f.')}`;
}

// dq 是所有条件、覆盖量、排序、技术指标与证据共用的交易日。
// 旧日筛选另取最新行情作展示，绝不让最新报价参与筛选。
export function screeningQuoteJoin(priorDate: string | null = null): string {
  const latest = '(SELECT MAX(trade_date) FROM daily_quotes)';
  if (!priorDate) return `JOIN daily_quotes dq ON dq.stock_id = s.id AND dq.trade_date = ${latest}
      AND dq.trade_date <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date`;
  if (!quoteTradingDate(priorDate)) throw Error('非法筛选日期');
  return `JOIN daily_quotes dq_latest ON dq_latest.stock_id = s.id AND dq_latest.trade_date = ${latest}
      AND dq_latest.trade_date <= (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Shanghai')::date
    JOIN daily_quotes dq ON dq.stock_id = s.id AND dq.trade_date = '${priorDate}'::date`;
}

export function screeningColumns(columns: string[], prior: boolean, available: Set<string>) {
  if (!prior) return columns;
  return [
    ...columns,
    ...['high_price','low_price','open_price'].filter(k=>available.has(k)).map(k=>'dq.'+k),
    'dq_latest.trade_date as latest_date', 'dq_latest.close_price as latest_price',
  ];
}

export function screeningQuote(row: Record<string,unknown>) {
  const price = quoteNumber(row.price);
  const cap = quoteNumber(row.market_cap);
  return {
    tradeDate: quoteTradingDate(row.trade_date), price, peRatio: quoteNumber(row.pe_ratio), pbRatio: quoteNumber(row.pb_ratio),
    marketCap: cap === null ? null : Math.round(cap * 10000), turnover: quoteNumber(row.turnover),
    turnoverRate: quoteNumber(row.turnover_rate), volume: quoteNumber(row.volume), amplitude: quoteNumber(row.amplitude),
    highPrice: quoteNumber(row.high_price), lowPrice: quoteNumber(row.low_price), openPrice: quoteNumber(row.open_price),
    changePercent: quoteNumber(row.change_percent),
  };
}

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
export async function coverageFor<T extends {f:Set<string>;dq:Set<string>;ti?:Set<string>|null}>(
  query:Knex.QueryBuilder, schema:T, mapping:Record<string,string>, conditions:{field:string}[], prior = false,
) {
  const fields=[...new Set(conditions.map(c=>c.field))].filter(k=>{
    const c=mapping[k];
    if (c?.startsWith('dq.')) return schema.dq.has(c.slice(3));
    if (c?.startsWith('ti.')) return schema.ti?.has(c.slice(3)) === true;
    return c?.startsWith('f.') && evidenceColumns.every(col=>schema.f.has(col)) && schema.f.has(c.slice(2));
  });
  const counts:Record<string,string>={universe:'*'};
  for (const k of fields) counts[k]=mapping[k];
  const aggregate=query.clone().clearSelect().clearOrder().count(counts);
  if (aggregate.client) {
    const version=(evidenceColumns.every(k=>schema.f.has(k)) ? " || coalesce(f.evidence_id,'-')" : '') +
      (prior ? " || '/' || dq_latest.xmin::text" : '') +
      (schema.ti ? " || '/' || coalesce(ti.xmin::text,'-')" : '');
    aggregate.select(aggregate.client.raw(`md5(string_agg(s.id::text || '/' || dq.xmin::text ${version}, ',' ORDER BY s.id)) AS batch`));
  }
  const row=await aggregate.first();
  const valid:Record<string,number>={};
  const universe=Number(row?.universe || 0);
  // 只修改本次快照的可用列。一次全空不应永久污染缓存中的表结构。
  const available={...schema,dq:new Set(schema.dq),f:new Set(schema.f),
    ...(schema.ti ? {ti:new Set(schema.ti)} : {})};
  for (const k of fields) {
    if (row?.[k]===undefined) continue;
    valid[k]=Number(row[k]);
    // LEFT JOIN 无行与有行全 NULL 的计数相同。0 是有效数值，空总体不能推断字段缺失。
    if (universe>0 && valid[k]===0) {
      const [table,col]=mapping[k].split('.');
      if (table==='ti') available.ti?.delete(col);
      else (table==='dq'?available.dq:available.f).delete(col);
    }
  }
  const empty=universe>0 ? Object.keys(valid).filter(k=>valid[k]===0) : [];
  return {available,empty,coverage:{batch:row?.batch,universe,valid}};
}

// 有值但覆盖不全的字段仍参与筛选。各字段的分母是筛选前的同一总体，
// 不能相加或当作多条件交集。全空交给现有 AND / OR 逻辑判断。
export function applyFieldCoverage(
  coverage: { universe: number; valid: Record<string, number> },
  honesty: { dataSource: string; unavailableReason?: string },
) {
  const { universe, valid } = coverage;
  const limited = Object.entries(valid).filter(([, n]) => n > 0 && n < universe);
  if (!limited.length || (honesty.dataSource !== 'real' && honesty.dataSource !== 'partial')) return;

  const samples = limited.map(([field, count]) => {
    const key = fundamentalKeys.find(k => k === field);
    return (key ? fundamentals[key][0] : field) + ' ' + count + '/' + universe;
  });
  honesty.dataSource = 'partial';
  honesty.unavailableReason = [
    honesty.unavailableReason,
    '有效样本为' + samples.join('、') + '。部分股票缺少数据，结果仅反映可核验的范围。',
  ].filter(Boolean).join(' ');

  // 仅包含字段映射表中的键及计数，便于 CSV 下载方直接核对。
  return limited.map(([field, count]) => field + '=' + count + '/' + universe).join(' ');
}
