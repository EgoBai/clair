#!/usr/bin/env node
// 仅本地 PostgreSQL。默认干跑 20 只，--limit 0 全部，--symbols=000061.SZ 指定，--apply 原子发布。
// 新库可用 --migrate 同步执行 008 迁移。统一冻结到库内最近行情日，禁止把本次可见的修订用于历史回测。
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');

function resolvePsqlBin() {
  if (process.env.PSQL_BIN) return process.env.PSQL_BIN;
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = path.join(dir, 'psql');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch { /* continue */ }
  }
  return '/opt/homebrew/opt/postgresql@15/bin/psql';
}
const PSQL = resolvePsqlBin();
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

const DATABASE_URL = process.env.DATABASE_URL || '';
const ALLOW_REMOTE_PG = ['1', 'true'].includes(String(process.env.CLAIR_ALLOW_REMOTE_PG || '').trim().toLowerCase());
const host = process.env.PGHOST || '/tmp';
const localPin = process.env.CLAIR_LOCAL_PG_PIN || '';
const loopback = ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(host);
if (localPin && (!/^[a-f0-9]{32}$/.test(localPin) || DATABASE_URL || ALLOW_REMOTE_PG ||
    !process.env.PGHOST || !process.env.PGUSER || !process.env.DB_NAME || process.env.PGDATABASE!==DB ||
    !/^[1-9]\d{0,4}$/.test(process.env.PGPORT || '') || Number(process.env.PGPORT)>65535)) {
  throw Error('收盘连接标识无效或参数冲突');
}
if (DATABASE_URL && !ALLOW_REMOTE_PG) {
  throw Error('检测到 DATABASE_URL：默认拒绝远端连接；托管 PG 请显式设置 CLAIR_ALLOW_REMOTE_PG=1');
}
if (!DATABASE_URL && ((!host.startsWith('/') && !(localPin && loopback)) || host.includes(',') ||
    process.env.PGHOSTADDR || process.env.PGSERVICE || !/^[\w.-]+$/.test(DB))) {
  throw Error('仅允许本机 Unix socket 和库名（或显式启用 CLAIR_ALLOW_REMOTE_PG=1 并提供 DATABASE_URL）');
}
const APPLY = has('--apply');
const QUARANTINE_FUTURE = has('--quarantine-future');
const CHECKPOINT_DIR = val('--checkpoint-dir', '');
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

// ---------- DB helpers（兼容本机 Unix socket psql 与显式开启的 DATABASE_URL） ----------
// 子进程只接收必要的 libpq 变量，禁用继承的连接覆盖项。绝不回显 URI 或原始子进程错误。
function psqlEnvironment() {
  const env = { PATH: process.env.PATH, HOME: process.env.HOME, PGCLIENTENCODING: 'UTF8' };
  if (!DATABASE_URL) {
    for (const key of ['PGPORT', 'PGUSER', 'PGPASSWORD', 'PGPASSFILE', 'PGCONNECT_TIMEOUT']) {
      if (process.env[key]) env[key] = process.env[key];
    }
    if (localPin && process.env.PGSSLMODE) env.PGSSLMODE = process.env.PGSSLMODE;
    return { ...env, PGHOST: host, PGDATABASE: DB };
  }
  try {
    const url = new URL(DATABASE_URL);
    const database = decodeURIComponent(url.pathname.slice(1));
    if (!['postgres:', 'postgresql:'].includes(url.protocol) || !url.hostname ||
        url.hostname.includes(',') || !database || /[=/\0]/.test(database) || url.hash) throw Error();
    env.PGHOST = url.hostname.replace(/^\[|\]$/g, '');
    env.PGPORT = url.port || '5432';
    env.PGDATABASE = database;
    if (url.username) env.PGUSER = decodeURIComponent(url.username);
    if (url.password) env.PGPASSWORD = decodeURIComponent(url.password);
    const params = new Map([
      ['sslmode', 'PGSSLMODE'], ['sslrootcert', 'PGSSLROOTCERT'], ['sslcert', 'PGSSLCERT'],
      ['sslkey', 'PGSSLKEY'], ['channel_binding', 'PGCHANNELBINDING'],
      ['connect_timeout', 'PGCONNECT_TIMEOUT'], ['application_name', 'PGAPPNAME'],
      ['target_session_attrs', 'PGTARGETSESSIONATTRS'],
    ]);
    for (const [key, value] of url.searchParams) {
      const dest = params.get(key);
      if (!dest || Object.hasOwn(env, dest) || !value) throw Error();
      if (key === 'sslmode' && !['disable','allow','prefer','require','verify-ca','verify-full'].includes(value)) throw Error();
      env[dest] = value;
    }
    return env;
  } catch {
    throw Error('数据库连接配置无效或含不支持的参数');
  }
}
function runPsql(args, input) {
  const env = psqlEnvironment();
  try {
    return execFileSync(PSQL, ['-X', '-w', ...args], {
      env, input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024,
    });
  } catch (err) {
    // Error.message、stderr、cause 和命令行都可能携带连接信息。
    const status = Number.isInteger(err?.status) ? err.status : '未启动';
    throw Error(`基本面数据库${input == null ? '查询' : '发布'}失败（psql 状态 ${status}）`);
  }
}
// 与 catchup 的 LOCAL_FUNDAMENTALS_QUERY 对齐。重启、端点改动、同名异库均须重新核验。
const verifyTarget = localPin ? `DO $m2_local$
  BEGIN
    IF md5(jsonb_build_array(current_database(), session_user::text, host(inet_server_addr()),
    current_setting('port'), extract(epoch FROM pg_postmaster_start_time()),
    (SELECT oid::text FROM pg_database WHERE datname=current_database()))::text) IS DISTINCT FROM '${localPin}'
    THEN RAISE EXCEPTION '与收盘核验连接不一致，拒绝继续'; END IF;
  END $m2_local$;` : '';
