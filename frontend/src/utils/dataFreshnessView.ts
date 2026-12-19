/**
 * 数据新鲜度视图判定（N0-3 / N1-5）
 *
 * 把 `/api/data/freshness` 的响应（或请求失败）归一成页面可渲染的四种状态：
 *   - ok          ：收盘核验通过且逐证券同日证据匹配；
 *   - warn        ：WARN（如当年交易日历 provisional），显示日期并注明精度；
 *   - gap         ：FAIL，明确报出库内最新行情日、应到日、缺几日与缺哪些日；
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

const date = (value: unknown): string | null => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(value) ? value : null;
};

const list = (v: unknown): string[] | null =>
  Array.isArray(v) && v.every(x => date(x) !== null) ? v : null;

const asRecord = (v: unknown): Record<string, unknown> | null =>
  v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

function quoteView(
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
  const latest = date(data.latestTradeDate);
  const expected = date(data.expectedTradeDate);
  const reason = text(data.reason) ?? text(root.unavailableReason);

  if (root.success === false || dataSource === 'unavailable' || data.dataSource === 'unavailable' || !verdict ||
      !['PASS', 'WARN', 'FAIL'].includes(verdict)) {
    return {
      state: 'unavailable',
      summary: '无法确认行情数据新鲜度',
      detail: reason
        ? `${reason}。在确认前不把行情视为最新或完整。`
        : '接口未给出可核验的数据状态；在确认前不把行情视为最新或完整。',
    };
  }

  const missing = list(data.missingTradingDays);
  const coverageMismatch = list(data.coverageMismatch);
  const unverifiedDays = list(data.unverifiedDays);
  const unexpected = list(data.unexpectedTradingDays);
  if (verdict === 'PASS') {
    if (!latest || !expected || latest < expected || data.lagTradingDays !== 0 ||
        data.gapTradingDays !== 0 || missing?.length !== 0 || coverageMismatch?.length !== 0 ||
        unverifiedDays?.length !== 0 || unexpected?.length !== 0 || data.calendarPrecision !== 'official' || dataSource !== 'real') {
      return {state: 'unavailable', summary: '无法确认行情数据新鲜度',
        detail: '日期、缺口或收盘回执信息缺失或不一致，请重新核验。'};
    }
    return {state: 'ok', summary: `收盘行情已核验至 ${expected}`, detail: null};
  }
  if (verdict === 'WARN') {
    return {state: 'warn', summary: `库内最新行情日 ${latest ?? '未知'}，交易日历待确认`,
      detail: data.calendarPrecision === 'unavailable' ? '缺少交易日历，仅按周末规则推算。'
        : reason ?? '交易日历为暂定版本，待官方公告后复核。'};
  }

  const details: string[] = [];

  let summary: string;
  if (missing && missing.length > 0) {
    const head = latest
      ? `行情数据缺口，库内最新行情日 ${latest}`
      : '行情数据缺口：库内没有任何有效交易日';
    const tail =
      (expected ? `，应到 ${expected}` : '') +
      `，缺 ${missing.length} 个交易日（${missing.join('、')}）`;
    summary = head + tail;
    details.push(`缺失交易日：${missing.join('、')}。缺口期间不得计算跨缺口连续收益与多日指标，待收盘核验补齐。`);
  } else if (latest) {
    summary = `行情数据核验未通过，库内最新行情日 ${latest}`;
  } else {
    summary = '无法确认行情数据新鲜度';
  }

  if (coverageMismatch && coverageMismatch.length > 0) {
    details.push(`证券集合不符：${coverageMismatch.join('、')}`);
  }
  if (unverifiedDays && unverifiedDays.length > 0) {
    details.push(`缺收盘回执核验：${unverifiedDays.join('、')}`);
  }
  if (unexpected?.length) details.push(`存在休市或未来行情日：${unexpected.join('、')}，请复核来源。`);
  if (reason && !details.length) details.push(`判定原因：${reason}`);
  if (!latest && details.length === 0) {
    details.push('后端未给出可核验的库内最新行情日；在确认前不把行情视为最新或完整。');
  }

  return {
    state: 'gap',
    summary,
    detail: details.length > 0 ? details.join(' ') : null,
  };
}

/** 行情缺口始终优先，基本面按其独立的逐证券证据覆盖率解释。 */
export function describeFreshness(body: unknown, opts?: { requestFailed?: boolean }): FreshnessView {
  const view = quoteView(body, opts);
  const root = asRecord(body);
  const data = asRecord(root?.data) ?? root;
  if (!data || view.state === 'unavailable') return view;
  const quote = date(data.quotesLatestDate);
  const snapshot = date(data.fundamentalsAsOf);
  const status = text(data.fundamentalsStatus);
  const total = data.fundamentalsUniverse;
  const matched = data.fundamentalsMatched;
  const sameQuote = quote && quote === data.latestTradeDate;
  if (status === 'aligned' && sameQuote && snapshot === quote && data.clockSkewDays === 0 &&
      typeof total === 'number' && Number.isSafeInteger(total) && total > 0 && matched === total) {
    return { ...view, summary: `${view.summary} · 基本面快照 ${snapshot}` };
  }
  const dates = `行情 ${date(data.latestTradeDate) ?? '未知'}，基本面快照 ${sameQuote && snapshot ? snapshot : '未知'}`;
  const skew = data.clockSkewDays;
  const distance = typeof skew === 'number' && Number.isSafeInteger(skew) && sameQuote && snapshot &&
    ((quote > snapshot && skew > 0) || (quote < snapshot && skew < 0))
    ? `（相差 ${Math.abs(skew)} 个交易日）` : '';
  const reason = status === 'partial' && sameQuote && snapshot && typeof matched === 'number' && typeof total === 'number' &&
    Number.isSafeInteger(total) && Number.isSafeInteger(matched) && matched > 0 && matched < total && snapshot >= quote
    ? `${matched}/${total} 只活跃证券匹配同日证据。`
    : sameQuote && snapshot && snapshot !== quote ? '日期不同。' : '基本面证据覆盖尚未确认。';
  const explanation = `${reason}缺少同日证据的基本面字段不可用，已保存的历史证据仍可查看。`;
  return {
    state: view.state === 'ok' ? 'warn' : view.state,
    summary: `${view.summary} · ${dates}${distance}`,
    detail: [view.detail, explanation].filter(Boolean).join(' '),
  };
}
