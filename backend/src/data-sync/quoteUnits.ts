/**
 * 成交量单位归一（P1-E）：写侧**统一存「手」**。
 *
 * ## 背景（成交量单位分裂）
 * 腾讯接口（实时 `parts[6]` 与 K 线 `idx5` 同源）对科创板（688/689）返回的成交量单位是
 * 「股」，其余板块（60/00/30/8/4）返回的是「手」。实测库内
 * 68 前缀 `median(turnover / (volume × close)) ≈ 1`，主板/创业板 ≈ 100。
 * 而所有读侧（选股器阈值、前端 `formatVolumeLots`、worker volumeScore）都按「手」消费，
 * 于是 688 的量能被放大 100 倍：选股 TOP20 全是 688、行业量能打分偏移。
 *
 * ## 修法
 * **写侧归一**：68 前缀 ÷100 四舍五入为「手」入库；其余板块原样不动。读侧一行不改。
 * 存量由 `scripts/data/normalize-volume-sci688.cjs` 一次性回填。
 * 注意：`daily_quotes_hist.volume_shares` 本身就是「股」且单位统一，**不**经过本函数。
 */
export function normalizeVolumeToLots(volume: number, symbol: string): number {
  const code = symbol.replace(/\.(SZ|SH|BJ)$/i, '').replace(/^(sh|sz|bj)/i, '');
  return code.startsWith('68') ? Math.round(volume / 100) : volume;
}

/**
 * 上游给出的除权除息信息（腾讯 `newfqkline` 的 `item[6]`）。
 *
 * 形状实测（仅在**除权日**有内容，其余交易日是 `{}`）：
 * ```json
 * {"nd":"2026","fh_sh":"0.6374","djr":"2026-09-30","cqr":"2026-10-08","FHcontent":"10派0.6374元"}
 * {"nd":"2026","fh_sh":"0",    "djr":"2026-09-29","cqr":"2026-09-30","FHcontent":"10转4股"}
 * {"nd":"2026","fh_sh":"0",    "djr":"2026-09-28","cqr":"2026-09-29","FHcontent":"10转4.8股"}
 * ```
 */
export interface ExDividendInfo {
  /** 每股派息（元）。`fh_sh` 是「10 派 X 元」，故除以 10；送转股时为 0。 */
  cashPerShare: number;
  /** 每股送转比例（无送转时 0）。「10 转 4 股」→ 0.4。 */
  shareRatio: number;
  /** 上游原始文案（如 `10转4.8股`），仅用于日志与排查。 */
  raw: string;
}

/**
 * 解析 `item[6]` 的除权信息。
 *
 * ## 为什么必须解析它（除权日派生字段的根因）
 * 除权除息日的「前收盘」在交易所口径下是**除权参考价**，不是上一交易日收盘：
 *
 * ```
 * 参考价 = (上一交易日收盘 − 每股派息) ÷ (1 + 每股送转比例)
 * ```
 *
 * 漏掉这一步会算出**假腰斩**（实测真实样本）：
 * - 601390@10-08「10派0.6374」：错算 −1.15%，正确 **+0.23%**
 * - 300980@09-30「10转4股」：错算 **−30.22%**，正确 **−2.32%**
 * - 688808@09-29「10转4.8股」：错算 **−31.22%**，正确 **+1.80%**
 *
 * 送转是**除法**不是减法，且比例可以是小数（4.8 股），故不能按整数解析。
 * `FHcontent` 只作辅助——优先用结构化推导，避免依赖文案格式。
 *
 * @returns 非除权日或字段缺失时返回 null（调用方据此判断「这是普通交易日」）
 */
export function parseExDividend(raw: unknown): ExDividendInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const text = typeof obj.FHcontent === 'string' ? obj.FHcontent : '';
  const fhStr =
    typeof obj.fh_sh === 'string'
      ? obj.fh_sh
      : typeof obj.fh_sh === 'number'
        ? String(obj.fh_sh)
        : '';
  if (!fhStr && !text) return null;

  const fh = parseFloat(fhStr);
  const cashPerShare = Number.isFinite(fh) ? fh / 10 : 0;

  // 送转比例：只从文案里取「10 转/送 X 股」的 X，支持小数（4.8）
  let shareRatio = 0;
  const m = /(?:10\s*[转送]\s*)([0-9]+(?:\.[0-9]+)?)/.exec(text);
  if (m) {
    const r = parseFloat(m[1]);
    if (Number.isFinite(r)) shareRatio = r / 10;
  }

  // 无派息也无送转 → 不是除权日
  if (cashPerShare === 0 && shareRatio === 0) return null;
  return { cashPerShare, shareRatio, raw: text };
}
