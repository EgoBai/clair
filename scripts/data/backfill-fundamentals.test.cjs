const {test}=require('node:test');
const assert=require('node:assert/strict');
const {compute,number,day,statements,checkQuote,cashYield}=require('./fundamental-values.cjs');
const {rejectFutureDisclosures}=require('./backfill-fundamentals.cjs');
const stock={id:1,symbol:'000061.SZ',day:'2026-12-16',cap:1060000,close:5.34};
const qt={3:'5.34',30:'20261216161436',44:'95.82',45:'106.00',72:'1794313488',73:'1984961198',82:'CNY'};
const event={EX_DIVIDEND_DATE:'2026-06-26',NOTICE_DATE:'2026-06-22',ASSIGN_PROGRESS:'实施分配',PRETAX_BONUS_RMB:0.6};
const income={REPORTDATE:'2026-09-30',NOTICE_DATE:'2026-10-31',PARENT_NETPROFIT:8,SJLTZ:-12,YSTZ:0,TOTAL_OPERATE_INCOME:50};
const balance={REPORT_DATE:income.REPORTDATE,NOTICE_DATE:income.NOTICE_DATE,TOTAL_ASSETS:200,TOTAL_LIABILITIES:50};
const make=(r=income,b=balance,q=qt)=>compute(stock,[r],[b],[event],q);

test('回放拒绝行情日后的财报披露',()=>{
  assert.throws(() => rejectFutureDisclosures({date:'2026-12-18',reports:[{REPORTDATE:'2026-09-30',NOTICE_DATE:'2026-12-19'}],balances:[]}), /行情日后的财报披露/);
  assert.doesNotThrow(() => rejectFutureDisclosures({date:'2026-12-18',reports:[{REPORTDATE:'2026-12-31',NOTICE_DATE:'2026-12-19'}],balances:[]}));
});
test('抓取超时与重试可由环境调优，非法值在启动时拒绝',()=>{
  const mod=require.resolve('./backfill-fundamentals.cjs');
  const run=(env)=>require('node:child_process').spawnSync(process.execPath,['-e',`require(${JSON.stringify(mod)})`],{env:{...process.env,...env},encoding:'utf8'});
  assert.equal(run({CLAIR_FUNDAMENTALS_FETCH_TIMEOUT_MS:'30000',CLAIR_FUNDAMENTALS_FETCH_RETRIES:'4'}).status,0);
  const bad=run({CLAIR_FUNDAMENTALS_FETCH_TIMEOUT_MS:'999999'});
  assert.notEqual(bad.status,0);
  assert.match(bad.stderr,/参数无效/);
  assert.notEqual(run({CLAIR_FUNDAMENTALS_FETCH_RETRIES:'-1'}).status,0);
});
test('未知、非法值、非日历日都不能入选，零和负值保留',()=>{
  for(const v of [null,undefined,true,'',' ','0x1','90%','1亿元',NaN,Infinity]) assert.equal(number(v),null);
  assert.equal(day('2026-02-30'),null);
  assert.equal(make().profit_growth,-12);
  assert.equal(make().revenue_growth,0);
  assert.equal(make({...income,BASIC_EPS:'0'}).eps,0);
  assert.equal(make({...income,SJLTZ:' '}).profit_growth,null);
  assert.equal(make({...income,NOTICE_DATE:'2026-12-17'}).profit_growth,null);
  assert.equal(make({...income,UPDATE_DATE:'2026-12-17'}).profit_growth,null);
  assert.equal(make({...income,NOTICE_DATE:null}).profit_growth,null);
});
test('资产负债率和归母利润除以同期期末资产，拒绝未来披露和错期',()=>{
  assert.equal(make().debt_to_equity,25);
  assert.equal(make().roa,4);
  assert.equal(make({...income,PARENT_NETPROFIT:-8}).roa,-4);
  for (const delta of [{REPORT_DATE:'2026-06-30'},{TOTAL_ASSETS:0},{NOTICE_DATE:'2026-12-17'}]) {
    const r=make(income,{...balance,...delta});
    assert.equal(r.roa,null);
    assert.equal(r.debt_to_equity,null);
  }
});
test('只用紧邻上年同期和上一年年报，混序、缺期和非正分母',()=>{
  const past={REPORTDATE:'2025-09-30',NOTICE_DATE:'2025-10-30',TOTAL_OPERATE_INCOME:45};
  const annual={REPORTDATE:'2025-12-31',NOTICE_DATE:'2026-04-30',TOTAL_OPERATE_INCOME:80};
  const s=statements([past,income,annual],[balance],stock.day);
  assert.equal(s.revenue,85);
  assert.equal(statements([annual],[],stock.day).revenue,80);
  assert.equal(statements([income,past,{...annual,REPORTDATE:'2024-12-31'}],[],stock.day).revenue,null);
  assert.equal(compute(stock,[annual,past,{...income,TOTAL_OPERATE_INCOME:-35}],[],[],qt).ps_ratio,null);
  assert.equal(make().ps_ratio,null);
  assert.equal(compute(stock,[income,past,annual],[],[],qt).ps_ratio,124705882.3529);
});
test('原始股数与日期、价格、亿元、万元互证，不以舍入市值倒算',()=>{
  const r=make();
  assert.equal(r.float_shares,1794313488);
  assert.equal(r.total_shares,1984961198);
  assert.equal(r.circulating_market_cap,9582000000);
  for (const delta of [{30:'20261216145800'},{30:'20261215161500'},{3:'5.3'},{82:'USD'},{73:null},{45:'1060000'}])
    assert.equal(checkQuote({...qt,...delta},stock).total,null);
  assert.equal(checkQuote({...qt,72:'2000000000'},stock).float,null);
  assert.equal(checkQuote(qt,{...stock,cap:106}).total,null);
});
test('股息按过去一年实施除权的每十股税前元，空不作零，半入与送转',()=>{
  const y=(events,price=5.34)=>cashYield(events,stock.day,price);
  assert.equal(y([event]),1.1236);
  assert.equal(y([{...event,PRETAX_BONUS_RMB:1.47}],4.48),3.2813);
  assert.equal(y([{...event,PRETAX_BONUS_RMB:0}]),0);
  assert.equal(y([]),null);
  for(const delta of [{EX_DIVIDEND_DATE:'2025-12-16'},{EX_DIVIDEND_DATE:'2026-12-17'},
    {BONUS_IT_RATIO:2},{ASSIGN_PROGRESS:'预案'},{PRETAX_BONUS_RMB:null}])
    assert.equal(y([{...event,...delta}]),null);
  assert.equal(make({...income,ZXGXL:66}).dividend_yield,1.1236);
});
