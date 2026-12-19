/**
 * 数据新鲜度视图判定（N0-3 / N1-5）
 *
 * 把 `/api/data/freshness` 的响应（或请求失败）归一成页面可渲染的四种状态：
 *   - ok          ：PASS，显示「行情数据截至 <最新有效交易日>」；
 *   - warn        ：WARN（如当年交易日历 provisional），显示日期并注明精度；
 *   - gap         ：FAIL，明确报出最新有效交易日、应到日、缺几日与缺哪些日；
 *   - unavailable ：接口不可达 / 返回 unavailable / 无法判定——**不得**显示正常态。
 *
 * 诚实红线：
 *   - 缺口语义只认后端给出的列表；缺失字段（null）不得当作「无缺口」；
 *   - 接口失败时只说「无法确认」，不写「数据正常/已更新」。
 */

export type FreshnessViewState = 'ok' | 'warn' | 'gap' | 'unavailable';

export interface FreshnessView {
  state: FreshnessViewState;
  /** 一行主提示（非空） */
  summary: string;
  /** 展开说明；ok 时为 null */
  detail: string | null;
}

const text = (v: unknown): string | null =>
  typeof v === 'string' && v.trim() !== '' ? v.trim() : null;

const list = (v: unknown): string[] | null =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '') : null;

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

export function describeFreshness(
  body: unknown,
  opts?: { requestFailed?: boolean },
): FreshnessView {
  if (opts?.requestFailed) {
    return {
      state: 'unavailable',
      summary: '无法确认行情数据新鲜度',
      detail: '数据新鲜度接口不可达（网络错误或服务未启动）；这不代表行情数据正常或最新。',
    };
  }

  const root = asRecord(body);
  if (!root) {
    return {
      state: 'unavailable',
      summary: '无法确认行情数据新鲜度',
      detail: '数据新鲜度接口返回格式无法识别；在确认前不把行情视为最新或完整。',
    };
  }
  const data = asRecord(root.data) ?? root;
  const dataSource = text(root.dataSource) ?? text(data.dataSource);
  const verdict = text(data.verdict);
  const latest = text(data.latestTradeDate);
  const expected = text(data.expectedTradeDate);
  const reason = text(data.reason) ?? text(root.unavailableReason);

  if (dataSource === 'unavailable' || !verdict) {
    return {
      state: 'unavailable',
      summary: '无法确认行情数据新鲜度',
      detail: reason
        ? `${reason}。在确认前不把行情视为最新或完整。`
        : '接口未给出可核验的数据状态；在确认前不把行情视为最新或完整。',
    };
  }

  if (verdict === 'PASS') {
    if (!latest) {
      return {
        state: 'unavailable',
        summary: '无法确认行情数据新鲜度',
        detail: '接口标记 PASS 但未给出最新有效交易日；不把它当作正常态显示。',
      };
    }
    return {
      state: 'ok',
      summary: `行情数据截至 ${latest}`,
      detail: null,
    };
  }

  if (verdict === 'WARN') {
    return {
      state: 'warn',
      summary: `行情数据截至 ${latest ?? '未知'}（${reason ?? '交易日历精度待确认'}）`,
      detail: '当年交易日历为 provisional，应到交易日按惯例推算，待官方公告后复核。',
    };
  }

  // verdict === 'FAIL'（以及任何未知的非通过状态按未通过处理）
  const missing = list(data.missingTradingDays);
  const coverageMismatch = list(data.coverageMismatch);
  const unverifiedDays = list(data.unverifiedDays);
  const details: string[] = [];

  let summary: string;
  if (missing && missing.length > 0) {
    const head = latest
      ? `行情数据缺口：最新有效交易日 ${latest}`
      : '行情数据缺口：库内没有任何有效交易日';
    const tail =
      (expected ? `，应到 ${expected}` : '') +
      `，缺 ${missing.length} 个交易日（${missing.join('、')}）`;
    summary = head + tail;
    details.push(`缺失交易日：${missing.join('、')}。缺口期间不得计算跨缺口连续收益与多日指标，待收盘核验补齐。`);
  } else if (latest) {
    summary = `行情数据核验未通过：最新有效交易日 ${latest}`;
  } else {
    summary = '无法确认行情数据新鲜度';
  }

  if (coverageMismatch && coverageMismatch.length > 0) {
    details.push(`证券集合不符：${coverageMismatch.join('、')}`);
  }
  if (unverifiedDays && unverifiedDays.length > 0) {
    details.push(`缺收盘回执核验：${unverifiedDays.join('、')}`);
  }
  if (reason) details.push(`判定原因：${reason}`);
  if (!latest && details.length === 0) {
    details.push('后端未给出可核验的最新有效交易日；在确认前不把行情视为最新或完整。');
  }

  return {
    state: 'gap',
    summary,
    detail: details.length > 0 ? details.join(' ') : null,
  };
}
