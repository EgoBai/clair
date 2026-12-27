const {test}=require('node:test');
const assert=require('node:assert/strict');
const {compute,number,day,statements,checkQuote,cashYield}=require('./fundamental-values.cjs');
const {rejectFutureDisclosures,quarantineFutureDisclosures,fetchAllPages,resolvePsqlBin}=require('./backfill-fundamentals.cjs');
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

test('PIT 隔离仅剔除未来 NOTICE_DATE/UPDATE_DATE 行，其余公开版本保留',()=>{
  const res=quarantineFutureDisclosures({
    date:'2026-12-25',
    reports:[
      {SECUCODE:'000061.SZ',REPORTDATE:'2026-09-30',NOTICE_DATE:'2026-10-31',UPDATE_DATE:'2026-12-26'},
      {SECUCODE:'000061.SZ',REPORTDATE:'2026-06-30',NOTICE_DATE:'2026-08-25',UPDATE_DATE:'2026-08-26'},
    ],
    balances:[
      {SECUCODE:'000061.SZ',REPORT_DATE:'2026-09-30',NOTICE_DATE:'2026-12-26'},
    ],
  });
  assert.equal(res.quarantined.length,2);
  assert.equal(res.cleanInput.reports.length,1);
  assert.equal(res.cleanInput.reports[0].REPORTDATE,'2026-06-30');
  assert.equal(res.cleanInput.balances.length,0);
});

test('fetchAllPages 无版本中断后整批重读且 resolvePsqlBin 优先读 PSQL_BIN',async ()=>{
  const fs=require('node:fs');
  const os=require('node:os');
  const path=require('node:path');
  assert.equal(typeof resolvePsqlBin(),'string');
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'clair-bf-ckpt-'));
  try {
    let p1=0,p2=0;
    const fetcher=async (_rn,_c,_f,_sc,_st,_ps,p)=>{
      if(p===1){p1++;return {rows:[{SECUCODE:'000001.SZ',REPORTDATE:'2026-09-30'}],pages:2,count:2};}
      p2++;
      if(p2===1) throw new Error('timeout');
      return {rows:[{SECUCODE:'000002.SZ',REPORTDATE:'2026-09-30'}],pages:2,count:2};
    };
    await assert.rejects(()=>fetchAllPages('ind','RPT','SECUCODE','()','SECUCODE','1',{checkpointDir:dir,pageFetcher:fetcher}),/分页不完整/);
    const rows=await fetchAllPages('ind','RPT','SECUCODE','()','SECUCODE','1',{checkpointDir:dir,pageFetcher:fetcher});
    assert.equal(p1,2);
    assert.equal(p2,2);
    assert.equal(rows.length,2);
  } finally {
    fs.rmSync(dir,{recursive:true,force:true});
  }
});

const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');

function isolated(t) {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'clair-m2-test-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  return dir;
}
function batch(dir, tag, opts={}) {
  const calls=[];
  const run=()=>fetchAllPages('ind',opts.name || 'RPT','SECUCODE'+(opts.extra || ''),opts.filter || 'A',
    opts.sort || 'REPORTDATE',opts.order || '-1',{
      checkpointDir:dir, tradeDate: opts.day || '2026-12-24', pageSize:opts.size || 500,
      pageFetcher:async (_name,_cols,_filter,_sort,_order,size,page)=>{
        calls.push(page);
        if(page===opts.fail) throw Error('This operation was aborted');
        const count=1001;
        const rows=Array.from({length:Math.min(size,count-(page-1)*size)},(_,i)=>({
          SECUCODE:String((page-1)*size+i).padStart(6,'0')+'.SZ', REPORTDATE:'2026-09-30', tag
        }));
        return {rows,count,pages:Math.ceil(count/size)};
      }
    });
  return {calls,run};
}

