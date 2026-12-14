#!/usr/bin/env node
/**
 * 选股器基本面字段回填：stock_fundamentals（每只 active 股票一行，幂等 upsert）
 *
 * ## 背景（2026-12-15）
 * 选股器此前下架了 11 个 daily_quotes 没有列的基本面字段：
 *   roe / roa / ps_ratio / eps / dividend_yield / circulating_market_cap /
 *   debt_to_equity / revenue_growth / profit_growth / float_shares / total_shares
 * 现新建独立表 stock_fundamentals（migrations/005_stock_fundamentals.sql），
 * 本脚本从真实源回填它，screener.ts 改为 LEFT JOIN 该表。
 *
 * ## 数据源（均为免 key 真实源，实测可用）
 * 1. 东财主要财务指标 RPT_LICO_FN_CPD（datacenter-web.eastmoney.com）：
 *    - roe            ← WEIGHTAVG_ROE（加权净资产收益率，最新报告期累计，%）
 *    - eps            ← BASIC_EPS（基本每股收益，元）
 *    - revenue_growth ← YSTZ（营业总收入同比，%）
 *    - profit_growth  ← SJLTZ（归母净利润同比，%）
 *    - dividend_yield ← ZXGXL（股息率，%）；季报常不披露 → 取最近一次非空披露，
 *                       仍取不到则 NULL
 *    - TTM 营业总收入 = 最新报告期累计营收 + 最近年报营收 − 上年同期累计营收
 *      （例：2026Q3 + 2025年报 − 2025Q3）；若最新期就是年报则直接取年报值；
 *      任一分项缺失 → NULL（不估算）
 * 2. 东财资产负债表摘要 RPT_DMSK_FN_BALANCE（同一 datacenter API，一行/股，无
 *    companyType 歧义，银行/保险/证券/一般工商业实测均有值）：
 *    - debt_to_equity ← 总负债 / 总资产 × 100（资产负债率，%）
 *    - roa            ← 归母净利润（与指标同一最新报告期） / 总资产 × 100（%）
 *                       —— 与 ROE 同报告期累计口径（不年化），不跨期拼接
 * 3. 腾讯实时行情 qt.gtimg.cn（按批 60 只拉取）：
 *    - circulating_market_cap ← parts[44]（单位亿元）× 1e8 → 元
 *    - 总市值(元)             ← parts[45]（单位亿元）× 1e8
 *    - ps_ratio               ← 总市值(元) / TTM 营业总收入(元)（倍）；营收 ≤ 0 或缺失 → NULL
 *    - float_shares           ← 流通市值(元) / 收盘价(元)（股）
 *    - total_shares           ← 总市值(元) / 收盘价(元)（股）
 *
 * ## 单位口径
 * roe/roa/负债率/增长率/股息率 = 百分数（%）；ps_ratio = 倍；eps = 元；
 * circulating_market_cap = 元（注意与 daily_quotes.market_cap 历史万元口径不同）；
 * float_shares/total_shares = 股。
 *
 * ## 诚实红线
 * 拿不到 / 上游无披露 / 分母 ≤ 0 一律 NULL，**绝不用 0 顶替**（0 是有效值会误导筛选：
 * 「roe > 0」会把未知当亏损/零盈利，或者「roe < 5」会把未知错误入选）。
 *
 * ## 幂等
 * 以 stock_id 为主键 `ON CONFLICT (stock_id) DO UPDATE`，重复运行覆盖为最新拉取值；
 * 全空记录（无任何字段）不写库，不会制造空行。
 *
 * ## 用法
 *   node scripts/data/backfill-fundamentals.cjs                        # 干跑，抽样 20 只
 *   node scripts/data/backfill-fundamentals.cjs --limit 100            # 干跑 100 只
 *   node scripts/data/backfill-fundamentals.cjs --symbols=600519.SH,000001.SZ
 *   node scripts/data/backfill-fundamentals.cjs --apply                # 全量写库（默认遍历全部 active）
 *   node scripts/data/backfill-fundamentals.cjs --apply --limit 500 --offset 0
 *   node scripts/data/backfill-fundamentals.cjs --apply --concurrency 6
 *
 * 默认干跑（只拉取+计算+打印统计，不写库）；只有显式 --apply 才写库。
 */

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

