/**
 * 龙虎榜 API（诚实重写版）
 *
 * 背景：原实现位于 `backend/src/api/_archived/top-traders.ts`，为 100% Math.random 伪数据
 * （写死营业部名、写死股票、金额全随机），已归档废弃，**本文件不复用、不继承其任何逻辑**。
 * 现本文件挂载真实数据源，清偿前端「龙虎榜」入口（/top-traders）的 404 死链。
 *
 * 真实数据源：东方财富数据中心（https://datacenter-web.eastmoney.com/api/data/v1/get）
 *   - 个股龙虎榜明细：RPT_DAILYBILLBOARD_DETAILSNEW（按 TRADE_DATE 过滤）
 *   - 买入席位列：RPT_BILLBOARD_DAILYDETAILSBUY（按 TRADE_DATE / SECURITY_CODE 过滤）
 *   - 卖出席位列：RPT_BILLBOARD_DAILYDETAILSSELL（同上）
 *     席位排行要求买卖两份报表均完整。单侧不可得时不计算净额或名次，
 *     在 notes 标明缺失侧。报表成功返回的空列表仍然有效。
 *
 * 诚实契约（红线）：
 *   - 东方财富请求用 AbortController 限时，读取响应体也受超时约束，
 *     任何失败一律返回 null，**绝不抛错、绝不编造数值**。
 *   - 完整数据标 eastmoney，部分可用标 partial，无法使用标 unavailable，并在 notes 标明缺口。
 *   - 本文件内 **严禁出现 Math.random**（backend/src/api/ 属诚实门禁 RED 域）。
 *
 * 【根因修复 P0-5B·交易日解析】原实现从今天起逐日回溯**最多 6 天**找龙虎榜。
 * A股长假可连休 7~9 天（国庆 10/01~10/06、春节等），实测 2026-10-06 为休市日、
 * 东财对明细返回 `code:9201 返回数据为空`，6 天窗口内**一天都没有龙虎榜**，
 * 于是端点恒 unavailable，而 2026-09-30 明明有 84 页真实数据。
 * 现改为：一次轻量探测（只取 TRADE_DATE 一列、pageSize=1、按 TRADE_DATE 倒序）
 * 直接问东财「全表最新交易日是哪天」，再拉该日明细；探测失败才退回逐日回溯（上限 10 天）。
 * 由此 `tradeDate` 恒为**真实数据日期**（实测取到 2026-09-30），
 * 休市日不再出现「今天 + 空数组」冒充零成交。
 *
 * 行业字段诚实声明：东财龙虎榜真实源**不提供行业字段**，且无可靠的 symbol→行业 真实映射，
 *   故 `industryDistribution` 恒返回空对象 `{}`（shared/types.ts:644 声明为必填
 *   `Record<string, number>`，不改类型定义），前端 TopTradersPage 对空对象走
 *   `industryData.length === 0` 分支自动隐藏该卡片，行为正确，绝不随机编造行业。
 */

import { Request, Response, Router } from 'express';
import { validateParams, schemas } from '../middleware/validation';
import { asyncHandler, sendSuccess } from '../utils/apiResponse';
import type {
  TopTraderOverview,
  TopTraderRecord,
  TopTraderEntry,
  SeatRankEntry,
} from '@shared/types';

const router = Router();

const EM_DATA = 'https://datacenter-web.eastmoney.com/api/data/v1/get';

const DETAIL_REPORT = 'RPT_DAILYBILLBOARD_DETAILSNEW';
const BUY_REPORT = 'RPT_BILLBOARD_DAILYDETAILSBUY';
const SELL_REPORT = 'RPT_BILLBOARD_DAILYDETAILSSELL';
const MARKET_PAGE_SIZE = 500;

const UNAVAILABLE_NOTE =
  '龙虎榜：东方财富数据中心不可达，或最近 10 个自然日内无龙虎榜数据（休市/当日未出榜）；tradeDate 为空表示未取到任何真实数据日期，后端未接入任何兜底/编造数据';

interface ReportPage {
  data?: any[] | null;
  pages?: number | string | null;
  count?: number | string | null;
}

