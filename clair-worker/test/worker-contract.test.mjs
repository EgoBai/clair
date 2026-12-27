/**
 * Worker 自测：/api/search 与 POST /api/backtest/run 的契约与诚实性回归。
 *
 * 【为什么需要这个脚本】clair-worker/worker.js 是 Cloudflare Pages advanced mode
 * 的真实入口（_worker.js 与它逐字节相同），**没有构建步骤、也没有任何测试**，
 * 因此「加错一个字段名 / 漏注册一条路由」这类缺陷只能等部署到线上才暴露
 * （实测：/api/search 未注册 → 线上 404 → 前端「添加自选股」搜索框恒空）。
 *
 * 【怎么跑】node clair-worker/test/worker-contract.test.mjs
 *   - 零依赖，只用 node 内置能力
 *   - 全程离线。使用合成的上游报文，保留 Worker 路由、解析、计算与降级逻辑。
 *   - dataSource 断言验证这些输入对应的响应契约，不能据此判断上游当前是否可用。
 *
 * 【断言的关键点】
 *   1. /api/search 必须路由到 handleSearch（不是 404）
 *   2. /api/search?q=600519 必须命中真实条目（真源 = 内置 5541 只 A 股清单）
 *   3. /api/search?q=<不存在的词> 必须诚实降级：success=false + dataSource='unavailable'
 *   4. 回测响应必须带 requestedRange / actualRange / rangeNote 三个字段，
 *      且字段名与 frontend/src/types/backtest.ts 的 BacktestResult 一致
 *   5. 区间被截断时，warnings 必须非空且含截断说明
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WORKER_PATH = path.join(__dirname, '..', 'worker.js');

// Worker 是 ESM（export default { fetch }），可直接 import 后调用其 fetch 处理器
const worker = (await import(WORKER_PATH)).default;

let passed = 0;
let failed = 0;
const failures = [];

async function test(name, fn) {
  const originalFetch = globalThis.fetch;
  let fixtureError;
  // 用例串行执行，局部桩可覆盖默认桩。Worker 会捕获上游异常，漏配桩必须在此另行报错。
  globalThis.fetch = async (input) => {
    try {
      return upstreamResponse(new URL(input.url ?? input));
    } catch (error) {
      fixtureError ??= error;
      throw error;
    }
  };
  try {
    await fn();
    if (fixtureError) throw fixtureError;
    passed++;
    console.log(`  ✓ ${name}`);
  } catch (e) {
    failed++;
    const error = fixtureError ?? e;
    failures.push({ name, error });
    console.log(`  ✗ ${name}\n      ${error.message}`);
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// 固定工作日序列只供回测窗口和技术指标测试使用，覆盖预热期、截断日和完整区间。
const dailyBars = [];
for (let day = Date.UTC(2025, 9, 1); day <= Date.UTC(2026, 10, 4); day += 86400000) {
  const date = new Date(day);
  if ([0, 6].includes(date.getUTCDay())) continue;
  const close = 98 + dailyBars.length % 5;
  dailyBars.push([date.toISOString().slice(0, 10), close - 1, close, close + 1, close - 2, 1000].map(String));
}

// 同日两套独立报文。历史表 DEAL_AMT 单位百万元，kamt 的 buySellAmt 单位万元。
const northRows = [
  { TRADE_DATE: '2026-10-30 00:00:00', MUTUAL_TYPE: '001', DEAL_AMT: 131148.57, NET_DEAL_AMT: null },
  { TRADE_DATE: '2026-10-30 00:00:00', MUTUAL_TYPE: '003', DEAL_AMT: 88851.43, NET_DEAL_AMT: null },
];
const connectLegs = {
  hk2sh: { date2: '2026-10-30', dayAmtThreshold: 5200000, buySellAmt: 13114856.49, buyAmt: 0, sellAmt: 0, netBuyAmt: 0 },
  hk2sz: { date2: '2026-10-30', dayAmtThreshold: 5200000, buySellAmt: 8885143.51, buyAmt: 0, sellAmt: 0, netBuyAmt: 0 },
  sh2hk: { date2: '2026-10-30', dayAmtThreshold: 4200000, buySellAmt: 900000, buyAmt: 500000, sellAmt: 400000, netBuyAmt: 100000 },
  sz2hk: { date2: '2026-10-30', dayAmtThreshold: 4200000, buySellAmt: 750000, buyAmt: 350000, sellAmt: 400000, netBuyAmt: -50000 },
};

function reportRows(params) {
  const report = params.get('reportName');
  const filter = params.get('filter') ?? '';
  const TRADE_DATE = '2026-10-30 00:00:00';
  switch (report) {
    case 'RPT_MUTUAL_DEAL_HISTORY':
      assert.equal(filter, '(MUTUAL_TYPE in ("001","003"))');
      return northRows;
    case 'RPT_DATA_BLOCKTRADE':
      if (params.get('columns') === 'TRADE_DATE') return [{ TRADE_DATE }];
      return Array.from({ length: 6 }, (_, i) => ({
        TRADE_DATE, SECURITY_CODE: `60000${i}`, DEAL_PRICE: 9, CLOSE_PRICE: 10,
        DEAL_VOLUME: 100000, DEAL_AMT: 900000, PREMIUM_RATIO: -0.1,
      }));
    case 'RPT_DAILYBILLBOARD_DETAILSNEW':
      if (params.get('columns') === 'TRADE_DATE') return [{ TRADE_DATE }];
      return [
        { TRADE_DATE, SECURITY_CODE: '600000', BILLBOARD_BUY_AMT: 30000, BILLBOARD_SELL_AMT: 10000, BILLBOARD_NET_AMT: 20000 },
        { TRADE_DATE, SECURITY_CODE: '600519', BILLBOARD_BUY_AMT: 10000, BILLBOARD_SELL_AMT: 50000, BILLBOARD_NET_AMT: -40000 },
      ];
    case 'RPT_BILLBOARD_DAILYDETAILSBUY': return [{ OPERATEDEPT_NAME: '机构专用', BUY: 30000 }];
    case 'RPT_BILLBOARD_DAILYDETAILSSELL': return [{ OPERATEDEPT_NAME: '机构专用', SELL: 10000 }];
    case 'RPT_LIFT_GD':
    case 'RPT_LIFT_STAGE': {
      const FREE_DATE = filter.match(/FREE_DATE>='(\d{4}-\d{2}-01)'/)?.[1];
      assert.ok(FREE_DATE, `未提供解禁月份 ${filter}`);
      const row = { SECURITY_CODE: '600000', FREE_DATE };
      return report === 'RPT_LIFT_GD'
        ? [{ ...row, LIMITED_HOLDER_NAME: '测试股东' }]
        : [{ ...row, CURRENT_FREE_SHARES: 100, FREE_SHARES: 1000, LIFT_MARKET_CAP: 2000, FREE_RATIO: 0.1, NEW: 20 }];
    }
    case 'RPT_LICO_FN_CPD':
      if (filter.includes('999999')) return [];
      assert.equal(filter, '(SECUCODE="600519.SH")');
      // 超过 10 期，确保能检出 periods 默认值及上限失效。
      return Array.from({ length: 11 }, (_, i) => ({
        REPORTDATE: `${2025 - i}-12-31`, DATEMMDD: '年报', BASIC_EPS: 6, BPS: 20,
        WEIGHTAVG_ROE: 30, YSTZ: 10, SJLTZ: 12, XSMLL: 90,
      }));
    default: throw new Error(`未配置东财报表桩 ${report}`);
  }
}

function upstreamResponse({ origin, pathname, searchParams: params }) {
  if (origin === 'https://qt.gtimg.cn' && pathname.startsWith('/q=')) {
    const text = pathname.slice(3).split(',').filter((sym) => !sym.endsWith('999999')).map((sym) =>
      sym === 'bj430047' ? retiredQuoteLine(sym) : fakeQuoteLine(sym, sym.startsWith('sz')),
    ).join('\n');
    return new Response(Buffer.from(text, 'latin1'));
  }
  const endpoint = origin + pathname;
  switch (endpoint) {
    case 'https://web.ifzq.gtimg.cn/appstock/app/fqkline/get': {
      const [sym, , , , limit] = params.get('param').split(',');
      if (['bj833171', 'sh999999'].includes(sym)) return Response.json({ data: {} });
      assert.ok(['sh600519', 'sz399006', 'bj430047'].includes(sym), `未配置日线 ${sym}`);
      const bars = sym === 'bj430047' ? [['2025-09-30', '5.25', '5.29', '5.31', '5.20', '100']] : dailyBars;
      return Response.json({ code: 0, data: { [sym]: { qfqday: bars.slice(-Number(limit)) } } });
    }
    case 'https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData':
      return Response.json(params.get('symbol') === 'sh600519'
        ? [{ day: '2024-12-31', close: '90' }, { day: '2025-12-31', close: '100' }] : []);
    case 'https://push2his.eastmoney.com/api/qt/stock/kline/get':
      if (params.get('secid') === '1.999999') return Response.json({ data: null });
      assert.equal(params.get('secid'), '0.833171');
      return Response.json({ data: { klines: ['2025-09-30,11,12,13,10,300,360000'] } });
    case 'https://api.fund.eastmoney.com/f10/lsjz':
      return Response.json({ Data: { LSJZList: [{ DWJZ: '99.50', FSRQ: '2026-11-04' }] } });
    case 'https://datacenter-web.eastmoney.com/api/data/v1/get': {
      const data = reportRows(params);
      return Response.json({ success: true, result: { count: data.length, data } });
    }
    case 'https://push2.eastmoney.com/api/qt/kamt/get': return Response.json({ data: connectLegs });
    case 'https://reportapi.eastmoney.com/report/list': return Response.json({ data: [] });
  }
  if (origin === 'https://emweb.securities.eastmoney.com' && pathname.startsWith('/PC_HSF10/NewFinanceAnalysis/')) {
    assert.equal(params.get('code'), 'SH600519');
    const REPORT_DATE = params.get('dates');
    const fields = {
      zcfzbAjaxNew: { TOTAL_ASSETS: REPORT_DATE === '2025-12-31' ? 303834844021.44 : 300000000000,
        TOTAL_LIABILITIES: 60000000000, TOTAL_EQUITY: REPORT_DATE === '2025-12-31' ? 243834844021.44 : 240000000000,
        TOTAL_CURRENT_ASSETS: 100000000000,
        TOTAL_CURRENT_LIAB: 30000000000, INVENTORY: 20000000000, MONETARYFUNDS: 50000000000 },
      lrbAjaxNew: { TOTAL_OPERATE_INCOME: 1200, OPERATE_INCOME: 1100, OPERATE_COST: 300, OPERATE_PROFIT: 500,
        NETPROFIT: 400, PARENT_NETPROFIT: 390, BASIC_EPS: 6 },
      xjllbAjaxNew: { NETCASH_OPERATE: 400, NETCASH_INVEST: -100, NETCASH_FINANCE: -50, BEGIN_CCE: 100, END_CCE: 350 },
    }[pathname.split('/').at(-1)];
    assert.ok(fields, `未配置财报桩 ${pathname}`);
    return Response.json({ data: [{ REPORT_DATE, ...fields }] });
  }
  throw new Error(`未配置上游桩 ${endpoint}`);
}

function envStub() {
  return { DEEPSEEK_API_KEY: '', DEEPSEEK_BASE_URL: '' };
}

async function callWorker(url, init) {
  const res = await worker.fetch(new Request(url, init), envStub(), {});
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error(`响应不是合法 JSON (status=${res.status}): ${text.slice(0, 200)}`);
  }
  return { status: res.status, body };
}

// ============================================================
// 一、/api/search
// ============================================================

console.log('\n/api/search');

await test('路由已注册：GET /api/search?q=600519 返回 200（不再是 404）', async () => {
  const { status, body } = await callWorker('https://clair-api.pages.dev/api/search?q=600519');
  assert.equal(status, 200, `期望 200，实际 ${status}`);
  assert.equal(body.success, true, 'success 应为 true');
});

await test('命中真实股票：600519 → 贵州茅台（symbol/name/market/industry 齐全）', async () => {
  const { body } = await callWorker('https://clair-api.pages.dev/api/search?q=600519');
  assert.equal(body.success, true);
  assert.equal(body.dataSource, 'real', '命中真实数据时 dataSource 应为 real');
  assert.ok(Array.isArray(body.data.results), 'data.results 应为数组');
  assert.ok(body.data.results.length > 0, '不应为空');
  const hit = body.data.results.find((r) => r.symbol === '600519');
  assert.ok(hit, `结果中应含 600519，实际 ${JSON.stringify(body.data.results.slice(0, 3))}`);
  assert.equal(hit.name, '贵州茅台');
  assert.equal(hit.market, 'SH');
  assert.ok(typeof hit.industry === 'string' && hit.industry.length > 0, 'industry 应为非空字符串');
});

await test('按名称命中：平安 → 含中国平安', async () => {
  const { body } = await callWorker('https://clair-api.pages.dev/api/search?q=' + encodeURIComponent('平安'));
  assert.equal(body.success, true);
  assert.equal(body.dataSource, 'real');
  const names = body.data.results.map((r) => r.name);
  assert.ok(names.includes('中国平安'), `结果应含中国平安，实际 ${JSON.stringify(names.slice(0, 5))}`);
});

await test('total 是数字且与 results 长度一致（信封顶层 + data 内两处）', async () => {
  const { body } = await callWorker('https://clair-api.pages.dev/api/search?q=600');
  assert.equal(typeof body.total, 'number', '信封顶层 total 应为数字');
  assert.equal(typeof body.data.total, 'number', 'data.total 应为数字');
  assert.equal(body.total, body.results.length, '顶层 total 应等于返回条数');
  assert.equal(body.data.total, body.results.length, 'data.total 应等于返回条数');
  assert.deepEqual(body.results, body.data.results, '顶层 results 与 data.results 应同源');
});

await test('前端消费路径可用：body.data.results 是数组（WatchlistPage.tsx:335 读的就是它）', async () => {
  const { body } = await callWorker('https://clair-api.pages.dev/api/search?q=600519');
  assert.ok(Array.isArray(body.data?.results),
    `body.data.results 必须是数组（前端按此取值），实际 ${JSON.stringify(body.data)}`);
  assert.ok(body.data.results.length > 0, '不应为空');
});

await test('无匹配时诚实降级：success=false + dataSource=unavailable + 空数组 + message', async () => {
  const { status, body } = await callWorker('https://clair-api.pages.dev/api/search?q=' + encodeURIComponent('zzz不存在的股票xyz'));
  assert.equal(body.success, false, '无匹配时 success 应为 false');
  assert.equal(body.dataSource, 'unavailable', '无匹配时 dataSource 应为 unavailable');
  assert.ok(Array.isArray(body.data.results), 'data.results 应为数组');
  assert.equal(body.data.results.length, 0, '无匹配时 results 应为空数组');
  assert.ok(body.message && body.message.length > 0, '应给出明确 message');
  assert.ok(typeof status === 'number');
});

await test('缺 q 参数时显式 400 + success=false', async () => {
  const { status, body } = await callWorker('https://clair-api.pages.dev/api/search');
  assert.equal(status, 400, `期望 400，实际 ${status}`);
  assert.equal(body.success, false);
  assert.equal(body.dataSource, 'unavailable');
  assert.ok(body.message && body.message.length > 0, '应给出明确 message');
});

await test('搜索真源是内置真实清单：命中结果不含任何 Math.random 生成的代码', async () => {
  const { body } = await callWorker('https://clair-api.pages.dev/api/search?q=60');
  const workerSrc = readFileSync(WORKER_PATH, 'utf8');
  // 搜索结果必须来自 FULL_STOCK_LIST 常量（静态真实清单），不是运行时随机生成
  assert.ok(workerSrc.includes('const FULL_STOCK_LIST'), 'worker 应内置 FULL_STOCK_LIST 真实清单');
  for (const r of body.data.results) {
    assert.match(r.symbol, /^\d{6}$/, `symbol 应为 6 位真实代码，实际 ${r.symbol}`);
  }
});

// ============================================================
// 一之三、/api/stocks/:symbol —— 北交所旧代码不得把停用快照当今日行情
// ============================================================
// 背景：北交所在 2025 年把 43x/83x/87x 段整体迁移到 920 段。旧代码在腾讯只剩一条
// 「停用快照」：open/high/low/volume 全 0、close 与 prevClose 相等、时间戳停在当日 09:00。
// 直接透出会让页面把「0.00 涨跌 / 0 手」当成今日行情（零值顶替空态）。
// 正确做法：下钻日线还原最后成交日（实测 430047 → 2025-09-30），当日字段置 null，
// dataSource 标 partial 并给出中文说明；正常标的（600519 / 920047）必须保持 real。

console.log('\n/api/stocks/:symbol（北交所旧代码时效）');

await test('旧代码 430047：dataSource=partial、交易日回退到最后成交日、当日字段为 null 而不是 0', async () => {
  const { status, body } = await callWorker('https://clair-api.pages.dev/api/stocks/430047');
  assert.equal(status, 200);
  assert.equal(body.success, true);
  const d = body.data || {};
  assert.equal(d.dataSource, 'partial', '停用代码必须标 partial，不能标 real');
  assert.ok(typeof d.note === 'string' && d.note.includes('北交所旧代码'), 'note 应说明是北交所旧代码');
  const q = d.quote || {};
  assert.ok(typeof q.tradeDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(q.tradeDate), 'tradeDate 必须是具体交易日');
  assert.equal(q.tradeDate, '2025-09-30', '旧代码应取日线最后成交日');
  assert.ok(Number.isFinite(q.closePrice) && q.closePrice > 0, '最后成交价必须是真实数字');
  for (const k of ['openPrice', 'highPrice', 'lowPrice', 'volume', 'turnover', 'turnoverRate']) {
    assert.equal(q[k], null, `${k} 必须是 null（不是 0，也不该沿用停用快照）`);
  }
});

await test('同公司新代码 920047：dataSource=real、成交量>0、当日字段是数字', async () => {
  const { body } = await callWorker('https://clair-api.pages.dev/api/stocks/920047');
  const d = body.data || {};
  assert.equal(d.dataSource, 'real', '迁移后的 920 段代码应走真实行情');
  assert.ok(d.quote.volume > 0, `920047 成交量应>0，实际 ${d.quote.volume}`);
  assert.ok(Number.isFinite(d.quote.openPrice) && d.quote.openPrice > 0);
});

await test('正常标的 600519 不受影响：dataSource=real、六档行情齐全', async () => {
  const { body } = await callWorker('https://clair-api.pages.dev/api/stocks/600519');
  const d = body.data || {};
  assert.equal(d.dataSource, 'real');
  assert.equal(d.note, null);
  for (const k of ['openPrice', 'highPrice', 'lowPrice', 'volume', 'turnover']) {
    assert.ok(Number.isFinite(d.quote[k]) && d.quote[k] > 0, `600519 的 ${k} 应为正数`);
  }
});

// ============================================================
// 二、POST /api/backtest/run 的区间披露
// ============================================================

console.log('\nPOST /api/backtest/run');

function assertRangeFields(body) {
  const d = body.data;
  assert.ok(d, '响应应含 data');
  assert.ok(d.requestedRange, '应含 requestedRange');
  assert.ok(d.actualRange, '应含 actualRange');
  assert.ok('rangeNote' in d, '应含 rangeNote');
  // 字段名必须与 frontend/src/types/backtest.ts 的 BacktestResult 一致
  assert.ok(typeof d.requestedRange.start === 'string', 'requestedRange.start 应为字符串');
  assert.ok(typeof d.requestedRange.end === 'string', 'requestedRange.end 应为字符串');
  assert.ok(typeof d.actualRange.start === 'string', 'actualRange.start 应为字符串');
  assert.ok(typeof d.actualRange.end === 'string', 'actualRange.end 应为字符串');
  assert.equal(typeof d.actualRange.klineCount, 'number', 'actualRange.klineCount 应为数字');
  assert.equal(typeof d.actualRange.truncated, 'boolean', 'actualRange.truncated 应为布尔');
  assert.equal(typeof d.rangeNote, 'string', 'rangeNote 应为字符串');
  assert.ok(d.rangeNote.includes('完整覆盖') || d.rangeNote.includes('未被完整覆盖'),
    `rangeNote 应说明覆盖情况，实际：${d.rangeNote}`);
}

async function runBacktest(startDate, endDate) {
  const originalNow = Date.now;
  Date.now = () => Date.parse('2026-11-04T08:00:00Z'); // 与行情桩同日，保持未来日期检查生效
  try {
    return await callWorker('https://clair-api.pages.dev/api/backtest/run', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: '600519', strategy: 'ma_cross', startDate, endDate, initialCapital: 1000000 }),
    });
  } finally {
    Date.now = originalNow;
  }
}

await test('截断场景：endDate 落在无K线的日期时，披露 requestedRange/actualRange/rangeNote', async () => {
  const { status, body } = await runBacktest('2026-06-01', '2026-10-24');
  assert.equal(status, 200, `期望 200，实际 ${status}`);
  assert.equal(body.success, true);
  assertRangeFields(body);

  const d = body.data;
  assert.equal(d.requestedRange.start, '2026-06-01', 'requestedRange.start 应为请求值');
  assert.equal(d.requestedRange.end, '2026-10-24', 'requestedRange.end 应为请求值');

  // 实际区间不得超出请求区间（Worker 只做「向前裁剪」，不会凭空造数据）
  assert.ok(d.actualRange.start >= d.requestedRange.start, 'actualRange.start 不应早于请求起点');
  assert.ok(d.actualRange.end <= d.requestedRange.end, 'actualRange.end 不应晚于请求终点');

  assert.equal(d.actualRange.end, '2026-10-23', '周六应截断到周五');
  assert.equal(d.actualRange.truncated, true, '区间不一致时 truncated 应为 true');
  assert.ok(Array.isArray(d.warnings) && d.warnings.length > 0, '截断时 warnings 必须非空');
  assert.ok(d.warnings.some((w) => /不一致|后移|未/.test(w)),
    `warnings 应含截断说明，实际：${JSON.stringify(d.warnings)}`);
  assert.ok(d.rangeNote.includes('未被完整覆盖'), `截断时 rangeNote 应说明未被完整覆盖，实际：${d.rangeNote}`);
});

await test('未截断场景：可用区间完整时 rangeNote 说明「完整覆盖」', async () => {
  const { body } = await runBacktest('2026-06-02', '2026-10-23');
  assert.equal(body.success, true);
  assertRangeFields(body);
  const d = body.data;
  assert.equal(d.actualRange.truncated, false);
  assert.equal(d.actualRange.start, d.requestedRange.start);
  assert.equal(d.actualRange.end, d.requestedRange.end);
  assert.ok(d.rangeNote.includes('完整覆盖'), `未截断时 rangeNote 应说明已完整覆盖，实际：${d.rangeNote}`);
});

// ============================================================
// 三、/api/market/kline + top-gainers/losers + index-tech
// （IndexDetailPage.tsx 消费的三组路由，此前未注册 → 线上 404）
// ============================================================

console.log('\n/api/market/kline');

await test('K线：sz399006&days=10 → 200、dataSource=real、并行数组等长', async () => {
  const { status, body } = await callWorker('https://clair-api.pages.dev/api/market/kline?symbol=sz399006&days=10');
  assert.equal(status, 200, `期望 200，实际 ${status}`);
  assert.equal(body.success, true);
  assert.equal(body.dataSource, 'real', '有真实K线时 dataSource 应为 real');
  const d = body.data;
  // 前端 backtestDataService.ts:141/242 读 data.dataSource（非顶层）；
  // Worker 曾只写顶层 → 真实 K 线被判 unavailable → 多因子实验室恒「数据未接入」。
  assert.equal(d.dataSource, body.dataSource,
    'data.dataSource 必须与顶层同值（前端读内层，缺了即判数据不可用）');
  assert.ok(Array.isArray(d.dates) && d.dates.length > 0, 'dates 应为非空数组');
  assert.ok(d.dates.length <= 10, `days=10 时 dates 不应超过 10 根，实际 ${d.dates.length}`);
  // 前端 IndexDetailPage.tsx:126-151 按并行数组取值，长度必须一致
  for (const key of ['opens', 'prices', 'highs', 'lows', 'volumes']) {
    assert.ok(Array.isArray(d[key]), `data.${key} 应为数组`);
    assert.equal(d[key].length, d.dates.length, `data.${key} 与 dates 长度应一致`);
  }
  // 日期格式与数值合理性（不臆造：close 必须落在 [low, high] 内）
  assert.match(d.dates[0], /^\d{4}-\d{2}-\d{2}$/, '日期应为 YYYY-MM-DD');
  for (let i = 0; i < d.dates.length; i++) {
    assert.ok(d.prices[i] > 0, 'close 应为正数（不返回 0 冒充）');
    assert.ok(d.highs[i] >= d.prices[i] && d.prices[i] >= d.lows[i],
      `close 应在 [low, high] 内，第 ${i} 行：h=${d.highs[i]} c=${d.prices[i]} l=${d.lows[i]}`);
  }
  assert.ok(d.source === 'tencent' || d.source === 'sina' || d.source === 'eastmoney',
    `source 应为真实来源标注，实际 ${d.source}`);
});

await test('K线：缺 symbol 参数 → 显式 400 + 中文 message', async () => {
  const { status, body } = await callWorker('https://clair-api.pages.dev/api/market/kline');
  assert.equal(status, 400, `期望 400，实际 ${status}`);
  assert.equal(body.success, false);
  assert.ok(body.error && body.error.length > 0, '应给出明确 error message');
});

await test('K线：纯 6 位代码（无市场信息）→ 拒绝猜测，显式 400', async () => {
  // 000001 同时是上证指数与平安银行，无市场信息时宁拒不猜（诚实 > 好看）
  const { status, body } = await callWorker('https://clair-api.pages.dev/api/market/kline?symbol=000001');
  assert.equal(status, 400, `期望 400，实际 ${status}`);
  assert.equal(body.success, false);
  assert.ok(/symbol/i.test(body.error || ''), 'error 应说明 symbol 问题');
});

console.log('\n/api/stocks/:symbol/kline（个股详情页契约）');

await test('个股K线：默认日线 → 250 根、字段名 open/close/high/low、dataSource 内外同值', async () => {
  const { status, body } = await callWorker('https://clair-api.pages.dev/api/stocks/600519/kline');
  assert.equal(status, 200, `期望 200，实际 ${status}`);
  assert.equal(body.success, true);
  assert.equal(body.dataSource, 'real', '有真实K线时顶层 dataSource 应为 real');
  const d = body.data;
  assert.equal(d.dataSource, body.dataSource, 'data.dataSource 必须与顶层同值');
  assert.equal(d.period, 'daily');
  assert.ok(Array.isArray(d.quotes) && d.quotes.length > 0, 'quotes 应为非空数组');
  assert.equal(d.quotes.length, 250, '默认 limit 应为 250');
  assert.equal(d.count, d.quotes.length, 'count 应等于 quotes 长度');
  const bar = d.quotes[d.quotes.length - 1];
  // StockDetailPage.tsx:209-217 读 q.open/q.close/q.high/q.low；
  // Worker 曾返回 openPrice/closePrice → 线上 K 线被 `|| 0` 抹成 0（本地 Express 正常）。
  for (const key of ['open', 'close', 'high', 'low', 'volume', 'turnover']) {
    assert.ok(typeof bar[key] === 'number' && Number.isFinite(bar[key]), `第 bar.${key} 应为有限数`);
  }
  assert.equal(bar.openPrice, undefined, '不应再返回 openPrice（契约只有 open）');
  assert.ok(bar.close > 0, 'close 应为正数（不返回 0 冒充）');
  assert.ok(bar.high >= bar.close && bar.close >= bar.low, 'close 应落在 [low, high] 内');
  assert.match(bar.tradeDate, /^\d{4}-\d{2}-\d{2}$/, 'tradeDate 应为 YYYY-MM-DD');
  // 升序（图表与指标计算都依赖）
  for (let i = 1; i < d.quotes.length; i++) {
    assert.ok(d.quotes[i].tradeDate >= d.quotes[i - 1].tradeDate, '日线应按日期升序');
  }
});

await test('个股K线：weekly/monthly 聚合 → 周月线根数少于日线、开=首/收=尾/高低为极值', async () => {
  const daily = (await callWorker('https://clair-api.pages.dev/api/stocks/600519/kline?limit=250')).body.data.quotes;
  for (const period of ['weekly', 'monthly']) {
    const { status, body } = await callWorker(`https://clair-api.pages.dev/api/stocks/600519/kline?period=${period}&limit=250`);
    assert.equal(status, 200);
    const d = body.data;
    assert.equal(d.period, period);
    assert.ok(d.quotes.length > 0, `${period} 应有数据`);
    assert.ok(d.quotes.length < daily.length, `${period} 根数应少于日线（${d.quotes.length} < ${daily.length}）`);
    const last = d.quotes[d.quotes.length - 1];
    const lastDaily = daily[daily.length - 1];
    assert.ok(last.high >= last.open && last.high >= last.close && last.low <= last.open && last.low <= last.close,
      `${period} 高低应为区间极值`);
    assert.equal(last.close, lastDaily.close, `${period} 最后一根收盘应等于同日日线收盘`);
  }
});

console.log('\n/api/ai/multi-signal/:symbol（个股多信号面板）');

await test('多信号：600519 → 200 real、信号非空、summary 计数与信号条数一致、narrative 声明未接入源', async () => {
  const { status, body } = await callWorker('https://clair-api.pages.dev/api/ai/multi-signal/600519');
  assert.equal(status, 200, `期望 200，实际 ${status}`);
  assert.equal(body.success, true);
  assert.equal(body.dataSource, 'real');
  const d = body.data;
  assert.equal(d.dataSource, 'real', 'data.dataSource 必须与顶层同值');
  assert.ok(Array.isArray(d.signals) && d.signals.length > 0, 'signals 应为非空数组');
  // 只允许真实计算出来的信号名（不出现 HMM/板块/外部情绪这类 Worker 未接入的源）
  const allowed = new Set(['日涨跌幅', '成交量', '振幅', '价格位置', '均线趋势', 'RSI(14)', 'MACD', '布林带位置', '市场宽度']);
  for (const s of d.signals) {
    assert.ok(allowed.has(s.name), `未预期信号 ${s.name}`);
    assert.ok(['bullish', 'bearish', 'neutral'].includes(s.direction), `${s.name} direction 非法`);
    assert.ok(['short', 'medium', 'long'].includes(s.timeframe), `${s.name} timeframe 非法`);
    assert.ok(typeof s.confidence === 'number' && s.confidence > 0 && s.confidence <= 1);
    assert.ok(typeof s.source === 'string' && s.source.length > 0);
  }
  const { bullish, bearish, neutral } = d.summary;
  assert.equal(bullish + bearish + neutral, d.signals.length, 'summary 计数应等于信号条数');
  assert.ok(['bullish', 'bearish', 'neutral'].includes(d.summary.overall));
  assert.ok(typeof d.summary.confidence === 'number' && d.summary.confidence >= 0 && d.summary.confidence <= 1);
  assert.ok(typeof d.narrative === 'string' && d.narrative.includes('未接入'), 'narrative 应声明未接入的信号源');
});

await test('多信号：未知代码 → 200 unavailable 且 signals 为空（不用市场宽度凑一条信号）', async () => {
  const { status, body } = await callWorker('https://clair-api.pages.dev/api/ai/multi-signal/999999');
  assert.equal(status, 200);
  assert.equal(body.dataSource, 'unavailable');
  assert.deepEqual(body.data.signals, []);
  assert.deepEqual(body.data.summary, { bullish: 0, bearish: 0, neutral: 0, overall: 'neutral', confidence: 0 });
  assert.ok(typeof body.data.narrative === 'string' && body.data.narrative.includes('暂不可得'));
});

console.log('\n/api/market/top-gainers | top-losers');

for (const kind of ['gainers', 'losers']) {
  await test(`${kind}：→ 200、real、字段齐、symbol 为裸 6 位、change_percent 可转数字`, async () => {
    const { status, body } = await callWorker(`https://clair-api.pages.dev/api/market/top-${kind}?limit=10`);
    assert.equal(status, 200, `期望 200，实际 ${status}`);
    assert.equal(body.success, true, `有真实行情时 success 应为 true：${JSON.stringify(body).slice(0, 200)}`);
    assert.equal(body.dataSource, 'real');
    const list = body.data[kind === 'gainers' ? 'topGainers' : 'topLosers'];
    assert.ok(Array.isArray(list) && list.length > 0, '榜单应为非空数组');
    assert.ok(list.length <= 10, '不应超过 limit=10');
    for (const row of list) {
      assert.match(row.symbol, /^\d{6}$/, `symbol 应为裸 6 位代码，实际 ${row.symbol}`);
      assert.ok(typeof row.name === 'string' && row.name.length > 0, 'name 应为非空字符串');
      assert.ok(typeof row.close_price === 'number' && row.close_price > 0, 'close_price 应为正数');
      const pct = parseFloat(row.change_percent);
      assert.ok(Number.isFinite(pct), `change_percent 应可转数字，实际 ${row.change_percent}`);
      assert.ok(Math.abs(pct) <= 44, `change_percent 超出 A 股涨跌停物理范围，疑似脏数据：${row.change_percent}`);
    }
  });
}

await test('top-gainers：limit=3 只返回 3 条（上限 50 封顶）', async () => {
  const { body } = await callWorker('https://clair-api.pages.dev/api/market/top-gainers?limit=3');
  const list = body.data.topGainers;
  assert.ok(list.length <= 3, `limit=3 时不应超过 3 条，实际 ${list.length}`);
});

console.log('\n/api/market/index-tech');

await test('index-tech：sz399006 → real、rsi14∈[0,100]、compositeScore∈[0,100]、契约字段齐', async () => {
  const { status, body } = await callWorker('https://clair-api.pages.dev/api/market/index-tech/sz399006');
  assert.equal(status, 200, `期望 200，实际 ${status}`);
  assert.equal(body.success, true);
  assert.equal(body.dataSource, 'real');
  const d = body.data;
  assert.equal(d.indexSymbol, 'sz399006');
  assert.ok(d.indexName && d.indexName.length > 0, 'indexName 应为非空字符串');
  assert.match(d.asOf, /^\d{4}-\d{2}-\d{2}$/, 'asOf 应为 YYYY-MM-DD 交易日');
  assert.ok(d.source === 'tencent' || d.source === 'sina' || d.source === 'eastmoney',
    `source 应为真实来源标注，实际 ${d.source}`);
  for (const k of ['ma5', 'ma10', 'ma20', 'ma60']) {
    const v = d.ma[k];
    if (v !== null) assert.ok(typeof v === 'number' && v > 0, `ma.${k} 为数值时应为正数，实际 ${v}`);
  }
  assert.ok(d.rsi14 === null || (d.rsi14 >= 0 && d.rsi14 <= 100), `rsi14 应在 [0,100]，实际 ${d.rsi14}`);
  assert.ok(Number.isInteger(d.compositeScore) && d.compositeScore >= 0 && d.compositeScore <= 100,
    `compositeScore 应为 0-100 整数，实际 ${d.compositeScore}`);
  assert.ok(typeof d.positionAdvice === 'string' && d.positionAdvice.includes('规则'),
    'positionAdvice 应为中文且标注规则计算属性');
});

await test('诚实性：worker.js 全文无 Math.random（禁止任何随机值冒充数据）', async () => {
  const workerSrc = readFileSync(WORKER_PATH, 'utf8');
  assert.ok(!workerSrc.includes('Math.random'), 'worker.js 不得包含 Math.random');
});

// ============================================================
// 三·二、多模块路由可达性（此前线上 18 条 404）
//
// 【为什么必须有这一节】2026-11-01 实测线上 https://clair-api.pages.dev 上
// 下列 18 条端点全部返回 404 `{"success":false,"error":"Not found"}`，前端只能
// 显示「接口请求失败」，用户看到的是「多模块数据不可用」——看起来像产品坏了。
// 而真相分两类：① 能接真实源但没挂路由（P0/P1）；② 无真实源（P2）。
// 两类都必须「HTTP 200 + dataSource」，**绝不允许再用 404 表达任何一类**：
//   · 404 会被 frontend/src/utils/apiStatus.ts 判成 `not-deployed`（环境没挂接口）
//   · 2xx + dataSource:'unavailable' 才被判成 `unavailable`（接口在、该口径没数据）
//   · 2xx + dataSource:'real'/'static' 才是真有内容
// ============================================================

console.log('\n多模块路由可达性（原 18 条 404）');

/**
 * 每条路由的最低可接受形态。
 * real/static 类断言内容非空壳；unavailable 类断言「有中文原因 + 无伪造数值」。
 * 真实源端点允许「上游临时不可达 → unavailable」，但**不允许 404**、不允许空壳。
 */
