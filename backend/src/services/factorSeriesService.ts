/**
 * 财务因子序列服务（真实源版）
 *
 * 时序化四因子（每期年报）：
 *   - EP     = 每股收益(EPS) / 披露及修订后首个收盘价
 *   - BP     = 每股净资产(BPS) / 披露及修订后首个收盘价
 *   - ROE    = 加权净资产收益率（东财主要指标 WEIGHTAVG_ROE，%口径）
 *   - growth = 营收同比 / 归母净利同比（东财主要指标 YSTZ / SJLTZ，%口径）
 *
 * 数据来源（东方财富，免 key）：
 *   - 财务侧：financialsDataService.getFinancialIndicators（RPT_LICO_FN_CPD，年报口径）
 *     直接披露 EPS / BPS / ROE / 营收 / 归母净利 / 营收同比 / 净利同比，均为三大报表汇总后的真实披露值。
 *   - 行情侧：klineDataService.getKline（push2his 日线收盘价，不复权）。只作当前快照的描述性复算，不能作历史真值。
 *
 * 诚实红线：任一源不可达 / 无年报期 / 报告期无对应收盘价 → 抛 FactorSeriesUnavailableError，
 * 由路由层降级为 dataSource:'unavailable'，绝不回填随机 / 伪造因子值。
 */

import { getFinancialIndicators, FinancialsUnavailableError } from './financialsDataService';
import { getKline, KlineUnavailableError } from './klineDataService';

/** 真实财务因子序列源不可用时抛出，供路由层降级为「诚实空」。 */
export class FactorSeriesUnavailableError extends Error {
  constructor(msg = '财务因子序列真实源暂不可用（后端未接入或网络受限）') {
    super(msg);
    this.name = 'FactorSeriesUnavailableError';
  }
}

export interface FactorSeriesPeriod {
  reportDate: string;
  availableAfter: string;
  /** 报价日（YYYY-MM-DD，升序） */
  date: string;
  /** EP = EPS / 披露及修订后首个收盘价 */
  ep: number;
  /** BP = BPS / 披露及修订后首个收盘价 */
  bp: number;
  /** ROE = 加权净资产收益率（%） */
  roe: number;
  /** 营收同比（%） */
  revenueGrowth: number;
  /** 归母净利同比（%） */
  profitGrowth: number;
}

export interface FactorSeriesResult {
  symbol: string;
  /** 因子时序（升序） */
  periods: FactorSeriesPeriod[];
}

function fmt(v: number, digits: number): number {
  if (!Number.isFinite(v)) throw new FactorSeriesUnavailableError('因子值无效');
  return +v.toFixed(digits);
}

/**
 * 获取个股财务因子序列（EP/BP/ROE/成长率）。
 * @param symbol 个股代码（600519 / 600519.SH / SH600519 等）
 * @param periods 年报期数（默认 8）
 * 任一真实源失败 / 无数据 → 抛 FactorSeriesUnavailableError（不伪造）。
 */
export async function getFactorSeries(symbol: string, periods: number = 8, asOf?: string): Promise<FactorSeriesResult> {
  // 1. 财务指标（年报口径，报告期倒序）
  let indicators;
  try {
    indicators = await getFinancialIndicators(symbol, periods, 'annual', asOf);
  } catch (e) {
    if (e instanceof FinancialsUnavailableError) {
      throw new FactorSeriesUnavailableError(e.message);
    }
    throw new FactorSeriesUnavailableError(e instanceof Error ? e.message : '财务指标源不可用');
  }
  if (!Array.isArray(indicators) || indicators.length === 0) {
    throw new FactorSeriesUnavailableError(`未获取到 ${symbol} 的年报财务指标`);
  }

  // 2. 历史收盘价（尽量取最大窗口以覆盖更多年报期）
  let kline;
  try {
    kline = await getKline(symbol, 800);
  } catch (e) {
    if (e instanceof KlineUnavailableError) {
      throw new FactorSeriesUnavailableError(e.message);
    }
    throw new FactorSeriesUnavailableError(e instanceof Error ? e.message : 'K线源不可用');
  }

  const { dates, prices } = kline;
  const cutoff = asOf ?? new Date(Date.now() + 28800000).toISOString().slice(0, 10);
  const visibleDates = dates.filter((date) => date <= cutoff);
  const visiblePrices = prices.slice(dates.length - visibleDates.length);

  // 3. 逐期推导（indicators 为倒序，先按倒序产出再翻转为升序）
  const out: FactorSeriesPeriod[] = [];
  for (const ind of indicators) {
    if (!ind.disclosedOn || ind.eps==null || ind.bps==null || ind.roe==null ||
        ind.revenueGrowth==null || ind.profitGrowth==null) continue;
    const availableAfter=[ind.disclosedOn,ind.revisedOn || ind.disclosedOn].sort()[1];
    const index=visibleDates.findIndex(d=>d>availableAfter);
    // 日级披露无盘中时间。首根即在披露后时无法证明中间没有截去的行情。
    if (index<=0 || visibleDates[index]>cutoff) continue;
    const close=visiblePrices[index];
    if (!(close>0)) continue;
    out.push({
      date:visibleDates[index],reportDate:ind.reportDate,availableAfter,
      ep: fmt(ind.eps / close, 6),
      bp: fmt(ind.bps / close, 6),
      roe: fmt(ind.roe, 2),
      revenueGrowth: fmt(ind.revenueGrowth, 2),
      profitGrowth: fmt(ind.profitGrowth, 2),
    });
  }
  out.sort((a,b)=>a.date.localeCompare(b.date));
  if (new Set(out.map(p=>p.date)).size!==out.length)
    throw new FactorSeriesUnavailableError('多份报表共享同一修订日，不能构成因子时序');

  if (out.length === 0) {
    throw new FactorSeriesUnavailableError(`未获取到 ${symbol} 可用的财务因子序列（报告期无对应收盘价）`);
  }

  return { symbol, periods: out };
}