/** 带超时与异常兜底的东方财富数据中心请求；任何失败返回 null（诚实降级，禁止抛错/编造） */
async function emGetPage(
  reportName: string,
  params: Record<string, string>,
  timeoutMs = 8000,
): Promise<ReportPage | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const qs = new URLSearchParams({ reportName, columns: 'ALL', ...params }).toString();
    const resp = await fetch(`${EM_DATA}?${qs}`, {
      signal: ctrl.signal,
      headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://data.eastmoney.com/lhb/' },
    });
    if (!resp.ok) return null;
    const json = await resp.json();
    if (json?.success !== true || !json.result) return null;
    return json.result;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function emGet(reportName: string, params: Record<string, string>): Promise<any[] | null> {
  return (await emGetPage(reportName, params))?.data ?? null;
}

/** 旧接口的数值转换可能把缺项变成 0，席位排行须在聚合前检查原始金额。 */
function num(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

/** 本地日期格式化为 YYYY-MM-DD（避免 toISOString 的时区偏移） */
function toYmd(d: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 相对今天回溯 n 个自然日 */
function minusDays(n: number): string {
  const d = new Date();
  d.setDate(d.getDate() - n);
  return toYmd(d);
}

/** 归一化代码：去掉 .SZ/.SH/.BJ 等后缀，仅保留 6 位数字（东财 SECURITY_CODE 口径） */
function normCode(symbol: string): string {
  return String(symbol).trim().replace(/\.(SZ|SH|BJ)$/i, '');
}

/** 是否为机构席位：东财机构专用席位 OPERATEDEPT_CODE 为 "0"，名称含「机构专用」 */
function isOrgSeat(row: any): boolean {
  const code = String(row?.OPERATEDEPT_CODE ?? '');
  const name = String(row?.OPERATEDEPT_NAME ?? '');
  return code === '0' || name.includes('机构专用');
}

/** 拉取某交易日的龙虎榜明细（RPT_DAILYBILLBOARD_DETAILSNEW） */
async function fetchDailyDetail(date: string) {
  return emGetPage(DETAIL_REPORT, {
    sortColumns: 'SECURITY_CODE',
    sortTypes: '1',
    pageSize: String(MARKET_PAGE_SIZE),
    pageNumber: '1',
    filter: `(TRADE_DATE='${date}')`,
  });
}

function tradeDay(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const date = value.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}(?:$|[ T])/.test(value)) return null;
  const time = Date.parse(date);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === date ? date : null;
}

function detailCode(row: any): string | null {
  const raw = row?.SECURITY_CODE;
  if (typeof raw !== 'string' && typeof raw !== 'number') return null;
  const code = normCode(String(raw));
  return /^\d{6}$/.test(code) ? code : null;
}

const MAX_LOOKBACK_DAYS = 10;

/** 轻量探测：取回东财全表最新的一个 TRADE_DATE（休市日不会误判） */
async function probeLatestTradeDate(): Promise<string | null> {
  const rows = await emGet(DETAIL_REPORT, {
    columns: 'TRADE_DATE',
    filter: '',
    sortColumns: 'TRADE_DATE',
    sortTypes: '-1',
    pageSize: '1',
    pageNumber: '1',
  });
  return Array.isArray(rows) ? tradeDay(rows[0]?.TRADE_DATE) : null;
}

/** 排行仅依赖交易日。探测失败才逐日回溯，此时也须有明细行证明日期。 */
async function resolveRecentTrade() {
  const latest = await probeLatestTradeDate();
  if (latest) return { date: latest };

  for (let i = 0; i < MAX_LOOKBACK_DAYS; i++) {
    const date = minusDays(i);
    const page = await fetchDailyDetail(date);
    if (Array.isArray(page?.data) && page.data.some(row => tradeDay(row?.TRADE_DATE) === date)) {
      return { date, page };
    }
  }
  return null;
}

/** 个股查询限定股票和交易日。全市场排行保留报表分页信息。 */
function seatQuery(date: string, code?: string) {
  const filter = code
    ? `(SECURITY_CODE="${code}")(TRADE_DATE='${date}')`
    : `(TRADE_DATE='${date}')`;
  return {
    pageSize: code ? '200' : String(MARKET_PAGE_SIZE),
    pageNumber: '1',
    filter,
  };
}

function fetchSeatRows(reportName: string, date: string, code: string) {
  return emGet(reportName, seatQuery(date, code));
}

function isReportedNumber(value: unknown): boolean {
  if (typeof value === 'number') return Number.isFinite(value);
  return typeof value === 'string' && /^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())
    && Number.isFinite(Number(value));
}