const MULTI_MODULE_ROUTES = [
  { path: '/api/market/realtime', allow: ['real'] },
  { path: '/api/breadth/current', allow: ['tencent'] },
  { path: '/api/etf/list', allow: ['real'] },
  { path: '/api/macro/overview', allow: ['real', 'partial'] },
  { path: '/api/block-trades', allow: ['realtime', 'unavailable'] },
  { path: '/api/top-traders/overview', allow: ['eastmoney', 'unavailable'] },
  { path: '/api/top-traders/seat/rank', allow: ['eastmoney', 'unavailable'] },
  { path: '/api/lockup/calendar', allow: ['real', 'unavailable'] },
  { path: '/api/north-bound/overview', allow: ['real', 'unavailable'] },
  { path: '/api/hk-connect/summary', allow: ['real', 'unavailable'] },
  { path: '/api/margin/overview', allow: ['unavailable'] },
  { path: '/api/event-calendar/events', allow: ['unavailable'] },
  { path: '/api/financials/summary', allow: ['real', 'unavailable'] },
  { path: '/api/news/research/reports', allow: ['real', 'unavailable'] },
  { path: '/api/risk-center/portfolio', allow: ['unavailable'] },
  { path: '/api/strategy-templates', allow: ['static'] },
  { path: '/api/backtest/presets', allow: ['static'] },
];

for (const { path: p, allow } of MULTI_MODULE_ROUTES) {
  await test(`${p} → 200（不再 404）+ dataSource ∈ {${allow.join('|')}}`, async () => {
    const { status, body } = await callWorker('https://clair-api.pages.dev' + p);
    assert.equal(status, 200, `期望 200，实际 ${status}（404 会让前端显示「接口请求失败」）`);
    assert.notEqual(body.error, 'Not found', '不得再返回路由未命中的 404 体');
    assert.ok(typeof body.dataSource === 'string' && body.dataSource.length > 0,
      `顶层必须有 dataSource，实际 ${JSON.stringify(body).slice(0, 200)}`);
    assert.ok(allow.includes(body.dataSource),
      `dataSource 应为 ${allow.join('/')}，实际 ${body.dataSource}`);
    assert.ok(body.data && typeof body.data === 'object', '应含 data 对象（空态也要给形状）');
    // 顶层与 data 内两处 dataSource 必须同源，杜绝「两级 dataSource 互相矛盾」。
    // 例外：data 为数组的端点（etf/list）没有 data 内层，dataSource 只在顶层。
    if (!Array.isArray(body.data)) {
      assert.equal(body.data.dataSource, body.dataSource,
        `顶层 ${body.dataSource} 与 data.dataSource ${body.data.dataSource} 必须一致`);
    }
    if (body.dataSource === 'unavailable') {
      assert.equal(body.success, false, '诚实不可用时 success 必须为 false');
      assert.ok(typeof body.message === 'string' && body.message.length > 10, '必须给出中文原因');
      assert.ok(body.message.length > 0 && /[\u4e00-\u9fa5]/.test(body.message), 'message 必须是中文');
    } else {
      assert.equal(body.success, true, `${body.dataSource} 态下 success 应为 true`);
    }
  });
}

// ============================================================
// 三·三、真实源的「内容证」：断言不是空壳
// ============================================================

console.log('\n多模块真实内容（非空壳）');

await test('market/realtime：三大指数均为真实点位（价格>0、涨跌幅有限、名称含汉字）', async () => {
  const { body } = await callWorker('https://clair-api.pages.dev/api/market/realtime');
  assert.equal(body.dataSource, 'real');
  for (const key of ['shanghai', 'shenzhen', 'chinext']) {
    const q = body.data[key];
    assert.ok(q, `缺少 ${key}`);
    assert.ok(typeof q.price === 'number' && q.price > 0, `${key}.price 应为正数，实际 ${q.price}`);
    assert.ok(Number.isFinite(q.changePct) && Math.abs(q.changePct) < 20,
      `${key}.changePct 应为有限且合理的百分数，实际 ${q.changePct}`);
    assert.ok(/[\u4e00-\u9fa5]/.test(q.name || ''),
      `${key}.name 必须含汉字（GBK 解码失配会变乱码，禁止乱码冒充 real），实际 ${JSON.stringify(q.name)}`);
  }
  // breadth 允许为 null（行情不可得），但绝不允许是「全 0 假分布」
  if (body.data.breadth) {
    const b = body.data.breadth;
    assert.ok(b.up + b.down > 1000, `breadth 涨跌家数合计应 >1000，实际 ${b.up}+${b.down}`);
  }
});

await test('breadth/current：涨跌家数自洽（adv+dec+flat===total）、newHighs 诚实为 null', async () => {
  const { body } = await callWorker('https://clair-api.pages.dev/api/breadth/current');
  assert.equal(body.dataSource, 'tencent');
  const d = body.data;
  assert.equal(d.advancing + d.declining + d.unchanged, d.totalStocks,
    '涨/跌/平之和应等于 totalStocks');
  assert.ok(d.totalStocks > 4000, `全市场标的应 >4000，实际 ${d.totalStocks}`);
  assert.ok(d.turnover > 1e11, `全市场成交额应 >1000 亿（1e11 元），实际 ${d.turnover}`);
  // 新高/新低腾讯源不提供 → 必须 null，绝不能是 0（0 会被读成「今日无新高」）
  assert.equal(d.newHighs, null, 'newHighs 应为 null（不可用 ≠ 0）');
  assert.equal(d.newLows, null, 'newLows 应为 null（不可用 ≠ 0）');
  assert.ok(d.unavailableFields.includes('newHighs') && d.unavailableFields.includes('newLows'));
  assert.ok(d.quotedSymbols <= d.requestedSymbols,
    `报价数(${d.quotedSymbols})不应超过清单数(${d.requestedSymbols})——超过说明指数行串进了个股`);
  assert.ok(['bullish', 'bearish', 'neutral'].includes(d.marketSentiment));
  assert.ok(d.sentimentScore >= -100 && d.sentimentScore <= 100);
});

await test('etf/list：扁平契约 json.data 为数组、覆盖率自洽、premiumRate 只在行情+净值都有时才给数', async () => {
  const { body } = await callWorker('https://clair-api.pages.dev/api/etf/list');
  assert.equal(body.dataSource, 'real');
  // 2026-11-04 契约变更：data 由 {data:[...]} 拍平为直接数组（与 Express 侧 #107-C8 同形），
  // 元信息提到顶层。这条断言防止任何人把它改回双层嵌套。
  const d = body.data;
  assert.ok(Array.isArray(d) && d.length > 0, 'data 应为非空数组（ETFPage 读的就是它）');
  assert.equal(body.count, d.length, 'count 必须等于数组长度');
  for (const e of d) {
    assert.match(e.symbol, /^\d{6}$/, `ETF 代码应为 6 位，实际 ${e.symbol}`);
    assert.ok(e.name.length > 0);
    if (e.premiumRate !== null) {
      assert.ok(typeof e.price === 'number' && e.price > 0 && e.nav > 0,
        `premiumRate 有数时必须同时有真实 price 与 nav：${JSON.stringify(e)}`);
      const expected = +(((e.price - e.nav) / e.nav) * 100).toFixed(2);
      // 用容差比较而非严格相等：±0.00 的 -0/0 与两位小数舍入会让 Object.is 判失败
      assert.ok(Math.abs(e.premiumRate - expected) <= 0.011,
        `premiumRate(${e.premiumRate}) 必须由真实 price(${e.price})/nav(${e.nav}) 算出，期望≈${expected}`);
    }
    // 无真实源的四个字段必须 null（P0-LEAK C-3）
    for (const k of ['trackingError', 'dividendYield', 'expenseRatio', 'holdings']) {
      assert.equal(e[k], null, `${k} 无真实源，必须为 null`);
      assert.equal(e.fieldSources[k], 'unavailable');
    }
  }
  assert.match(body.quoteCoverage, /^\d+\/\d+$/, 'quoteCoverage 应在顶层');
});

await test('macro/overview：core 六张卡齐全、不可用卡 valueText=不可用（不是 0）、无编造序列', async () => {
  const { body } = await callWorker('https://clair-api.pages.dev/api/macro/overview');
  assert.ok(['real', 'partial'].includes(body.dataSource));
  const core = body.data.core;
  assert.equal(core.length, 6, `core 应为 6 张卡，实际 ${core.length}`);
  const labels = core.map((c) => c.label);
  for (const want of ['上涨家数', '下跌家数', '涨停家数', '上涨板块占比', '板块平均涨幅', '全市场成交额']) {
    assert.ok(labels.includes(want), `缺少卡片「${want}」，实际 ${labels.join('/')}`);
  }
  for (const c of core) {
    assert.equal(typeof c.available, 'boolean');
    assert.ok(['up', 'down', 'flat'].includes(c.direction));
    assert.ok(Array.isArray(c.series));
    if (c.available === false) {
      assert.equal(c.valueText, '不可用', `不可用卡不得给数值，实际 ${c.valueText}`);
      assert.equal(c.series.length, 0, '不可用卡不得有序列');
    }
    // series 只允许空数组：Worker 无盘中快照落库，凭空造序列即造假
    assert.equal(c.series.length, 0, `series 必须为空（无历史快照落库），实际 ${c.series.length}`);
  }
  // 无真实源的三块必须空数组 + 字段级标注
  for (const k of ['trend24', 'rates', 'calendar']) {
    assert.deepEqual(body.data[k], [], `${k} 无真实源，应为空数组而不是编造内容`);
    assert.equal(body.data.fields[k], 'unavailable');
  }
});

await test('block-trades：真实记录 + 分页与汇总自洽（count 与 trades 长度一致）', async () => {
  const { body } = await callWorker('https://clair-api.pages.dev/api/block-trades?pageSize=5');
  assert.equal(body.dataSource, 'realtime');
  const d = body.data;
  assert.match(d.date, /^\d{4}-\d{2}-\d{2}$/, `应回填真实数据日期，实际 ${d.date}`);
  assert.ok(Array.isArray(d.trades) && d.trades.length > 0, '默认视图应有真实记录');
  assert.ok(d.trades.length <= 5, 'pageSize=5 时不应超过 5 条');
  for (const t of d.trades) {
    assert.match(t.symbol, /^\d{6}$/);
    assert.ok(t.amount > 0 && t.price > 0 && t.volume > 0, `金额/价格/量应为正数：${JSON.stringify(t)}`);
    assert.ok(Number.isFinite(t.discount) && Math.abs(t.discount) < 100, `折溢价应为百分数：${t.discount}`);
    assert.ok(typeof t.id === 'string' && t.id.includes(t.symbol), 'id 应为稳定字符串');
  }
  assert.ok(d.summary.tradeCount === d.pagination.total,
    `summary.tradeCount(${d.summary.tradeCount}) 应等于分页总数(${d.pagination.total})`);
  assert.ok(d.summary.premiumCount + d.summary.discountCount <= d.summary.tradeCount);
});

await test('top-traders/overview：tradeDate 为真实交易日、净买入榜有真实金额', async () => {
  const { body } = await callWorker('https://clair-api.pages.dev/api/top-traders/overview');
  assert.equal(body.dataSource, 'eastmoney');
  const d = body.data;
  assert.match(d.tradeDate, /^\d{4}-\d{2}-\d{2}$/, '应为真实数据日期（拿不到时为空串，不是今天）');
  assert.ok(d.totalStocks > 0, `上榜家数应 >0，实际 ${d.totalStocks}`);
  assert.equal(d.buyDominantCount + d.sellDominantCount <= d.totalStocks, true);
  assert.ok(d.topBuyStocks.length > 0 && d.topSellStocks.length > 0, '买卖榜均应有条目');
  for (const s of [...d.topBuyStocks, ...d.topSellStocks]) {
    assert.match(s.symbol, /^\d{6}$/);
    assert.ok(Number.isFinite(s.netAmount) && s.netAmount !== 0, '净买入额应为非零数值');
  }
  // 上游不含行业字段 → 诚实空对象，绝不编造行业分布
  assert.deepEqual(d.industryDistribution, {});
});

