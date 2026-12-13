/**
 * 个股估值 API（GET /api/valuation/:symbol）
 *
 * ## 为什么新建这个文件
 * 前端 `frontend/src/components/valuation/ValuationPanel.tsx:124` 恒请求
 * `/api/valuation/:symbol`，被 `StockDetailPage.tsx` 渲染进「估值」tab，
 * 而后端从未注册该路由 → 该 tab 恒 404（`估值接口未部署（HTTP 404）`）。
 *
 * ## 数据来源（诚实红线）
 * 只用 `daily_quotes` 的真实列（最新交易日那一行）：
 *   close_price / pe_ratio / pb_ratio / market_cap / trade_date。
 * **不使用 `stocks.pe_ratio` / `stocks.pb_ratio`**——实测该两列全库为 NULL（0/5546），
 * 用它们会让 PE/PB 恒为空。
 *
 * ## 单位口径
 * `daily_quotes.market_cap` 落库单位是**万元**；前端 `formatValuationMarketCap`
 * 按**元**格式化（1.81e12 → 「1.81万亿」），故此处 ×WAN_TO_YUAN 并显式声明
 * `marketCapUnit: 'yuan'`。
 *
 * ## 不可得的字段一律 null，绝不填 0
 * 本地库没有年报 EPS/BPS/ROE/增速、没有自由现金流与有息负债，因此
 * peg / 分位 / eps / bps / roe / 增速 / reportDate / dcfInput 全部为 null，
 * 并在 `notes` 里说明原因；`dcfNote` 说明为什么不给目标价。
 * 整只标的查不到或无任何估值列 → 顶层与 data 内同置 `unavailable`（HTTP 200）。
 */

import { Router, Response } from 'express';
import { db } from '../db/dbFactory';
import { asyncHandler, sendHonest } from '../utils/apiResponse';
import { normalizeSymbol, findStock } from '../utils/symbolUtils';
import { WAN_TO_YUAN } from '../utils/turnoverUnit';
import type { Stock } from '../models/Stock';

const router = Router();

/** 数值归一：缺失/非法 → null（绝不用 0 顶替） */
function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** trade_date → 本地 YYYY-MM-DD（pg 把 date 列解析为本地午夜，toISOString 会回退一天） */
function toLocalDateStr(v: unknown): string | null {
  if (v === null || v === undefined || v === '') return null;
  const d = v instanceof Date ? v : new Date(v as string | number);
  if (Number.isNaN(d.getTime())) return null;
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** ValuationPanel 期望的完整 data 形状（不可得字段恒 null） */
function emptyValuation(symbol: string) {
  return {
    symbol,
    name: null as string | null,
    industry: null as string | null,
    asOf: null as string | null,
    price: null as number | null,
    marketCap: null as number | null,
    marketCapUnit: 'yuan' as const,
    pe: null as number | null,
    pb: null as number | null,
    peg: null as number | null,
    pePercentile3y: null as number | null,
    pbPercentile3y: null as number | null,
    pePercentileSampleCount: null as number | null,
    pbPercentileSampleCount: null as number | null,
    eps: null as number | null,
    bps: null as number | null,
    roe: null as number | null,
    profitGrowth: null as number | null,
    revenueGrowth: null as number | null,
    reportDate: null as string | null,
    dcfInput: null,
    dcfNote: '本地行情库不含自由现金流/股本/有息负债，DCF 不计算（不用假设值顶替）。',
    notes: [] as string[],
  };
}

router.get('/valuation/:symbol', asyncHandler(async (req, res: Response) => {
  const rawSymbol = String(req.params.symbol || '');
  const symbol = normalizeSymbol(rawSymbol);
  const base = emptyValuation(symbol);

  // 股票档案：查不到即如实 unavailable（不 404 冒充「接口未部署」，前端会误报）
  // 查找必须走 findStock：PG 的 stocks.symbol 全量带后缀（600519.SH），
  // 而内存库清单全量裸码（600519）——只按 normalizeSymbol 查会漏掉降级态。
  // 类型直接用 db 契约的 Stock——不用 `typeof stock` 自引用（TS 会在 `= null` 后把
  // `typeof stock` 窄化成 null，赋值后整条链被推成 never，曾致 9 处 TS2339）
  let stock: Stock | null = null;
  try {
    stock = await findStock(db, rawSymbol);
  } catch (e) {
    sendHonest(res, 'unavailable', {
      ...base,
      notes: [`股票档案查询失败：${(e as Error).message}；未返回任何估值数值`],
    });
    return;
  }
  if (!stock) {
    sendHonest(res, 'unavailable', {
      ...base,
      notes: [`本地股票库无 ${symbol} 的档案记录，未返回任何估值数值（未用 0 顶替）`],
    });
    return;
  }

  // 最新交易日行情：内存库降级态可能显式抛 FabricatedDataRefusedError，必须接住
  let quote: Record<string, unknown> | null = null;
  try {
    quote = (await db.getLatestDailyQuote(stock.id)) as unknown as Record<string, unknown> | null;
  } catch (e) {
    sendHonest(res, 'unavailable', {
      ...base,
      name: stock.name ?? null,
      industry: stock.industry ?? null,
      notes: [`行情库不可用：${(e as Error).message}；未返回任何估值数值`],
    });
    return;
  }
  if (!quote) {
    sendHonest(res, 'unavailable', {
      ...base,
      name: stock.name ?? null,
      industry: stock.industry ?? null,
      notes: [`本地真实行情库无 ${symbol} 的最新行情记录，PE/PB/市值均不可得（未用 0 顶替）`],
    });
    return;
  }

  const pe = numOrNull(quote.peRatio ?? quote.pe_ratio);
  const pb = numOrNull(quote.pbRatio ?? quote.pb_ratio);
  const price = numOrNull(quote.closePrice ?? quote.close_price);
  const marketCapWan = numOrNull(quote.marketCap ?? quote.market_cap);
  const asOf = toLocalDateStr(quote.tradeDate ?? quote.trade_date);

  // 三个估值列全空 → 与「无估值数据」同义，如实 unavailable（不返回一排 null 让用户以为算过）
  if (pe === null && pb === null && marketCapWan === null) {
    sendHonest(res, 'unavailable', {
      ...base,
      name: stock.name ?? null,
      industry: stock.industry ?? null,
      asOf,
      price,
      notes: [`本地行情库 ${asOf ?? '最新交易日'} 无 ${symbol} 的 PE/PB/总市值，未返回任何估值数值（未用 0 顶替）`],
    });
    return;
  }

  const notes: string[] = [
    `PE/PB/总市值取自本地行情库最新交易日${asOf ? `（${asOf}）` : ''}的 daily_quotes 真实列`,
    '总市值已由库内「万元」换算为「元」（marketCapUnit=yuan）',
    'PEG、PE/PB 历史分位、EPS/BPS/ROE、营收与净利增速：本地库无对应真实来源，一律为 null（未用 0 或估算值顶替）',
  ];
  if (pe !== null && pe <= 0) {
    notes.push('PE ≤ 0 表示该口径下为亏损或不可比，不做「低 PE 更优」解读');
  }

  sendHonest(res, 'partial', {
    ...base,
    name: stock.name ?? null,
    industry: stock.industry ?? null,
    asOf,
    price,
    marketCap: marketCapWan === null ? null : marketCapWan * WAN_TO_YUAN,
    pe,
    pb,
    notes,
  });
}));

export default router;