const APPLY = has('--apply');
// 干跑默认只抽 20 只（避免误触 5000+ 次外网请求）；--apply 不带 --limit 时默认全量
const LIMIT = Number(val('--limit', APPLY ? '0' : '20'));
const OFFSET = Number(val('--offset', '0'));
const CONCURRENCY = Math.max(1, Math.min(Number(val('--concurrency', '6')), 12));
const SLEEP_MS = Number(val('--sleep-ms', '20'));
const SYMBOLS_ARG = val('--symbols', '');
const FETCH_RETRIES = 2;
const FETCH_TIMEOUT_MS = 12000;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- DB helpers（与 scripts/data 其他脚本一致：psql CLI） ----------
function sql(q) {
  return execFileSync(PSQL, ['-h', '/tmp', '-d', DB, '-t', '-A', '-F', '|', '-c', q], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
}
function sqlExec(text) {
  return execFileSync(PSQL, ['-h', '/tmp', '-d', DB, '-v', 'ON_ERROR_STOP=1', '-q', '-f', '-'], {
    input: text,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  });
}

function loadTargets() {
  if (SYMBOLS_ARG) {
    const syms = SYMBOLS_ARG.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
    const inList = syms.map((s) => `'${s.replace(/[^A-Z0-9.]/g, '')}'`).join(',');
    const out = sql(`SELECT id, symbol FROM stocks WHERE symbol IN (${inList}) ORDER BY id;`);
    return parseRows(out);
  }
  const off = ` OFFSET ${Math.max(0, OFFSET)}`;
  const lim = LIMIT > 0 ? ` LIMIT ${LIMIT}` : '';
  // stocks 表里混进了 5 条指数条目（上证指数/沪深300/中证500/深证成指/创业板指，is_active=true），
  // 它们不是个股：东财无财务指标，腾讯返回的「市值」是指数点位口径的伪值，必须排除。
  // 同口径也排除残留的北交所指数 899xxx。
  const out = sql(
    `SELECT id, symbol FROM stocks
     WHERE is_active = true
       AND COALESCE(industry, '') <> '指数'
       AND COALESCE(name, '') NOT IN ('上证指数', '深证成指', '创业板指', '中证500', '沪深300')
       AND symbol NOT LIKE '899%.BJ'
     ORDER BY id${lim}${off};`
  );
  return parseRows(out);
}
function parseRows(out) {
  return out.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const [id, symbol] = l.split('|');
    return { id: Number(id), symbol: String(symbol || '').trim().toUpperCase() };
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

async function fetchIndicators(secucode) {
  const url =
    'https://datacenter-web.eastmoney.com/api/data/v1/get' +
    '?sortColumns=REPORTDATE&sortTypes=-1&pageSize=8&pageNumber=1' +
    '&reportName=RPT_LICO_FN_CPD&columns=ALL' +
    `&filter=(SECUCODE="${encodeURIComponent(secucode)}")`;
  const text = await fetchText(url, { 'User-Agent': 'Mozilla/5.0' });
  const json = JSON.parse(text);
  const rows = json && json.result && json.result.data;
  return Array.isArray(rows) && rows.length > 0 ? rows : null;
}

async function fetchBalanceSummary(secucode) {
  const url =
    'https://datacenter-web.eastmoney.com/api/data/v1/get' +
    '?sortColumns=REPORT_DATE&sortTypes=-1&pageSize=1&pageNumber=1' +
    '&reportName=RPT_DMSK_FN_BALANCE&columns=ALL' +
    `&filter=(SECUCODE="${encodeURIComponent(secucode)}")`;
  const text = await fetchText(url, { 'User-Agent': 'Mozilla/5.0' });
  const json = JSON.parse(text);
  const rows = json && json.result && json.result.data;
  return Array.isArray(rows) && rows.length > 0 ? rows : null;
}

// ---------- 东财批量分页（全量回填的主路径） ----------
// 逐只请求 5541×2 ≈ 1.1 万次，实测 ~1 只/秒（要 90 分钟，且会给上游造成压力）。
// 东财 datacenter 支持按报告期批查、每页 500 行：
//   - RPT_LICO_FN_CPD   filter=(REPORTDATE>='2025-01-01')  约 117 页（覆盖最新期/上年年报/上年同期）
//   - RPT_DMSK_FN_BALANCE filter=(REPORT_DATE='<最新报告期>') 约 12 页
// 只取计算所需列，全量 ~30 秒完成。--symbols 模式仍走逐只直查。

const IND_COLUMNS = [
  'SECURITY_CODE', 'SECUCODE', 'REPORTDATE', 'DATEMMDD', 'DATATYPE',
  'BASIC_EPS', 'WEIGHTAVG_ROE', 'YSTZ', 'SJLTZ', 'ZXGXL',
  'TOTAL_OPERATE_INCOME', 'PARENT_NETPROFIT',
].join(',');
const BAL_COLUMNS = 'SECUCODE,REPORT_DATE,TOTAL_ASSETS,TOTAL_LIABILITIES,DEBT_ASSET_RATIO';
const BULK_PAGE_SIZE = 500;
const BULK_PAGE_CONCURRENCY = 6;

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
  if (!result) return { rows: [], pages: 0, count: 0 };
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
  let nextPage = 2;
  async function pageWorker() {
    for (;;) {
      const p = nextPage++;
      if (p > pages) return;
      try {
        const r = await fetchDatacenterPage(
          reportName, columns, filter, sortColumns, sortTypes, BULK_PAGE_SIZE, p);
        all.push(...r.rows);
      } catch (e) {
        failedPages++;
        console.warn(`[${label}] 第 ${p} 页失败: ${e.message}`);
      }
      await sleep(40);
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(BULK_PAGE_CONCURRENCY, Math.max(pages - 1, 1)) }, () => pageWorker()));
  console.log(`[${label}] 批量拉取 ${all.length}/${first.count} 行（${pages} 页，失败 ${failedPages} 页）`);
  return { rows: all, count: first.count, pages, failedPages };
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

/** 批量拉腾讯实时行情：返回 Map<tencentCode, { price, floatCapYuan, totalCapYuan }> */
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
      // 只解析 ASCII 数字/分隔符 `~`，用 latin1 解码即可（股票名是 GBK，本脚本不用）
      const text = await fetchText(url, { 'User-Agent': 'Mozilla/5.0', Referer: 'https://finance.qq.com/' });
      for (const line of text.split('\n')) {
        const m = line.match(/v_([a-z]{2}\d{6})="(.+)"/);
        if (!m) continue;
        const parts = m[2].split('~');
        if (parts.length < 46) continue;
        const p = (idx) => {
          const n = parseFloat(parts[idx]);
          return Number.isFinite(n) ? n : null;
        };
        const price = p(3);
        const floatYi = p(44); // 流通市值（亿元）
        const totalYi = p(45); // 总市值（亿元）
        map.set(m[1], {
          price: price !== null && price > 0 ? price : null,
          floatCapYuan: floatYi !== null && floatYi > 0 ? floatYi * 1e8 : null,
          totalCapYuan: totalYi !== null && totalYi > 0 ? totalYi * 1e8 : null,
        });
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
function numOrNull(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function round(v, digits) {
  if (v === null || !Number.isFinite(v)) return null;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

/** TTM 营业总收入（元）：最新期累计 + 最近年报 − 上年同期累计；缺项 → null */
function computeTtmRevenue(rows) {
  const latest = rows[0];
  const latestDate = String(latest.REPORTDATE || '').slice(0, 10);
  const latestRev = numOrNull(latest.TOTAL_OPERATE_INCOME);
  if (latestRev === null) return null;
  if (String(latest.DATEMMDD || '') === '年报') return latestRev;
  const m = /^(\d{4})-(\d{2}-\d{2})$/.exec(latestDate);
  if (!m) return null;
  const year = Number(m[1]);
  const mmdd = m[2];
  const annual = rows.find((r) => String(r.DATEMMDD || '') === '年报'
    && String(r.REPORTDATE || '').slice(0, 10) < latestDate);
  const prevSame = rows.find((r) => String(r.REPORTDATE || '').slice(0, 10) === `${year - 1}-${mmdd}`);
  if (!annual || !prevSame) return null;
  const annualRev = numOrNull(annual.TOTAL_OPERATE_INCOME);
  const prevRev = numOrNull(prevSame.TOTAL_OPERATE_INCOME);
  if (annualRev === null || prevRev === null) return null;
  const ttm = latestRev + annualRev - prevRev;
  return Number.isFinite(ttm) ? ttm : null;
}

function deriveIndicators(rows) {
  if (!rows || rows.length === 0) return {};
  const latest = rows[0];
  // 股息率：最近一次非空披露（季报常不披露 ZXGXL，不能因此置空/置 0）
  let dividendYield = null;
  for (const r of rows) {
    const v = numOrNull(r.ZXGXL);
    if (v !== null) { dividendYield = v; break; }
  }
  return {
    reportDate: /^\d{4}-\d{2}-\d{2}$/.test(String(latest.REPORTDATE || '').slice(0, 10))
      ? String(latest.REPORTDATE).slice(0, 10) : null,
    roe: numOrNull(latest.WEIGHTAVG_ROE),
    eps: numOrNull(latest.BASIC_EPS),
    revenueGrowth: numOrNull(latest.YSTZ),
    profitGrowth: numOrNull(latest.SJLTZ),
    parentNetProfit: numOrNull(latest.PARENT_NETPROFIT),
    dividendYield,
    ttmRevenue: computeTtmRevenue(rows),
  };
}

function deriveBalance(rows) {
  if (!rows || rows.length === 0) return {};
  const b = rows[0];
  const totalAssets = numOrNull(b.TOTAL_ASSETS);
  const totalLiabilities = numOrNull(b.TOTAL_LIABILITIES);
  let debtToEquity = null;
  if (totalAssets !== null && totalAssets > 0 && totalLiabilities !== null) {
    debtToEquity = (totalLiabilities / totalAssets) * 100;
  } else {
    const d = numOrNull(b.DEBT_ASSET_RATIO);
    if (d !== null) debtToEquity = d;
  }
  const balanceDate = String(b.REPORT_DATE || '').slice(0, 10);
  return {
    balanceDate: /^\d{4}-\d{2}-\d{2}$/.test(balanceDate) ? balanceDate : null,
    totalAssets,
    totalLiabilities,
    debtToEquity,
  };
}

const FIELD_KEYS = [
  'roe', 'roa', 'ps_ratio', 'eps', 'dividend_yield', 'circulating_market_cap',
  'debt_to_equity', 'revenue_growth', 'profit_growth', 'float_shares', 'total_shares',
];

function buildRecord(stock, ind, bal, quote) {
  const roa = ind.parentNetProfit !== null && bal.totalAssets !== null && bal.totalAssets > 0
    ? (ind.parentNetProfit / bal.totalAssets) * 100
    : null;
  const psRatio = quote && quote.totalCapYuan !== null && ind.ttmRevenue !== null && ind.ttmRevenue > 0
    ? quote.totalCapYuan / ind.ttmRevenue
    : null;
  const totalShares = quote && quote.totalCapYuan !== null && quote.price !== null
    ? quote.totalCapYuan / quote.price
    : null;
  const floatShares = quote && quote.floatCapYuan !== null && quote.price !== null
    ? quote.floatCapYuan / quote.price
    : null;

  const rec = {
    stock_id: stock.id,
    symbol: stock.symbol,
    roe: round(ind.roe, 4),
    roa: round(roa, 4),
    ps_ratio: round(psRatio, 4),
    eps: round(ind.eps, 4),
    dividend_yield: round(ind.dividendYield, 4),
    circulating_market_cap: round(quote ? quote.floatCapYuan : null, 2),
    debt_to_equity: round(bal.debtToEquity, 4),
    revenue_growth: round(ind.revenueGrowth, 4),
    profit_growth: round(ind.profitGrowth, 4),
    float_shares: round(floatShares, 4),
    total_shares: round(totalShares, 4),
    report_date: ind.reportDate || null,
    balance_date: bal.balanceDate || null,
  };
  rec.hasValue = FIELD_KEYS.some((k) => rec[k] !== null);
  return rec;
}

// ---------- SQL 生成 ----------
function sqlNullableNumber(v) {
  return v === null || v === undefined || !Number.isFinite(v) ? 'NULL' : String(v);
}
function sqlNullableDate(v) {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? `'${v}'` : 'NULL';
}
function sqlString(v) {
  return `'${String(v || '').replace(/'/g, "''")}'`;
}

const UPSERT_COLS = [
  'stock_id', 'roe', 'roa', 'ps_ratio', 'eps', 'dividend_yield',
  'circulating_market_cap', 'debt_to_equity', 'revenue_growth', 'profit_growth',
  'float_shares', 'total_shares', 'report_date', 'balance_date', 'source',
];

function recordToValues(rec) {
  return [
    String(rec.stock_id),
    sqlNullableNumber(rec.roe),
    sqlNullableNumber(rec.roa),
    sqlNullableNumber(rec.ps_ratio),
    sqlNullableNumber(rec.eps),
    sqlNullableNumber(rec.dividend_yield),
    sqlNullableNumber(rec.circulating_market_cap),
    sqlNullableNumber(rec.debt_to_equity),
    sqlNullableNumber(rec.revenue_growth),
    sqlNullableNumber(rec.profit_growth),
    sqlNullableNumber(rec.float_shares),
    sqlNullableNumber(rec.total_shares),
    sqlNullableDate(rec.report_date),
    sqlNullableDate(rec.balance_date),
    sqlString(rec.source),
    'NOW()', // updated_at（UPSERT_COLS 末尾列）
  ].join(', ');
}

function upsertRecords(records) {
  const CHUNK = 200;
  let written = 0;
  for (let i = 0; i < records.length; i += CHUNK) {
    const chunk = records.slice(i, i + CHUNK);
    const values = chunk.map((r) => `(${recordToValues(r)})`).join(',\n');
    const updates = UPSERT_COLS.filter((c) => c !== 'stock_id')
      .map((c) => `${c} = EXCLUDED.${c}`)
      .join(', ');
    const stmt =
      `INSERT INTO stock_fundamentals (${UPSERT_COLS.join(', ')}, updated_at) VALUES\n${values}\n` +
      `ON CONFLICT (stock_id) DO UPDATE SET ${updates}, updated_at = NOW();\n`;
    sqlExec(stmt);
    written += chunk.length;
  }
  return written;
}

// ---------- 主流程 ----------
async function main() {
  const t0 = Date.now();
  const targets = loadTargets();
  if (targets.length === 0) {
    console.error('未找到目标股票（检查 stocks 表 / --symbols）');
    process.exit(1);
  }
  console.log(`[fundamentals] 模式=${APPLY ? 'APPLY(写库)' : 'DRY-RUN(不写库)'} 目标=${targets.length} 只 ` +
    `concurrency=${CONCURRENCY} limit=${LIMIT || '全部'} offset=${OFFSET}`);

  // 1) 腾讯行情（市值/价格）按批先拉
  const { map: quotes, failedChunks } = await fetchTencentQuotes(targets.map((t) => t.symbol));
  console.log(`[fundamentals] 腾讯行情已拉取 ${quotes.size}/${targets.length} 只（失败批次 ${failedChunks}）`);

  // 2) 东财指标 + 资产负债表摘要：默认批量分页；--symbols 抽样走逐只直查
  const symbolMode = !!SYMBOLS_ARG;
  let indMap = null;
  let balMap = null;
  if (!symbolMode) {
    console.log('[fundamentals] 批量拉取东财主要财务指标（REPORTDATE>=2025-01-01）...');
    const indBulk = await fetchAllPages(
      'ind', 'RPT_LICO_FN_CPD', IND_COLUMNS, "(REPORTDATE>='2025-01-01')",
      'REPORTDATE,SECURITY_CODE', '-1,1');
    indMap = groupBySecucode(indBulk.rows);

    const head = await fetchDatacenterPage(
      'RPT_DMSK_FN_BALANCE', BAL_COLUMNS, "(REPORT_DATE>='2026-01-01')",
      'REPORT_DATE', '-1', 1, 1);
    const latestBalDate = String((head.rows[0] && head.rows[0].REPORT_DATE) || '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(latestBalDate)) throw new Error('无法确定最新资产负债表报告期');
    console.log(`[fundamentals] 批量拉取东财资产负债表摘要（REPORT_DATE='${latestBalDate}'）...`);
    const balBulk = await fetchAllPages(
      'bal', 'RPT_DMSK_FN_BALANCE', BAL_COLUMNS, `(REPORT_DATE='${latestBalDate}')`,
      'SECURITY_CODE', '1');
    balMap = groupBySecucode(balBulk.rows);
  }

  const stats = {
    processed: 0,
    noIndicators: 0,
    noBalance: 0,
    noQuote: 0,
    fetchErrors: 0,
    allNull: 0,
  };
  const perField = Object.fromEntries(FIELD_KEYS.map((k) => [k, { nonNull: 0, null: 0 }]));
  const records = [];
  const failures = [];
  let cursor = 0;

  async function worker() {
    for (;;) {
      const idx = cursor++;
      if (idx >= targets.length) return;
      const stock = targets[idx];
      let indRows = null;
      let balRows = null;
      if (symbolMode) {
        const indRet = await fetchIndicators(stock.symbol)
          .then((rows) => ({ rows, err: null }))
          .catch((e) => ({ rows: null, err: e }));
        const balRet = await fetchBalanceSummary(stock.symbol)
          .then((rows) => ({ rows, err: null }))
          .catch((e) => ({ rows: null, err: e }));
        indRows = indRet.rows;
        balRows = balRet.rows;
        if (indRet.err) {
          stats.fetchErrors++;
          if (failures.length < 15) failures.push(`${stock.symbol} indicators: ${indRet.err.message}`);
        }
        if (balRet.err) {
          stats.fetchErrors++;
          if (failures.length < 15) failures.push(`${stock.symbol} balance: ${balRet.err.message}`);
        }
      } else {
        indRows = indMap.get(stock.symbol) || null;
        const balArr = balMap.get(stock.symbol);
        balRows = balArr && balArr.length > 0 ? [balArr[0]] : null;
      }
      if (!indRows) stats.noIndicators++;
      if (!balRows) stats.noBalance++;
      const quote = quotes.get(toTencentCode(stock.symbol)) || null;
      if (!quote) stats.noQuote++;

      const ind = deriveIndicators(indRows);
      const bal = deriveBalance(balRows);
      const rec = buildRecord(stock, ind, bal, quote);
      rec.source = [
        indRows ? 'eastmoney:RPT_LICO_FN_CPD' : null,
        balRows ? 'eastmoney:RPT_DMSK_FN_BALANCE' : null,
        quote ? 'tencent:qt' : null,
      ].filter(Boolean).join('+') || 'none';

      stats.processed++;
      for (const k of FIELD_KEYS) {
        if (rec[k] === null) perField[k].null++;
        else perField[k].nonNull++;
      }
      if (!rec.hasValue) stats.allNull++;
      else records.push(rec);

      if (stats.processed % 100 === 0 || stats.processed === targets.length) {
        console.log(`[fundamentals] 进度 ${stats.processed}/${targets.length} ` +
          `(有值 ${records.length}, 全空 ${stats.allNull}, 抓取错误 ${stats.fetchErrors})`);
      }
      if (SLEEP_MS > 0) await sleep(SLEEP_MS);
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, targets.length) }, () => worker()));

  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);

  // 3) 写库 / 干跑抽样打印
  let written = 0;
  if (APPLY && records.length > 0) {
    written = upsertRecords(records);
  }

  console.log('\n================ 回填统计 ================');
  console.log(`模式: ${APPLY ? 'APPLY' : 'DRY-RUN'}   耗时: ${elapsed}s`);
  console.log(`目标股票: ${targets.length}   已处理: ${stats.processed}   待写/已写: ${APPLY ? written : records.length}`);
  console.log(`指标源无数据: ${stats.noIndicators}   资产负债表无数据: ${stats.noBalance}   腾讯行情无数据: ${stats.noQuote}   全空跳过: ${stats.allNull}   抓取错误: ${stats.fetchErrors}`);
  console.log('按字段覆盖（有值 / NULL）:');
  for (const k of FIELD_KEYS) {
    const p = perField[k];
    console.log(`  ${k.padEnd(24)} 有值=${String(p.nonNull).padStart(5)}  NULL=${String(p.null).padStart(5)}`);
  }
  if (failures.length > 0) {
    console.log('抓取失败样例:');
    for (const f of failures) console.log(`  - ${f}`);
  }
  if (!APPLY) {
    const sample = records.slice(0, 8);
    console.log('\n干跑样例（未写库）:');
    for (const r of sample) {
      console.log(`  ${r.symbol} roe=${r.roe} roa=${r.roa} eps=${r.eps} ps=${r.ps_ratio} ` +
        `div=${r.dividend_yield} debt=${r.debt_to_equity} rg=${r.revenue_growth} pg=${r.profit_growth} ` +
        `circcap=${r.circulating_market_cap} float=${r.float_shares} total=${r.total_shares} ` +
        `report=${r.report_date} bal=${r.balance_date}`);
    }
    console.log('\n提示：加 --apply 才会写入 stock_fundamentals。');
  }
  if (APPLY && written > 0) {
    const cov = sql(
      "SELECT count(*), count(roe), count(roa), count(ps_ratio), count(eps), count(dividend_yield), " +
      'count(circulating_market_cap), count(debt_to_equity), count(revenue_growth), count(profit_growth), ' +
      'count(float_shares), count(total_shares) FROM stock_fundamentals;'
    ).trim();
    console.log(`\n库内 stock_fundamentals 实测行数/各列非空: ${cov}`);
  }
}

main().catch((e) => {
  console.error('[fundamentals] 失败:', e);
  process.exit(1);
});