await test('lockup/calendar：expiries/byDate/summary 三者自洽', async () => {
  const { body } = await callWorker('https://clair-api.pages.dev/api/lockup/calendar');
  assert.equal(body.dataSource, 'real');
  const d = body.data;
  assert.ok(Array.isArray(d.expiries) && d.expiries.length > 0, '当月应有解禁记录');
  assert.equal(d.summary.totalEvents, d.expiries.length, 'summary.totalEvents 应等于明细条数');
  assert.equal(d.summary.totalStocks, new Set(d.expiries.map((e) => e.symbol)).size);
  const inByDate = Object.values(d.byDate).reduce((s, arr) => s + arr.length, 0);
  assert.equal(inByDate, d.expiries.length, 'byDate 汇总条数应等于明细条数');
  for (const e of d.expiries) {
    assert.match(e.expiryDate, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(e.marketValue >= 0 && e.totalShares >= 0);
    assert.ok(!('shareholder' in e) || typeof e.shareholder === 'string');
  }
});

await test('north-bound/overview：净买额恒 null（停披露）、成交额真实、flows 刻意置空', async () => {
  const { body } = await callWorker('https://clair-api.pages.dev/api/north-bound/overview?days=5');
  assert.equal(body.dataSource, 'real');
  const d = body.data;
  assert.ok(Array.isArray(d.dealFlows));
  assert.equal(d.dealFlows.length, 2);
  assert.equal(d.latestTradeDate, '2026-10-30');
  assert.equal(d.byDate.length, 1);
  assert.equal(d.byDate[0].shDealAmount, 13114857, '沪股通应将百万元换算成万元');
  assert.equal(d.byDate[0].szDealAmount, 8885143, '深股通应将百万元换算成万元');
  for (const r of d.dealFlows) {
    assert.equal(r.netDealAmount, null, '净买额自 2024-08-19 起停披露，必须 null（严禁倒算）');
    assert.ok(r.dealAmount > 0, `成交额应为正数，实际 ${r.dealAmount}`);
    assert.ok(['沪股通', '深股通'].includes(r.channel));
    assert.equal(r.dataSource, 'real');
  }
  for (const r of d.byDate) {
    assert.equal(r.shNetInflow, null);
    assert.equal(r.szNetInflow, null);
    assert.equal(r.totalNetInflow, null);
    if (r.shDealAmount !== null && r.szDealAmount !== null) {
      assert.equal(r.totalDealAmount, r.shDealAmount + r.szDealAmount, '合计应等于两通道之和');
    }
  }
  assert.deepEqual(d.flows, [], 'flows 语义为净流入，必须置空（填 0 = 0 值顶替空态）');
  assert.deepEqual(d.sectors, []);
  assert.equal(body.netInflowDisclosure.disclosed, false);
  // 单位换算证：成交额应与同日港股通 kamt 的 dealAmount 同量级（亿元），不得少报 100 倍
  const hk = await callWorker('https://clair-api.pages.dev/api/hk-connect/summary');
  assert.equal(hk.body.dataSource, 'real');
  assert.equal(hk.body.data.data.date, d.latestTradeDate);
  assert.equal(hk.body.data.data.northbound.dealAmount, 2200, 'kamt 的万元应换算成亿元');
  assert.equal(d.byDate[0].totalDealAmount / 10000, hk.body.data.data.northbound.dealAmount);
});

await test('hk-connect/summary：北向拆分口径停披露 → buyIn/sellOut/dayNetIn 全 null、remain 恒 null', async () => {
  const { body } = await callWorker('https://clair-api.pages.dev/api/hk-connect/summary');
  assert.equal(body.dataSource, 'real');
  const s = body.data.data;
  assert.match(s.date, /^\d{4}-\d{2}-\d{2}$/);
  // 北向：受"停止披露"规则约束
  assert.equal(s.northbound.netFlowDisclosed, false, '北向买卖拆分口径已停披露');
  assert.equal(s.northbound.buyIn, null);
  assert.equal(s.northbound.sellOut, null);
  assert.equal(s.northbound.dayNetIn, null);
  assert.ok(s.northbound.dealAmount > 0, '成交额是真实可得的');
  assert.equal(s.northbound.threshold, 1040, '沪+深股通每日额度合计 1040 亿');
  // 南北向额度余额均不可得
  assert.equal(s.northbound.remain, null);
  assert.equal(s.southbound.remain, null);
  // 南向样本披露了买卖拆分及净买额。
  assert.equal(s.southbound.netFlowDisclosed, true);
  assert.equal(s.southbound.dayNetIn, 5);
  assert.equal(s.southbound.dayNetIn, s.southbound.buyIn - s.southbound.sellOut);
});

await test('market/summary：与 breadth/current 共用同一份聚合（只数/成交额/涨跌家数三者必须相等）', async () => {
  const s = (await callWorker('https://clair-api.pages.dev/api/market/summary')).body;
  const b = (await callWorker('https://clair-api.pages.dev/api/breadth/current')).body;
  assert.equal(s.dataSource, 'real', '有真实行情时顶层 dataSource 应为 real');
  assert.equal(s.data.dataSource, s.dataSource, '顶层与 data 内两处 dataSource 必须同源');
  assert.equal(s.data.totalStocks, b.data.totalStocks,
    `两个端点的全市场只数必须相等（同一批行情只聚合一次），summary=${s.data.totalStocks} breadth=${b.data.totalStocks}`);
  assert.equal(s.data.totalTurnover, b.data.turnover,
    `两个端点的全市场成交额必须相等，summary=${s.data.totalTurnover} breadth=${b.data.turnover}`);
  assert.equal(s.data.risingStocks, b.data.advancing);
  assert.equal(s.data.fallingStocks, b.data.declining);
  assert.equal(s.data.unchangedStocks, b.data.unchanged);
  assert.equal(s.data.limitUpCount, b.data.limitUp);
  assert.equal(s.data.limitDownCount, b.data.limitDown);
  // 成交额单位＝元（若是万元量级会小 1e4，若是亿元会大 1e8）：A 股日成交 1000 亿~5 万亿
  assert.ok(s.data.totalTurnover > 1e11 && s.data.totalTurnover < 5e12,
    `成交额应为「元」量级（1e11~5e12），实际 ${s.data.totalTurnover}`);
});

await test('market/summary：不再把指数快照行算进家数（totalStocks 不得超过清单标的数）', async () => {
  const s = (await callWorker('https://clair-api.pages.dev/api/market/summary')).body;
  const b = (await callWorker('https://clair-api.pages.dev/api/breadth/current')).body;
  // 指数污染时 totalStocks 会变成 清单数+9（实测 5550 vs 5541）→ 这条能精确抓住回归
  assert.ok(s.data.totalStocks <= b.data.requestedSymbols,
    `summary.totalStocks(${s.data.totalStocks}) 不应超过清单标的数(${b.data.requestedSymbols})——超过说明指数行又串进来了`);
  // 成交额若混入 9 条指数行（其成交额本身是成份股合计）会放大约 3 倍
  assert.ok(s.data.totalTurnover < 4e12,
    `成交额 ${s.data.totalTurnover} 明显超出 A 股单日可解释范围，疑似指数行重复计入`);
});

await test('market/summary：date 为真实数据交易日（YYYY-MM-DD）而不是请求时刻', async () => {
  const s = (await callWorker('https://clair-api.pages.dev/api/market/summary')).body;
  assert.match(s.data.date, /^\d{4}-\d{2}-\d{2}$/, `date 应为交易日日期，实际 ${s.data.date}`);
  assert.equal(s.data.date, s.data.asOf, 'date 与 asOf 应同源（同一交易日）');
  assert.equal(typeof s.data.asOfIsFallback, 'boolean');
  assert.ok(!/T\d{2}:\d{2}:\d{2}/.test(s.data.date), 'date 不得是 ISO 时刻（那是请求时刻，不是数据日期）');
});

console.log('\n三·二 /api/ai/market-insight 与 /api/market/summary 同源一致性（成交额/涨跌停/涨跌家数）');

await test('market-insight：成交额/涨跌停/涨跌家数与 market/summary 完全一致（剔除指数行，涨跌停按交易所价）', async () => {
  // 先拉 summary（轻量，负责刷新 30s 行情缓存），再拉 insight（重，含板块聚合），
  // 两次调用必须落在同一份广度快照上，否则「同一时刻两个端点两个数」本身就是缺陷。
  const summary = (await callWorker('https://clair-api.pages.dev/api/market/summary')).body;
  const insight = (await callWorker('https://clair-api.pages.dev/api/ai/market-insight')).body;
  assert.equal(summary.success, true,
    `summary 未成功：success=${summary.success} dataSource=${summary.dataSource} message=${summary.message || ''}`);
  assert.equal(insight.success, true,
    `insight 未成功：success=${insight.success} dataSource=${insight.dataSource} message=${insight.message || ''}`);
  assert.equal(insight.dataSource, 'real', `insight 顶层 dataSource 应为 real，实际 ${insight.dataSource}`);
  assert.equal(insight.data.dataSource, 'real', `insight.data.dataSource 应为 real，实际 ${insight.data.dataSource}`);
  const i = insight.data;
  const s = summary.data;
  assert.equal(i.totalTurnover, s.totalTurnover,
    `成交额必须与市场宽度同源：insight=${i.totalTurnover} summary=${s.totalTurnover}`);
  assert.equal(i.limitUpCount, s.limitUpCount,
    `涨停家数必须与市场宽度同源：insight=${i.limitUpCount} summary=${s.limitUpCount}`);
  assert.equal(i.limitDownCount, s.limitDownCount,
    `跌停家数必须与市场宽度同源：insight=${i.limitDownCount} summary=${s.limitDownCount}`);
  assert.equal(i.risingStocks, s.risingStocks,
    `上涨家数不一致：insight=${i.risingStocks} summary=${s.risingStocks}`);
  assert.equal(i.fallingStocks, s.fallingStocks,
    `下跌家数不一致：insight=${i.fallingStocks} summary=${s.fallingStocks}`);
  assert.equal(i.unchangedStocks, s.unchangedStocks,
    `平盘家数不一致：insight=${i.unchangedStocks} summary=${s.unchangedStocks}`);
  assert.equal(i.totalStocks, s.totalStocks,
    `总只数不一致：insight=${i.totalStocks} summary=${s.totalStocks}`);
  assert.equal(i.asOf, s.asOf, `数据交易日不一致：insight=${i.asOf} summary=${s.asOf}`);
  // 前端卡片文字也必须是同一套数字（防「字段修了、展示没修」）
  assert.equal(i.metrics['上涨家数'], String(s.risingStocks),
    `metrics.上涨家数 与 summary 不一致：${i.metrics['上涨家数']} vs ${s.risingStocks}`);
  assert.equal(i.metrics['下跌家数'], String(s.fallingStocks),
    `metrics.下跌家数 与 summary 不一致：${i.metrics['下跌家数']} vs ${s.fallingStocks}`);
  assert.equal(i.metrics['涨停'], `${s.limitUpCount} 只`,
    `metrics.涨停 与 summary 不一致：${i.metrics['涨停']} vs ${s.limitUpCount} 只`);
  // 成交额量级防护：指数行重复计入时会放大约 3 倍（线上实测 4.5 万亿 vs 宽度 1.46 万亿）
  assert.ok(i.totalTurnover > 1e11 && i.totalTurnover < 4e12,
    `insight 成交额 ${i.totalTurnover} 超出 A 股单日可解释范围（1e11~4e12），疑似指数行重复计入`);
  // 家数量级防护：指数行会让 totalStocks 多出 9 条
  assert.ok(i.totalStocks <= s.requestedSymbols,
    `insight.totalStocks=${i.totalStocks} 超过清单标的数 ${s.requestedSymbols}，疑似指数行串入`);
});

await test('north-bound/overview：两通道均有成交额 → dataSource 为 real，且净买额恒 null', async () => {
  const { body } = await callWorker('https://clair-api.pages.dev/api/north-bound/overview?days=10');
  const flows = body.data.dealFlows;
  assert.ok(flows.length > 0, '应有真实成交额行');
  const withAmount = flows.filter((r) => r.dealAmount !== null).length;
  assert.equal(body.data.dealAmountCoverage, `${withAmount}/${flows.length}`,
    'dealAmountCoverage 应如实披露有值行数');
  assert.equal(withAmount, 2);
  assert.equal(body.dataSource, 'real');
  for (const r of flows) assert.equal(r.netDealAmount, null, '净买额恒 null（停披露，严禁倒算）');
  assert.equal(body.netInflowDisclosed, false);
});

for (const amount of [null, 0]) {
  await test(`north-bound/overview：成交额为 ${amount} 时保留原值及覆盖率`, async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async (input) => {
      const url = new URL(input.url ?? input);
      if (url.searchParams.get('reportName') !== 'RPT_MUTUAL_DEAL_HISTORY') return original(input);
      const data = northRows.map((row) => ({ ...row, DEAL_AMT: amount }));
      return Response.json({ success: true, result: { count: data.length, data } });
    };
    const { body } = await callWorker('https://clair-api.pages.dev/api/north-bound/overview?days=5');
    assert.equal(body.dataSource, amount === null ? 'partial' : 'real');
    assert.equal(body.data.dataSource, body.dataSource);
    assert.equal(body.data.dealAmountCoverage, amount === null ? '0/2' : '2/2');
    assert.equal(body.data.byDate[0].totalDealAmount, amount);
    for (const r of body.data.dealFlows) {
      assert.equal(r.dealAmount, amount);
      assert.equal(r.netDealAmount, null);
    }
    assert.equal(body.netInflowDisclosed, false);
  });
}

await test('静态配置：strategy-templates 15 条与 presets 5 条，且绝不标 real', async () => {
  const t = await callWorker('https://clair-api.pages.dev/api/strategy-templates');
  assert.equal(t.body.dataSource, 'static');
  assert.notEqual(t.body.dataSource, 'real', '静态配置不得冒充真实行情');
  assert.equal(t.body.data.templates.length, 15, '应为 strategy_templates 表的 15 条 system 预置');
  for (const tpl of t.body.data.templates) {
    assert.ok(typeof tpl.name === 'string' && tpl.name.length > 0);
    assert.ok(Array.isArray(tpl.conditions) && tpl.conditions.length > 0, '每条模板都要有筛选条件');
    assert.equal(tpl.is_system, true);
  }
  const p = await callWorker('https://clair-api.pages.dev/api/backtest/presets');
  assert.equal(p.body.dataSource, 'static');
  assert.equal(p.body.data.presets.length, 5);
  for (const pre of p.body.data.presets) {
    assert.ok(['ma_cross', 'rsi', 'macd', 'boll'].includes(pre.type), `未知策略类型 ${pre.type}`);
    assert.ok(pre.params && typeof pre.params === 'object');
  }
});

await test('P2 诚实空态：3 条无真实源端点全部 200 + unavailable + 中文原因（不是 404、不是 0 值假数据）', async () => {
  // 注：/api/financials/summary 已于 2026-11-01 接入东财 emweb F10 真实源，
  // 不再是「无真实源」，已移出本清单（其契约见「三·四」小节）。
  // 注：/api/news/research/reports 已于 2026-11-06 接入东财研报真实源，
  // 同样移出本清单（其契约见「三·五」小节）。
  const paths = [
    '/api/margin/overview',
    '/api/event-calendar/events',
    '/api/risk-center/portfolio',
  ];
  for (const p of paths) {
    const { status, body } = await callWorker('https://clair-api.pages.dev' + p);
    assert.equal(status, 200, `${p} 必须是 200（404 会被判成「端点未挂载」）`);
    assert.equal(body.success, false, `${p} 无真实源时 success 必须为 false`);
    assert.equal(body.dataSource, 'unavailable', `${p} dataSource 应为 unavailable`);
    assert.ok(body.message.length > 10 && /[\u4e00-\u9fa5]/.test(body.message), `${p} 必须给出中文原因`);
    assert.equal(body.code, 'DATA_UNAVAILABLE');
    // 数值型缺失必须是 null（不是 0）——逐字段断言，避免把「0 顶替空态」放过去
    if ('overview' in body.data) assert.equal(body.data.overview, null, 'margin overview 必须 null 而不是 0 值对象');
    if ('metrics' in body.data) assert.equal(body.data.metrics, null, 'risk-center 指标必须 null');
  }
});

// ============================================================
// 三·五、个股研究：研报 / 公告 / 个股新闻真实源
//
// 2026-11-06 接入。三条都必须 200 + dataSource，不得 404；real 时字段
// 必须完整（标题/链接/日期），unavailable 时必须给中文原因，且 items 为空。
// 研报与公告是两套真实源；新闻不得用公告冒充。
// ============================================================

console.log('\n个股研究：研报 / 公告 / 个股新闻');

// ────────────────────────────────────────────────────────────────────────────
// 【为什么这里必须桩上游】本组此前直接打真实东财 / 新浪接口：本地能绿，CI 当天
// 上游回「HTTP 200 + 空列表」时，worker 如实标 dataSource:'real' 但 items 为空，
// 「real ⇒ items 非空」这条诚实断言就随机失败（实测 127 通过 / 1 失败）。
// 现按同文件 fund-flow / ai-chat 的既有做法替换 globalThis.fetch：
//   · real / unavailable 两条分支都可重复验证，不再依赖当天外网是否有数据；
//   · 断言不放宽：real 仍要求 items 非空 + 字段完整；unavailable 仍要求空数组 + 中文原因。
// 桩数据逐字段照 worker 的上游映射填写，不用 Math.random / 0 顶替空态。
// ────────────────────────────────────────────────────────────────────────────

// 东财研报列表 reportapi.eastmoney.com/report/list → j.data[]（worker 映射 infoCode/title/orgSName…）
const STUB_RESEARCH_REPORTS_BODY = JSON.stringify({
  data: [{
    infoCode: 'AP202611041831416424',
    title: '贵州茅台：2025年报点评：品牌壁垒稳固，现金流稳健',
    stockName: '贵州茅台', stockCode: '600519', orgSName: '中信证券',
    publishDate: '2026-11-04', emRatingName: '买入', indvInduName: '食品饮料',
  }],
});

// 东财公告库 np-anotice-stock.eastmoney.com/api/security/ann → j.data.list[]（art_code/codes/columns）
const STUB_ANNOUNCEMENTS_BODY = JSON.stringify({
  data: {
    list: [{
      art_code: 'AN202611041831416425',
      title: '贵州茅台：2025年年度报告',
      display_time: '2026-11-04 18:31:42',
      codes: [{ stock_code: '600519', short_name: '贵州茅台' }],
      columns: [{ column_name: '年报' }],
    }],
  },
});

// 东财资讯搜索 JSONP search-api-web.eastmoney.com/search/jsonp → jQuery({result:{cmsArticleWebOld:[]}})
const STUB_STOCK_NEWS_SEARCH_BODY = 'jQuery(' + JSON.stringify({
  result: {
    cmsArticleWebOld: [{
      code: 'NEWS202611041831416424',
      title: '贵州茅台：2025年营收与净利润保持稳健增长',
      content: '公司披露2025年经营情况，品牌优势与渠道结构持续优化。',
      url: 'https://finance.eastmoney.com/a/20261104001.html',
      mediaName: '东方财富网', date: '2026-11-04 18:00:00',
    }],
  },
}) + ')';

// 研报正文页 data.eastmoney.com/report/zw_stock.jshtml → worker 解析 `var zwinfo={...};` 的 notice_content 分段。
// 用 JSON.stringify 生成 JSON 文本，避免手写转义；\n 会被正确编码并还原为真实段落分隔。
const STUB_REPORT_DETAIL_HTML = '<html><body><script>\nvar zwinfo=' + JSON.stringify({
  info_code: 'AP202611041831416424',
  notice_title: '贵州茅台：2025年报点评：品牌壁垒稳固，现金流稳健',
  notice_content: '　贵州茅台2025年营业收入保持稳健增长。\n　　公司品牌壁垒稳固，渠道结构持续优化。\n　　风险提示：需求波动与政策变化。',
  notice_date: '2026-11-04', source_sample_name: '中信证券', researcher: '张三,李四',
  security: [{ stock: '600519', short_name: '贵州茅台', publish_relation: [{ publishName: '食品饮料' }] }],
  attach_pages: 8, attach_url: 'https://pdf.eastmoney.com/AP202611041831416424.pdf',
}) + ';\n</script></body></html>';

/**
 * @param {'real'|'unavailable'|'detail-404'} scenario
 *   real        —— 上游均正常回一条真实形态记录（可重复）
 *   unavailable —— 上游全部抛错，走 worker 的诚实降级（200 + unavailable）
 *   detail-404  —— 仅研报正文页回 404（未知编号）
 */
