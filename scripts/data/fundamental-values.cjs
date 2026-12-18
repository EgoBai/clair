'use strict';
const Decimal = require('decimal.js').clone({precision:36,rounding:4});
const quotient = (n,d,m=1) => new Decimal(n).times(m).div(d).toDecimalPlaces(4).toNumber();
// 纯函数。比较口径和精度须与 backend/eval/fundamental-audit.sql 独立对照。
function number(v) {
  if (typeof v !== 'number' && (typeof v !== 'string' || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(v.trim()))) return null;
  return Number.isFinite(Number(v)) ? Number(v) : null;
}
function day(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d( 00:00:00)?$/.test(value)) return null;
  const d = value.slice(0,10);
  return Number.isFinite(Date.parse(d)) && new Date(d).toISOString().startsWith(d) ? d : null;
}
function yearBefore(date) {
  return String(Number(date.slice(0,4))-1) + (date.endsWith('02-29') ? '-02-28' : date.slice(4));
}
function disclosed(row, date) {
  const period = day(row.REPORTDATE || row.REPORT_DATE);
  const notice = day(row.NOTICE_DATE);
  const revision = row.UPDATE_DATE == null ? notice : day(row.UPDATE_DATE);
  return period && /-(03-31|06-30|09-30|12-31)$/.test(period)
    && notice && notice >= period && notice <= date && revision && revision >= period && revision <= date;
}
function statements(reports, balances, date) {
  const rows = reports.filter(r=>disclosed(r,date)).sort((a,b)=>b.REPORTDATE.localeCompare(a.REPORTDATE));
  const report = rows[0] || null;
  const period = day(report?.REPORTDATE);
  const balance = period && balances.find(r=>disclosed(r,date) && day(r.REPORT_DATE)===period) || null;
  const ttm = [];
  if (period) {
    ttm.push(report);
    if (!period.endsWith('12-31')) {
      const previous = yearBefore(period);
      for (const d of [previous.slice(0,4)+'-12-31',previous]) {
        ttm.push(rows.find(r=>day(r.REPORTDATE)===d) || null);
      }
    }
  }
  const sales = ttm.map(r=>number(r?.TOTAL_OPERATE_INCOME));
  const revenue = !sales.length || sales.includes(null) ? null :
    sales.length===1 ? sales[0] : new Decimal(sales[0]).plus(sales[1]).minus(sales[2]).toNumber();
  return {report,period,balance,ttm,revenue};
}

function checkQuote(q, stock) {
  const stamp = q?.[30];
  const price = number(q?.[3]);
  const total = number(q?.[73]);
  const float = number(q?.[72]);
  const cap = number(q?.[45]);
  const circulating = number(q?.[44]);
  const error = reason=>({reason,price:null,total:null,float:null,market:null,circulating:null});
  if (!stock.close) return error('基准日无收盘价');
  if (!stamp || !/^\d{8}(?:1[5-9]|2[0-3])[0-5]\d[0-5]\d$/.test(stamp)
    || stamp.slice(0,8)!==stock.day.replaceAll('-','')) return error('无同日收盘后报价');
  if (q[82]!=='CNY' || !(price>0) || price!==stock.close) return error('币种或收盘价不一致');
  // 亿元列保留两位小数。按直接报出的股数与同日收盘价交叉核对，不由舍入市值倒算股本。
  const agrees = (shares,yi)=>Number.isSafeInteger(shares) && shares>0 && yi>0
    && Math.abs(shares*price-yi*1e8)<=500000.01;
  const totalOk = agrees(total,cap) && stock.cap>0 && Math.abs(stock.cap*1e4-cap*1e8)<1;
  const floatOk = totalOk && agrees(float,circulating) && float<=total;
  return {price,total:totalOk?total:null,float:floatOk?float:null,market:totalOk?stock.cap*1e4:null,
    circulating:floatOk?Math.round(circulating*1e8):null,
    reason:!totalOk?'总股本、收盘价与市值无法互证':!floatOk?'流通股本和市值无法互证':null};
}

function cashYield(events, date, price) {
  const selected = events.filter(r=>day(r.EX_DIVIDEND_DATE)>yearBefore(date) && day(r.EX_DIVIDEND_DATE)<=date);
  if (!(price>0) || !selected.length) return null;
  let cash = new Decimal(0);
  for (const r of selected) {
    const notice = day(r.NOTICE_DATE);
    const amount = number(r.PRETAX_BONUS_RMB);
    if (!notice || notice > day(r.EX_DIVIDEND_DATE) || r.ASSIGN_PROGRESS!=='实施分配'
      || amount===null || amount<0 || (r.BONUS_IT_RATIO!=null && number(r.BONUS_IT_RATIO)!==0)) return null;
    cash = cash.plus(amount);
  }
  return quotient(cash,price,10); // 元/10股 → 元/股，再转百分数
}
function compute(stock, reports, balances, dividends, quote) {
  const {day:date,symbol}=stock;
  const {report,period,balance,ttm,revenue}=statements(reports,balances,date);
  const {market,price,circulating,float,total,reason}=checkQuote(quote,stock);
  const assets=number(balance?.TOTAL_ASSETS);
  const liabilities=number(balance?.TOTAL_LIABILITIES);
  const profit=number(report?.PARENT_NETPROFIT);
  const values={
    roe:number(report?.WEIGHTAVG_ROE),
    roa:assets>0 && profit!==null ? quotient(profit,assets,100) : null,
    debt_to_equity:assets>0 && liabilities!==null && liabilities>=0 ? quotient(liabilities,assets,100) : null,
    eps:number(report?.BASIC_EPS),
    revenue_growth:number(report?.YSTZ),
    profit_growth:number(report?.SJLTZ),
    ps_ratio:market>0 && revenue>0 ? quotient(market,revenue) : null,
    dividend_yield:cashYield(dividends,date,price),
    circulating_market_cap:circulating,
    float_shares:float,total_shares:total,
  };
  const missing={};
  for (const [field,v] of Object.entries(values)) {
    if (v!==null && Number.isFinite(v)) {
      values[field]=new Decimal(v).toDecimalPlaces(4).toNumber();
      continue;
    }
    values[field]=null;
    const reportReason=report?'本期未披露有效值':'无可核实披露日的财报';
    const balanceReason=!balance?'缺少已披露的同期资产负债表':'分子缺失或期末资产无效';
    missing[field]=({
      roa:balanceReason, debt_to_equity:balanceReason,
      ps_ratio:market ? '近十二个月营收缺期或非正' : reason,
      dividend_yield:price ? '近一年无可核实实施记录、金额缺失或涉及送转' : reason,
      float_shares:reason,total_shares:reason,circulating_market_cap:reason,
    })[field] || reportReason;
  }
  return {stock_id:stock.id,report_date:period,balance_date:day(balance?.REPORT_DATE),...values,
    evidence:{version:3,symbol,date,close:stock.close,cap:stock.cap,quote:quote||null,report,balance,
      ttm:ttm.map(r=>r && ({date:day(r.REPORTDATE),notice:day(r.NOTICE_DATE),revision:day(r.UPDATE_DATE),
        sales:r.TOTAL_OPERATE_INCOME})),dividends,missing}};
}
module.exports={day,number,yearBefore,compute,statements,checkQuote,cashYield};