function sql(q) {
  return runPsql(['-v', 'ON_ERROR_STOP=1', '-qAt', '-F', '|', '-f', '-'], `${verifyTarget}\n${q}`);
}
function sqlExec(text) {
  return runPsql(['-v', 'ON_ERROR_STOP=1', '-qAt', '-f', '-'], text);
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

// 首页是本批次的锚。即便页数和总行数未变，重拉首页也必须隔离所有旧分片。
const digestPage = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
function validPage(page) {
  return Number.isSafeInteger(page?.count) && page.count > 0 &&
    Number.isSafeInteger(page.pages) && page.pages > 0 && page.pages <= page.count &&
    Array.isArray(page.rows) && page.rows.length > 0 && page.rows.length <= page.count &&
    page.rows.every(row => row && typeof row === 'object' && !Array.isArray(row));
}
function readCheckpointPage(dir, label, page, query, batch) {
  if (!dir) return null;
  try {
    const { checksum, ...entry } = JSON.parse(fs.readFileSync(path.join(dir, `${label}-p${page}.json`), 'utf8'));
    if (entry.query !== query || entry.page !== page || typeof entry.batch !== 'string' || !/^[0-9a-f-]{36}$/.test(entry.batch) ||
        (batch && entry.batch !== batch) || !validPage(entry) || checksum !== digestPage(entry)) return null;
    return entry;
  } catch {
    return null;
  }
}
function writeCheckpointPage(dir, label, page, query, batch, { count, pages, rows }) {
  if (!dir) return;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, `${label}-p${page}.json`);
  const entry = { query, batch, page, count, pages, rows };
  const tmp = `${file}.tmp-${randomUUID()}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify({ ...entry, checksum: digestPage(entry) }), { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function pageMatches(first, part, number) {
  if (!validPage(part) || part.count !== first.count || part.pages !== first.pages) return false;
  const width = first.rows.length;
  const last = first.count - (first.pages - 1) * width;
  return last > 0 && last <= width && part.rows.length === (number === first.pages ? last : width);
}

function uniqueRows(rows) {
  return new Set(rows.map(r => [r.SECUCODE, r.REPORTDATE || r.REPORT_DATE, r.EX_DIVIDEND_DATE].join('/'))).size;
}

function cachedPages(directory, label, query, pinned) {
  const first = readCheckpointPage(directory, label, 1, query);
  if (!first || !pageMatches(first, first, 1) ||
      fs.existsSync(path.join(directory, `rejected-${first.batch}`))) return [];
  const parts = [first];
  for (let i = 2; i <= first.pages; i++) {
    const part = readCheckpointPage(directory, label, i, query, first.batch);
    if (pageMatches(first, part, i)) parts[i - 1] = part;
    else if (!pinned) return []; // 缺页或损坏时，不能把另一时刻的响应拼进无版本的旧批次。
  }
  const rows = parts.flatMap(part => part.rows);
  return uniqueRows(rows) === rows.length ? parts : [];
}

async function fetchAllPages(label, reportName, columns, filter, sortColumns, sortTypes, options = {}) {
  const checkpointDir = options.checkpointDir || CHECKPOINT_DIR || '';
  const pageFetcher = options.pageFetcher || fetchDatacenterPage;
  const pageSize = options.pageSize ?? BULK_PAGE_SIZE;
  // 只有上游提供不可变版本、且逐页响应能验证该版本时，才可跨请求补缺。
  // 实际采集源目前没有这样的保证。交易日、总数和本地 UUID 均不是源版本。
  const pin = options.sourceVersion ?? null;
  if (!/^[A-Za-z0-9_-]+$/.test(label) || !Number.isSafeInteger(pageSize) || pageSize < 1 ||
      (pin !== null && (typeof pin !== 'string' || !pin.trim()))) throw Error('分页参数无效');
  const query = digestPage({ version: 3, label, tradeDate: options.tradeDate ?? null, pin,
    reportName, columns, filter, sortColumns, sortTypes, pageSize });
  const directory = checkpointDir ? path.join(checkpointDir, `${label}-${query}`) : '';
  const parts = options.requireFresh || !directory ? [] : cachedPages(directory, label, query, pin !== null);
  const fetchPage = p => pageFetcher(reportName, columns, filter, sortColumns, sortTypes, pageSize, p);
  const cachedFirst = parts[0];
  if (cachedFirst && parts.filter(Boolean).length === cachedFirst.pages) {
    console.log(`[${label}] 原样回放完整本地批次，未向上游核验最新值`);
    return parts.flatMap(part => part.rows);
  }

  const first = cachedFirst || await fetchPage(1);
  if (!validPage(first) || first.rows.length > pageSize || !pageMatches(first, first, 1) ||
      (!cachedFirst && pin !== null && first.sourceVersion !== pin)) {
    throw Error(`${label} 分页不完整，首页或来源版本无效，取消整批`);
  }
  parts[0] = first;
  const pages = first.pages;
  let failedPages = 0, nextPage = 2, inconsistent = false;
  console.log(`[${label}] 共 ${pages} 页 / ${first.count} 行，分页并发 ${BULK_PAGE_CONCURRENCY}`);
  async function pageWorker() {
    for (;;) {
      const p = nextPage++;
      if (p > pages) return;
      if (parts[p - 1]) continue;
      try {
        const part = await fetchPage(p);
        if (!pageMatches(first, part, p) || (pin !== null && part.sourceVersion !== pin)) {
          inconsistent = true;
          throw Error('分页长度、总数或来源版本不一致');
        }
        parts[p - 1] = part;
      } catch (e) {
        failedPages++;
        console.warn(`[${label}] 第 ${p} 页失败: ${e.message}`);
      }
      if (!options.pageFetcher) await sleep(Math.max(SLEEP_MS, 80));
    }
  }
  await Promise.all(Array.from({ length: Math.min(BULK_PAGE_CONCURRENCY, pages - 1) }, pageWorker));
  const all = parts.flatMap(part => part.rows);
  const unique = uniqueRows(all);
  inconsistent ||= unique !== all.length || (!failedPages && all.length !== first.count);
  console.log(`[${label}] 批量拉取 ${all.length}/${first.count} 行（${pages} 页，失败 ${failedPages} 页）`);

  // 只在通过结构与重复检查后写入。首页最后原子替换，其他查询和并发代次互不失效。
  if (directory && !inconsistent && (!failedPages || pin !== null)) {
    const batch = randomUUID();
    for (let p = 2; p <= pages; p++) {
      if (parts[p - 1]) writeCheckpointPage(directory, label, p, query, batch, parts[p - 1]);
    }
    writeCheckpointPage(directory, label, 1, query, batch, first);
  } else if (inconsistent && cachedFirst) {
    // 缓存片段与新页合起来才显现的重复或版本冲突，只淘汰这一次使用的批次。
    fs.writeFileSync(path.join(directory, `rejected-${cachedFirst.batch}`), '', { mode: 0o600 });
  }
  if (failedPages || inconsistent)
    throw Error(`${label} 分页不完整或重复，唯一行 ${unique}，取消整批`);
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
    `(${key}>'${from}')(${key}<='${date}')`, key+',SECURITY_CODE','-1,1',{ tradeDate: date, requireFresh: true });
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
function quarantineFutureDisclosures(input) {
  const date = day(input.date);
  if (!date) throw Error('行情日无效');
  const quarantined = [];
  const filterRows = (rows, table, periodKey) => {
    const kept = [];
    for (const row of rows || []) {
      const period = day(row[periodKey]);
      const notice = day(row.NOTICE_DATE);
      const revision = row.UPDATE_DATE == null ? null : day(row.UPDATE_DATE);
      const futureNotice = !!(period && notice && period <= date && notice > date);
      const futureRevision = !!(period && revision && period <= date && revision > date);
      if (futureNotice || futureRevision) {
        quarantined.push({
          table,
          secucode: String(row.SECUCODE || '').trim().toUpperCase(),
          period,
          notice,
          revision,
          reason: futureNotice && futureRevision ? 'future_notice_and_revision'
            : futureNotice ? 'future_notice_date' : 'future_update_date',
        });
        continue;
      }
      kept.push(row);
    }
    return kept;
  };
  return {
    quarantined,
    cleanInput: {
      ...input,
      reports: filterRows(input.reports, 'RPT_LICO_FN_CPD', 'REPORTDATE'),
      balances: filterRows(input.balances, 'RPT_DMSK_FN_BALANCE', 'REPORT_DATE'),
    },
  };
}

function rejectFutureDisclosures(input) {
  const { quarantined } = quarantineFutureDisclosures(input);
  if (quarantined.length > 0) {
    throw Error('存在行情日后的财报披露，拒绝发布');
  }
}

function prepare(input, options = {}) {
  const quarantineMode = !!options.quarantineFuture;
  let effectiveInput = input;
  let quarantined = [];
  if (quarantineMode) {
    const res = quarantineFutureDisclosures(input);
    effectiveInput = res.cleanInput;
    quarantined = res.quarantined;
  } else {
    rejectFutureDisclosures(input);
  }
  const {date,targets,start,fetchedAt,quotes}=effectiveInput;
  const quarantinedByCode = new Map();
  for (const item of quarantined) {
    if (!item.secucode) continue;
    const list = quarantinedByCode.get(item.secucode) || [];
    list.push(item);
    quarantinedByCode.set(item.secucode, list);
  }
  const [ind,bal,pay]=[effectiveInput.reports,effectiveInput.balances,effectiveInput.dividends].map(groupBySecucode);
  const records=targets.map(t=>{
    if (t.day!==date) throw Error('行情日不统一');
    const row=compute(t,ind.get(t.symbol)||[],bal.get(t.symbol)||[],pay.get(t.symbol)||[],quotes[toTencentCode(t.symbol)]);
    row.source='eastmoney:RPT_LICO_FN_CPD+RPT_DMSK_FN_BALANCE+RPT_SHAREBONUS_DET+tencent:qt+daily_quotes';
    const stockQuarantined = quarantinedByCode.get(t.symbol);
    if (stockQuarantined?.length) row.evidence.pitQuarantined = stockQuarantined;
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
function publish(input, options = {}) {
  // 退市、暂停交易或来源撤回时，无新证据不抹去原行。当前读取仍校验版本与报价日。
  const rows=input.filter(r=>fields.some(k=>r[k]!==null));
  if (!rows.length) throw Error('无可核实的新值');
  const byStock = input.flatMap(r => r.evidence?.pitQuarantined || []);
  const quarantined = options.quarantined?.length ? options.quarantined : byStock;
  if (quarantined !== byStock) {
    const logged = new Set(quarantined.map(q => JSON.stringify(q)));
    if (byStock.some(q => !logged.has(JSON.stringify(q)))) throw Error('隔离审计明细不完整');
  }
  const tradeDate = rows[0]?.evidence?.date || '';
  console.log('本批有可核实字段',rows.length,'全空保留原件',input.length-rows.length,'PIT隔离行',quarantined.length);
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
  const migration=has('--migrate') ? fs.readFileSync(path.join(__dirname,
    '../../backend/src/db/migrations/008_fundamental_evidence.sql'),'utf8') : '';
  // 两种建库路径没有共同的明细列。使用固定 SQL 分支，未知结构或审计失败时整批回滚。
  // 明细作为数据传入，不能让来源文本结束 DO 语句的美元引号。
  const auditData = Buffer.from(JSON.stringify({
    task_type: 'fundamentals', trade_date: tradeDate, target_date: tradeDate,
    pit_quarantined_count: quarantined.length, quarantined,
    records_processed: rows.length,
  })).toString('base64');
  const auditSql = quarantined.length > 0 ? `
    details_json := convert_from(decode('${auditData}', 'base64'), 'UTF8')::jsonb
      || jsonb_build_object('records_saved', saved,
        'retained_count', (SELECT count(*) FROM m2_retained),
        'retained', (SELECT coalesce(jsonb_agg(to_jsonb(r) ORDER BY stock_id), '[]'::jsonb) FROM m2_retained r));
    SELECT array_agg(attname::text) INTO cols FROM pg_attribute
      WHERE attrelid = to_regclass('collection_logs') AND attnum > 0 AND NOT attisdropped;
    IF cols @> ARRAY['source','status','task_type','start_time','end_time','records_fetched','records_saved','error_message'] THEN
      -- backend/db/migrations/001_init_tables.sql，明细以 JSON 文本保存在 error_message。
      INSERT INTO collection_logs (source, status, task_type, start_time, end_time, records_fetched, records_saved, error_message)
      VALUES ('fundamentals', 'partial', 'fundamentals', transaction_timestamp(), clock_timestamp(),
              ${rows.length}, saved, details_json::text);
    ELSIF cols @> ARRAY['source','status','records_count','details','error_message'] THEN
      -- backend/src/db/init-db.sql。
      INSERT INTO collection_logs (source, status, records_count, details, error_message)
      VALUES ('fundamentals', 'partial', saved, details_json,
              'PIT 隔离 ${quarantined.length} 条未来披露或修订，详见 details');
    ELSE
      RAISE EXCEPTION '没有兼容的 collection_logs，无法审计隔离批次';
    END IF;
    IF NOT FOUND THEN RAISE EXCEPTION '隔离审计行未写入'; END IF;` : '';
  const result=sqlExec(`BEGIN ISOLATION LEVEL SERIALIZABLE;
    SET LOCAL standard_conforming_strings=on;
    SET LOCAL TIME ZONE 'Asia/Shanghai';
    SET LOCAL lock_timeout='5s';
    ${verifyTarget}
    ${check}
    ${migration}
    CREATE TEMP TABLE stage ON COMMIT DROP AS
      SELECT * FROM jsonb_populate_recordset(NULL::stock_fundamentals,'${literal}'::jsonb);
    UPDATE stage SET updated_at=(evidence->>'fetchedAt')::timestamptz;
    LOCK TABLE stock_fundamentals IN SHARE ROW EXCLUSIVE MODE;
    -- 只允许同一证券、已归档的当前报告期被未来披露或修订明确隔离。
    -- 不用旧报告冒充新日证据，也不让这只证券阻断本批健康行。
    CREATE TEMP TABLE m2_retained ON COMMIT DROP AS
      SELECT f.stock_id, f.evidence->>'symbol' AS symbol, f.evidence_id,
        f.evidence->>'date' AS retained_date, f.report_date, t.report_date AS candidate_report_date,
        'pit_report_regression'::text AS reason
      FROM stage t JOIN stock_fundamentals f ON f.stock_id=t.stock_id
      JOIN stock_fundamental_history h ON h.stock_id=f.stock_id AND h.evidence_id=f.evidence_id
      WHERE ${quarantined.length > 0 ? 'TRUE' : 'FALSE'}
        AND f.report_date IS NOT NULL AND (t.report_date IS NULL OR t.report_date<f.report_date)
        AND h.snapshot=to_jsonb(f) AND f.evidence->>'symbol'=t.evidence->>'symbol'
        AND (f.evidence->>'date')::date <= (t.evidence->>'date')::date
        AND EXISTS (
          SELECT FROM jsonb_array_elements(t.evidence->'pitQuarantined') q
          WHERE q->>'table'='RPT_LICO_FN_CPD' AND q->>'secucode'=t.evidence->>'symbol'
            AND q->>'period'=f.report_date::text AND f.report_date<=(t.evidence->>'date')::date
            AND ((q->>'reason' IN ('future_notice_date','future_notice_and_revision')
                  AND (q->>'notice')::date>(t.evidence->>'date')::date)
              OR (q->>'reason' IN ('future_update_date','future_notice_and_revision')
                  AND (q->>'revision')::date>(t.evidence->>'date')::date))
        );
    CREATE TEMP TABLE m2_result (records_saved integer) ON COMMIT DROP;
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
          OR (f.evidence_id IS NOT NULL AND (
            (f.report_date IS NOT NULL AND (t.report_date IS NULL OR f.report_date>t.report_date)
              AND NOT EXISTS (SELECT FROM m2_retained r WHERE r.stock_id=t.stock_id))
            OR (f.evidence_id<>t.evidence_id AND EXISTS
              (SELECT FROM stock_fundamental_history h WHERE h.evidence_id=t.evidence_id))))
      ) THEN RAISE EXCEPTION '标的或行情变化、未来时间或版本倒退，取消整批'; END IF;
    END $$;
    DO $m2_publish$
    DECLARE
      saved integer;
      cols text[];
      details_json jsonb;
    BEGIN
    WITH changed AS (
      INSERT INTO stock_fundamentals AS current_row (${names}) SELECT ${names} FROM stage t
      WHERE NOT EXISTS (SELECT FROM m2_retained r WHERE r.stock_id=t.stock_id)
      ON CONFLICT(stock_id) DO UPDATE SET ${updates}
        WHERE current_row.evidence_id IS DISTINCT FROM excluded.evidence_id
      RETURNING *
    )
    INSERT INTO stock_fundamental_history(evidence_id,stock_id,snapshot)
      SELECT evidence_id,stock_id,to_jsonb(changed) FROM changed;
    GET DIAGNOSTICS saved = ROW_COUNT;
    INSERT INTO m2_result VALUES (saved);
    ${auditSql}
    END $m2_publish$;
    SELECT json_build_object('saved', records_saved, 'retained', (SELECT count(*) FROM m2_retained))
      FROM m2_result;
    COMMIT;`);
  return JSON.parse(result.trim());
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
  const quarantined = QUARANTINE_FUTURE ? quarantineFutureDisclosures(input).quarantined : [];
  const rows=prepare(input, { quarantineFuture: QUARANTINE_FUTURE });
  if (output) fs.writeFileSync(output,raw,{flag:'wx',mode:0o600});
  console.log('sourceSha256',sha,'行情日',input.date,'获取',input.fetchedAt,'PIT隔离',quarantined.length);
  for (const k of fields) console.log(k,rows.filter(r=>r[k]!==null).length,'/',rows.length);
  if (APPLY) {
    const { saved, retained } = publish(rows, { quarantined });
    if (retained) console.warn('PIT 隔离导致报告期倒退，保留原日证据',retained,'只，未作为当日更新');
    console.log(`[m2-publish] saved=${saved} retained=${retained} quarantined=${quarantined.length}`);
    console.log('实际更新',saved,'只，保留原日',retained,'只，未变化的当前值和历史不重复写入');
  } else console.log('干跑，未写入。版本样本',rows[0]?.evidence_id);
}
module.exports={capture,prepare,publish,fields,rejectFutureDisclosures,quarantineFutureDisclosures,fetchAllPages,resolvePsqlBin};
if (require.main===module) main().catch(e=>{
  console.error('[fundamentals]',String(e.message).slice(0,480));
  process.exitCode=1;
});
