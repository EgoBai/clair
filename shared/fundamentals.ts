// 两套筛选、研究引用和 AI 共用的 v3 字段。键保留已保存模板的拼写。
const income='RPT_LICO_FN_CPD.';
const balance='RPT_DMSK_FN_BALANCE.';
export const fundamentals = {
  roe:['加权净资产收益率','%','ROE','财务',income+'WEIGHTAVG_ROE','本期累计，未年化'],
  roa:['归母净利润/期末总资产（未年化）','%','Parent profit / end assets','财务',income+'PARENT_NETPROFIT 与 '+balance+'TOTAL_ASSETS','归母净利润 ÷ 同期期末总资产 × 100'],
  eps:['基本每股收益','元/股','Basic EPS','财务',income+'BASIC_EPS','本期累计，非稀释口径'],
  debt_to_equity:['资产负债率','%','Debt / assets','财务',balance+'TOTAL_LIABILITIES 与 TOTAL_ASSETS','总负债 ÷ 同期总资产 × 100'],
  revenue_growth:['营业总收入同比','%','Revenue YoY','财务',income+'YSTZ','本期累计对上年同期'],
  profit_growth:['归母净利润同比','%','Parent profit YoY','财务',income+'SJLTZ','本期累计对上年同期'],
  ps_ratio:['市销率（TTM）','倍','P/S (TTM)','估值','daily_quotes.market_cap 与 '+income+'TOTAL_OPERATE_INCOME','当日总市值（万元转元）÷ 近十二个月营业总收入'],
  dividend_yield:['近一年税前股息率','%','Trailing cash yield','财务','RPT_SHAREBONUS_DET.PRETAX_BONUS_RMB 与 daily_quotes.close_price','截至行情日近一年实施除权的每十股税前现金合计 ÷ 10 ÷ 收盘价 × 100，涉及送转时停用'],
  circulating_market_cap:['流通市值','元','Float market cap','市值','腾讯 qt[44]','同日流通市值，亿元乘一亿'],
  float_shares:['流通股本','股','Float shares','股本','腾讯 qt[72]','以股为单位，同日流通市值和价格交叉核对'],
  total_shares:['总股本','股','Total shares','股本','腾讯 qt[73]','以股为单位，同日总市值和价格交叉核对'],
} as const;
export type FundamentalKey=keyof typeof fundamentals;
export const fundamentalKeys=Object.keys(fundamentals) as FundamentalKey[];
export interface FundamentalEvidence {
  id:string;
  tradeDate:string;
  close:number;
  capWan:number|null;
  reportDate:string|null;
  balanceDate:string|null;
  disclosedOn:string|null;
  balanceDisclosedOn:string|null;
  revisedOn:string|null;
  quotedAt:string|null;
  fetchedAt:string;
  values:Record<FundamentalKey,number|null>;
  inputs:Partial<Record<FundamentalKey,string>>;
  missing:Partial<Record<FundamentalKey,string>>;
  revenuePeriods:Array<{date:string;notice:string;revision:string|null;sales:number|null}|null>;
  distributions:Array<{date:string;notice:string;cashPerTen:number|null}>;
}
export function fundamentalDates(e:FundamentalEvidence,k:FundamentalKey) {
  if (k==='dividend_yield') return e.distributions.map(d=>d.date+' 除权，'+d.notice+' 公告').join('、');
  if (['float_shares','total_shares','circulating_market_cap'].includes(k)) return '报价日 '+e.tradeDate;
  const report='报告期 '+(e.reportDate || '未知')+'，披露 '+(e.disclosedOn || '未知');
  const bs='资产负债表 '+(e.balanceDate || '缺失')+'，披露 '+(e.balanceDisclosedOn || '未知');
  if (k==='debt_to_equity') return bs;
  if (k==='roa') return report+'，'+bs;
  if (k==='ps_ratio') return '行情日 '+e.tradeDate+'，营收期次 '+e.revenuePeriods.map(r=>r ? r.date+'（披露 '+r.notice+'）' : '缺期').join('、');
  return report;
}