/** 只请求第一页。空列表允许 0 页或 1 页，满页需要页数或总行数佐证。 */
function pageIssue({ pages, count }: ReportPage, size: number, limit: number): string | null {
  for (const value of [pages, count]) {
    if (value == null) continue;
    if (!isReportedNumber(value) || !Number.isSafeInteger(Number(value)) || Number(value) < 0) {
      return '分页信息无效';
    }
  }
  if (pages == null && count == null && size >= limit) return '已满一页，无法确认数据完整性';
  if ((pages != null && Number(pages) > 1) || (count != null && Number(count) > size)) return '未取全';
  if ((pages != null && Number(pages) === 0 && size > 0) || (count != null && Number(count) !== size)) {
    return '分页信息与实际行数不符';
  }
  return null;
}

/** 排名按全市场聚合。任一侧未取全，前 N 名也无法确定。 */
async function fetchRankSide(report: typeof BUY_REPORT | typeof SELL_REPORT, date: string) {
  const page = await emGetPage(report, seatQuery(date));
  const label = report === BUY_REPORT ? '买入席位报表' : '卖出席位报表';
  if (!Array.isArray(page?.data)) return { rows: null, issue: label + '不可得' };

  const data = page.data;
  const issue = pageIssue(page, data.length, MARKET_PAGE_SIZE);
  if (issue) return { rows: null, issue: label + issue };

  const field = report === BUY_REPORT ? 'BUY' : 'SELL';
  for (const row of data) {
    if (row?.TRADE_DATE != null && String(row.TRADE_DATE).slice(0, 10) !== date) {
      return { rows: null, issue: label + '交易日不符' };
    }
    if (typeof row?.OPERATEDEPT_NAME !== 'string' || !row.OPERATEDEPT_NAME.trim() || !isReportedNumber(row[field])) {
      return { rows: null, issue: label + '数据不完整' };
    }
  }
  return { rows: data };
}

interface SeatAgg {
  seatName: string;
  buyAmount: number;
  sellAmount: number;
  netAmount: number;
  appearCount: number;
  isOrganizational: boolean;
}

/**
 * 席位聚合（确定性，无随机）。
 * 买入额取 RPT_BILLBOARD_DAILYDETAILSBUY 各行的 BUY；卖出额取
 * RPT_BILLBOARD_DAILYDETAILSSELL 各行的 SELL —— 两侧集合互斥，故不构成重复计数。
 * appearCount = 该席位在两侧报表中出现过的「股票_交易ID」去重数（上榜次数）。
 */
function aggregateSeats(buyRows: any[], sellRows: any[]): SeatAgg[] {
  const map = new Map<
    string,
    { name: string; buy: number; sell: number; appearances: Set<string>; org: boolean }
  >();
  const add = (rows: any[], side: 'buy' | 'sell') => {
    for (const r of rows) {
      const name = String(r?.OPERATEDEPT_NAME ?? '').trim();
      if (!name) continue;
      const cur =
        map.get(name) ??
        { name, buy: 0, sell: 0, appearances: new Set<string>(), org: isOrgSeat(r) };
      if (side === 'buy') cur.buy += num(r?.BUY);
      else cur.sell += num(r?.SELL);
      cur.appearances.add(`${String(r?.SECURITY_CODE ?? '')}_${String(r?.TRADE_ID ?? '')}`);
      map.set(name, cur);
    }
  };
  add(buyRows, 'buy');
  add(sellRows, 'sell');

  return [...map.values()].map((v) => ({
    seatName: v.name,
    buyAmount: v.buy,
    sellAmount: v.sell,
    netAmount: v.buy - v.sell,
    appearCount: v.appearances.size,
    isOrganizational: v.org,
  }));
}

/**
 * 不可用的概览诚实空（字段齐全，绝不编造数值）。
 *
 * 诚实红线：拿不到数据时 tradeDate 必须给**空串**，
 * 绝不回填「请求当天」——否则休市日会让用户以为「今天零成交」，
 * 而真实情况是「今天没有龙虎榜数据」。真实数据日期只在拿到数据时才回填。
 */
function emptyOverview(tradeDate: string, notes: string): TopTraderOverview & { dataSource: string; notes: string } {
  return {
    tradeDate,
    totalStocks: 0,
    buyDominantCount: 0,
    sellDominantCount: 0,
    totalBuyAmount: 0,
    totalSellAmount: 0,
    totalNetAmount: 0,
    topBuyStocks: [],
    topSellStocks: [],
    industryDistribution: {},
    dataSource: 'unavailable',
    notes,
  };
}

