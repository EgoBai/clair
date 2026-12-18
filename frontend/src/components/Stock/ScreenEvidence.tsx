import React from 'react';
import { Link } from 'react-router-dom';
import { fundamentalDates, fundamentalKeys, fundamentals, type FundamentalEvidence, type FundamentalKey } from '@shared/fundamentals';

type Criterion={field:string;operator:string;value:number|number[]};
export interface ScreenInfo {
  conditions:Criterion[];
  coverage?:{universe:number;valid:Record<string,number>};
}
const labels:Record<string,[string,string]>={
  price:['收盘价','元'], market_cap:['总市值','元'], pe_ratio:['市盈率','倍'], pb_ratio:['市净率','倍'],
  change_percent:['涨跌幅','%'], volume:['成交量','手'], turnover:['成交额','元'],
  turnover_rate:['换手率','%'], amplitude:['振幅','%'],high_price:['最高价','元'],
  low_price:['最低价','元'],open_price:['开盘价','元'],
};
const operators:Record<string,string>={gt:'>',gte:'≥',lt:'<',lte:'≤',eq:'=',neq:'≠',between:'介于',in:'属于',not_in:'不属于'};
function label(key:string) {
  return fundamentalKeys.includes(key as FundamentalKey) ? fundamentals[key as FundamentalKey] : (labels[key] || [key,'']);
}
export function ScreenCoverage({info}:{info:ScreenInfo}) {
  if (!info.coverage) return null;
  const {universe,valid}=info.coverage;
  return <div style={{fontSize:13,lineHeight:1.8,marginBottom:8}}>
    有效样本（当日 {universe} 只） {Object.entries(valid).map(([k,n])=>label(k)[0]+' '+n+' / '+universe).join(' ')}
    <div style={{color:'var(--text-secondary)'}}>字段缺失时该条件不命中。股息率仅计入过去一年已实施、可按每股核对的税前现金分红，缺记录或涉及送转时留空。</div>
  </div>;
}

export function ScreenEvidence({symbol,name,raw,proof,conditions}:{symbol:string;name:string;
  raw:Record<string,unknown>;proof?:FundamentalEvidence|null;conditions:Criterion[]}) {
  const anchor=React.useRef<HTMLElement>(null);
  React.useEffect(()=>{anchor.current?.focus();anchor.current?.scrollIntoView?.({block:'start'});},[symbol]);
  return <section tabIndex={-1} ref={anchor} aria-label="命中证据"  style={{scrollMarginTop:76,border:'1px solid var(--border-subtle)',borderRadius:8,padding:14,marginBlock:12,overflowWrap:'anywhere'}}>
    <b>{name} · {symbol}</b> 行情日 {String(raw.tradeDate || '未知')}
    {proof && <div style={{marginTop:8}}><Link to={`/stocks/${symbol}?evidence=${proof.id}#stock-thesis`}>在观点卡引用这份快照</Link></div>}
    <ul style={{paddingInlineStart:20,lineHeight:1.9}}>
      {conditions.map(({field,operator,value},i)=>{
        const [title,unit]=label(field);
        const key=field.replace(/_(\w)/g,(_,c:string)=>c.toUpperCase());
        const n=proof && fundamentalKeys.includes(field as FundamentalKey) ? proof.values[field as FundamentalKey] : raw[key];
        return <li key={i}>{title} {typeof n==='number' ? n.toLocaleString('zh-CN',{maximumFractionDigits:6})+unit : '缺少可用值'} {operators[operator] || operator} {Array.isArray(value)?value.join(' 至 '):value.toLocaleString('zh-CN')}{unit}</li>;
      })}
    </ul>
    {proof ? <>
      <div style={{fontSize:12,color:'var(--text-secondary)'}}>证据 {proof.id.slice(0,12)} · 获取于 {new Date(proof.fetchedAt).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai'})}（上海）</div>
      {proof.values.dividend_yield!=null && <div style={{fontSize:13,marginTop:6}}>
        每十股税前派息 {proof.distributions.map(d=>d.cashPerTen+' 元（'+d.date+'）').join(' + ')}，收盘价 {proof.close} 元。
      </div>}
      <details style={{marginBlock:10}}><summary style={{cursor:'pointer'}}>核对 11 项基本面与缺失原因</summary>
        {fundamentalKeys.map(k=>{
          const [title,unit,,,source,definition]=fundamentals[k];
          return <div key={k} style={{marginBlock:10}}><strong>{title} {proof.values[k]==null?'— '+proof.missing[k]:proof.values[k].toLocaleString('zh-CN',{maximumFractionDigits:6})+unit}</strong>
            <div style={{fontSize:12,color:'var(--text-secondary)'}}>{fundamentalDates(proof,k)} · {definition} · {source}{proof.inputs?.[k] && <div>原始取值 {proof.inputs[k]}</div>}</div></div>;
        })}
      </details>
    </> : <span>缺少与当日行情一致的基本面证据，不能据此引用财务数值。</span>}
  </section>;
}