test('同条件无源版本中断后安全重读，跨日、异查询及分页变化隔离同一目录',async t=>{
  const dir=isolated(t);
  await assert.rejects(batch(dir,'A',{fail:2}).run,/分页不完整/);
  const retry=batch(dir,'A');
  const rows=await retry.run();
  assert.deepEqual(retry.calls.sort(),[1,2,3]);
  assert.equal(new Set(rows.map(r=>r.SECUCODE)).size,1001);
  const replay=batch(dir,'A');
  assert.deepEqual(await replay.run(),rows);
  assert.deepEqual(replay.calls,[]);
  for (const delta of [{day:'2026-12-25'},{name:'R2'},{extra:',REPORTDATE'},{filter:'B'},
    {sort:'SECUCODE'},{order:'1'},{size:400}]) {
    await batch(dir,'A').run();
    const next=batch(dir,'B',delta);
    const fresh=await next.run();
    assert.equal(fresh.length,1001);
    assert.ok(fresh.every(r=>r.tag==='B'), JSON.stringify(delta));
    assert.equal(next.calls.length,3);
  }
});

test('中断后换过滤条件不能把旧 1/3 页与新 2 页拼到一起',async t=>{
  const dir=isolated(t);
  await assert.rejects(batch(dir,'A',{fail:2}).run,/分页不完整/);
  const next=batch(dir,'B',{filter:'B'});
  const rows=await next.run();
  assert.equal(rows.filter(r=>r.tag==='B').length,1001);
  assert.deepEqual(next.calls.sort(),[1,2,3]);
});

test('无指纹、损坏或内容被替换的首页必须使旧批次后续页失效',async t=>{
  for(const broken of ['{', JSON.stringify({pages:3,count:1001,rows:[{SECUCODE:'OLD'}]}), null]) {
    const dir=isolated(t);
    await batch(dir,'A').run();
    const first=path.join(dir,fs.readdirSync(dir).find(f=>/^ind-[a-f0-9]{64}$/.test(f)),'ind-p1.json');
    fs.writeFileSync(first,broken ?? fs.readFileSync(first,'utf8').replace('"tag":"A"','"tag":"X"'));
    const next=batch(dir,'B');
    const rows=await next.run();
    assert.equal(rows.filter(r=>r.tag==='B').length,1001);
    assert.deepEqual(next.calls.sort(),[1,2,3]);
  }
});