function unavailableOverview(notes: string) {
  return {
    ...emptyOverview('', notes),
    totalStocks: null, buyDominantCount: null, sellDominantCount: null,
    totalBuyAmount: null, totalSellAmount: null, totalNetAmount: null,
  };
}

function amount(value: unknown, signed = false): number | null {
  return isReportedNumber(value) && (signed || Number(value) >= 0) ? Number(value) : null;
}

function sum(values: (number | null)[]): number | null {
  let total = 0;
  for (const value of values) {
    if (value === null) return null;
    total += value;
  }
  return Number.isFinite(total) ? total : null;
}

/** 同股同日按原契约累加不同原因。重复原因或金额相同时，无法证明两笔独立。 */
function detailTotals(rows: any[]) {
  const reasons = new Set<string>();
  const amounts = new Set<string>();
  const invalid = (issue: string) => ({ buyTotal: null, sellTotal: null, netTotal: null, issue });
  const buys = [], sells = [], nets = [];
  for (const row of rows) {
    const buy = amount(row.BILLBOARD_BUY_AMT);
    const sell = amount(row.BILLBOARD_SELL_AMT);
    const net = amount(row.BILLBOARD_NET_AMT, true);
    const reason = String(row.EXPLANATION ?? '').trim();
    const key = JSON.stringify([buy, sell, net]);
    if (reasons.has(reason) || amounts.has(key) || (rows.length > 1 && !reason)) {
      return invalid('同股同日上榜原因或金额可能重复，无法确认合计');
    }
    // 原始金额单位为元。按分核对，容忍十进制小数的浮点误差，不据差额补缺。
    if (buy !== null && sell !== null && net !== null && Math.abs(buy - sell - net) >= 0.005) {
      return invalid('明细买卖额与披露净额不符');
    }
    reasons.add(reason);
    amounts.add(key);
    buys.push(buy);
    sells.push(sell);
    nets.push(net);
  }
  const buyTotal = sum(buys), sellTotal = sum(sells), netTotal = sum(nets);
  const missing = [buyTotal === null && '买入额', sellTotal === null && '卖出额', netTotal === null && '净额']
    .filter(Boolean).join('、');
  return { buyTotal, sellTotal, netTotal, issue: missing ? '明细' + missing + '缺失或无效' : null };
}

function buildOverview(date: string, page: ReportPage | null) {
  if (!page) return emptyOverview('', UNAVAILABLE_NOTE);
  if (!Array.isArray(page.data)) return unavailableOverview('龙虎榜明细不可得');
  const issue = pageIssue(page, page.data.length, MARKET_PAGE_SIZE);
  if (issue) return unavailableOverview('龙虎榜明细' + issue);
  if (!page.data.length) return emptyOverview('', '该日无龙虎榜明细，无法确认交易日');

  const byCode = new Map<string, any[]>();
  for (const row of page.data) {
    if (tradeDay(row?.TRADE_DATE) !== date) return unavailableOverview('龙虎榜明细交易日缺失或不符');
    const code = detailCode(row);
    if (!code) return unavailableOverview('龙虎榜明细证券代码缺失或无效');
    const group = byCode.get(code) ?? [];
    group.push(row);
    byCode.set(code, group);
  }

  const stocks = [...byCode].map(([symbol, rows]) => ({
    symbol, name: String(rows[0].SECURITY_NAME_ABBR ?? ''), reason: String(rows[0].EXPLANATION ?? ''),
    ...detailTotals(rows),
  }));
  const totalBuyAmount = sum(stocks.map(s => s.buyTotal));
  const totalSellAmount = sum(stocks.map(s => s.sellTotal));
  const totalNetAmount = sum(stocks.map(s => s.netTotal));
  const issues = new Set(stocks.map(s => s.issue).filter(Boolean));
  if (!issues.size && [totalBuyAmount, totalSellAmount, totalNetAmount].includes(null)) issues.add('金额合计超出范围');

  // 任何一只的净额缺失，整张净额榜和方向统计都不可信。
  const ranked = totalNetAmount === null ? [] : stocks.flatMap(({ symbol, name, reason, netTotal }) =>
    netTotal === null ? [] : [{ symbol, name, reason, netAmount: netTotal }]);
  return {
    tradeDate: date, totalStocks: stocks.length, totalBuyAmount, totalSellAmount, totalNetAmount,
    buyDominantCount: totalNetAmount === null ? null : ranked.filter(s => s.netAmount > 0).length,
    sellDominantCount: totalNetAmount === null ? null : ranked.filter(s => s.netAmount < 0).length,
    topBuyStocks: [...ranked].sort((a, b) => b.netAmount - a.netAmount).slice(0, 5),
    topSellStocks: [...ranked].sort((a, b) => a.netAmount - b.netAmount).slice(0, 5),
    industryDistribution: {},
    ...(issues.size ? { dataSource: 'partial', notes: [...issues].join('；') } : { dataSource: 'eastmoney' }),
  };
}

