#!/usr/bin/env node
// 仅本地 PostgreSQL。默认干跑 20 只，--limit 0 全部，--symbols=000061.SZ 指定，--apply 原子发布。
// 新库可用 --migrate 同步执行 008 迁移。统一冻结到库内最近行情日，禁止把本次可见的修订用于历史回测。
const fs = require('node:fs');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');

const PSQL = process.env.PSQL_BIN || '/opt/homebrew/opt/postgresql@15/bin/psql';
const DB = process.env.DB_NAME || 'clair';

// ---------- CLI ----------
const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f, d) => {
  const eq = argv.find((a) => a.startsWith(`${f}=`));
  if (eq) return eq.slice(f.length + 1);
  const i = argv.indexOf(f);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d;
};

const host = process.env.PGHOST || '/tmp';
if (!host.startsWith('/') || !/^\w+$/.test(DB)) throw Error('仅允许本机 Unix socket 和库名');
const APPLY = has('--apply');
// 干跑默认只抽 20 只（避免误触 5000+ 次外网请求）；--apply 不带 --limit 时默认全量
const LIMIT = Number(val('--limit', APPLY ? '0' : '20'));
const OFFSET = Number(val('--offset', '0'));
const CONCURRENCY = Math.max(1, Math.min(Number(val('--concurrency', '6')), 12));
const SLEEP_MS = Number(val('--sleep-ms', '20'));
const SYMBOLS_ARG = val('--symbols', '');
// 上游财报分页单页可能需要数秒；超时与重试允许按网络状况调优，默认值保持既有行为。
function envInt(name, fallback, min, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) throw Error(`${name} 参数无效`);
  return n;
}
const FETCH_RETRIES = envInt('CLAIR_FUNDAMENTALS_FETCH_RETRIES', 2, 0, 8);
const FETCH_TIMEOUT_MS = envInt('CLAIR_FUNDAMENTALS_FETCH_TIMEOUT_MS', 12000, 1000, 120000);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- DB helpers（与 scripts/data 其他脚本一致：psql CLI） ----------
function sql(q) {
  return execFileSync(PSQL, ['-X', '-w', '-h', host, '-d', DB, '-t', '-A', '-F', '|', '-c', q], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
}
function sqlExec(text) {
  return execFileSync(PSQL, ['-X', '-w', '-h', host, '-d', DB, '-v', 'ON_ERROR_STOP=1', '-q', '-f', '-'], {
    input: text,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
}

function loadTargets() {
  if (![LIMIT, OFFSET, CONCURRENCY, SLEEP_MS, BULK_PAGE_CONCURRENCY].every(n=>Number.isSafeInteger(n) && n>=0))
    throw Error('批次参数无效');
  const syms = SYMBOLS_ARG ? SYMBOLS_ARG.toUpperCase().split(',').map(x=>x.trim()) : [];
  if (syms.some(x=>!/^\d{6}\.(SZ|SH|BJ)$/.test(x))) throw Error('证券代码无效');
  const subset = syms.length ? `AND symbol IN ('${syms.join("','")}')` : '';
  const off = ` OFFSET ${Math.max(0, OFFSET)}`;
  const lim = LIMIT > 0 ? ` LIMIT ${LIMIT}` : '';
  // stocks 表里混进了 5 条指数条目（上证指数/沪深300/中证500/深证成指/创业板指，is_active=true），
  // 它们不是个股：东财无财务指标，腾讯返回的「市值」是指数点位口径的伪值，必须排除。
  // 同口径也排除残留的北交所指数 899xxx。
  const out = sql(
    `SELECT s.id, s.symbol, ref.day, q.close_price, q.market_cap
     FROM stocks s CROSS JOIN (SELECT max(trade_date) AS day FROM daily_quotes) ref
     LEFT JOIN daily_quotes q ON q.trade_date=ref.day AND q.stock_id=s.id
     WHERE is_active = true
       AND COALESCE(industry, '') <> '指数'
       AND COALESCE(name, '') NOT IN ('上证指数', '深证成指', '创业板指', '中证500', '沪深300')
       AND symbol NOT LIKE '899%.BJ'
     ${subset} ORDER BY s.id${syms.length ? "" : lim}${off};`
  );
  return parseRows(out);
}
function parseRows(out) {
  return out.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const [id, symbol, day, close, cap] = l.split('|');
    return { id: Number(id), day, close:numOrNull(close), cap:numOrNull(cap), symbol: String(symbol || '').trim().toUpperCase() };
  }).filter((s) => Number.isFinite(s.id) && /^\d{6}\.(SH|SZ|BJ)$/.test(s.symbol));
}

// ---------- 上游抓取 ----------
async function fetchText(url, headers) {
  let lastErr;
  for (let attempt = 0; attempt <= FETCH_RETRIES; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
    try {
      const resp = await fetch(url, { signal: ctrl.signal, headers });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      return await resp.text();
    } catch (e) {
      lastErr = e;
      if (attempt < FETCH_RETRIES) await sleep(400 * (attempt + 1));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

const IND_COLUMNS = [
  'SECURITY_CODE', 'SECUCODE', 'REPORTDATE', 'DATEMMDD', 'DATATYPE',
  'NOTICE_DATE', 'UPDATE_DATE', 'BASIC_EPS', 'WEIGHTAVG_ROE', 'YSTZ', 'SJLTZ', 'ZXGXL',
  'TOTAL_OPERATE_INCOME', 'PARENT_NETPROFIT',
].join(',');
const BAL_COLUMNS = 'SECUCODE,NOTICE_DATE,REPORT_DATE,TOTAL_ASSETS,TOTAL_LIABILITIES,DEBT_ASSET_RATIO';
const BULK_PAGE_SIZE = 500;
const PAY_COLUMNS = 'SECUCODE,NOTICE_DATE,REPORT_DATE,EX_DIVIDEND_DATE,PRETAX_BONUS_RMB,BONUS_IT_RATIO,ASSIGN_PROGRESS';
const BULK_PAGE_CONCURRENCY = Math.max(
  1,
  Math.min(Number(val('--page-concurrency', process.env.CLAIR_FUNDAMENTALS_PAGE_CONCURRENCY || '4')), 12),
);

async function fetchDatacenterPage(reportName, columns, filter, sortColumns, sortTypes, pageSize, pageNumber) {
  const url =
    'https://datacenter-web.eastmoney.com/api/data/v1/get' +
    `?sortColumns=${sortColumns}&sortTypes=${sortTypes}` +
    `&pageSize=${pageSize}&pageNumber=${pageNumber}` +
    `&reportName=${reportName}&columns=${encodeURIComponent(columns)}` +
    `&filter=${encodeURIComponent(filter)}`;
  const text = await fetchText(url, { 'User-Agent': 'Mozilla/5.0' });
  const json = JSON.parse(text);
  const result = json && json.result;
  if (!json.success || !Array.isArray(result?.data) || !result.count || !result.pages)
    throw Error(`${reportName} 响应不完整 ${json.message}`);
  if (result.data.some(row=>columns.split(',').some(k=>!Object.hasOwn(row,k)))) throw Error(reportName+' 列不完整');
  return {
    rows: Array.isArray(result.data) ? result.data : [],
    pages: Number(result.pages) || 0,
    count: Number(result.count) || 0,
  };
}

async function fetchAllPages(label, reportName, columns, filter, sortColumns, sortTypes) {
  const first = await fetchDatacenterPage(
    reportName, columns, filter, sortColumns, sortTypes, BULK_PAGE_SIZE, 1);
  const pages = Math.max(first.pages || 1, 1);
  const all = [...first.rows];
  let failedPages = 0;
  let donePages = 0;
  let nextPage = 2;
  console.log(`[${label}] 共 ${pages} 页 / ${first.count} 行，分页并发 ${BULK_PAGE_CONCURRENCY}`);
  async function pageWorker() {
    for (;;) {
      const p = nextPage++;
      if (p > pages) return;
      try {
        const r = await fetchDatacenterPage(
          reportName, columns, filter, sortColumns, sortTypes, BULK_PAGE_SIZE, p);
        if (r.count !== first.count || r.pages !== pages) throw Error("页间总数变化");
        all.push(...r.rows);
      } catch (e) {
        failedPages++;
        console.warn(`[${label}] 第 ${p} 页失败: ${e.message}`);
      }
      donePages++;
      if (donePages % 20 === 0) console.log(`[${label}] 进度 ${donePages}/${pages - 1} 页，失败 ${failedPages}`);
      await sleep(Math.max(SLEEP_MS,80));
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(BULK_PAGE_CONCURRENCY, Math.max(pages - 1, 1)) }, () => pageWorker()));
  console.log(`[${label}] 批量拉取 ${all.length}/${first.count} 行（${pages} 页，失败 ${failedPages} 页）`);
  const keys = new Set(all.map(r=>[r.SECUCODE,r.REPORTDATE || r.REPORT_DATE,r.EX_DIVIDEND_DATE].join('/')));
  if (failedPages || all.length !== first.count || keys.size !== first.count)
    throw Error(`${label} 分页不完整或重复，唯一行 ${keys.size}，取消整批`);
  return all;
}

/** SECUCODE → 该股各行（按 REPORTDATE/REPORT_DATE 倒序） */
function groupBySecucode(rows) {
  const map = new Map();
  for (const r of rows) {
    const key = String(r.SECUCODE || '').trim().toUpperCase();
    if (!/^\d{6}\.(SH|SZ|BJ)$/.test(key)) continue;
    let arr = map.get(key);
    if (!arr) { arr = []; map.set(key, arr); }
    arr.push(r);
  }
  for (const arr of map.values()) {
    arr.sort((a, b) => String(b.REPORTDATE || b.REPORT_DATE || '')
      .localeCompare(String(a.REPORTDATE || a.REPORT_DATE || '')));
  }
  return map;
}

function toTencentCode(symbol) {
  const m = /^(\d{6})\.(SH|SZ|BJ)$/.exec(symbol);
  return m ? m[2].toLowerCase() + m[1] : null;
}

/** 仅保留核验收盘价、时间、市值、股数和币种所需的原始下标。 */
async function fetchTencentQuotes(symbols) {
  const map = new Map();
  const codes = [];
  for (const s of symbols) {
    const c = toTencentCode(s);
    if (c) codes.push(c);
  }
  const CHUNK = 60;
  let failedChunks = 0;
  for (let i = 0; i < codes.length; i += CHUNK) {
    const chunk = codes.slice(i, i + CHUNK);
    const url = `https://qt.gtimg.cn/q=${chunk.join(',')}`;
    try {
      // 只使用 ASCII 数字、币种与分隔符，股票名不参与取值
      const text = await fetchText(url, { 'User-Agent': 'Mozilla/5.0', Referer: 'https://finance.qq.com/' });
      for (const line of text.split('\n')) {
        const m = line.match(/v_([a-z]{2}\d{6})="(.+)"/);
        if (!m) continue;
        const parts = m[2].split('~');
        if (parts.length < 46) continue;
        if (!chunk.includes(m[1]) || parts[2] !== m[1].slice(2) || map.has(m[1])) throw Error('行情代码不一致');
        map.set(m[1], Object.fromEntries([3,30,44,45,72,73,82].map(i=>[i,parts[i]])));
      }
    } catch (e) {
      failedChunks++;
      console.warn(`[tencent] 批次失败 ${chunk[0]}..${chunk[chunk.length - 1]}: ${e.message}`);
    }
    if (i + CHUNK < codes.length) await sleep(80);
  }
  return { map, failedChunks };
}

// ---------- 口径计算 ----------
const {number:numOrNull,day,yearBefore,compute} = require('./fundamental-values.cjs');
async function capture() {
  const targets = loadTargets();
  const date = day(targets[0]?.day);
  const start = new Date().toISOString();
  if (!date || date > new Date(Date.now()+28800000).toISOString().slice(0,10)) throw Error('无有效行情基准日');
  const lo = String(Number(date.slice(0,4))-2)+'-12-30';
  const bulk = (label, name, cols, key, from) => fetchAllPages(label,name,cols,
    `(${key}>'${from}')(${key}<='${date}')`, key+',SECURITY_CODE','-1,1');
  const reports = await bulk('ind','RPT_LICO_FN_CPD',IND_COLUMNS,'REPORTDATE',String(Number(date.slice(0,4))-3)+'-12-30');
  const balances = await bulk('bal','RPT_DMSK_FN_BALANCE',BAL_COLUMNS,'REPORT_DATE',lo);
  const dividends = await bulk('cash','RPT_SHAREBONUS_DET',PAY_COLUMNS,'EX_DIVIDEND_DATE',yearBefore(date));
  const {map,failedChunks} = await fetchTencentQuotes(targets.map(t=>t.symbol));
  if (failedChunks || targets.some(t=>t.close && !map.has(toTencentCode(t.symbol)))) throw Error('报价批次不完整，取消整批');
  const fetchedAt = new Date().toISOString();
  console.log('行情日',date,'目标',targets.length,'腾讯返回',map.size,'采集区间',start,fetchedAt);
  return {date,start,fetchedAt,targets,reports,balances,dividends,quotes:Object.fromEntries(map)};
}


const fields = ['roe','roa','ps_ratio','eps','dividend_yield','circulating_market_cap','debt_to_equity',
  'revenue_growth','profit_growth','float_shares','total_shares'];
function rejectFutureDisclosures(input) {
  const date = day(input.date);
  if (!date) throw Error('行情日无效');
  for (const [rows, periodKey] of [[input.reports, 'REPORTDATE'], [input.balances, 'REPORT_DATE']]) {
    for (const row of rows) {
      const period = day(row[periodKey]);
      const notice = day(row.NOTICE_DATE);
      if (period && notice && period <= date && notice > date)
        throw Error('存在行情日后的财报披露，拒绝发布');
    }
  }
}

function prepare(input) {
  const {date,targets,start,fetchedAt,quotes}=input;
  rejectFutureDisclosures(input);
  const [ind,bal,pay]=[input.reports,input.balances,input.dividends].map(groupBySecucode);
  const records=targets.map(t=>{
    if (t.day!==date) throw Error('行情日不统一');
    const row=compute(t,ind.get(t.symbol)||[],bal.get(t.symbol)||[],pay.get(t.symbol)||[],quotes[toTencentCode(t.symbol)]);
    row.source='eastmoney:RPT_LICO_FN_CPD+RPT_DMSK_FN_BALANCE+RPT_SHAREBONUS_DET+tencent:qt+daily_quotes';
    row.evidence_id=createHash('sha256').update(JSON.stringify(row)).digest('hex');
    Object.assign(row.evidence,{start,fetchedAt});
    return row;
  });
  if (!records.some(r=>fields.some(k=>r[k]!==null))) throw Error('全部字段为空，拒绝发布');
  if (records.some(r=>r.evidence.close>0) && !records.some(r=>r.total_shares>0))
    throw Error('无可核对的同日收盘后报价，拒绝发布');
  return records;
}

// 每次发布复核标的、日期、收盘价与市值；新版本和当前值同事务提交。
// 历史仅追加。同一输入重复采集不改变首次取得时间，也不以旧版本覆盖新版本。
function publish(input) {
  // 退市、暂停交易或来源撤回时，无新证据不抹去原行。当前读取仍校验版本与报价日。
  const rows=input.filter(r=>fields.some(k=>r[k]!==null));
  if (!rows.length) throw Error('无可核实的新值');
  console.log('本批有可核实字段',rows.length,'全空保留原件',input.length-rows.length);
  const columns=['stock_id',...fields,'report_date','balance_date','source','evidence_id','evidence','updated_at'];
  const names=columns.join(',');
  const updates=columns.slice(1).map(k=>k+'=excluded.'+k).join(',');
  const literal=JSON.stringify(rows).replaceAll("'","''");
  const initial=val('--expected-before','');
  if (initial && !/^[a-f0-9]{32}$/.test(initial)) throw Error('原表摘要无效');
  const check=initial ? `LOCK TABLE stock_fundamentals IN SHARE ROW EXCLUSIVE MODE;
    DO $$ BEGIN
      IF (SELECT md5(string_agg(to_jsonb(f)::text,',' ORDER BY stock_id)) FROM stock_fundamentals f)
        IS DISTINCT FROM '${initial}' THEN RAISE EXCEPTION '备份后原表变化，拒绝迁移'; END IF;
    END $$;` : '';
  const migration=has('--migrate') ? fs.readFileSync(require('node:path').join(__dirname,
    '../../backend/src/db/migrations/008_fundamental_evidence.sql'),'utf8') : '';
  const result=sqlExec(`BEGIN ISOLATION LEVEL SERIALIZABLE;
    SET LOCAL standard_conforming_strings=on;
    SET LOCAL TIME ZONE 'Asia/Shanghai';
    SET LOCAL lock_timeout='5s';
    ${check}
    ${migration}
    CREATE TEMP TABLE stage ON COMMIT DROP AS
      SELECT * FROM jsonb_populate_recordset(NULL::stock_fundamentals,'${literal}'::jsonb);
    UPDATE stage SET updated_at=(evidence->>'fetchedAt')::timestamptz;
    LOCK TABLE stock_fundamentals IN SHARE ROW EXCLUSIVE MODE;
    DO $$
    BEGIN
      IF EXISTS (
        SELECT FROM stage t LEFT JOIN stocks s ON t.stock_id=s.id
        LEFT JOIN daily_quotes q ON q.stock_id=t.stock_id AND q.trade_date=(t.evidence->>'date')::date
        LEFT JOIN stock_fundamentals f ON f.stock_id=t.stock_id
        WHERE s.symbol IS DISTINCT FROM t.evidence->>'symbol' OR NOT s.is_active
          OR (t.evidence->>'date')::date IS DISTINCT FROM (SELECT max(trade_date) FROM daily_quotes)
          OR q.close_price IS DISTINCT FROM (t.evidence->>'close')::numeric
          OR q.market_cap IS DISTINCT FROM (t.evidence->>'cap')::numeric
          OR t.updated_at > localtimestamp OR f.updated_at>t.updated_at
          OR (f.evidence_id IS NOT NULL AND (f.report_date>t.report_date OR (f.report_date IS NOT NULL AND t.report_date IS NULL)
            OR (f.evidence_id<>t.evidence_id AND EXISTS
              (SELECT FROM stock_fundamental_history h WHERE h.evidence_id=t.evidence_id))))
      ) THEN RAISE EXCEPTION '标的或行情变化、未来时间或版本倒退，取消整批'; END IF;
    END $$;
    WITH changed AS (
      INSERT INTO stock_fundamentals AS current_row (${names}) SELECT ${names} FROM stage
      ON CONFLICT(stock_id) DO UPDATE SET ${updates}
        WHERE current_row.evidence_id IS DISTINCT FROM excluded.evidence_id
      RETURNING *
    )
    INSERT INTO stock_fundamental_history(evidence_id,stock_id,snapshot)
      SELECT evidence_id,stock_id,to_jsonb(changed) FROM changed;
    COMMIT;`);
  return result;
}

async function main() {
  const file=val('--source','');
  const digest=val('--source-sha256','');
  const output=val('--save-source','');
  if (APPLY && output) throw Error('请先干跑保存原文');
  if (file && (output || SYMBOLS_ARG || argv.some(x=>/^--(limit|offset)(=|$)/.test(x)))) throw Error('回放范围由原始批次锁定');
  if (!!file!==!!digest) throw Error('回放需要同时提供文件和校验和');
  const raw=file ? fs.readFileSync(file) : Buffer.from(JSON.stringify(await capture()));
  const sha=createHash('sha256').update(raw).digest('hex');
  if (file && digest!==sha) throw Error('原始数据摘要不符，未写入');
  const input=JSON.parse(raw);
  if (!day(input.date) || !Array.isArray(input.targets) || !Number.isFinite(Date.parse(input.fetchedAt)) ||
      !Number.isFinite(Date.parse(input.start)) || input.start>input.fetchedAt ||
      Date.parse(input.fetchedAt)>Date.now() || input.date>new Date(Date.parse(input.start)+28800000).toISOString().slice(0,10))
    throw Error('批次日期或抓取时间无效');
  for (const [rows,key] of [[input.reports,'REPORTDATE'],[input.balances,'REPORT_DATE'],[input.dividends,'EX_DIVIDEND_DATE']]) {
    if (!Array.isArray(rows) || !rows.length || new Set(rows.map(r=>[r.SECUCODE,r[key],r.REPORT_DATE].join('/'))).size!==rows.length)
      throw Error('原始分页重复或缺失');
  }
  if (new Set(input.targets.map(t=>t.id)).size!==input.targets.length) throw Error('目标重复');
  if (input.targets.some(t=>t.close && !input.quotes[toTencentCode(t.symbol)])) throw Error('原始行情缺证券');
  const rows=prepare(input);
  if (output) fs.writeFileSync(output,raw,{flag:'wx',mode:0o600});
  console.log('sourceSha256',sha,'行情日',input.date,'获取',input.fetchedAt);
  for (const k of fields) console.log(k,rows.filter(r=>r[k]!==null).length,'/',rows.length);
  if (APPLY) {
    publish(rows);
    console.log('已提交，内容不变的行不重复写入');
  } else console.log('干跑，未写入。版本样本',rows[0]?.evidence_id);
}
module.exports={capture,prepare,publish,fields,rejectFutureDisclosures};
if (require.main===module) main().catch(e=>{
  console.error('[fundamentals]',String(e.stderr||e.message).slice(0,480));
  process.exitCode=1;
});