async function withStubbedResearchFetch(scenario, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = async function (input) {
    const u = typeof input === 'string' ? input : input.url;
    const isDetail = u.includes('data.eastmoney.com/report/zw_stock.jshtml');
    if (scenario === 'detail-404') {
      if (isDetail) return new Response('<html>404</html>', { status: 404 });
      throw new Error(`stubbed test 不应请求该 URL: ${u}`);
    }
    if (scenario === 'unavailable') throw new Error('上游不可达（桩）');
    if (isDetail) {
      return new Response(STUB_REPORT_DETAIL_HTML, { status: 200, headers: { 'Content-Type': 'text/html' } });
    }
    if (u.includes('reportapi.eastmoney.com/report/list')) {
      return new Response(STUB_RESEARCH_REPORTS_BODY, { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (u.includes('np-anotice-stock.eastmoney.com/api/security/ann')) {
      return new Response(STUB_ANNOUNCEMENTS_BODY, { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (u.includes('search-api-web.eastmoney.com/search/jsonp')) {
      return new Response(STUB_STOCK_NEWS_SEARCH_BODY, { status: 200, headers: { 'Content-Type': 'text/javascript' } });
    }
    if (u.includes('np-listapi.eastmoney.com/comm/web/getNewsByColumns') || u.includes('zhibo.sina.com.cn/api/zhibo/feed')) {
      // 定向检索已命中时不会走到这里；真被调到也如实回 HTML 拦截，不塞假新闻。
      return new Response('<html>blocked</html>', { status: 200 });
    }
    throw new Error(`stubbed test 不应请求该 URL: ${u}`);
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

/**
 * 守两条诚实契约（由桩上游决定期望分支，不再靠当天外网猜）：
 *   real        → success=true、items 非空且 title/url 字段完整、url 为真实 http 链接
 *   unavailable → success=false、items 为空数组、中文原因、HTTP 200（不是 404、不是假数据）
 */
async function assertResearchItems(path, label, expect) {
  const { status, body } = await callWorker('https://clair-api.pages.dev' + path);
  assert.equal(status, 200, label + ' 必须 200（404 会被判成端点未挂载）');
  assert.equal(body.dataSource, expect, label + ` dataSource 应为 ${expect}，实际 ${body.dataSource}`);
  const items = Array.isArray(body.data) ? body.data : (body.data && body.data.items);
  if (expect === 'unavailable') {
    assert.equal(body.success, false, label + ' unavailable 时 success 必须 false');
    assert.ok(typeof body.message === 'string' && body.message.length > 10 && /[\u4e00-\u9fa5]/.test(body.message),
      label + ' 必须给中文原因');
    assert.deepEqual(items, [], label + ' 不可用时 items 必须为空数组');
    return;
  }
  assert.equal(body.success, true, label + ' real 时 success 必须 true');
  assert.ok(Array.isArray(items) && items.length > 0, label + ' real 时 items 不能为空');
  for (const item of items.slice(0, 5)) {
    assert.ok(typeof item.title === 'string' && item.title.length > 0, label + ' item.title 必填');
    assert.ok(typeof item.url === 'string' && /^https?:\/\//.test(item.url), label + ' item.url 必须是真实 http 链接');
    assert.ok(!item.url.includes('#'), label + ' item.url 不得是 # 占位');
  }
}

const RESEARCH_ENDPOINTS = [
  ['/api/news/research/reports?symbol=600519&limit=5', '研报'],
  ['/api/news/announcements/600519?limit=5', '公告'],
  ['/api/news/stock-news/600519?limit=5', '个股新闻'],
];

await test('/api/news/research/reports?symbol=600519：200 + real 时研报字段完整（桩上游）', async () => {
  await withStubbedResearchFetch('real', () =>
    assertResearchItems(RESEARCH_ENDPOINTS[0][0], '研报', 'real'));
});

await test('/api/news/announcements/600519：200 + real 时公告字段完整（桩上游）', async () => {
  await withStubbedResearchFetch('real', () =>
    assertResearchItems(RESEARCH_ENDPOINTS[1][0], '公告', 'real'));
});

await test('/api/news/stock-news/600519：200 + real 时个股新闻字段完整（与公告分开，桩上游）', async () => {
  await withStubbedResearchFetch('real', () =>
    assertResearchItems(RESEARCH_ENDPOINTS[2][0], '个股新闻', 'real'));
});

await test('个股研究三端点：上游不可达 → 200 + unavailable + 空 items + 中文原因（不 404、不假数据）', async () => {
  for (const [p, label] of RESEARCH_ENDPOINTS) {
    await withStubbedResearchFetch('unavailable', () => assertResearchItems(p, label, 'unavailable'));
  }
});

// 单篇研报正文：真实源 zwinfo.notice_content → paragraphs；未知编号必须 404，
// 上游不可用必须 unavailable + paragraphs:[]，不允许用标题/摘要拼正文。
// 正文页同样依赖真实东财页面（该编号若下线或页面结构变动，CI 就随机红）→ 一并桩化。
await test('/api/news/research/reports/AP202611041831416424：200 + real 正文分段（桩上游）', async () => {
  await withStubbedResearchFetch('real', async () => {
    const { status, body } = await callWorker('https://clair-api.pages.dev/api/news/research/reports/AP202611041831416424');
    assert.equal(status, 200);
    assert.equal(body.dataSource, 'real');
    assert.equal(body.success, true);
    assert.equal(body.data.stockCode, '600519');
    assert.ok(body.data.paragraphs.length > 0, '正文段落不能为空');
    assert.equal(body.data.paragraphCount, body.data.paragraphs.length);
    assert.ok(/^https?:\/\//.test(body.data.pdfUrl), 'PDF 必须是真实链接');
    assert.ok(body.data.sourceUrl.includes('infocode=AP202611041831416424'), '来源链接必须是小写 infocode');
  });
});

await test('/api/news/research/reports/AP000000000000000000：未知编号 404 不编造（桩上游）', async () => {
  await withStubbedResearchFetch('detail-404', async () => {
    const { status, body } = await callWorker('https://clair-api.pages.dev/api/news/research/reports/AP000000000000000000');
    assert.equal(status, 404);
    assert.equal(body.success, false);
    assert.equal(body.code, 'REPORT_NOT_FOUND');
    assert.equal(body.data, undefined);
  });
});

// ============================================================
// 三·四、/api/fund-flow/market 的累计口径（缺失 null ≠ 真实 0）
//
// 【缺陷背景】旧实现 `all.reduce((s, q) => s + (q.turnover || 0), 0)` 把「上游没给
// 成交额」改写成「成交额 0 元」→ 前端渲染「全市场零成交」这种假事实（后端同款缺陷
// 已在 3e4b785c2 修掉）。修好后契约是：
//   · 某字段在所有参与聚合的行里无一有值 → 该字段 null
//   · 真实 0 仍为 0（0 是合法事实，判成 null 是同一个错误的反面）
//   · market 下 7 字段真值域 number|null，另有 asOf/asOfIsFallback/asOfNote
//
// 【怎么注入】不新增测试专用代码：临时替换 globalThis.fetch 伪造腾讯/东财上游，
// 并用 Date.now 偏移把 getAllQuotes 的 30s 行情缓存顶掉，从而精确控制「哪些行有值」。
// ============================================================

console.log('\n/api/fund-flow/market 累计口径');

/** 构造一行腾讯行情文本（数组下标与 worker 的 fetchTencentQuotes 解析口径一致） */
function tencentRow(key, turnoverField) {
  const f = new Array(50).fill('');
  f[0] = '1';
  f[1] = `测${key}`;
  f[2] = key.slice(2);
  f[3] = '10.00';   // price
  f[4] = '9.80';    // prevClose
  f[30] = '20261030150000'; // 行情快照时间戳
  f[32] = '0.20';   // changePercent
  f[33] = '10.10';
  f[34] = '9.70';
  f[37] = turnoverField; // 成交额（万元），'' 表示上游未提供
  return `v_${key}="${f.join('~')}";`;
}

/**
 * 在「受控上游」下跑一次 fund-flow/market。
 * @param turnoverField 三行统一的成交额字段值（'' = 全缺失，'0' = 真实 0，'12.5' = 真实值）
 * @param push2Body     东财 5 档聚合响应体（null = 不可达，模拟 tiers 降级）
 */
/**
 * 行情缓存（30s TTL）是模块级状态，连续两次调用会命中上一次的行情。
 * 故每次调用都把「假时钟」再往前推 60s（跨调用累加），保证本轮一定重新拉取。
 */
let stubClockSkew = 0;

async function callFundFlowMarketWithStub({ turnoverField, push2Body }) {
  const realFetch = globalThis.fetch;
  const realNow = Date.now;
  stubClockSkew += 60_000;
  const skew = stubClockSkew;
  Date.now = () => realNow() + skew;
  const CODES = ['sh600519', 'sz000001', 'sh601398'];
  globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.includes('qt.gtimg.cn')) {
      const requested = new Set(decodeURIComponent(url.split('/q=')[1] || '').split(','));
      const body = CODES.filter((c) => requested.has(c)).map((c) => tencentRow(c, turnoverField)).join('\n');
      return new Response(body, { status: 200 });
    }
    if (url.includes('push2')) {
      if (push2Body === null) return new Response('<html>blocked</html>', { status: 200 });
      return new Response(push2Body, { status: 200 });
    }
    throw new Error(`stubbed test 不应请求该 URL: ${url}`);
  };
  try {
    const res = await worker.fetch(new Request('https://clair-api.pages.dev/api/fund-flow/market'), envStub(), {});
    return { status: res.status, body: await res.json() };
  } finally {
    globalThis.fetch = realFetch;
    Date.now = realNow;
  }
}

const PUSH2_ALL_MISSING_LOW_TIER = JSON.stringify({ data: { diff: [{ f62: 100, f66: 20, f72: 5 }, { f62: -40, f66: -10, f72: -2 }] } });

await test('成交额字段全缺失 → totalTurnover 为 null（不是 0），其余字段仍为真实计数', async () => {
  const { status, body } = await callFundFlowMarketWithStub({ turnoverField: '', push2Body: null });
  assert.equal(status, 200);
  const m = body.data.market;
  assert.ok(m && typeof m === 'object', 'market 应有其它可得字段（不能整块 null）');
  assert.equal(m.totalTurnover, null,
    `上游三行都未给成交额时必须为 null，实际 ${m.totalTurnover}（0 会被读成「全市场零成交」）`);
  assert.equal(m.risingStocks, 3, '涨跌家数是可判定的真实计数');
  assert.equal(m.fallingStocks, 0);
  assert.equal(m.unchangedStocks, 0);
  assert.equal(m.totalStocks, 3);
  // 5 档资金流不可达 → 各档 null（不是 0 元净流入）
  for (const k of ['main', 'superLarge', 'large', 'medium', 'small']) {
    assert.equal(body.data.tiers[k], null, `tiers.${k} 应为 null，实际 ${body.data.tiers[k]}`);
  }
  assert.equal(body.data.source, 'unavailable');
  assert.equal(body.dataSource, 'partial', '广度可用 + 5 档不可用 → partial');
});

await test('成交额真实为 0 → 仍是 0（不得判成 null），且 7 字段类型均在 number|null 域内', async () => {
  const { body } = await callFundFlowMarketWithStub({ turnoverField: '0', push2Body: null });
  const m = body.data.market;
  assert.equal(m.totalTurnover, 0, `真实 0 必须保留为 0，实际 ${m.totalTurnover}`);
  for (const k of ['totalTurnover', 'risingStocks', 'fallingStocks', 'unchangedStocks',
    'limitUpCount', 'limitDownCount', 'totalStocks']) {
    assert.ok(m[k] === null || typeof m[k] === 'number', `market.${k} 必须在 number|null 域内，实际 ${typeof m[k]}`);
  }
  // 数据所属交易日必须来自行情时间戳，且如实标注是否回退
  assert.equal(body.data.asOf, '2026-10-30', 'asOf 应取自行情快照时间戳所在日');
  assert.equal(typeof body.data.asOfIsFallback, 'boolean');
  assert.equal(body.data.asOfIsFallback, true, '2026-10-30 ≠ 今天，应标注为回退');
  assert.ok(typeof body.data.asOfNote === 'string' && body.data.asOfNote.includes('2026-10-30'),
    'asOfNote 应说明 asOf 的来源日期');
});

await test('成交额真实值按「万元→元」累计（3 行 × 12.5 万元 = 375000 元）', async () => {
  const { body } = await callFundFlowMarketWithStub({ turnoverField: '12.5', push2Body: null });
  assert.equal(body.data.market.totalTurnover, 375000,
    `三行各 12.5 万元应累计为 375000 元，实际 ${body.data.market.totalTurnover}`);
});

await test('5 档资金流：某档全缺失 → 该档 null，有值的档正常累计（不写成 0 净流入）', async () => {
  // f62: 100,-40 → 60；f66: 20,-10 → 10；f72: 5,-2 → 3；f78 / f84 两档全部缺失 → null
  const { body } = await callFundFlowMarketWithStub({ turnoverField: '1', push2Body: PUSH2_ALL_MISSING_LOW_TIER });
  assert.equal(body.data.tiers.main, 60);
  assert.equal(body.data.tiers.superLarge, 10);
  assert.equal(body.data.tiers.large, 3);
  assert.equal(body.data.tiers.medium, null, 'f78 全缺失 → medium 必须为 null（不是 0 元）');
  assert.equal(body.data.tiers.small, null, 'f84 全缺失 → small 必须为 null（不是 0 元）');
  assert.equal(body.data.source, 'eastmoney');
  assert.equal(body.dataSource, 'eastmoney');
});

// ============================================================
// 三·五、/api/fund-flow/industry 行业资金流（兜 0 与空壳收口）
//
// 【缺陷背景】修复前该端点：
//   ① `isFinite(Number(it.f62)) ? Number(it.f62) : 0` → 缺失被写成「净流入 0 元」；
//   ② mainNet 与 netInflow 取同一个 f62（两列同值）、stockCount 取 f22（涨速，非成分股数）；
//   ③ 空态只有 `industries: []` + `data.source`，**顶层无 dataSource、无 message**
//      → 线上实测 `{"industries":[],"count":0,"source":"unavailable","note":"..."}`
//        读 dataSource 的消费端拿到 undefined，读到的是一个「既没数据也没解释」的空列表。
//
// 【修好后的契约】
//   · 缺失 → null（真实 0 仍是 0）；netInflow 两源都不可得 → 恒 null（不拿主力净额冒充全单）
//   · 顶层与 data 内 dataSource 同源；空数组必带中文 message/note
//   · 源链：东财 push2 行业板块 → 腾讯板块排行 → 诚实 unavailable
// ============================================================

console.log('\n/api/fund-flow/industry 行业资金流');

async function callFundFlowIndustryWithStub({ push2Body, tencentBody, boardQuoteBody = TENCENT_BOARD_QUOTE, limit = 20 }) {
  const realFetch = globalThis.fetch;
  const requestedUrls = [];
  globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input.url;
    requestedUrls.push(url);
    if (url.includes('push2')) {
      if (push2Body === null) throw new Error('push2 unreachable (stubbed)');
      return new Response(push2Body, { status: 200 });
    }
    if (url.includes('proxy.finance.qq.com')) {
      if (tencentBody === null) throw new Error('tencent unreachable (stubbed)');
      return new Response(tencentBody, { status: 200 });
    }
    if (url.includes('qt.gtimg.cn')) {
      if (boardQuoteBody === null) throw new Error('qt board quote unreachable (stubbed)');
      return new Response(boardQuoteBody, { status: 200 });
    }
    throw new Error(`stubbed test 不应请求该 URL: ${url}`);
  };
  try {
    const res = await worker.fetch(
      new Request(`https://clair-api.pages.dev/api/fund-flow/industry?limit=${limit}`), envStub(), {},
    );
    return { status: res.status, body: await res.json(), requestedUrls };
  } finally {
    globalThis.fetch = realFetch;
  }
}

// 腾讯板块行情快照（GBK 原文形态；字段 30 = 快照时间戳 20261030150004 → 2026-10-30）
const TENCENT_BOARD_QUOTE = 'v_pt01801080="2~X~01801080~14341.39~13945.21~~20261030150004~396.18~2.84";';

// 东财 clist 行业板块：第二个行业的 f62 是 '-'（上游未给该行业资金流）
const PUSH2_INDUSTRY_PARTIAL = JSON.stringify({
  data: {
    diff: [
      { f12: 'BK0475', f14: '行业甲', f62: 120000000, f184: 3.2, f124: 1730332800 },
      { f12: 'BK0476', f14: '行业乙', f62: '-', f184: 1.1, f124: 1730332800 },
    ],
  },
});

// 腾讯板块排行：万元口径；第三条缺 zljlr（上游没给）
const TENCENT_INDUSTRY_RANK = JSON.stringify({
  code: 0,
  msg: 'ok',
  data: {
    rank_list: [
      { name: '电子', code: 'pt01801080', stock_type: 'BK-HY-1', zljlr: '-1115657.21', zgb: '35/497', zdf: '-5.11' },
      { name: '食品饮料', code: 'pt01801120', stock_type: 'BK-HY-1', zljlr: '289753.05', zgb: '71/122', zdf: '2.84' },
      { name: '无资金流行业', code: 'pt01801999', stock_type: 'BK-HY-1', zgb: '0/8', zdf: '0.00' },
    ],
  },
});

await test('industry：东财 f62 缺失 → mainNet 为 null（不是 0 元），真实值原样保留', async () => {
  const { status, body } = await callFundFlowIndustryWithStub({ push2Body: PUSH2_INDUSTRY_PARTIAL, tencentBody: null });
  assert.equal(status, 200);
  assert.equal(body.success, true);
  assert.equal(body.dataSource, 'eastmoney', '顶层 dataSource 必须如实标注真实源');
  assert.equal(body.data.dataSource, 'eastmoney', 'data 内 dataSource 必须与顶层同源');
  assert.equal(body.data.industries.length, 2);
  assert.equal(body.data.industries[0].mainNet, 120000000);
  assert.equal(body.data.industries[1].mainNet, null,
    '上游 f62 为 "-" 时必须 null（0 会被读成「该行业主力净流入 0 元」）');
  assert.equal(body.data.industries[1].netInflow, null, '全单净额两源皆不可得 → null');
  assert.equal(body.data.asOf, '2024-10-31', 'asOf 应取东财 f124 时间戳所在交易日');
});

await test('industry：东财不可达 → 腾讯板块排行真实数据（万元→元、成分股数取 zgb 分母、降序）', async () => {
  const { status, body, requestedUrls } = await callFundFlowIndustryWithStub({ push2Body: null, tencentBody: TENCENT_INDUSTRY_RANK });
  assert.equal(status, 200);
  assert.equal(body.dataSource, 'tencent');
  assert.equal(body.data.dataSource, 'tencent');
  const rows = body.data.industries;
  assert.equal(rows.length, 3);
  assert.equal(rows[0].industry, '食品饮料', '应按主力净额降序排第一');
  assert.equal(rows[0].mainNet, 2897530500, '289753.05 万元 = 2,897,530,500 元');
  assert.equal(rows[0].stockCount, 122, 'zgb "71/122" 的分母是成分股数');
  assert.equal(rows[0].netInflow, null, '腾讯只给主力口径，全单净额必须 null');
  assert.equal(rows[1].mainNet, -11156572100, '负值（净流出 -1,115,657.21 万元）换算为 -11,156,572,100 元并排在正值之后');
  assert.equal(rows[2].mainNet, null, '缺 zljlr 的行业必须 null（不是 0）');
  assert.equal(rows[2].stockCount, 8);
  assert.ok(typeof body.message === 'string' && /[\u4e00-\u9fa5]/.test(body.message),
    '降级到腾讯源必须给出中文说明（口径与单位）');
  // 快照日期只请求一次（不是每个行业各一次）
  const quoteCalls = requestedUrls.filter((u) => u.includes('qt.gtimg.cn'));
  assert.equal(quoteCalls.length, 1, `板块快照只应请求 1 次，实际 ${quoteCalls.length} 次`);
});

await test('industry：asOf 取腾讯板块快照时间戳（一次请求），并写进响应', async () => {
  const { body } = await callFundFlowIndustryWithStub({ push2Body: null, tencentBody: TENCENT_INDUSTRY_RANK });
  assert.equal(body.data.asOf, '2026-10-30',
    'asOf 应来自 qt.gtimg.cn 板块快照时间戳 20261030150004 → 2026-10-30');
});

await test('industry：快照日期取不到 → asOf 为 null 且 note 说明「上游未提供」（不拿自然日冒充）', async () => {
  const { body } = await callFundFlowIndustryWithStub({
    push2Body: null, tencentBody: TENCENT_INDUSTRY_RANK, boardQuoteBody: null,
  });
  assert.equal(body.data.asOf, null);
  assert.ok(body.data.note.includes('asOf 不可得'), `note 必须说明日期不可得，实际：${body.data.note}`);
  // 关键：不得悄悄填成今天
  const today = new Date().toISOString().slice(0, 10);
  assert.ok(!body.data.note.includes(today), 'note 不得出现"今天"当作数据日期');
});

await test('industry：两源皆不可达 → 200 + dataSource:unavailable + 中文明原因（不留裸空数组）', async () => {
  const { status, body } = await callFundFlowIndustryWithStub({ push2Body: null, tencentBody: null });
  assert.equal(status, 200, '数据不可得不是 404（404 会被判成端点未挂载）');
  assert.equal(body.dataSource, 'unavailable');
  assert.equal(body.data.dataSource, 'unavailable', '顶层与 data 内 dataSource 必须一致');
  assert.deepEqual(body.data.industries, []);
  assert.equal(body.data.count, 0);
  assert.equal(body.data.total, 0, '空态 total 必须为 0（不是 omit / 不是 20）');
  assert.ok(typeof body.message === 'string' && body.message.length > 10 && /[\u4e00-\u9fa5]/.test(body.message),
    `空列表必须自带中文原因，实际 message=${JSON.stringify(body.message)}`);
  assert.equal(body.data.message, body.message, 'data.message 与顶层 message 应一致（消费端两处都可能读）');
});

await test('industry：limit 截断时 count=返回条数、total=上游可取总数，且 note 写明「前 N 条」', async () => {
  const { body } = await callFundFlowIndustryWithStub({ push2Body: null, tencentBody: TENCENT_INDUSTRY_RANK, limit: 2 });
  assert.equal(body.data.industries.length, 2);
  assert.equal(body.data.count, 2, 'count 必须与 industries 长度一致（不能报总数却只给 2 条）');
  assert.equal(body.data.total, 3, 'total 必须是上游本次可取总数（3 条），否则 count:2 会被误读成全市场只有 2 个行业');
  assert.ok(body.data.note.includes('前 2 条'), `note 必须写明被截断，实际：${body.data.note}`);
  assert.ok(body.data.note.includes('不是全市场行业总数'), `note 必须排除误读，实际：${body.data.note}`);
});

// ============================================================
// 三·六、/api/fund-flow/:symbol 个股五档净额（缺失 null ≠ 0 元）
//
// 【缺陷背景】修复前 handleFundFlow 的 current 映射：
//     mainNet: latest.mainNet ?? 0, superLargeNet: latest.superNet ?? 0, ...
//   · 东财对停牌/新股/无成交的档位返回 '-'（字符串）→ `?? 0` 不生效 → 前端直接拿到 '-'
//   · 真为 null/undefined 时被写成 0 → 页面渲染「主力净流入 0 元」，把「没取到」
//     读成「今天资金完全平衡」——本项目点名的「零值顶替空态」红线
//   · dataSource 恒 'eastmoney'（自己 ? 自己），个股五档全无时仍宣称 eastmoney
//
// 【修好后的契约】
//   · 五档统一 number|null（'-'、''、NaN → null），真实 0 仍是 0
//   · 缺失档位列进 missing[]；dataSource：全齐 'eastmoney' / 缺档 'partial' / 无 current 'unavailable'
// ============================================================

console.log('\n/api/fund-flow/:symbol 个股五档');

/** 东财 stock/get 五档：f62 主力 / f184 占比 / f66 超大 / f72 大 / f78 中 / f84 小 */
async function callFundFlowSymbolWithStub({
  stockGetBody,
  clistBody = PUSH2_SECTOR_FLOWS_FOR_SYMBOL,
  primaryFails = false,
  delayStockGetBody = null,
  sinaBody = null,
}) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input.url;
    // 按主机区分：实时主机可单独失效，延迟主机可单独给「常量假数据」夹具
    const isDelayHost = url.includes('push2delay.eastmoney.com');
    if (url.includes('money.finance.sina.com.cn')) {
      if (sinaBody === null) throw new Error('sina unreachable (stubbed)');
      return new Response(sinaBody, { status: 200 });
    }
    if (primaryFails && !isDelayHost) throw new Error('primary host unreachable (stubbed)');
    if (url.includes('/api/qt/stock/get')) {
      const body = isDelayHost && delayStockGetBody ? delayStockGetBody : stockGetBody;
      if (body === null) throw new Error('stock/get unreachable (stubbed)');
      return new Response(body, { status: 200 });
    }
    if (url.includes('/api/qt/clist/get')) {
      return new Response(clistBody, { status: 200 });
    }
    // 股票清单等旁路请求：如实抛错，handler 内 try/catch 会降级（名字缺失不阻塞）
    throw new Error(`stubbed test 不应请求该 URL: ${url}`);
  };
  try {
    const res = await worker.fetch(new Request('https://clair-api.pages.dev/api/fund-flow/600519'), envStub(), {});
    return { status: res.status, body: await res.json(), cacheControl: res.headers.get('cache-control') };
  } finally {
    globalThis.fetch = realFetch;
  }
}

const PUSH2_SECTOR_FLOWS_FOR_SYMBOL = JSON.stringify({
  data: {
    diff: [
      { f12: 'BK1283', f14: '银行', f62: 300000000 },
      { f12: 'BK1201', f14: '电子', f62: -120000000 },
    ],
  },
});

const STOCK_GET_FULL = JSON.stringify({
  data: { f62: 123456789, f184: 1.23, f66: 45678901, f72: 23456789, f78: -1234567, f84: 8901234 },
});

const STOCK_GET_PARTIAL = JSON.stringify({
  // f66 / f78 上游未给（'-' / null）；f84 是真实 0（必须保留 0，不得判成 null）
  data: { f62: 1111, f184: '-', f66: '-', f72: 2222, f78: null, f84: 0 },
});

await test('symbol：五档齐全 → 数值原样、missing 为空、dataSource:eastmoney', async () => {
  const { status, body, cacheControl } = await callFundFlowSymbolWithStub({ stockGetBody: STOCK_GET_FULL });
  assert.equal(cacheControl, 'no-store', '个股资金流是逐笔变化的真金白银数据，绝不能被 CDN/浏览器缓存（旧假值曾被缓存回放）');
  assert.equal(status, 200);
  assert.equal(body.success, true);
  const cur = body.data.current;
  assert.ok(cur && typeof cur === 'object', 'current 应存在');
  assert.equal(cur.mainNet, 123456789);
  assert.equal(cur.superLargeNet, 45678901);
  assert.equal(cur.largeNet, 23456789);
  assert.equal(cur.mediumNet, -1234567);
  assert.equal(cur.smallNet, 8901234);
  assert.deepEqual(body.data.missing, [], '五档齐全时 missing 必须为空');
  assert.equal(body.data.dataSource, 'eastmoney');
});

await test("symbol：上游给 '-' 或 null → 该档 null（不是 0、不是字符串），缺失列入 missing[]", async () => {
  const { body } = await callFundFlowSymbolWithStub({ stockGetBody: STOCK_GET_PARTIAL });
  const cur = body.data.current;
  assert.equal(cur.mainNet, 1111);
  assert.equal(cur.superLargeNet, null, "f66='-' 必须归一为 null，" + `实际 ${JSON.stringify(cur.superLargeNet)}`);
  assert.equal(cur.mediumNet, null, 'f78=null 必须保持 null');
  assert.equal(cur.largeNet, 2222);
  assert.equal(cur.smallNet, 0, '真实 0 必须保留为 0（判成 null 是同一个错误的反面）');
  assert.deepEqual(body.data.missing, ['superLargeNet', 'mediumNet'],
    `missing 必须只列出真正缺失的档位，实际 ${JSON.stringify(body.data.missing)}`);
  assert.equal(body.data.dataSource, 'partial', '缺档时必须标 partial，不能宣称 eastmoney 全量');
  assert.ok(typeof body.note === 'string' && body.note.includes('2 档'),
    `note 应说明缺几档，实际 ${JSON.stringify(body.note)}`);
});

await test("symbol：f62 为 '-'（个股资金流不可得）→ current:null + dataSource:unavailable，不伪造 0 元", async () => {
  const { status, body } = await callFundFlowSymbolWithStub({
    stockGetBody: JSON.stringify({ data: { f62: '-', f66: '-', f72: '-' } }),
  });
  assert.equal(status, 200);
  assert.equal(body.data.current, null, '个股五档全不可得时 current 必须 null（不是全 0 对象）');
  assert.equal(body.data.dataSource, 'unavailable', '不能再宣称 eastmoney');
  assert.equal(body.source, 'eastmoney-boards-only');
  assert.ok(typeof body.note === 'string' && body.note.includes('板块'),
    `note 应说明只剩板块资金流，实际 ${JSON.stringify(body.note)}`);
  assert.ok(body.data.sectorFlows.length >= 1, '板块资金流仍应返回（另一件事实）');
});

await test('symbol：实时主机与新浪都不可用 → 判 unavailable，不把任何常量当净额', async () => {
  // 2026-11-04 线上实测：延迟主机 push2delay 对任意个股恒回 f62=3、f78=0（常量）。
  // 现在个股五档只问实时主机（延迟主机仅服务板块 clist），实时主机失败就转新浪；
  // 两者都拿不到时宁可 unavailable，也不展示 0 或常量。
  const { status, body } = await callFundFlowSymbolWithStub({
    stockGetBody: STOCK_GET_FULL, primaryFails: true,   // 实时主机抛错；sinaBody 缺省 = 新浪也不可达
  });
  assert.equal(status, 200);
  assert.equal(body.data.current, null, '拿不到真实五档时 current 必须 null');
  assert.equal(body.data.dataSource, 'unavailable');
  assert.equal(body.source, 'eastmoney-boards-only');
  assert.ok(Array.isArray(body.attempts) && body.attempts.some((a) => a.startsWith('sina:')),
    'attempts 应记录新浪兜底也失败，实际 ' + JSON.stringify(body.attempts));
  assert.ok(body.data.sectorFlows.length >= 1, '板块资金流仍来自 clist，与个股五档是两件事实');
});

await test('symbol：东财返回降级常量（f62=3/f78=0/f84=1250081601）→ 判不可信，绝不渲染「主力净流入 3 元」', async () => {
  // 2026-11-04 线上实测：push2 单只 stock/get 偶发返回这组常量（且缺 f66/f72），
  // 同一标的 5 次请求里 1 次命中。新浪同时取不到时必须 unavailable，
  // 不能把常量当真实净额（旧线上页面就是这样显示「+3」的）。
  const CONST = JSON.stringify({ data: { f62: 3, f184: 0.0001, f78: 0, f84: 1250081601 } });
  const { status, body } = await callFundFlowSymbolWithStub({ stockGetBody: CONST });
  assert.equal(status, 200);
  assert.equal(body.data.current, null, '常量签名必须被拒，current 应为 null');
  assert.equal(body.data.dataSource, 'unavailable');
  assert.ok(body.attempts.some((a) => a.includes('untrusted-constant')),
    'attempts 应记录常量被拒，实际 ' + JSON.stringify(body.attempts));
});

await test('symbol：东财不可信时用新浪兜底，五档由同源 in/out 相减，主力=超大+大', async () => {
  const SINA = JSON.stringify({
    r0_in: '2952439538.21', r0_out: '2931777361.34',
    r1_in: '263555030.98', r1_out: '264707593.15',
    r2_in: '17130321.00', r2_out: '16889799.32',
    r3_in: '0.00', r3_out: '0.00', name: '贵州茅台',
  });
  const { body } = await callFundFlowSymbolWithStub({
    stockGetBody: STOCK_GET_FULL, primaryFails: true, sinaBody: SINA,
  });
  const cur = body.data.current;
  assert.ok(cur, '新浪兜底成功时 current 应存在');
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 0.01,
    `期望约 ${expected}，实际 ${actual}`);
  near(cur.superLargeNet, 20662176.87);   // r0_in - r0_out
  near(cur.largeNet, -1152562.17);        // r1_in - r1_out
  near(cur.mainNet, 19509614.70);         // 超大 + 大
  near(cur.mediumNet, 240521.68);         // r2_in - r2_out
  assert.equal(cur.smallNet, 0, '小单真实 0 保留 0');
  assert.deepEqual(body.data.missing, []);
  assert.equal(body.data.dataSource, 'sina', '提供方必须如实标 sina，不能冒名 eastmoney');
  assert.equal(body.source, 'sina');
});

// ============================================================
// 三·四、财务三表三条路由（此前从未挂载 → 线上 404）
//
// 【为什么单开一节】线上 https://egobai.github.io/clair/financials/600519.SH 实测：
//   200 /api/financials/summary
//   404 /api/financials/income-statement
//   404 /api/financials/cash-flow
//   404 /api/financials/balance-sheet
// 财务页只能显示「无法加载财务数据」。本节锁死三件事：
//   1. 三条路由必须存在且是 200（不是 404 —— 404 会被判成「端点未挂载」）
//   2. 契约字段与 backend/src/api/financials.ts 逐字段一致
//      （symbol/type/periods/updatedAt/dataSource）
//   3. 上游不可达时 dataSource:'unavailable' + periods:[] + 中文原因，
//      **绝不允许返回 0 值周期**（0 是合法真实值，用它顶替缺失即造假）
// ============================================================

console.log('\n/api/financials/{balance-sheet,income-statement,cash-flow}');

const FIN_STATEMENTS = [
  {
    path: '/api/financials/balance-sheet',
    type: 'balance_sheet',
    // 必备字段取自 backend/src/services/financialsDataService.ts mapBalanceSheet
    required: ['totalAssets', 'totalLiabilities', 'currentAssets', 'currentLiabilities',
      'totalEquity', 'inventory', 'cash', 'debtToAssetRatio'],
    positive: ['totalAssets', 'totalLiabilities', 'totalEquity'],
  },
  {
    path: '/api/financials/income-statement',
    type: 'income_statement',
    required: ['totalRevenue', 'operatingRevenue', 'operatingCost', 'grossProfit',
      'operatingProfit', 'netProfit', 'parentNetProfit', 'eps'],
    positive: ['totalRevenue', 'netProfit'],
  },
  {
    path: '/api/financials/cash-flow',
    type: 'cash_flow',
    required: ['netOperatingCashFlow', 'netInvestingCashFlow', 'netFinancingCashFlow',
      'netCashFlow', 'beginningCash', 'endingCash', 'freeCashFlow'],
    positive: ['beginningCash', 'endingCash'],
  },
];

for (const s of FIN_STATEMENTS) {
  await test(`${s.path} → 200（不再是 404）+ dataSource 存在且两级一致`, async () => {
    const { status, body } = await callWorker(
      'https://clair-api.pages.dev' + s.path + '?symbol=600519&periods=2');
    assert.equal(status, 200, `期望 200，实际 ${status}（404 会让财务页显示「无法加载」）`);
    assert.notEqual(body.error, 'Not found', '不得再返回路由未命中的 404 体');
    assert.ok(['real', 'unavailable'].includes(body.dataSource),
      `dataSource 应为 real/unavailable，实际 ${body.dataSource}`);
    assert.equal(body.data.dataSource, body.dataSource, '顶层与 data 内 dataSource 必须一致');
    // 契约字段：与 backend/src/api/financials.ts:37/52/67 同名字段
    for (const k of ['symbol', 'type', 'periods', 'updatedAt']) {
      assert.ok(k in body.data, `data 缺契约字段 ${k}`);
    }
    assert.equal(body.data.type, s.type, `type 应为 ${s.type}`);
    assert.ok(Array.isArray(body.data.periods), 'data.periods 必须是数组');
    assert.match(body.data.updatedAt, /^\d{4}-\d{2}-\d{2}T/, 'updatedAt 应为 ISO 时间');
  });

  await test(`${s.path} → 真实期数与字段（real 时 periods 非空、字段齐、无 0 值周期）`, async () => {
    const { body } = await callWorker(
      'https://clair-api.pages.dev' + s.path + '?symbol=600519&periods=2');
    assert.equal(body.dataSource, 'real');
    const periods = body.data.periods;
    assert.equal(periods.length, 2, '有足够年报时应按 periods 取两期');
    for (const p of periods) {
      assert.match(p.period, /^\d{4}-12-31$/, `报告期应为年报 YYYY-12-31，实际 ${p.period}`);
      for (const k of s.required) {
        assert.ok(k in p, `第 ${p.period} 期缺字段 ${k}`);
        assert.equal(typeof p[k], 'number', `${k} 应为数字（后端契约），实际 ${typeof p[k]}`);
      }
      for (const k of s.positive) {
        assert.ok(p[k] > 0, `${k} 应大于 0（若为 0 说明该期是空壳周期），实际 ${p[k]}`);
      }
    }
    // 报告期倒序（与后端 sortTypes=-1 一致）
    assert.ok(periods[0].period > periods[1].period, '多期应按报告期倒序');
  });

  await test(`${s.path} → 上游不可达时不返回金额并说明原因`, async () => {
    globalThis.fetch = async () => { throw new Error('上游不可达（桩）'); };
    const { body } = await callWorker('https://clair-api.pages.dev' + s.path + '?symbol=600519&periods=2');
    assert.equal(body.dataSource, 'unavailable');
    assert.deepEqual(body.data.periods, [], '不可用时 periods 必须为空数组');
    assert.match(body.message, /[\u4e00-\u9fa5]/, '不可用时必须给中文原因');
  });
}

await test('资产负债表映射保留既有 2025 年总资产样本 303,834,844,021.44 元', async () => {
  const { body } = await callWorker('https://clair-api.pages.dev/api/financials/balance-sheet?symbol=600519&periods=1');
  assert.equal(body.dataSource, 'real');
  const first = body.data.periods[0];
  assert.equal(first.period, '2025-12-31');
  // 该值来自 emweb zcfzbAjaxNew 的 TOTAL_ASSETS 字段，非任何估算/随机
  assert.equal(first.totalAssets, 303834844021.44,
    '总资产必须等于上游披露原文，出现差异说明映射被改动过');
});

await test('缺参数取后端同一默认值：symbol=600519、periods=4', async () => {
  const { body } = await callWorker('https://clair-api.pages.dev/api/financials/balance-sheet');
  assert.equal(body.data.symbol, '600519', '默认标的应与后端一致为 600519');
  assert.equal(body.dataSource, 'real');
  assert.equal(body.data.periods.length, 4, '默认 periods=4');
});

await test('periods 上限 10：传 99 最多返回 10 期（与后端 Math.min(periods,10) 一致）', async () => {
  const { body } = await callWorker('https://clair-api.pages.dev/api/financials/balance-sheet?symbol=600519&periods=99');
  assert.equal(body.dataSource, 'real');
  assert.equal(body.data.periods.length, 10, '有 11 期年报时，periods=99 应截到 10 期');
});

await test('上游无该标的 → 200 + unavailable + periods:[] + 中文原因（不 404、不给 0 周期）', async () => {
  const { status, body } = await callWorker('https://clair-api.pages.dev/api/financials/income-statement?symbol=999999');
  assert.equal(status, 200, '标的取不到数据不是 404');
  assert.equal(body.dataSource, 'unavailable');
  assert.equal(body.success, false, '诚实不可用时 success 必须为 false');
  assert.deepEqual(body.data.periods, [], '不可用时 periods 必须是空数组（不能塞 0 值周期）');
  assert.ok(typeof body.message === 'string' && /[\u4e00-\u9fa5]/.test(body.message),
    `必须给中文原因，实际 ${JSON.stringify(body.message)}`);
  assert.ok(!/^\s*0/.test(JSON.stringify(body.data.periods)), '不得出现 0 值周期');
});

await test('summary 与三表自洽：summary.balanceSheet.totalAssets 与 balance-sheet 首页一致', async () => {
  const [summary, bs] = await Promise.all([
    callWorker('https://clair-api.pages.dev/api/financials/summary?symbol=600519'),
    callWorker('https://clair-api.pages.dev/api/financials/balance-sheet?symbol=600519&periods=1'),
  ]);
  assert.equal(summary.body.dataSource, 'real');
  assert.equal(bs.body.dataSource, 'real');
  assert.equal(summary.body.data.balanceSheet.totalAssets, bs.body.data.periods[0].totalAssets,
    '同一标的同一报告期，摘要与报表端点必须给出同一数值（两处取值源应同为 emweb F10）');
  for (const k of ['balanceSheet', 'incomeStatement', 'cashFlow', 'indicators']) {
    assert.ok(summary.body.data[k], `summary 缺 ${k}（前端 FinancialsPage.tsx:136 据此判定是否渲染）`);
  }
  for (const k of ['grossMargin', 'netMargin', 'roe', 'roa', 'currentRatio',
    'debtToAssetRatio', 'revenueGrowth', 'profitGrowth']) {
    assert.ok(k in summary.body.data.indicators, `indicators 缺 ${k}`);
  }
});

// ============================================================
// 三·五、财务因子序列 /api/financials/factor-series
//
// 【为什么单开一节】因子实验室（frontend/src/pages/FactorLabPage.tsx:6）依赖此端点
// 构建 EP/BP/GROWTH/ROE；Worker 此前未挂载 → 线上前沿横幅恒为「财务因子未接入」。
// 契约见 frontend/src/services/backtestDataService.ts:72/82 与 backend/src/api/financials.ts:139：
//   data.periods[] = { date, ep, bp, roe, revenueGrowth, profitGrowth }
// 锁定三件事：路由存在（200 不是 404）、报告期升序、因子全为有限数且不为 0 值周期。
// ============================================================

console.log('\n/api/financials/factor-series');

await test('factor-series → 200（不再是 404）+ real 时四因子齐全、报告期升序', async () => {
  const { status, body } = await callWorker(
    'https://clair-api.pages.dev/api/financials/factor-series?symbol=600519&periods=4');
  assert.equal(status, 200, `期望 200，实际 ${status}（404 会让因子实验室恒显示「财务因子未接入」）`);
  assert.notEqual(body.error, 'Not found', '不得再返回路由未命中的 404 体');
  assert.equal(body.dataSource, 'real');
  assert.equal(body.data.dataSource, body.dataSource, '顶层与 data 内 dataSource 必须一致');
  assert.equal(body.data.symbol, '600519');
  assert.ok(Array.isArray(body.data.periods), 'data.periods 必须是数组');
  const periods = body.data.periods;
  assert.equal(periods.length, 2, '仅有两期年报有对应收盘价');
  assert.deepEqual(periods.map((p) => p.date), ['2024-12-31', '2025-12-31']);
  for (const p of periods) {
    assert.match(p.date, /^\d{4}-12-31$/, `报告期应为年报 YYYY-12-31，实际 ${p.date}`);
    for (const k of ['ep', 'bp', 'roe', 'revenueGrowth', 'profitGrowth']) {
      assert.equal(typeof p[k], 'number', `${k} 应为数字，实际 ${typeof p[k]}`);
      assert.ok(Number.isFinite(p[k]), `${k} 不得为 NaN/Infinity，实际 ${p[k]}`);
    }
  }
  for (let i = 1; i < periods.length; i++) {
    assert.ok(periods[i - 1].date < periods[i].date,
      `报告期应按升序（后端 reverse 后升序），实际 ${periods[i - 1].date} / ${periods[i].date}`);
  }
});

await test('factor-series 上游无该标的 → 200 + unavailable + periods:[] + 中文原因', async () => {
  const { status, body } = await callWorker(
    'https://clair-api.pages.dev/api/financials/factor-series?symbol=999999');
  assert.equal(status, 200, '标的取不到数据不是 404');
  assert.equal(body.dataSource, 'unavailable');
  assert.equal(body.success, false, '诚实不可用时 success 必须为 false');
  assert.deepEqual(body.data.periods, [], '不可用时 periods 必须是空数组（不能塞 0 值周期）');
  assert.ok(typeof body.message === 'string' && /[\u4e00-\u9fa5]/.test(body.message),
    `必须给中文原因，实际 ${JSON.stringify(body.message)}`);
});

// ============================================================
// 四、生产 Worker 缺失路由回归：/api/version、/api/industries、/api/ai/market-pulse、/api/ai/diagnose/:symbol
// ============================================================

console.log('\n补齐路由（version / industries / market-pulse / diagnose）');

async function callWorkerWithEnv(url, init, env) {
  const res = await worker.fetch(new Request(url, init), { ...envStub(), ...(env || {}) }, {});
  const text = await res.text();
  let body;
  try {
    body = JSON.parse(text);
  } catch {
    throw new Error('响应不是合法 JSON: ' + text.slice(0, 200));
  }
  return { status: res.status, body };
}

// 腾讯 GBK 快照。测试名称用原始字节，调用方以 latin1 写回，交给 Worker 解码。
function fakeQuoteLine(sym, falling = false) {
  const digits = sym.slice(2);
  const p = new Array(50).fill('0');
  p[0] = '1';
  p[1] = '\xb2\xe2\xca\xd4' + digits; // 测试
  p[2] = digits;
  p[3] = falling ? '98.00' : '100.00';
  p[4] = '99.00';
  p[5] = '99.50';
  p[6] = '123456';
  p[30] = '20261104150000';
  p[32] = falling ? '-1.01' : '1.01';
  p[33] = '101.00';
  p[34] = '98.00';
  p[37] = '12345.6';
  p[38] = '2.50';
  p[39] = '20.00';
  p[44] = '300';
  p[45] = '500';
  p[46] = '2.00';
  p[47] = '108.90';
  p[48] = '89.10';
  return 'v_' + sym + '="' + p.join('~') + '";';
}

// 只替换本次用例内的 globalThis.fetch（结束后 finally 还原），与文件内既有伪时钟/行情桩同一做法。
async function withStubbedMarketFetch(fn) {
  const original = globalThis.fetch;
  globalThis.fetch = async function (input, init) {
    const u = String(input);
    if (u.startsWith('https://qt.gtimg.cn/q=')) {
      const syms = u.slice('https://qt.gtimg.cn/q='.length).split(',');
      const text = syms.map((sym) => fakeQuoteLine(sym)).join('\n');
      return new Response(Buffer.from(text, 'latin1'), { status: 200 });
    }
    if (u.startsWith('https://web.ifzq.gtimg.cn/')) {
      const m = u.match(/param=([a-z]{2}\d{6})/);
      const key = m ? m[1] : 'sh600519';
      const rows = [];
      for (let i = 0; i < 60; i++) {
        const c = 90 + i * 0.2;
        rows.push([
          '2026-07-' + String((i % 28) + 1).padStart(2, '0'),
          (c - 0.1).toFixed(2), c.toFixed(2), (c + 0.2).toFixed(2), (c - 0.2).toFixed(2), '1000',
        ]);
      }
      const payload = { code: 0, data: {} };
      payload.data[key] = { day: rows };
      return new Response(JSON.stringify(payload), { status: 200 });
    }
    if (u.startsWith('https://api.deepseek.com/')) {
      const content = JSON.stringify({
        totalScore: 66,
        rating: '中性偏强',
        dimensions: [{ name: '估值', score: 64 }, { name: '技术面', score: 68 }],
        strengths: ['估值处于合理区间'],
        risks: ['注意短期波动'],
        suggestions: ['控制仓位'],
        diagnosis: '该股当前综合评分中性偏强，估值与技术面均无极端信号；请注意短期波动风险。以上不构成投资建议。',
      });
      return new Response(JSON.stringify({ choices: [{ message: { content: content } }] }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    }
    return original(input, init);
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

await test('/api/version：未注入 commit 时诚实返回 null + commitKnown=false', async () => {
  const { status, body } = await callWorkerWithEnv('https://clair-api.pages.dev/api/version', undefined, {});
  assert.equal(status, 200);
  assert.equal(body.success, true);
  assert.equal(body.commit, null);
  assert.equal(body.commitKnown, false);
  assert.equal(body.commitSource, null);
  assert.ok(typeof body.note === 'string' && /[\u4e00-\u9fa5]/.test(body.note), '读不到 commit 时必须给中文说明');
});

await test('/api/version：env.CF_PAGES_COMMIT_SHA 注入后返回真实 commit', async () => {
  const sha = '0123456789abcdef0123456789abcdef01234567';
  const { status, body } = await callWorkerWithEnv('https://clair-api.pages.dev/api/version', undefined, { CF_PAGES_COMMIT_SHA: sha });
  assert.equal(status, 200);
  assert.equal(body.commit, sha);
  assert.equal(body.commitKnown, true);
  assert.equal(body.commitSource, 'CF_PAGES_COMMIT_SHA');
});

await test('/api/industries?level=2：200 且不 404；无数据时 unavailable + 空数组 + 中文原因', async () => {
  const { status, body } = await callWorker('https://clair-api.pages.dev/api/industries?level=2');
  assert.equal(status, 200, '缺路由会是 404；本端点必须 200');
  assert.equal(body.success, true);
  const rows = body.data && body.data.industries;
  assert.ok(Array.isArray(rows), 'data.industries 必须是数组');
  assert.equal(body.data.dataSource, body.dataSource, '顶层与 data 内 dataSource 必须同源');
  if (body.dataSource === 'unavailable') {
    assert.equal(rows.length, 0, '不可用时必须是空数组，不能塞 0 值行业');
    assert.equal(body.data.count, 0);
    assert.ok(typeof body.message === 'string' && /[\u4e00-\u9fa5]/.test(body.message), '必须给中文不可用原因');
  } else {
    assert.ok(rows.length > 0);
    assert.equal(body.data.count, rows.length);
    for (const r of rows.slice(0, 10)) {
      assert.ok(typeof r.name === 'string' && r.name.length > 0, 'name 缺失');
      assert.ok(typeof r.stock_count === 'number' && r.stock_count > 0, 'stock_count 必须为正数');
      assert.ok(r.avg_change === null || /^[+-]\d+\.\d{2}$/.test(r.avg_change), 'avg_change 必须是带符号两位小数字符串');
      assert.notEqual(r.avg_change, '-0.00', '不得出现 -0.00 假下跌符号');
      assert.ok(r.total_cap === null || typeof r.total_cap === 'string', 'total_cap 缺失时必须是 null');
    }
  }
});

await test('/api/ai/market-pulse：200 且不 404；降级态 temperature.score/breadth/limitUp 显式为 null', async () => {
  const { status, body } = await callWorker('https://clair-api.pages.dev/api/ai/market-pulse');
  assert.equal(status, 200, '缺路由会是 404；本端点必须 200');
  const d = body.data || {};
  if (body.dataSource === 'unavailable') {
    assert.equal(body.success, false);
    assert.equal(d.temperature.score, null, '不可用时温度分必须是 null，不能用 0 冒充');
    assert.equal(d.temperature.label, '未知');
    assert.equal(d.breadth, null);
    assert.equal(d.limitUp, null);
    assert.deepEqual(d.themes, []);
  } else {
    assert.equal(body.success, true);
    assert.ok(d.temperature && (d.temperature.score === null || typeof d.temperature.score === 'number'));
    assert.ok(Array.isArray(d.themes), 'themes 必须是数组');
    assert.ok(Array.isArray(d.risks) && d.risks.length > 0, 'risks 必须至少给出可用性判断');
    assert.ok(typeof d.narrative === 'string' && d.narrative.length > 0, 'narrative 不能为空');
    if (d.temperature.score === null) {
      assert.equal(d.temperature.label, '未知', 'score=null 时 label 必须为「未知」');
    }
  }
});

await test('/api/ai/diagnose/600519（无 key）：200 + UPSTREAM_UNAVAILABLE + 中文 message，不 404 不伪造', async () => {
  const { status, body } = await callWorkerWithEnv('https://clair-api.pages.dev/api/ai/diagnose/600519', undefined, {});
  assert.equal(status, 200, '缺路由/缺 key 都不能 404');
  assert.equal(body.success, false);
  assert.equal(body.dataSource, 'unavailable');
  assert.equal(body.code, 'UPSTREAM_UNAVAILABLE');
  assert.ok(typeof body.message === 'string' && /[\u4e00-\u9fa5]/.test(body.message), '必须给面向用户的中文文案');
  assert.ok(!/DEEPSEEK_API_KEY/.test(body.message), 'message 不得直接暴露运维配置指令');
});

await test('/api/ai/diagnose/600519（有 key，桩行情/K线/LLM）：结构化评分 + diagnosis 文本', async () => {
  await withStubbedMarketFetch(async () => {
    const { status, body } = await callWorkerWithEnv(
      'https://clair-api.pages.dev/api/ai/diagnose/600519',
      undefined,
      { DEEPSEEK_API_KEY: 'test-key' },
    );
    assert.equal(status, 200);
    assert.equal(body.success, true);
    assert.equal(body.dataSource, 'real');
    const d = body.data;
    assert.ok(typeof d.totalScore === 'number' && d.totalScore >= 0 && d.totalScore <= 100, 'totalScore 必须是 0-100 数值');
    assert.ok(typeof d.rating === 'string' && d.rating.length > 0);
    assert.ok(Array.isArray(d.dimensions) && d.dimensions.length > 0, 'dimensions 不能为空');
    assert.ok(Array.isArray(d.strengths) && Array.isArray(d.risks) && Array.isArray(d.suggestions));
    assert.ok(typeof d.diagnosis === 'string' && d.diagnosis.length > 10, 'aiClient 读 data.diagnosis 文本');
    assert.equal(d.llmUsed, true);
    assert.equal(d.dataSource, body.dataSource);
  });
});

// ============================================================
// 五、供数端点诚实契约：/api/stocks 与 /api/sectors/momentum 的 dataSource
// ============================================================
// 背景（生产烟测 2026-11-04）：两端点 200 但完全没有 dataSource，
// 前端/烟测都无法区分「真实行情」与「行情全缺」，属诚实契约缺口。

console.log('\n供数端点 dataSource（/api/stocks、/api/sectors/momentum）');

/** 只桩腾讯行情接口（其余 fetch 走原实现），用于控制"有几只票拿到真实行情" */
async function withStubbedTencentQuotes(lineFactory, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = async function (input, init) {
    const u = String(input);
    if (u.startsWith('https://qt.gtimg.cn/q=')) {
      const syms = u.slice('https://qt.gtimg.cn/q='.length).split(',').filter(Boolean);
      const text = syms.map((sym) => lineFactory(sym)).filter((x) => x !== null && x !== undefined).join('\n');
      return new Response(Buffer.from(text, 'latin1'), { status: 200 });
    }
    return original(input, init);
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

await test('/api/stocks：本页全部取到行情时 dataSource=real，且顶层与 data 内同源', async () => {
  await withStubbedTencentQuotes(fakeQuoteLine, async () => {
    const { status, body } = await callWorkerWithEnv(
      'https://clair-api.pages.dev/api/stocks?page=1&pageSize=3', undefined, {});
    assert.equal(status, 200);
    assert.equal(body.success, true);
    assert.equal(body.dataSource, 'real', '三只票都有真实报价时必须如实标 real');
    assert.equal(body.data.dataSource, body.dataSource, '顶层与 data 内 dataSource 必须同源');
    assert.equal(body.data.quotes_available, 3);
    assert.equal(body.data.coverage_ratio, 1);
    assert.equal(body.data.items.length, 3);
    for (const it of body.data.items) {
      assert.ok(it.latestQuote, '有行情时 latestQuote 不能为 null');
      assert.equal(it.latestQuote.closePrice, 100);
    }
  });
});

await test('/api/stocks：一只行情都拿不到时 dataSource=unavailable，latestQuote 全 null（不伪造价格）', async () => {
  await withStubbedTencentQuotes(() => null, async () => {
    const { status, body } = await callWorkerWithEnv(
      'https://clair-api.pages.dev/api/stocks?page=1&pageSize=3', undefined, {});
    assert.equal(status, 200, '上游无行情仍须 200，让前端走空态而不是报错');
    assert.equal(body.dataSource, 'unavailable');
    assert.equal(body.data.dataSource, 'unavailable');
    assert.equal(body.data.quotes_available, 0);
    assert.equal(body.data.coverage_ratio, 0);
    for (const it of body.data.items) {
      assert.equal(it.latestQuote, null, '拿不到行情必须置 null，绝不填 0 或回退代码');
    }
    assert.ok(typeof body.data.note === 'string' && /[\u4e00-\u9fa5]/.test(body.data.note), '必须给中文说明');
  });
});

// 退市/长期停牌标的在腾讯只剩一条「定格快照」（open/high/low/volume 全 0、close==prevClose）。
// 详情页早已按 partial 处理，但列表页曾把它计入「已取到行情」，把 coverage_ratio 抬到 1 并报 real。
// 2026-11-04 线上实测：pageSize=40 里 600001/600002/600003/600005 四只零成交量标的混入 real。
// 本用例用桩构造「1 只定格 + 2 只正常」，锁死列表页不得再自称 real。
function retiredQuoteLine(sym) {
  const digits = sym.slice(2);
  const p = new Array(50).fill('0');
  p[0] = '1';
  p[1] = '\xcd\xcb\xca\xd0' + digits; // 退市（GBK）
  p[2] = digits;
  p[3] = '5.29';   // price == prevClose（定格）
  p[4] = '5.29';
  p[5] = '0';      // open
  p[6] = '0';      // volume
  p[30] = '20261104090000'; // 快照时间停在 09:00
  p[32] = '0';     // changePercent
  p[33] = '0';     // high
  p[34] = '0';     // low
  p[37] = '0';     // turnover（万元）
  p[38] = '0';     // turnoverRate
  p[39] = '0';     // peRatio
  return 'v_' + sym + '="' + p.join('~') + '";';
}

await test('/api/stocks：定格快照（退市/停牌）不得计入实时——dataSource=partial 且当日字段为 null', async () => {
  await withStubbedTencentQuotes(
    (sym) => (sym.endsWith('600001') ? retiredQuoteLine(sym) : fakeQuoteLine(sym)),
    async () => {
      const { status, body } = await callWorkerWithEnv(
        'https://clair-api.pages.dev/api/stocks?page=1&pageSize=3', undefined, {});
      assert.equal(status, 200);
      assert.equal(body.dataSource, 'partial', '含定格快照时不得自称 real（部分标的非今日行情）');
      assert.equal(body.data.dataSource, body.dataSource, '顶层与 data 内必须同源');
      assert.equal(body.data.quotes_available, 3, 'quotes_available 语义不变：拿到报价即计入');
      assert.deepEqual(body.data.stale_symbols, ['600001'], '定格快照必须单列');
      assert.equal(body.data.stale_count, 1);
      assert.equal(body.data.tradable_count, 2, 'tradable_count = 有报价 − 定格快照');

      const stale = body.data.items.find((it) => it.symbol === '600001');
      assert.equal(stale.latestQuote.closePrice, 5.29, '最后成交价是真实数字，保留不置空');
      for (const k of ['volume', 'turnover', 'turnoverRate', 'changePercent']) {
        assert.equal(stale.latestQuote[k], null, `${k} 必须是 null（不是 0）`);
      }
      assert.equal(stale.latestQuote.retiredSnapshot, true);

      const live = body.data.items.find((it) => it.symbol !== '600001');
      assert.ok(live.latestQuote.volume > 0, '正常标的成交量不受影响');
      assert.equal(live.latestQuote.retiredSnapshot, undefined, '正常标的不得被误标');
      assert.ok(/定格快照/.test(body.data.note), 'note 必须说明原因，否则读报告的人会以为是普通缺数');
    }
  );
});

await test('/api/stocks/:symbol：详情同时返回 latestQuote 与 quote（backend 契约是 latestQuote，缺它详情页永远「暂无行情数据」）', async () => {
  await withStubbedTencentQuotes(fakeQuoteLine, async () => {
    const { status, body } = await callWorkerWithEnv(
      'https://clair-api.pages.dev/api/stocks/600519', undefined, {});
    assert.equal(status, 200);
    assert.ok(body.data.quote, 'quote 保留，兼容旧调用方');
    assert.ok(body.data.latestQuote, 'latestQuote 必须存在（backend/src/api/stock.ts:65/96）');
    assert.equal(body.data.latestQuote.closePrice, body.data.quote.closePrice);
    assert.equal(body.data.latestQuote.changePercent, body.data.quote.changePercent);
    // 详情页实际渲染的每个字段都必须在：缺 change/openPrice/highPrice/lowPrice
    // 时页面会显示 NaN（2026-11-04 线上实测过）。
    for (const k of ['tradeDate', 'closePrice', 'change', 'changePercent', 'openPrice', 'highPrice', 'lowPrice',
      'prevClose', 'volume', 'turnover', 'turnoverRate', 'peRatio']) {
      assert.ok(k in body.data.latestQuote, `latestQuote 缺契约字段 ${k}`);
    }
    assert.deepEqual(body.data.latestQuote, body.data.quote, '两个字段必须同源同值');
  });
});

await test('/api/sectors/momentum：dataSource 与覆盖率自洽（partial 必须 coverage<0.6，unavailable 必须空榜单）', async () => {
  await withStubbedTencentQuotes(fakeQuoteLine, async () => {
    const { status, body } = await callWorkerWithEnv(
      'https://clair-api.pages.dev/api/sectors/momentum', undefined, {});
    assert.equal(status, 200);
    assert.equal(body.success, true);
    assert.ok(['real', 'partial', 'unavailable'].includes(body.dataSource), 'dataSource 必须是三种诚实取值之一');
    assert.equal(body.data.dataSource, body.dataSource, '顶层与 data 内 dataSource 必须同源');
    const sectors = body.data.sectors;
    assert.ok(Array.isArray(sectors));
    if (body.dataSource === 'unavailable') {
      assert.equal(sectors.length, 0, '不可用时不得塞伪造成交/涨幅');
      assert.ok(typeof body.data.note === 'string' && /[\u4e00-\u9fa5]/.test(body.data.note));
    } else if (body.dataSource === 'partial') {
      assert.ok(body.data.coverage_ratio < 0.6, 'partial 必须对应 coverage_ratio<0.6');
      assert.ok(sectors.length > 0);
      assert.ok(typeof body.data.note === 'string' && body.data.note.includes('60%'), 'partial 必须说明覆盖不足');
    } else {
      assert.ok(body.data.coverage_ratio >= 0.6, 'real 必须对应 coverage_ratio>=0.6');
      assert.ok(sectors.length > 0);
    }
    for (const s of sectors.slice(0, 5)) {
      assert.ok(typeof s.industry === 'string' && s.industry.length > 0);
      assert.ok(typeof s.score === 'number' && s.score >= 0 && s.score <= 100);
      assert.ok(typeof s.stock_count === 'number' && s.stock_count >= 3);
    }
  });
});

// ============================================================
// 四、双入口字节一致性（Cloudflare Pages advanced mode 的硬约束）
// ============================================================

// ── E5 数据及时性生产可观测（两层：realtime / kv-snapshot）──
// 背景：本地门禁 data-freshness.ts 依赖 PG，Worker 无驱动；故拆两层，
// 每层只说自己能证明的事。未知一律 null，绝不用 0 冒充。
console.log('\nE5 数据及时性端点（/api/health/data-freshness）');

await test('无 KV 快照时诚实降级：dataSource=unavailable，lagTradingDays 为 null（不是 0）', async () => {
  await withStubbedMarketFetch(async () => {
    const { status, body } = await callWorkerWithEnv(
      'https://clair-api.pages.dev/api/health/data-freshness', undefined, {});
    assert.equal(status, 200, '缺快照也必须 200，不能 404/500');
    assert.equal(body.success, true);
    assert.equal(body.evaluator, 'E5');
    assert.equal(body.dataSource, 'unavailable');
    assert.equal(body.database, null, '无快照时 database 必须为 null，不能编造');
    assert.equal(body.realtime.lagTradingDays, null, 'Worker 不复刻日历，lag 必须为 null 而非 0');
    assert.equal(body.realtime.latestTradeDate, '2026-11-04', '实时层应取行情快照时间戳的日期');
    assert.ok(body.databaseNote.includes('未绑定 KV'), '无 KV 分支应说明未绑定 KV，不能与「已绑 KV 但无快照」混用文案');
  });
});

await test('已绑定 KV 但无快照：databaseNote 明示第二层待部署，不再暗示本地发布即可', async () => {
  const kvStub = { STOCK_DATA: { get: async () => null } };
  await withStubbedMarketFetch(async () => {
    const { status, body } = await callWorkerWithEnv(
      'https://clair-api.pages.dev/api/health/data-freshness', undefined, kvStub);
    assert.equal(status, 200, '缺快照也必须 200，不能 404/500');
    assert.equal(body.dataSource, 'unavailable');
    assert.equal(body.database, null, '无快照时 database 必须为 null，不能编造');
    assert.equal(body.realtime.lagTradingDays, null, 'Worker 不复刻日历，lag 必须为 null 而非 0');
    assert.equal(body.databaseNote, '数据库新鲜度快照未部署：当前无带 PG 的调度运行位');
    assert.ok(!body.databaseNote.includes('--publish'), '不得把未部署说成只需本地运行发布脚本');
  });
});

await test('有 KV 快照时透出真实值，且 48 小时内判定 stale=false', async () => {
  const rec = {
    maxTradeDate: '2026-11-04', expectedTradeDate: '2026-11-03', lagTradingDays: 0,
    maxLag: 1, calendarPrecision: 'official', rows: 545013, verdict: 'PASS',
    checkedAt: new Date(Date.now() - 2 * 3600 * 1000).toISOString(),
  };
  const kvStub = { STOCK_DATA: { get: async (key) => (key === 'meta:freshness' ? rec : null) } };
  await withStubbedMarketFetch(async () => {
    const { status, body } = await callWorkerWithEnv(
      'https://clair-api.pages.dev/api/health/data-freshness', undefined, kvStub);
    assert.equal(status, 200);
    assert.equal(body.dataSource, 'kv-snapshot');
    assert.equal(body.database.maxTradeDate, '2026-11-04');
    assert.equal(body.database.lagTradingDays, 0);
    assert.equal(body.database.rowCount, 545013);
    assert.equal(body.database.stale, false);
    assert.equal(body.databaseNote, null, '新鲜时不该有任何降级说明');
  });
});

await test('快照超过 48 小时标 stale=true 并说明，不冒充新鲜', async () => {
  const rec = {
    maxTradeDate: '2026-10-30', expectedTradeDate: '2026-11-03', lagTradingDays: 2,
    maxLag: 1, calendarPrecision: 'official', rows: 540000, verdict: 'FAIL',
    checkedAt: new Date(Date.now() - 49 * 3600 * 1000).toISOString(),
  };
  const kvStub = { STOCK_DATA: { get: async () => rec } };
  await withStubbedMarketFetch(async () => {
    const { body } = await callWorkerWithEnv(
      'https://clair-api.pages.dev/api/health/data-freshness', undefined, kvStub);
    assert.equal(body.database.stale, true);
    assert.ok(body.databaseNote.includes('48'), '必须说明过期原因');
    assert.equal(body.database.lagTradingDays, 2, '过期也要如实透出快照里的落后天数');
  });
});

// ============================================================
// 三·七、北交所兜底（2026-11-04）
//
// 【为什么需要】内置股票清单是历史全市场快照（5,541 只），不含北交所
// 833171 / 430047 / 920002。修复前 /api/stocks/:symbol 与 /api/stocks/:symbol/kline
// 对这些代码直接 404「Stock not found」——用户看到的是「股票不存在」，
// 而不是「我们没覆盖」，属于用 404 冒充空态。
// 修复方式：按代码前缀推断市场（6=SH / 0,3=SZ / 4,8,92=BJ），再用腾讯行情
// 验证存在性；验证失败仍 404，绝不为未验证的代码伪造股票。
// ============================================================

console.log('\n北交所兜底');

await test('/api/stocks/search?q=833171：静态清单无命中时兜底返回一条并标快照外来源', async () => {
  const { status, body } = await callWorker('https://clair-api.pages.dev/api/stocks/search?q=833171');
  assert.equal(status, 200);
  assert.equal(body.success, true);
  assert.equal(body.data.items.length, 1, '应兜底返回一条，不是空数组');
  assert.equal(body.data.items[0].symbol, '833171');
  assert.equal(body.data.items[0].market, 'BJ');
  assert.equal(body.data.items[0].industry, null);
  assert.match(body.data.note || '', /不在内置快照清单/);
});

await test('个股详情：833171 兜底解析为 BJ（名称来自腾讯，industry 诚实为 null）', async () => {
  const { status, body } = await callWorker('https://clair-api.pages.dev/api/stocks/833171');
  assert.equal(status, 200, `期望 200，实际 ${status}（修复前是 404 Stock not found）`);
  assert.equal(body.success, true);
  assert.equal(body.data.symbol, '833171');
  assert.equal(body.data.market, 'BJ');
  assert.ok(typeof body.data.name === 'string' && body.data.name.length > 0, '名称应非空');
  assert.equal(body.data.industry, null, '快照清单没有它的行业，必须 null 而不是「综合」');
  assert.ok(body.data.quote && body.data.quote.closePrice > 0, '应有真实报价');
});

await test('日 K：833171 走东财 secid 0.<code>，返回真实 K 线且标 source', async () => {
  const { status, body } = await callWorker('https://clair-api.pages.dev/api/stocks/833171/kline?limit=20');
  assert.equal(status, 200);
  assert.ok(body.data.count > 0, `应有 K 线，实际 count=${body.data.count}`);
  assert.equal(body.data.source, 'eastmoney', '腾讯与新浪均为空，应回退到东财');
  assert.equal(body.data.quotes[0].tradeDate, '2025-09-30');
});

await test('920 段新代码同样可解析（920002 万达轴承）', async () => {
  const { status, body } = await callWorker('https://clair-api.pages.dev/api/stocks/920002');
  assert.equal(status, 200, `期望 200，实际 ${status}`);
  assert.equal(body.data.market, 'BJ');
  assert.ok(body.data.name.length > 0);
});

await test('未知代码不伪造：999999 仍 404（兜底必须验证存在性）', async () => {
  const { status } = await callWorker('https://clair-api.pages.dev/api/stocks/999999');
  assert.equal(status, 404, '未验证通过的代码不能凭前缀造一只股票');
});

await test('搜索兜底：q=833171 命中北交所标的，并注明不在内置快照清单内', async () => {
  const { status, body } = await callWorker('https://clair-api.pages.dev/api/search?q=833171');
  assert.equal(status, 200);
  assert.equal(body.success, true);
  assert.equal(body.dataSource, 'real');
  const hit = body.data.results.find((r) => r.symbol === '833171');
  assert.ok(hit, `应命中 833171，实际 ${JSON.stringify(body.data.results)}`);
  assert.equal(hit.market, 'BJ');
  assert.equal(hit.industry, null, '快照里没有它的行业，不能编一个');
  assert.ok(typeof body.data.note === 'string' && body.data.note.includes('快照'), '应注明不在内置快照清单内');
});

// ============================================================
// 指数详情：/api/market/indices 与 /api/market/index-top-movers/:symbol
// ============================================================

console.log('\n/api/market/indices');

await test('指数快照带完整 OHLC 与成交额（不再让页面「开盘/最高/最低/成交额」恒为 —）', async () => {
  const { status, body } = await callWorker('https://clair-api.pages.dev/api/market/indices');
  assert.equal(status, 200);
  const list = body?.data?.indices;
  assert.ok(Array.isArray(list) && list.length > 0, 'indices 应为非空数组');
  const hit = list.find((i) => i.symbol === 'sh000001');
  assert.ok(hit, '应含上证指数 sh000001');
  for (const k of ['openPrice', 'highPrice', 'lowPrice', 'closePrice', 'changePercent', 'volume', 'turnover', 'tradeDate']) {
    assert.ok(k in hit, `缺字段 ${k}`);
  }
  assert.equal(body.dataSource, 'real', `应有 dataSource，实际 ${body.dataSource}`);
  if (body.dataSource === 'real') {
    assert.ok(Number.isFinite(hit.closePrice) && hit.closePrice > 0, `closePrice 应为正数，实际 ${hit.closePrice}`);
    assert.ok(Number.isFinite(hit.openPrice) && hit.openPrice > 0, `openPrice 应为正数，实际 ${hit.openPrice}`);
    assert.ok(Number.isFinite(hit.turnover) && hit.turnover > 0, `turnover 应为正数（元），实际 ${hit.turnover}`);
    assert.match(String(hit.tradeDate), /^\d{4}-\d{2}-\d{2}$/, `tradeDate 形状应为 YYYY-MM-DD，实际 ${hit.tradeDate}`);
  }
});

await test('指数缺值返回 null 而不是 0（禁零值顶替空态）', async () => {
  const { body } = await callWorker('https://clair-api.pages.dev/api/market/indices');
  const list = body?.data?.indices || [];
  for (const i of list) {
    const unavailable = i.available === false;
    if (unavailable) {
      assert.equal(i.closePrice, null, `${i.symbol} 不可用时 closePrice 必须是 null`);
      assert.equal(i.turnover, null, `${i.symbol} 不可用时 turnover 必须是 null`);
      assert.ok((body.data.missing || []).includes(i.symbol), '不可用标的应出现在 data.missing 里');
    }
    assert.notEqual(i.closePrice, 0, `${i.symbol} 的 closePrice 不得为 0（0 与「没有数据」必须可区分）`);
  }
});

console.log('\n/api/market/index-top-movers/:symbol');

await test('成分股榜诚实不可用：200 + dataSource=unavailable + 说明，而不是 404', async () => {
  const { status, body } = await callWorker('https://clair-api.pages.dev/api/market/index-top-movers/sh000001');
  assert.equal(status, 200, `期望 200（404 会触发前端「未挂载端点」红条），实际 ${status}`);
  assert.equal(body.success, true);
  assert.equal(body.dataSource, 'unavailable');
  assert.equal(body.data, null, '没有成分股映射就不给数据，绝不用全市场榜冒名');
  assert.ok(typeof body.message === 'string' && body.message.length > 10, '必须说明为什么没有数据');
});

// ============================================================
// 三·八、个股策略 /api/stocks/:symbol/strategy（2026-11-04）
//
// 【为什么需要】前端 StockDetailPage 曾在 P0-DEADLINK 时把「AI策略建议」卡片
// 改成常驻「尚未接入」——因为当时 Worker 没注册该端点。端点补齐后若前端仍写死
// 「未接入」，等于向用户隐瞒已可用的真实计算。本组用例锁定：端点真实返回
// 评分/仓位/止损止盈/技术指标，且双写 dataSource:'real'，前端据此区分真假。
// 未知代码必须 404，不能拿默认值编一只股票的评分。
// ============================================================

console.log('\n/api/stocks/:symbol/strategy');

await test('600519 策略：200 + real + 评分/仓位/止损止盈/指标齐全', async () => {
  const { status, body } = await callWorker('https://clair-api.pages.dev/api/stocks/600519/strategy');
  assert.equal(status, 200, `期望 200，实际 ${status}`);
  assert.equal(body.success, true);
  assert.equal(body.dataSource, 'real', '顶层必须标 real');
  assert.equal(body.data.dataSource, 'real', 'data 内也要标 real（前端读内层）');
  assert.equal(body.data.symbol, '600519');
  assert.ok(typeof body.data.score === 'number' && body.data.score >= 0 && body.data.score <= 100, `评分应在 0-100，实际 ${body.data?.score}`);
  assert.ok(typeof body.data.rating === 'string' && body.data.rating.length > 0, '评级应非空');
  assert.ok(typeof body.data.position === 'string' && body.data.position.length > 0, '仓位建议应非空');
  assert.ok(Number.isFinite(body.data.positionPct), '建议仓位百分比应是有限数');
  assert.ok(body.data.stopLoss > 0 && body.data.stopLoss < body.data.currentPrice, '止损应低于现价且为正');
  assert.ok(body.data.takeProfit > body.data.currentPrice, '止盈应高于现价');
  assert.ok(Number.isFinite(body.data.stopLossPct), '止损幅度应是有限数');
  const ind = body.data.indicators || {};
  for (const k of ['ma5', 'ma10', 'ma20', 'ma60']) {
    assert.ok(Number.isFinite(ind[k]), `indicators.${k} 应是真实均线值，实际 ${ind[k]}`);
  }
  assert.ok(Number.isFinite(ind.rsi14), 'indicators.rsi14 应是真实 RSI');
  assert.ok(ind.macd && typeof ind.macd.signal === 'string', 'indicators.macd.signal 应存在');
  assert.ok(typeof body.data.summary === 'string' && body.data.summary.length > 10, 'summary 应有实质内容');
});

await test('未知代码不伪造评分：999999 走 404，而不是返回一份默认策略', async () => {
  const { status } = await callWorker('https://clair-api.pages.dev/api/stocks/999999/strategy');
  assert.equal(status, 404, '没有行情就不能给评分，必须 404');
});


// ============================================================
// 三·九、估值端点与列表总市值（L1/L2 数据缺口）
// ============================================================

console.log('\n/api/valuation/:symbol 与 /api/stocks 总市值');

// 估值用例的受控上游桩（2026-12-19）：原实现直连腾讯行情 + 东财 datacenter/F10；
// CI 偶发东财指标源不可达 → indicators 为空 → dataSource='partial'，而测试断言 real
// （本地网络正常时 129/129 绿）。改为同 callFundFlowMarketWithStub 的做法临时替换
// globalThis.fetch，不新增测试专用生产代码、不放宽断言。
async function callValuationWithStub() {
  const realFetch = globalThis.fetch;
  const qParts = new Array(50).fill('');
  qParts[1] = '贵州茅台';
  qParts[2] = '600519';
  qParts[3] = '1500.00';
  qParts[4] = '1490.00';
  qParts[30] = '20261218150000';
  qParts[32] = '0.67';
  qParts[39] = '20.00';
  qParts[44] = '18800';
  qParts[45] = '18800';
  qParts[46] = '8.00';
  const jsonResp = (obj) =>
    new Response(JSON.stringify(obj), { status: 200, headers: { 'Content-Type': 'application/json' } });
  globalThis.fetch = async (input) => {
    const url = typeof input === 'string' ? input : input.url;
    if (url.includes('qt.gtimg.cn')) {
      return new Response(`v_sh600519="${qParts.join('~')}";\n`, { status: 200 });
    }
    if (url.includes('datacenter-web.eastmoney.com')) {
      return jsonResp({
        success: true,
        result: {
          pages: 1,
          count: 1,
          data: [
            {
              REPORTDATE: '2025-12-31',
              DATEMMDD: '年报',
              DATATYPE: '2025年 年报',
              DATAYEAR: '2025',
              BASIC_EPS: 60.0,
              TOTAL_OPERATE_INCOME: 170000000000,
              PARENT_NETPROFIT: 80000000000,
              WEIGHTAVG_ROE: 30.0,
              BPS: 200.0,
              XSMLL: 90.0,
              YSTZ: 10.0,
              SJLTZ: 12.0,
            },
          ],
        },
      });
    }
    if (url.includes('emweb.securities.eastmoney.com') && url.includes('xjllbAjaxNew')) {
      return jsonResp({
        data: [
          {
            REPORT_DATE: '2025-12-31',
            REPORT_TYPE: '年报',
            NETCASH_OPERATE: 100000000000,
            NETCASH_INVEST: 10000000000,
            NETCASH_FINANCE: -50000000000,
            NETPROFIT: 80000000000,
            CONSTRUCT_LONG_ASSET: 20000000000,
          },
        ],
      });
    }
    if (url.includes('emweb.securities.eastmoney.com') && url.includes('zcfzbAjaxNew')) {
      return jsonResp({
        data: [
          {
            REPORT_DATE: '2025-12-31',
            REPORT_TYPE: '年报',
            TOTAL_ASSETS: 300000000000,
            TOTAL_LIABILITIES: 60000000000,
            MONETARYFUNDS: 50000000000,
            SHORT_LOAN: 10000000000,
            LONG_LOAN: 20000000000,
          },
        ],
      });
    }
    if (url.includes('money.finance.sina.com.cn')) return new Response('[]', { status: 200 });
    throw new Error(`stubbed valuation 不应请求该 URL: ${url}`);
  };
  try {
    return await callWorker('https://clair-api.pages.dev/api/valuation/600519');
  } finally {
    globalThis.fetch = realFetch;
  }
}

await test('估值端点已注册：600519 → 200 + real，PE/PB/EPS/BPS/DCF 输入齐全', async () => {
  const { status, body } = await callValuationWithStub();
  assert.equal(status, 200, '期望 200，实际 ' + status);
  assert.equal(body.success, true);
  assert.equal(body.dataSource, 'real', '有年报指标时应为 real');
  const d = body.data || {};
  assert.equal(d.symbol, '600519');
  assert.ok(Number.isFinite(d.price) && d.price > 0, '价格应为真实有限值');
  assert.ok(Number.isFinite(d.marketCap) && d.marketCap > 0, '总市值应以元为单位的有限正数');
  assert.equal(d.marketCapUnit, 'yuan');
  assert.ok(Number.isFinite(d.pe) && d.pe > 0, 'PE 应为有限正数');
  assert.ok(Number.isFinite(d.pb) && d.pb > 0, 'PB 应为有限正数');
  assert.ok(Number.isFinite(d.eps) && d.eps > 0, 'EPS 应来自最新年报');
  assert.ok(Number.isFinite(d.bps) && d.bps > 0, 'BPS 应来自最新年报');
  for (const k of ['pePercentile3y', 'pbPercentile3y']) {
    assert.ok(d[k] === null || (Number.isFinite(d[k]) && d[k] >= 0 && d[k] <= 100), k + ' 必须在 0-100 或 null，实际 ' + d[k]);
  }
  assert.ok(Number.isFinite(d.pePercentileSampleCount), 'PE 分位样本数应真实返回');
  assert.ok(Number.isFinite(d.pbPercentileSampleCount), 'PB 分位样本数应真实返回');
  assert.ok(d.dcfInput && Number.isFinite(d.dcfInput.freeCashFlow) && Number.isFinite(d.dcfInput.shares), '自由现金流>0 时应返回 DCF 输入');
  assert.ok(Array.isArray(d.notes) && d.notes.length > 0, '必须披露分位口径');
});

await test('未知代码不伪造估值：999999 → 404，而不是一份 0 值快照', async () => {
  const { status, body } = await callWorker('https://clair-api.pages.dev/api/valuation/999999');
  assert.equal(status, 404, '没有该标的就必须 404，实际 ' + status);
  assert.equal(body.success, false);
  assert.ok(!body.data, '不得返回 data 占位');
});

await test('列表最新行情带总市值：/api/stocks?pageSize=3 的 latestQuote.marketCap 为有限正数（亿元）', async () => {
  const { status, body } = await callWorker('https://clair-api.pages.dev/api/stocks?pageSize=3');
  assert.equal(status, 200);
  const items = body.data && body.data.items;
  assert.ok(Array.isArray(items) && items.length > 0, '应返回股票列表');
  const first = items[0].latestQuote || {};
  assert.ok(Number.isFinite(first.marketCap) && first.marketCap > 0, 'latestQuote.marketCap 应为有限正数（亿元），实际 ' + first.marketCap);
});

// ============================================================
// E3: POST /api/ai/chat —— 线上 4 处生产调用点（aiClient.chatStream / aiClient.chat、
// WatchlistPage.fetchAiRecommendations、IndustryMapPage）全部打到 Worker，此前必 404。
// 红绿：本组用例先于实现加入 → 首跑应见「期望 200，实际 404」。
// ============================================================

console.log('\nPOST /api/ai/chat（线上 4 处 AI 调用，Worker 此前必 404）');

async function callAiChat(body, env) {
  return worker.fetch(
    new Request('https://clair-api.pages.dev/api/ai/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }),
    { ...envStub(), ...(env || {}) },
    {},
  );
}

// 桩 DeepSeek（流式/非流式）+ 腾讯行情；捕获 system 提示以验证个股上下文与 asOf 注入。
async function withStubbedAiChatFetch(fn, opts = {}) {
  const original = globalThis.fetch;
  const captured = { system: '', user: '', deepSeekBody: null, quoteRequests: 0 };
  const reply = opts.reply || '这是基于真实行情的测试回答。数据日期 2026-11-04（来源：腾讯实时行情）。以上为AI分析，不构成投资建议。';
  const quoteMode = opts.quoteMode || 'normal';
  globalThis.fetch = async function (input, init) {
    const u = String(input);
    if (u.startsWith('https://qt.gtimg.cn/q=')) {
      captured.quoteRequests++;
      if (quoteMode === 'missing') return new Response('', { status: 200 });
      if (quoteMode === 'failure') throw new Error('quote fixture failed');
      const syms = u.slice('https://qt.gtimg.cn/q='.length).split(',').filter(Boolean);
      return new Response(Buffer.from(syms.map((sym) => fakeQuoteLine(sym)).join('\n'), 'latin1'), { status: 200 });
    }
    if (u.startsWith('https://api.deepseek.com/')) {
      const payload = JSON.parse(init.body);
      captured.deepSeekBody = payload;
      captured.system = (payload.messages.find((m) => m.role === 'system') || {}).content || '';
      captured.user = payload.messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
      if (payload.stream) {
        const enc = new TextEncoder();
        const mid = Math.floor(reply.length / 2);
        const chunks = [reply.slice(0, mid), reply.slice(mid)];
        const s = new ReadableStream({
          start(c) {
            for (const ch of chunks) {
              c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ delta: { content: ch }, index: 0, finish_reason: null }] })}\n\n`));
            }
            c.enqueue(enc.encode('data: [DONE]\n\n'));
            c.close();
          },
        });
        return new Response(s, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return new Response(JSON.stringify({
        model: 'deepseek-chat',
        choices: [{ message: { content: reply } }],
        usage: { total_tokens: 10 },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return original(input, init);
  };
  try { return await fn(captured); } finally { globalThis.fetch = original; }
}

await test('路由已注册：POST /api/ai/chat（无 key、stream:false）返回 200，不再是 404', async () => {
  const res = await callAiChat({ message: '你好', stream: false });
  assert.equal(res.status, 200, `期望 200（缺路由会是 404），实际 ${res.status}`);
});

await test('无 key + stream:false：200 + success:false + unavailable + 中文 message，content 不得编造', async () => {
  const res = await callAiChat({ message: '贵州茅台市盈率多少', stream: false });
  assert.equal(res.status, 200, `缺 key 也不能 404，实际 ${res.status}`);
  const body = await res.json();
  assert.equal(body.success, false);
  assert.equal(body.dataSource, 'unavailable');
  assert.equal(body.code, 'UPSTREAM_UNAVAILABLE');
  assert.ok(typeof body.message === 'string' && /[\u4e00-\u9fa5]/.test(body.message), '必须给中文原因');
  assert.ok(!/DEEPSEEK_API_KEY|Cloudflare|环境变量/.test(body.message), 'message 不得暴露运维配置指令');
  assert.ok(!body.content, '降级响应不得携带 content（绝不能编造 AI 答案）');
});

await test('缺 message：400 + success:false（客户端错误，不是数据源不可用）', async () => {
  const res = await callAiChat({ stream: false });
  assert.equal(res.status, 400, `期望 400，实际 ${res.status}`);
  const body = await res.json();
  assert.equal(body.success, false);
});

await test('pinned 64 位快照 + stream:false：409 unavailable，不回显 ID，也不调用行情或 LLM', async () => {
  await withStubbedAiChatFetch(async (captured) => {
    const pinned = 'a'.repeat(64);
    const res = await callAiChat({ message: '你好', symbol: '600519', evidenceId: pinned, stream: false }, { DEEPSEEK_API_KEY: 'test-key' });
    assert.equal(res.status, 409);
    const body = await res.json();
    assert.equal(body.success, false);
    assert.equal(body.dataSource, 'unavailable');
    assert.equal(body.code, 'EVIDENCE_UNSUPPORTED');
    assert.equal(body.evidenceId, null, 'Worker 无法核验时不得回显 pinned ID');
    assert.ok(typeof body.reason === 'string' && body.reason.length > 0, '必须说明固定快照不可核验');
    assert.equal(captured.quoteRequests, 0, '固定快照被拒绝时不得请求腾讯行情');
    assert.equal(captured.deepSeekBody, null, '固定快照被拒绝时不得调用 DeepSeek');
    assert.equal(res.headers.get('X-Clair-Evidence'), null);
  });
});

await test('pinned 64 位快照 + stream:true：409 SSE unavailable 终止帧，不回显 ID，也不调用上游', async () => {
  await withStubbedAiChatFetch(async (captured) => {
    const pinned = 'b'.repeat(64);
    const res = await callAiChat({ message: '你好', symbol: '600519', evidenceId: pinned, stream: true }, { DEEPSEEK_API_KEY: 'test-key' });
    assert.equal(res.status, 409);
    assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
    const text = await res.text();
    const frames = text.split('\n\n').filter(Boolean).map((f) => f.replace(/^data: /, ''));
    const failure = frames.map((f) => f === '[DONE]' ? null : JSON.parse(f)).find((o) => o?.done);
    assert.equal(failure?.success, false);
    assert.equal(failure?.dataSource, 'unavailable');
    assert.equal(failure?.code, 'EVIDENCE_UNSUPPORTED');
    assert.equal(failure?.evidenceId, null, 'SSE 不得回显 pinned ID');
    assert.ok(typeof failure?.reason === 'string' && failure.reason.length > 0, 'SSE 必须说明固定快照不可核验');
    assert.ok(text.endsWith('data: [DONE]\n\n'), 'SSE 失败必须以 [DONE] 结束');
    assert.equal(captured.quoteRequests, 0, '固定快照被拒绝时不得请求腾讯行情');
    assert.equal(captured.deepSeekBody, null, '固定快照被拒绝时不得调用 DeepSeek');
    assert.equal(res.headers.get('X-Clair-Evidence'), null);
  });
});

await test('有 key + 个股行情证据 + 桩 DeepSeek（stream:false）：success:true + real + quoteEvidenceId', async () => {
  await withStubbedAiChatFetch(async () => {
    const res = await callAiChat({ message: '你好', symbol: '600519', stream: false }, { DEEPSEEK_API_KEY: 'test-key' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.dataSource, 'real');
    assert.equal(body.evidenceId, null, '实时行情不得冒充固定快照 evidenceId');
    assert.match(body.quoteEvidenceId || '', /^quote:sh600519:20261104150000$/, '真实行情成功必须带独立可回查行情证据 ID');
    assert.equal(res.headers.get('X-Clair-Evidence'), null, '实时行情不得使用固定快照响应头');
    assert.equal(res.headers.get('X-Clair-Quote-Evidence'), body.quoteEvidenceId, '行情响应头应使用独立证据头');
    assert.ok(typeof body.content === 'string' && body.content.length > 0, 'content 必须是真实 AI 文本');
    assert.ok(body.timestamp != null);
  });
});

await test('有 key + 无个股行情：LLM 成功只能 partial，必须说明证据缺失且不能标 real', async () => {
  await withStubbedAiChatFetch(async () => {
    const res = await callAiChat({ message: '999999 的市盈率是多少？', symbol: '999999', stream: false }, { DEEPSEEK_API_KEY: 'test-key' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.dataSource, 'partial');
    assert.equal(body.evidenceId, null);
    assert.ok(typeof body.reason === 'string' && body.reason.length > 0, '必须给出证据缺失原因');
    assert.notEqual(body.dataSource, 'real');
  }, { quoteMode: 'missing' });
});

await test('行情注入失败 + 有 key：LLM 成功只能 partial，必须说明注入失败', async () => {
  await withStubbedAiChatFetch(async () => {
    const res = await callAiChat({ message: '600519 的市盈率是多少？', symbol: '600519', stream: false }, { DEEPSEEK_API_KEY: 'test-key' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.equal(body.dataSource, 'partial');
    assert.equal(body.evidenceId, null);
    assert.ok(typeof body.reason === 'string' && /注入失败/.test(body.reason), '必须说明行情注入失败');
  }, { quoteMode: 'failure' });
});

await test('个股上下文注入：识别 600519 → 系统提示含真实行情 asOf 与来源，禁止编造', async () => {
  await withStubbedAiChatFetch(async (captured) => {
    const res = await callAiChat({ message: '600519 的市盈率是多少？', symbol: '600519', stream: false }, { DEEPSEEK_API_KEY: 'test-key' });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.dataSource, 'real');
    assert.equal(body.evidenceId, null, '实时行情不得冒充固定快照 evidenceId');
    assert.match(body.quoteEvidenceId || '', /^quote:sh600519:20261104150000$/);
    assert.ok(captured.system.includes('600519'), '系统提示应注入识别到的个股');
    assert.ok(captured.system.includes('asOf'), '系统提示应含 asOf 取整日期');
    assert.ok(captured.system.includes('2026-11-04'), 'asOf 应取行情快照真实交易日，不是自然日');
    assert.ok(captured.system.includes('腾讯实时行情'), '应标注数据来源');
    assert.ok(captured.system.includes('不构成投资建议'), '应含风险提示约束');
  });
});

await test('stream:true（无 key）：200 text/event-stream + 降级帧(success:false/unavailable) + [DONE]', async () => {
  const res = await callAiChat({ message: '你好', stream: true });
  assert.equal(res.status, 200, 'SSE 端点必须 200，缺路由会是 404');
  assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
  const text = await res.text();
  const frames = text.split('\n\n').filter(Boolean);
  assert.ok(frames.length >= 2, '至少要有降级终止帧 + [DONE]');
  const degraded = frames.map((f) => f.replace(/^data: /, '')).find((f) => {
    try { const o = JSON.parse(f); return o.success === false && o.dataSource === 'unavailable'; } catch { return false; }
  });
  assert.ok(degraded, '流内必须有结构化降级帧');
  const obj = JSON.parse(degraded);
  assert.equal(obj.code, 'UPSTREAM_UNAVAILABLE');
  assert.ok(text.includes('data: [DONE]'), '必须以 [DONE] 结束');
  assert.ok(!/DEEPSEEK_API_KEY|Cloudflare|环境变量/.test(obj.message || ''), '降级文案不得泄露运维指令');
});

await test('stream:true（有 key + 个股行情证据 + 桩流式 LLM）：逐帧 content + real 终止帧带 quoteEvidenceId + [DONE]', async () => {
  await withStubbedAiChatFetch(async () => {
    const res = await callAiChat({ message: '你好', symbol: '600519', stream: true }, { DEEPSEEK_API_KEY: 'test-key' });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /text\/event-stream/);
    const text = await res.text();
    const frames = text.split('\n\n').filter(Boolean).map((f) => f.replace(/^data: /, ''));
    assert.ok(frames.includes('[DONE]'), '必须以 [DONE] 结束');
    const contents = [];
    let realDone;
    for (const f of frames) {
      if (f === '[DONE]') continue;
      const o = JSON.parse(f);
      if (o.content) contents.push(o.content);
      if (o.done && o.dataSource === 'real') realDone = o;
    }
    assert.ok(contents.length >= 1, '至少要有 1 帧 content');
    assert.ok(contents.join('').includes('测试回答'), '前端按 data:{"content":...} 逐帧解析并累加');
    assert.equal(realDone?.dataSource, 'real', '成功终止帧应标注 dataSource:real');
    assert.equal(realDone?.evidenceId, null, 'SSE 行情不得冒充固定快照 evidenceId');
    assert.match(realDone?.quoteEvidenceId || '', /^quote:sh600519:20261104150000$/, 'SSE 成功终止帧必须带独立行情证据 ID');
    assert.equal(res.headers.get('X-Clair-Evidence'), null, 'SSE 行情不得使用固定快照响应头');
    assert.equal(res.headers.get('X-Clair-Quote-Evidence'), realDone.quoteEvidenceId, 'SSE 响应头应使用独立证据头');
  });
});

await test('stream:true（有 key + 无个股行情）：终止帧只能 partial 并说明证据缺失', async () => {
  await withStubbedAiChatFetch(async () => {
    const res = await callAiChat({ message: '999999 的市盈率是多少？', symbol: '999999', stream: true }, { DEEPSEEK_API_KEY: 'test-key' });
    const text = await res.text();
    const frames = text.split(String.fromCharCode(10).repeat(2)).filter(Boolean).map((f) => f.replace(/^data: /, ''));
    const done = frames.map((f) => f === '[DONE]' ? null : JSON.parse(f)).find((o) => o?.done);
    assert.equal(done?.dataSource, 'partial');
    assert.equal(done?.evidenceId, null);
    assert.ok(typeof done?.reason === 'string' && done.reason.length > 0, '终止帧必须说明证据缺失原因');
    assert.ok(text.endsWith('data: [DONE]' + String.fromCharCode(10).repeat(2)), '必须以 [DONE] 结束');
  }, { quoteMode: 'missing' });
});

console.log('\nPOST /api/tech/batch');

// 固定合成日历，不能用被测接口返回的窗口或 K 线根数推导预期。
// 截止 12/25，T、T-5、T-20、T-30 收盘分别为 76、61、44、14，T-4、T-19 刻意取 64、47。
const techDates = [
  '11-09', '11-10', '11-11', '11-12', '11-13', '11-16', '11-17', '11-18', '11-19', '11-20',
  '11-23', '11-24', '11-25', '11-26', '11-27', '11-30', '12-01', '12-02', '12-03', '12-04',
  '12-07', '12-08', '12-09', '12-10', '12-11', '12-14', '12-15', '12-16', '12-17', '12-18',
  '12-21', '12-22', '12-23', '12-24', '12-25',
].map(d => '2026-' + d);
const techPrices = [10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 25, 30, 35, 44, 47, 53, 54, 55, 57,
  60, 64, 54, 64, 54, 64, 59, 60, 60, 61, 64, 67, 70, 73, 76];
const techBars = techDates.map((day, i) => [day, '10', String(techPrices[i]), '80', '9', '100']);
const techSymbol = '000001.SZ';
const techFields = ['change5d', 'change20d', 'changeRange', 'ma20', 'maDeviation', 'rsi14', 'volatility20d'];

async function techBatch(bars, options = {}, now = '2026-12-25T11:00:00Z') {
  const originalNow = Date.now;
  const originalFetch = globalThis.fetch;
  const calls = [];
  Date.now = () => Date.parse(now);
  globalThis.fetch = async input => {
    const url = new URL(input.url ?? input);
    const param = url.searchParams.get('param')?.split(',');
    calls.push({ host: url.host, param });
    const key = param?.[0];
    return typeof bars === 'function' ? bars(key) : Response.json({ code: 0, data: { [key]: { day: bars } } });
  };
  try {
    const { status, body } = await callWorker('https://worker.invalid/api/tech/batch', {
      method: 'POST', body: JSON.stringify({ symbols: [techSymbol], ...options }),
    });
    assert.equal(status, 200);
    assert.equal(body.success, true);
    assert.equal(body.dataSource, body.data.dataSource);
    return { body, row: body.data[techSymbol], calls };
  } finally {
    globalThis.fetch = originalFetch;
    Date.now = originalNow;
  }
}

function assertNoTech(row) {
  assert.equal(row.dataSource, 'unavailable');
  assert.ok(row.unavailableReason);
  for (const field of techFields) assert.equal(row[field], null, field);
}

await test('同一截止日按 T-5 和 T-20 取价，乱序不影响窗口及全部七项', async () => {
  for (const bars of [techBars, [...techBars].reverse()]) {
    const { body, row, calls } = await techBatch(bars);
    assert.deepEqual(techFields.map(k => row[k]), [24.59, 72.73, 442.86, 60.8, 25, 62, 137.35]);
    assert.equal(body.dataSource, 'real');
    assert.equal(row.dataSource, 'real');
    assert.deepEqual(body.data.expectedDays, techDates.slice(-31));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].host, 'web.ifzq.gtimg.cn');
    assert.equal(calls[0].param[0], 'sz000001');
    assert.equal(calls[0].param[5], '', '仅取不复权日线');
  }
});

await test('历史截止日及上海 19 时前不使用之后的收盘，周末沿用最近应到日', async () => {
  const bars = [...techBars, ['2026-12-28', '10', '5000'], ['2026-12-29', '10', '1']];
  for (const [pin, now] of [
    [{ asOf: '2026-12-25' }, '2026-12-29T11:00:00Z'],
    [{ endDate: '2026-12-25' }, '2026-12-29T11:00:00Z'],
    [{}, '2026-12-28T10:59:59Z'], [{}, '2026-12-27T12:00:00Z'],
  ]) {
    const { row, body } = await techBatch(bars, pin, now);
    assert.deepEqual([row.change5d, row.change20d], [24.59, 72.73]);
    assert.deepEqual(body.data.expectedDays, techDates.slice(-31));
  }
});

await test('五个重叠窗口覆盖 Express 已确认的 485 个交易日，不能混入休市日', async () => {
  // 6c36ed03 与 8e929ab7 上分别用 tradingDaysBetween('2025-01-01', '2026-12-31')
  // 生成 JSON.stringify 结果并核对。日历应独立于个股，空报价不能改变预期窗口。
  const { createHash } = await import('node:crypto');
  const sessions = new Set();
  for (const asOf of ['2025-07-04', '2025-12-29', '2026-07-02', '2026-12-25', '2026-12-31']) {
    const { body, row } = await techBatch([], { asOf, days: 120 }, '2026-12-31T11:00:00Z');
    assertNoTech(row);
    const days = body.data.expectedDays;
    assert.equal(days.length, 121);
    assert.equal(days.at(-1), asOf);
    assert.deepEqual(days, [...new Set(days)].sort());
    days.forEach(d => sessions.add(d));
  }
  assert.equal(sessions.size, 485);
  assert.equal(createHash('sha256').update(JSON.stringify([...sessions])).digest('hex'),
    '844c22d0eb73fd2aaf8308e16d30ec4f8255502094ca8d091cfa5bc541dd59c8');
});

await test('横盘 RSI 为 50，真实零涨幅和零波动均保留', async () => {
  const { row, body } = await techBatch(techBars.map(([d]) => [d, '12', '12']), { days: 5 });
  assert.equal(body.dataSource, 'real');
  assert.deepEqual(body.data.expectedDays, techDates.slice(-21));
  assert.deepEqual(techFields.map(k => row[k]), [0, 0, 0, 12, 0, 50, 0]);
});

for (const [name, bars] of [
  ['缺日', techBars.filter((_, i) => i !== 27)],
  ['缺 T-5', techBars.filter((_, i) => i !== 29)],
  ['缺 T-20', techBars.filter((_, i) => i !== 14)],
  ['缺区间起点', techBars.filter((_, i) => i !== 4)],
  ['重复日', [...techBars, techBars[27]]],
  ['重复日混合日期格式', [...techBars, ['20261216', '10', '60']]],
  ['好坏重复', [...techBars, [techDates[27], '10', '0']]],
  ['额外休市行', [...techBars, ['2026-12-20', '10', '11']]],
  ['非法日期', [...techBars, ['2026-11-31', '10', '11']]],
  ['滞后', techBars.slice(0, -1)],
  ['短样本', techBars.slice(-20)],
  ...['0', '-1', '', '64x', null, true, 'Infinity'].map(value =>
    ['无效收盘 ' + JSON.stringify(value), techBars.map((r, i) => i === 27 ? [r[0], '10', value] : r)]),
]) {
  await test('不跨缺口计算七项指标 · ' + name, async () => {
    const { body, row } = await techBatch(bars);
    assert.equal(body.dataSource, 'unavailable');
    assert.ok(body.unavailableReason);
    assertNoTech(row);
  });
}

await test('T-20 至少 21 根，短区间仍执行全窗口门控', async () => {
  for (const n of [5, 6, 20]) assertNoTech((await techBatch(techBars.slice(-n), { days: 5 })).row);
  const { row } = await techBatch(techBars.slice(-21), { days: 5 });
  assert.deepEqual([row.changeRange, row.change5d, row.change20d], [24.59, 24.59, 72.73]);
});

await test('错股、复权、上游未成功或无来源不能给数', async () => {
  for (const reply of [
    () => Response.json({ code: 0, data: { sh000001: { day: techBars } } }),
    () => Response.json({ code: 0, data: { sz000001: { day: techBars, qt: { sz000001: ['1', '错股', '000002'] } } } }),
    () => Response.json({ code: 0, data: { sz000001: { qfqday: techBars } } }),
    () => Response.json({ code: 1, data: { sz000001: { day: techBars } } }),
    () => Response.json({ code: 0, data: { sz000001: { day: techBars } } }, { status: 503 }),
    () => { throw Error('offline'); },
  ]) assertNoTech((await techBatch(reply)).row);
});

await test('同号不同市场不能互借，原请求键和合法零收益保留', async () => {
  const bars = techBars.map((bar, i) => i === 29 ? [bar[0], '10', '76'] : bar);
  const { body, row, calls } = await techBatch(bars, { symbols: [techSymbol, '000001.SH', techSymbol] });
  assert.equal(calls.length, 1);
  assert.equal(body.dataSource, 'partial');
  assert.equal(row.symbol, techSymbol);
  assert.equal(row.change5d, 0);
  assert.equal(row.change20d, 72.73);
  assertNoTech(body.data['000001.SH']);
});

await test('同一股票的标准代码和裸码都只读本市场，最多处理前 40 项', async () => {
  const symbols = ['000001', 'sz.000001', '000001.SZ', ...Array(37).fill('000001'), '600519.SH'];
  const { body, calls } = await techBatch(key => Response.json({
    code: 0, data: { [key]: { day: techBars, qt: { [key]: ['1', '样本', '000001'] } } },
  }), { symbols });
  assert.equal(body.dataSource, 'real');
  assert.equal(body.data['600519.SH'], undefined);
  assert.deepEqual(calls.map(c => c.param[0]), ['sz000001']);
  for (const key of symbols.slice(0, 3)) {
    assert.equal(body.data[key].symbol, key);
    assert.equal(body.data[key].change5d, 24.59);
  }
});

await test('不同标的单独降级，健康行与缺失原因同时可见', async () => {
  const { body, row } = await techBatch(key => Response.json({
    code: 0, data: { [key]: { day: key === 'sz000001' ? techBars : techBars.slice(0, -1) } },
  }), { symbols: [techSymbol, '600519.SH'] });
  assert.equal(body.dataSource, 'partial');
  assert.equal(row.change5d, 24.59);
  assertNoTech(body.data['600519.SH']);
  assert.match(body.data['600519.SH'].unavailableReason, /2026-12-25/);
});

await test('截止日不可信或缺正式日历时拒算，不能拿客户端日期凑交易日', async () => {
  for (const [args, time] of [
    [{ asOf: '2026-10-06' }], [{ asOf: '2026-12-26' }], [{ asOf: '2026-02-30' }],
    [{ asOf: '2026-12-28' }], [{ asOf: null }], [{ asOf: '2026-12-25', endDate: '2026-12-24' }],
    [{ expectedDays: [] }], [{ expectedDays: techDates.slice(-32, -1) }],
    [{ expectedDays: [...techDates.slice(-31, -2), '2026-12-20', '2026-12-25'] }],
    [{}, '2027-01-05T11:00:00Z'], [{ expectedDays: techDates.slice(-31) }, '2027-01-05T11:00:00Z'],
    [{ asOf: '2025-01-06' }], [{ asOf: '2026-12-25' }, '2026-12-25T10:59:59Z'],
  ]) {
    const { body, calls } = await techBatch(techBars, args, time);
    assert.equal(body.dataSource, 'unavailable');
    assert.ok(body.unavailableReason);
    assert.equal(body.data.expectedDays, null);
    assert.equal(calls.length, 0);
  }
});

console.log('\nPOST /api/stocks/batch/quotes');

const quoteSZ = '000001.SZ', quoteSH = '000001.SH', otherSH = '600519.SH';
const quoteTicks = {
  sz000001: { name: 'SZ-synthetic-76', price: '76', change: '2', volume: '0', turnover: '0', turnoverRate: '0' },
  sh000001: { name: 'SH-synthetic-4100', price: '4100', change: '-2' },
  sh600519: { name: 'SH-synthetic-1800', price: '1800', change: '3' },
};

function batchQuoteTick(key, fields = {}) {
  const tick = { ...quoteTicks[key], ...fields };
  const parts = Array(50).fill('');
  parts[0] = key.startsWith('sz') ? '51' : '1';
  parts[1] = tick.name ?? '';
  parts[2] = tick.code ?? key.slice(2);
  parts[3] = tick.price ?? '';
  parts[6] = tick.volume ?? '';
  parts[30] = '20261225150000';
  parts[32] = tick.change ?? '';
  parts[37] = tick.turnover ?? '';
  parts[38] = tick.turnoverRate ?? '';
  parts[39] = tick.peRatio ?? '';
  return 'v_' + key + '="' + parts.join('~') + '";';
}

async function stockQuoteBatch(symbols, reply = keys => keys.toReversed().map(key => batchQuoteTick(key)).join('\n')) {
  const original = globalThis.fetch;
  const calls = [];
  let unexpected;
  globalThis.fetch = async input => {
    const url = new URL(input.url ?? input);
    if (url.origin !== 'https://qt.gtimg.cn' || !url.pathname.startsWith('/q=')) {
      unexpected ??= new Error('unexpected quote request: ' + url.href);
      throw unexpected;
    }
    const keys = url.pathname.slice(3).split(',');
    calls.push(keys);
    const response = reply(keys);
    return typeof response === 'string' ? new Response(response) : response;
  };
  try {
    const { status, body } = await callWorker('https://worker.invalid/api/stocks/batch/quotes', {
      method: 'POST', body: JSON.stringify({ symbols }),
    });
    if (unexpected) throw unexpected;
    assert.equal(status, 200);
    assert.equal(body.success, true);
    assert(Array.isArray(body.data));
    assert.deepEqual(body.data.map(row => row.requested), symbols);
    return { body, calls };
  } finally {
    globalThis.fetch = original;
  }
}

function assertMissingQuote(row, reason) {
  assert.equal(row.latestQuote, null);
  assert.equal(row.dataSource, 'unavailable');
  assert.match(row.unavailableReason, reason);
}

for (const [name, symbols] of [
  ['深圳单股', [quoteSZ]], ['上海同号单股', [quoteSH]],
  ['沪深同号混排', [quoteSZ, quoteSH]], ['沪深同号反序', [quoteSH, quoteSZ]],
]) {
  await test('报价归属 · ' + name, async () => {
    const { body, calls } = await stockQuoteBatch(symbols);
    assert.equal(body.dataSource, symbols.length === 2 ? 'partial' : symbols[0] === quoteSZ ? 'real' : 'unavailable');
    for (const quote of body.data) {
      assert.equal(quote.symbol, quote.requested);
      assert.equal(quote.code, '000001');
      if (quote.requested === quoteSH) {
        assert.equal(quote.market, null, '股票路由不能给上海同号指数套深圳市场');
        assert.equal(quote.name, null);
        assert.equal(quote.industry, null);
        assertMissingQuote(quote, /股票身份/);
      } else {
        assert.equal(quote.market, 'SZ');
        assert.equal(quote.name, 'SZ-synthetic-76');
        assert.equal(quote.industry, '银行');
        assert.equal(quote.latestQuote.closePrice, 76);
        assert.equal(quote.dataSource, 'real');
      }
    }
    assert.deepEqual(calls, symbols.includes(quoteSZ) ? [['sz000001']] : []);
  });
}

await test('两只在册股票按回显键匹配，不能依位置换价或行业', async () => {
  const { body, calls } = await stockQuoteBatch([quoteSZ, otherSH]);
  assert.deepEqual(calls, [['sz000001','sh600519']]);
  assert.equal(body.dataSource, 'real');
  assert.deepEqual(body.data.map(q => [q.symbol,q.market,q.industry,q.latestQuote.closePrice]),
    [[quoteSZ,'SZ','银行',76],[otherSH,'SH','食品饮料',1800]]);
});

await test('股票别名共享取价，裸码仅在清单唯一时解析，指数不能借股票报价', async () => {
  const symbols = ['000001', 'sz.000001', 'SZ000001', quoteSZ, 'sh000001', '000001.BJ', '999999'];
  const { body, calls } = await stockQuoteBatch(symbols);
  assert.deepEqual(calls, [['sz000001']]);
  assert.equal(body.dataSource, 'partial');
  for (const r of body.data.slice(0,4)) {
    assert.equal(r.symbol, quoteSZ);
    assert.equal(r.latestQuote.closePrice, 76);
  }
  for (const r of body.data.slice(4)) {
    assert.equal(r.market, null);
    assert.equal(r.industry, null);
    assertMissingQuote(r, /股票身份/);
  }
});

await test('非六位代码或未知交易所不建立证券键，健康行照常返回', async () => {
  const { body, calls } = await stockQuoteBatch([quoteSZ, '1.SZ', 'SH00001', '000001.HK']);
  assert.deepEqual(calls, [['sz000001']]);
  assert.equal(body.data[0].latestQuote.closePrice, 76);
  for (const row of body.data.slice(1)) {
    assert.equal(row.symbol, null);
    assert.equal(row.code, null);
    assertMissingQuote(row, /股票身份/);
  }
});

await test('回显市场不符与真正缺报价分别标明，保留同批可核实的上海股', async () => {
  for (const { ticks, reason, industry } of [
    { ticks: batchQuoteTick('sh000001'), reason: /交易所/, industry: null },
    { ticks: '', reason: /未返回/, industry: '银行' },
  ]) {
    const { body } = await stockQuoteBatch([quoteSZ, otherSH],
      () => [batchQuoteTick('sh600519'), ticks].join('\n'));
    const [bad, good] = body.data;
    assert.equal(body.dataSource, 'partial');
    assertMissingQuote(bad, reason);
    assert.equal(bad.industry, industry);
    assert.equal(good.latestQuote.closePrice, 1800);
    assert.equal(good.industry, '食品饮料');
  }
});

await test('同市场回显键内证券代码冲突时不能使用价格、名称或行业', async () => {
  const { body } = await stockQuoteBatch([quoteSZ, otherSH], () =>
    [batchQuoteTick('sz000001', { code:'000002', price:'9999' }), batchQuoteTick('sh600519')].join('\n'));
  assert.equal(body.dataSource, 'partial');
  assertMissingQuote(body.data[0], /证券代码/);
  assert.equal(body.data[0].name, null);
  assert.equal(body.data[0].industry, null);
  assert.equal(body.data[1].latestQuote.closePrice, 1800);
});

await test('重复报价两种顺序都拒用，不由最后一行覆盖', async () => {
  const rows = [batchQuoteTick('sz000001'), batchQuoteTick('sz000001', { price:'7100' })];
  for (const text of [rows.join('\n'), rows.toReversed().join('\n')]) {
    const { body } = await stockQuoteBatch([quoteSZ], () => text);
    assert.equal(body.dataSource, 'unavailable');
    assertMissingQuote(body.data[0], /重复/);
    assert.equal(body.data[0].industry, null);
  }
});

await test('正常股票回包含未请求的同号市场时只认精确请求行', async () => {
  const { body } = await stockQuoteBatch([quoteSZ], () =>
    [batchQuoteTick('sz000001'), batchQuoteTick('sh000001')].join('\n'));
  assert.equal(body.dataSource, 'real');
  assert.equal(body.data[0].symbol, quoteSZ);
  assert.equal(body.data[0].latestQuote.closePrice, 76);
});

await test('成交量、成交额、换手率和涨跌幅的真零与空值区分', async () => {
  for (const value of ['0','']) {
    const { body } = await stockQuoteBatch([quoteSZ], () =>
      batchQuoteTick('sz000001',{ change:value, volume:value, turnover:value, turnoverRate:value }));
    const actual = body.data[0].latestQuote;
    const expected = value === '0' ? 0 : null;
    assert.equal(actual.closePrice, 76);
    for (const field of ['changePercent','volume','turnover','turnoverRate']) assert.equal(actual[field], expected, field);
    assert.equal(actual.peRatio, null);
  }
});

await test('不接受零、空白、乱码或部分可解析的当前价格', async () => {
  for (const price of ['0', '', '-1', '76x', 'Infinity', '0x50']) {
    const { body } = await stockQuoteBatch([quoteSZ], () => batchQuoteTick('sz000001',{ price }));
    assert.equal(body.dataSource, 'unavailable');
    assertMissingQuote(body.data[0], /价格无效/);
  }
});

await test('报价上游失败时保留请求行，非 200 的正文不能冒充有效报价', async () => {
  for (const reply of [
    () => new Response(batchQuoteTick('sz000001'), { status:503 }),
    () => { throw new Error('offline fixture'); },
  ]) {
    const { body } = await stockQuoteBatch([quoteSZ], reply);
    assert.equal(body.dataSource, 'unavailable');
    assertMissingQuote(body.data[0], /报价来源不可用/);
    assert.equal(body.data[0].symbol, quoteSZ);
  }
});


console.log('\nPOST /api/ai/watchlist-summary（诚实缺值与区间口径）');

async function callWatchlistSummary(payload, env = { DEEPSEEK_API_KEY: 'test-key' }) {
  const captured = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = String(input?.url ?? input);
    if (url === 'https://api.deepseek.com/chat/completions') {
      captured.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({
        choices: [{ message: { content: '合成总结结果。' } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    throw new Error(`Unexpected fetch in watchlist-summary test: ${url}`);
  };
  const req = new Request('https://clair.local/api/ai/watchlist-summary', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const res = await worker.fetch(req, env);
  return { status: res.status, body: await res.json(), captured };
}

await test('watchlist-summary 缺失/非有限/异常值写「不可用」，绝不伪造成 0%、不可用% 或 NaN', async () => {
  const { status, body, captured } = await callWatchlistSummary({
    symbols: ['600519.SH', '000001.SZ', '300750.SZ'],
    quotes: [
      { price: null, changePercent: null, turnoverRate: null },
      { price: 0, changePercent: '76x', turnoverRate: -1 },
      { price: -5, changePercent: ' ', turnoverRate: false },
    ],
  });
  assert.equal(status, 200);
  assert.equal(body.success, true);
  assert.equal(body.dataSource, 'real');
  assert.equal(captured.length, 1);
  const sys = captured[0].messages[0].content;
  const usr = captured[0].messages[1].content;
  assert.match(sys, /不可用/);
  assert.match(sys, /严禁把区间涨跌幅当作当日涨跌幅/);
  assert.ok(usr.includes('- 600519.SH: 价格不可用, 当日涨跌幅不可用, 换手率不可用'), usr);
  assert.ok(usr.includes('- 000001.SZ: 价格不可用, 当日涨跌幅不可用, 换手率不可用'), usr);
  assert.ok(usr.includes('- 300750.SZ: 价格不可用, 当日涨跌幅不可用, 换手率不可用'), usr);
  assert.doesNotMatch(usr, /0%|0\.00%|不可用%|NaN|N\/A|Infinity|undefined|null/);
  assert.ok(!usr.includes('区间涨跌幅'), usr);
});

await test('watchlist-summary 保留合法 0 并兼容 WatchlistPage 旧载荷', async () => {
  const { status, body, captured } = await callWatchlistSummary({
    symbols: ['600519.SH', '000001.SZ'],
    quotes: [
      { price: 1500, changePercent: 0, turnoverRate: 0 },
      { price: '12.5', changePercent: '1.5', turnoverRate: '2.3' },
    ],
  });
  assert.equal(status, 200);
  assert.equal(body.dataSource, 'real');
  const usr = captured[0].messages[1].content;
  assert.ok(usr.includes('- 600519.SH: 价格1500.00, 当日涨跌幅0.00%, 换手率0.00%'), usr);
  assert.ok(usr.includes('- 000001.SZ: 价格12.50, 当日涨跌幅+1.50%, 换手率2.30%'), usr);
  assert.ok(!usr.includes('区间涨跌幅'), usr);
  assert.doesNotMatch(usr, /不可用%|NaN/);
});

await test('watchlist-summary 区分当日涨跌幅与区间涨跌幅，不混用口径', async () => {
  const { status, body, captured } = await callWatchlistSummary({
    symbols: ['600519.SH', '000001.SZ', '300750.SZ'],
    periodLabel: '近30天',
    rangeDays: 30,
    quotes: [
      { price: 1500, changePercent: null, rangeChangePct: -3.5, turnoverRate: null },
      { price: 10, changePercent: 2.5, rangeChangePct: 0, turnoverRate: null },
      { price: 20, rangeChangePct: null },
    ],
  });
  assert.equal(status, 200);
  assert.equal(body.dataSource, 'real');
  const usr = captured[0].messages[1].content;
  assert.ok(usr.includes('复盘周期：近30天'), usr);
  assert.ok(usr.includes('- 600519.SH: 价格1500.00, 当日涨跌幅不可用, 区间涨跌幅（近30天）-3.50%, 换手率不可用'), usr);
  assert.ok(usr.includes('- 000001.SZ: 价格10.00, 当日涨跌幅+2.50%, 区间涨跌幅（近30天）0.00%, 换手率不可用'), usr);
  assert.ok(usr.includes('- 300750.SZ: 价格20.00, 当日涨跌幅不可用, 区间涨跌幅（近30天）不可用, 换手率不可用'), usr);
  assert.ok(!usr.includes('涨跌幅-3.50%'), usr);
  assert.ok(!usr.includes('当日涨跌幅-3.50%'), usr);
  assert.doesNotMatch(usr, /不可用%|NaN/);
});

await test('watchlist-summary 缺 DEEPSEEK_API_KEY 或空 symbols 诚实降级且不外呼', async () => {
  const noKey = await callWatchlistSummary({ symbols: ['600519.SH'], quotes: [] }, {});
  assert.equal(noKey.status, 200);
  assert.equal(noKey.body.success, false);
  assert.equal(noKey.body.dataSource, 'unavailable');
  assert.equal(noKey.body.code, 'UPSTREAM_UNAVAILABLE');
  assert.equal(noKey.captured.length, 0);

  const empty = await callWatchlistSummary({ symbols: [], quotes: [] });
  assert.equal(empty.status, 200);
  assert.equal(empty.body.success, false);
  assert.equal(empty.body.dataSource, 'unavailable');
  assert.equal(empty.body.code, 'NO_SYMBOLS');
  assert.equal(empty.captured.length, 0);
});

await test('watchlist-summary 仅传 rangeDays 且缺 quotes 数组时安全标不可用', async () => {
  const { status, captured } = await callWatchlistSummary({ symbols: ['600519.SH'], rangeDays: 7 });
  assert.equal(status, 200);
  const usr = captured[0].messages[1].content;
  assert.ok(usr.includes('- 600519.SH: 价格不可用, 当日涨跌幅不可用, 区间涨跌幅（近7天）不可用, 换手率不可用'), usr);
  assert.doesNotMatch(usr, /0%|0\.00%|不可用%|NaN/);
});

console.log('\n部署入口一致性');

await test('deploy-worker.yml 必须从 worker.js 生成 _worker.js（唯一真源）', async () => {
  // 2026-12-08 改造：_worker.js 曾与 worker.js 双份提交并人工同步，
  // 2026-11-17 仍需人工核对 sha256。改为部署期生成，worker.js 成为唯一真源。
  // 本断言守住「生成步骤不被删掉」——删了线上会部署旧代码或直接失败。
  const repoRoot = path.join(__dirname, '..', '..');
  const wf = readFileSync(path.join(repoRoot, '.github', 'workflows', 'deploy-worker.yml'), 'utf-8');
  assert.ok(
    /cp\s+worker\.js\s+_worker\.js/.test(wf),
    'deploy-worker.yml 必须包含 `cp worker.js _worker.js` 生成步骤',
  );
  const gi = readFileSync(path.join(repoRoot, '.gitignore'), 'utf-8');
  assert.ok(
    /clair-worker\/_worker\.js/.test(gi),
    '.gitignore 必须忽略 clair-worker/_worker.js，防止双份提交回归',
  );
  const { createHash } = await import('node:crypto');
  const a = createHash('sha256').update(readFileSync(WORKER_PATH)).digest('hex');
  console.log(`      worker.js sha256 = ${a}`);
});

// ============================================================

console.log(`\n结果：${passed} 通过，${failed} 失败`);
if (failed > 0) {
  for (const f of failures) console.log(`\n失败：${f.name}\n${f.error.stack}`);
  process.exit(1);
}