// /overview 和 /seat/rank 必须先于 /:symbol 注册。
router.get(
  '/top-traders/overview',
  asyncHandler(async (req: Request, res: Response) => {
    const date = req.query.date;
    if (date !== undefined && (typeof date !== 'string' || tradeDay(date) !== date)) {
      sendSuccess(res, unavailableOverview('查询交易日无效'));
      return;
    }
    const resolved = date ? { date } : await resolveRecentTrade();
    if (!resolved) {
      sendSuccess(res, emptyOverview('', UNAVAILABLE_NOTE));
      return;
    }
    const page = resolved.page ?? await fetchDailyDetail(resolved.date);
    sendSuccess(res, buildOverview(resolved.date, page));
  }),
);

// 营业部/机构席位排行（默认最近交易日）
router.get(
  '/top-traders/seat/rank',
  asyncHandler(async (req: Request, res: Response) => {
    const parsed = parseInt(req.query.count as string, 10);
    const count = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), 100) : 20;

    const resolved = await resolveRecentTrade();
    if (!resolved) {
      sendSuccess(res, { rank: [], dataSource: 'unavailable', notes: UNAVAILABLE_NOTE });
      return;
    }

    const [buy, sell] = await Promise.all([
      fetchRankSide(BUY_REPORT, resolved.date),
      fetchRankSide(SELL_REPORT, resolved.date),
    ]);

    if (buy.rows === null || sell.rows === null) {
      const issues = [buy.issue, sell.issue].filter(Boolean).join('、');
      sendSuccess(res, { rank: [], dataSource: 'unavailable', notes: `${issues}，无法计算席位排名` });
      return;
    }

    const seats = aggregateSeats(buy.rows, sell.rows)
      .sort((a, b) => b.netAmount - a.netAmount)
      .slice(0, count)
      .map((s, i): SeatRankEntry => ({
        rank: i + 1,
        seatName: s.seatName,
        totalBuyAmount: s.buyAmount,
        totalSellAmount: s.sellAmount,
        netAmount: s.netAmount,
        appearCount: s.appearCount,
        isOrganizational: s.isOrganizational,
      }));

    sendSuccess(res, {
      tradeDate: resolved.date,
      rank: seats,
      dataSource: 'eastmoney',
    });
  }),
);