test('远端连接只显式启用，模拟进程的参数、失败输出及异常均不含连接信息',t=>{
  const dir=isolated(t);
  const fake=path.join(dir,'psql');
  const log=path.join(dir,'seen.json');
  const dbUrl='postgresql://m2_fixture:p%40ssword-marker@pg.invalid:5544/synthetic?sslmode=require';
  fs.writeFileSync(fake,`#!${process.execPath}
const e=process.env;
require('node:fs').writeFileSync(${JSON.stringify(log)}, JSON.stringify({
  args:process.argv.slice(2), inherited:!!e.DATABASE_URL, host:e.PGHOST, port:e.PGPORT, db:e.PGDATABASE,
  ssl:e.PGSSLMODE, credential:e.PGPASSWORD==='p@ssword-marker'
}));
console.error(${JSON.stringify(dbUrl)}, e.PGPASSWORD);
process.exit(19);
`,{mode:0o700});
  const run=(overrides={})=>require('node:child_process').spawnSync(process.execPath,
    [require.resolve('./backfill-fundamentals.cjs')],{encoding:'utf8',
      env:{PATH:process.env.PATH,PSQL_BIN:fake,DATABASE_URL:dbUrl,...overrides}});
  const reject=run();
  assert.notEqual(reject.status,0);
  assert.equal(fs.existsSync(log),false);
  const result=run({CLAIR_ALLOW_REMOTE_PG:'1'});
  assert.notEqual(result.status,0);
  const observed=JSON.parse(fs.readFileSync(log,'utf8'));
  assert.doesNotMatch(JSON.stringify(observed.args)+result.stderr+result.stdout+reject.stderr,/pg\.invalid|m2_fixture|ssword-marker|postgresql:\/\//);
  assert.equal(observed.inherited,false);
  assert.equal(observed.credential,true);
  assert.equal(observed.host,'pg.invalid');
  assert.equal(observed.port,'5544');
  assert.equal(observed.db,'synthetic');
  assert.equal(observed.ssl,'require');
  assert.match(result.stderr,/19/);
  const invalid=run({CLAIR_ALLOW_REMOTE_PG:'true',DATABASE_URL:dbUrl+'%ZZ'});
  assert.notEqual(invalid.status,0);
  assert.doesNotMatch(invalid.stderr,/pg\.invalid|ssword-marker|m2_fixture/);
});

test('收盘子进程只接受钉住的本地端点，读标的时先复核实例，凭据不出现在命令或错误',t=>{
  const dir=isolated(t);
  const fake=path.join(dir,'psql'),log=path.join(dir,'pin.json');
  fs.writeFileSync(fake,`#!${process.execPath}
const fs=require('node:fs'),e=process.env,input=fs.readFileSync(0,'utf8');
fs.writeFileSync(${JSON.stringify(log)},JSON.stringify({
  host:e.PGHOST,port:e.PGPORT,db:e.PGDATABASE,user:e.PGUSER,auth:e.PGPASSWORD==='m2-secret-fixture',
  argv:process.argv.slice(2),before:input.includes('pg_postmaster_start_time()') &&
  input.indexOf('pg_postmaster_start_time()')<input.indexOf('FROM stocks'),
  leaked:!!(e.DATABASE_URL||e.CLAIR_ALLOW_REMOTE_PG||e.CLAIR_LOCAL_PG_PIN),
}));
console.error(e.PGPASSWORD);
process.exit(17);
`,{mode:0o700});
  const env={PATH:process.env.PATH,PSQL_BIN:fake,PGHOST:'/private/tmp/m2-alt',PGPORT:'57469',
    PGDATABASE:'fixture',DB_NAME:'fixture',PGUSER:'m2_role',PGPASSWORD:'m2-secret-fixture',CLAIR_LOCAL_PG_PIN:'b'.repeat(32)};
  const invoke=delta=>require('node:child_process').spawnSync(process.execPath,
    [require.resolve('./backfill-fundamentals.cjs')],{env:{...env,...delta},encoding:'utf8'});
  for(const delta of [{PGHOST:'192.0.2.1'},{PGHOST:'/tmp,192.0.2.1'},{PGDATABASE:'unrelated'},{PGHOST:''},{PGUSER:''},
    {PGPORT:''},{PGPORT:'65536'},{PGHOST:'127.0.0.1',CLAIR_LOCAL_PG_PIN:''},{CLAIR_ALLOW_REMOTE_PG:'1'}]){
    assert.notEqual(invoke(delta).status,0);
    assert.equal(fs.existsSync(log),false);
  }
  for(const PGHOST of [env.PGHOST,'127.0.0.1','::1']){
    const result=invoke({PGHOST}),seen=JSON.parse(fs.readFileSync(log,'utf8'));
    assert.notEqual(result.status,0);
    assert.deepEqual({...seen,argv:undefined},{host:PGHOST,port:'57469',user:'m2_role',db:'fixture',auth:true,before:true,leaked:false,argv:undefined});
    assert.match(result.stderr,/状态 17/);
    assert.doesNotMatch(JSON.stringify(seen.argv)+result.stderr+result.stdout,/m2-secret-fixture|m2_role|57469|postgresql:\/\//);
  }
});

function changingFeed(dir, opts={}) {
  const calls=[];
  const run=()=>fetchAllPages(opts.label || 'ind','RPT','SECUCODE,REPORTDATE,BASIC_EPS',opts.filter || 'A','SECUCODE','1',{
    checkpointDir:dir, tradeDate:'2026-12-25', sourceVersion:opts.pin, requireFresh:opts.requireFresh,
    pageFetcher:async (_n,_c,_f,_sc,_st,size,p)=>{
      calls.push(p);
      if (p===opts.timeout) throw Error('This operation was aborted');
      const count=1501;
      const rows=Array.from({length:Math.min(size,count-(p-1)*size)},(_,i)=>({
        SECUCODE:String((p-1)*size+i+1).padStart(6,'0')+'.SZ',REPORTDATE:'2026-09-30',
        BASIC_EPS:opts.middle && p===2?3:1,
      }));
      if (p===2 && opts.fault==='duplicate') rows[0].SECUCODE='000001.SZ';
      if (p===2 && opts.fault==='short') rows.pop();
      return {rows,count,pages:4,sourceVersion:p===opts.changed?'other':opts.pin};
    },
  });
  return {run,calls};
}

test('无稳定版本的同查询中断后重取全部页，即使首页与尾页未变',async t=>{
  const dir=isolated(t);
  await assert.rejects(changingFeed(dir,{timeout:3}).run,/分页不完整/);
  const resumed=changingFeed(dir,{middle:true});
  const all=await resumed.run();
  assert.equal(all.length,1501);
  assert.equal(all.filter(r=>r.BASIC_EPS===3).length,500);
  assert.deepEqual(resumed.calls.sort(),[1,2,3,4]);
  assert.deepEqual(all,await changingFeed(isolated(t),{middle:true}).run());
  const replay=changingFeed(dir,{middle:true});
  assert.deepEqual(await replay.run(),all);
  assert.deepEqual(replay.calls,[]);
  const fresh=changingFeed(dir,{requireFresh:true});
  assert.equal((await fresh.run()).every(r=>r.BASIC_EPS===1),true);
  assert.deepEqual(fresh.calls.sort(),[1,2,3,4]);
});

test('短页或重复被拒后原目录可以恢复，不覆盖其他标签或同标签的另一查询',async t=>{
  for (const fault of ['duplicate','short']) {
    const dir=isolated(t);
    const controls=[{label:'bal'},{filter:'B'}];
    for (const opts of controls) await changingFeed(dir,opts).run();
    await assert.rejects(changingFeed(dir,{fault}).run,/分页不完整/);
    const fixed=changingFeed(dir,{middle:true});
    assert.equal((await fixed.run()).filter(r=>r.BASIC_EPS===3).length,500);
    assert.deepEqual(fixed.calls.sort(),[1,2,3,4]);
    for (const opts of controls) {
      const control=changingFeed(dir,opts);
      assert.ok((await control.run()).every(r=>r.BASIC_EPS===1));
      assert.deepEqual(control.calls,[]);
    }
  }
});

test('仅在每页确认同一不可变源版本时补缺，版本冲突须整批拒绝',async t=>{
  const dir=isolated(t);
  const pin='immutable-test-snapshot-1';
  await assert.rejects(changingFeed(dir,{pin,timeout:3}).run,/分页不完整/);
  const retry=changingFeed(dir,{pin});
  assert.equal((await retry.run()).length,1501);
  assert.deepEqual(retry.calls,[3]);
  const next='immutable-test-snapshot-2';
  await assert.rejects(changingFeed(dir,{pin:next,timeout:3}).run,/分页不完整/);
  await assert.rejects(changingFeed(dir,{pin:next,changed:3}).run,/分页不完整/);
  const recovered=changingFeed(dir,{pin:next,middle:true});
  assert.equal((await recovered.run()).filter(r=>r.BASIC_EPS===3).length,500);
  assert.deepEqual(recovered.calls.sort(),[1,2,3,4]);
});

test('已完成的无版本批次缺失中页时整批重读，保留旧格式证据和旁路文件',async t=>{
  const dir=isolated(t);
  const legacy=path.join(dir,'ind-p1.json');
  fs.writeFileSync(legacy,'{"count":2,"pages":2,"rows":[{"SECUCODE":"LEGACY"}]}');
  const raw=fs.readFileSync(legacy,'utf8');
  await changingFeed(dir).run();
  const scope=path.join(dir,fs.readdirSync(dir).find(name=>/^ind-[a-f0-9]{64}$/.test(name)));
  fs.writeFileSync(path.join(scope,'ind-p3.json'),'{');
  const retry=changingFeed(dir,{middle:true});
  const rows=await retry.run();
  assert.deepEqual(retry.calls.sort(),[1,2,3,4]);
  assert.equal(rows.filter(r=>r.BASIC_EPS===3).length,500);
  assert.equal(fs.readFileSync(legacy,'utf8'),raw);
});

test('调用方仅传版本名、来源不逐页确认时拒绝补缺',async t=>{
  const dir=isolated(t);
  const calls=[];
  const pageFetcher=async(_n,_c,_f,_s,_o,_size,p)=>{
    calls.push(p);
    return {rows:[{SECUCODE:'000001.SZ',REPORTDATE:'2026-09-30'}],count:1,pages:1};
  };
  await assert.rejects(fetchAllPages('ind','RPT','SECUCODE','()','SECUCODE','1',{
    checkpointDir:dir,sourceVersion:'not-confirmed',pageFetcher,
  }),/来源版本/);
  assert.deepEqual(calls,[1]);
  assert.deepEqual(fs.readdirSync(dir),[]);
});