// 龙虎榜历史（近 N 个交易日，按日聚合）
router.get(
  '/top-traders/history/:symbol',
  validateParams(schemas.stockSymbol),
  asyncHandler(async (req: Request, res: Response) => {
    const code = normCode(req.params.symbol);
    const parsed = parseInt(req.query.days as string, 10);
    const days = Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), 30) : 10;

    const rows = await emGet(DETAIL_REPORT, {
      pageSize: String(days * 4),
      pageNumber: '1',
      sortColumns: 'TRADE_DATE',
      sortTypes: '-1',
      filter: `(SECURITY_CODE="${code}")`,
    });

    if (!rows || !rows.length) {
      sendSuccess(res, {
        symbol: code,
        records: [],
        dataSource: 'unavailable',
        notes: UNAVAILABLE_NOTE,
      });
      return;
    }

    // 按交易日分组（同一日可能有多条上榜原因），取最近 days 个交易日
    const byDate = new Map<string, any[]>();
    for (const r of rows) {
      const d = String(r?.TRADE_DATE ?? '').slice(0, 10);
      if (!d) continue;
      const list = byDate.get(d) ?? [];
      list.push(r);
      byDate.set(d, list);
    }
    const dates = [...byDate.keys()].sort((a, b) => b.localeCompare(a)).slice(0, days);

    const records = await Promise.all(
      dates.map(async (d): Promise<TopTraderRecord> => {
        const dateRows = byDate.get(d) ?? [];
        const buyTotal = dateRows.reduce((s, r) => s + num(r?.BILLBOARD_BUY_AMT), 0);
        const sellTotal = dateRows.reduce((s, r) => s + num(r?.BILLBOARD_SELL_AMT), 0);
        const [buyRows, sellRows] = await Promise.all([
          fetchSeatRows(BUY_REPORT, d, code),
          fetchSeatRows(SELL_REPORT, d, code),
        ]);
        const entries = aggregateSeats(buyRows ?? [], sellRows ?? [])
          .sort((a, b) => b.netAmount - a.netAmount)
          .map((s, i): TopTraderEntry => ({
            rank: i + 1,
            seatName: s.seatName,
            buyAmount: s.buyAmount,
            sellAmount: s.sellAmount,
            netAmount: s.netAmount,
            symbol: code,
            name: String(dateRows[0]?.SECURITY_NAME_ABBR ?? ''),
            reason: String(dateRows[0]?.EXPLANATION ?? ''),
            isOrganizational: s.isOrganizational,
          }));
        const head = dateRows[0] ?? {};
        return {
          symbol: code,
          name: String(head?.SECURITY_NAME_ABBR ?? ''),
          tradeDate: d,
          closePrice: num(head?.CLOSE_PRICE),
          changePercent: num(head?.CHANGE_RATE),
          turnover: num(head?.TURNOVERRATE),
          reason: String(head?.EXPLANATION ?? ''),
          buyTotal,
          sellTotal,
          netTotal: buyTotal - sellTotal,
          entries,
        };
      }),
    );

    sendSuccess(res, { symbol: code, records, dataSource: 'eastmoney' });
  }),
);

// 个股龙虎榜明细（最近一次上榜）
router.get(
  '/top-traders/:symbol',
  validateParams(schemas.stockSymbol),
  asyncHandler(async (req: Request, res: Response) => {
    const code = normCode(req.params.symbol);

    const rows = await emGet(DETAIL_REPORT, {
      pageSize: '20',
      pageNumber: '1',
      sortColumns: 'TRADE_DATE',
      sortTypes: '-1',
      filter: `(SECURITY_CODE="${code}")`,
    });

    if (!rows || !rows.length) {
      sendSuccess(res, {
        symbol: code,
        record: null,
        dataSource: 'unavailable',
        notes: UNAVAILABLE_NOTE,
      });
      return;
    }

    const latestDate = String(rows[0]?.TRADE_DATE ?? '').slice(0, 10);
    const dateRows = rows.filter((r) => String(r?.TRADE_DATE ?? '').slice(0, 10) === latestDate);

    const [buyRows, sellRows] = await Promise.all([
      fetchSeatRows(BUY_REPORT, latestDate, code),
      fetchSeatRows(SELL_REPORT, latestDate, code),
    ]);

    const entries = aggregateSeats(buyRows ?? [], sellRows ?? [])
      .sort((a, b) => b.netAmount - a.netAmount)
      .map((s, i): TopTraderEntry => ({
        rank: i + 1,
        seatName: s.seatName,
        buyAmount: s.buyAmount,
        sellAmount: s.sellAmount,
        netAmount: s.netAmount,
        symbol: code,
        name: String(dateRows[0]?.SECURITY_NAME_ABBR ?? ''),
        reason: String(dateRows[0]?.EXPLANATION ?? ''),
        isOrganizational: s.isOrganizational,
      }));

    const head = dateRows[0] ?? {};
    const buyTotal = dateRows.reduce((s, r) => s + num(r?.BILLBOARD_BUY_AMT), 0);
    const sellTotal = dateRows.reduce((s, r) => s + num(r?.BILLBOARD_SELL_AMT), 0);

    const record: TopTraderRecord = {
      symbol: code,
      name: String(head?.SECURITY_NAME_ABBR ?? ''),
      tradeDate: latestDate,
      closePrice: num(head?.CLOSE_PRICE),
      changePercent: num(head?.CHANGE_RATE),
      turnover: num(head?.TURNOVERRATE),
      reason: String(head?.EXPLANATION ?? ''),
      buyTotal,
      sellTotal,
      netTotal: buyTotal - sellTotal,
      entries,
    };

    sendSuccess(res, {
      symbol: code,
      name: String(req.query.name ?? head?.SECURITY_NAME_ABBR ?? ''),
      record,
      dataSource: 'eastmoney',
    });
  }),
);

export default router;
