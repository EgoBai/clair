import type { ThesisCard, ThesisStance, ThesisValuation } from '../store/useThesisStore';

/**
 * 观点检查：用当前价格对照观点卡自己写下的估值区间，给出「有效 / 存疑 / 已证伪 / 待验证」。
 *
 * 三条纪律：
 * 1. 只用卡上真实填写的数字与真实行情，缺行情就是「待验证」，绝不默认「有效」。
 * 2. 不落库、不伪造历史：结论每次渲染按当下数据重算，避免把旧结论当新事实。
 * 3. 判据写在这里，谁都能复核；不引入模型打分或黑箱。
 */

export type ThesisCheckVerdict = 'valid' | 'warning' | 'invalid' | 'unknown';

export interface ThesisCheckResult {
  verdict: ThesisCheckVerdict;
  label: string;
  reasons: string[];
  price: number | null;
  staleDays: number | null;
  /** 是否因现价触及或越过估值边界而触发复核（区别于单纯久未复核降级）。 */
  priceTriggered?: boolean;
  /** 仅由价格边界判定产生的触发原因（不含久未复核文案）。 */
  priceReasons?: string[];
}

export const THESIS_CHECK_LABEL: Record<ThesisCheckVerdict, string> = {
  valid: '有效',
  warning: '存疑',
  invalid: '已证伪',
  unknown: '待验证',
};

export const THESIS_CHECK_COLOR: Record<ThesisCheckVerdict, string> = {
  valid: 'var(--color-up)',
  warning: 'var(--color-warning)',
  invalid: 'var(--color-down)',
  unknown: 'var(--text-tertiary)',
};

/** 超过这个天数未复核，即使价格仍支持观点也降为「存疑」。 */
export const THESIS_STALE_DAYS = 90;

/**
 * 观点卡的缺项（与 StockThesisPanel 的缺项提醒同口径）。
 * 任一缺项存在时，观点列表不显示自动判定（避免在缺证据/缺条件时给出「有效」）。
 */
export function missingThesisItems(
  card: Pick<ThesisCard, 'thesis' | 'invalidation' | 'reviewOn' | 'evidence'>,
): string[] {
  return [
    !card.thesis.trim() && '核心逻辑',
    !card.invalidation.trim() && '证伪条件',
    !card.reviewOn && '复查日',
    !(card.evidence?.length) && '证据引用',
  ].filter((item): item is string => Boolean(item));
}

export const THESIS_STANCE_RULE: Record<ThesisStance, string> = {
  bullish: '看多：触及卖出价即证伪；高于合理价存疑；其余有效',
  bearish: '看空：触及买入价即失去赔率；低于合理价空间收窄',
  neutral: '中性：只在价格越过区间两端时提示',
  watch: '观察：只在价格越过区间两端时提示',
};

function num(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

function daysBetween(fromIso: string, now: Date): number | null {
  const from = new Date(fromIso);
  if (Number.isNaN(from.getTime())) return null;
  const diff = now.getTime() - from.getTime();
  if (diff < 0) return 0;
  return Math.floor(diff / 86400000);
}

const money = (value: number): string => '¥' + value.toFixed(2);

interface Judgement {
  verdict: Exclude<ThesisCheckVerdict, 'unknown'>;
  reasons: string[];
}

function judgeByStance(stance: ThesisStance, valuation: ThesisValuation, price: number): Judgement | null {
  const buy = num(valuation.buy);
  const fair = num(valuation.fair);
  const sell = num(valuation.sell);

  if (buy === null && fair === null && sell === null) return null;

  if (stance === 'bullish') {
    if (sell !== null && price >= sell) {
      return { verdict: 'invalid', reasons: ['现价 ' + money(price) + ' 已触及卖出价 ' + money(sell)] };
    }
    if (fair !== null && price > fair) {
      return { verdict: 'warning', reasons: ['现价 ' + money(price) + ' 高于合理价 ' + money(fair)] };
    }
    if (buy !== null && price <= buy) {
      return { verdict: 'valid', reasons: ['现价 ' + money(price) + ' 仍在买入区间（≤ ' + money(buy) + '）'] };
    }
    if (fair !== null) {
      return { verdict: 'valid', reasons: ['现价 ' + money(price) + ' 低于合理价 ' + money(fair)] };
    }
    return null;
  }

  if (stance === 'bearish') {
    if (buy !== null && price <= buy) {
      return { verdict: 'invalid', reasons: ['现价 ' + money(price) + ' 已跌至买入价 ' + money(buy) + '，看空赔率消失'] };
    }
    if (fair !== null && price < fair) {
      return { verdict: 'warning', reasons: ['现价 ' + money(price) + ' 低于合理价 ' + money(fair) + '，下行空间收窄'] };
    }
    return { verdict: 'valid', reasons: ['现价 ' + money(price) + ' 仍高于合理价'] };
  }

  // neutral / watch：不做方向判断，只提示越过区间两端
  if (sell !== null && price > sell) {
    return { verdict: 'warning', reasons: ['现价 ' + money(price) + ' 高于卖出价 ' + money(sell)] };
  }
  if (buy !== null && price < buy) {
    return { verdict: 'warning', reasons: ['现价 ' + money(price) + ' 低于买入价 ' + money(buy)] };
  }
  return { verdict: 'valid', reasons: ['现价 ' + money(price) + ' 位于估值区间内'] };
}

export function evaluateThesis(
  card: Pick<ThesisCard, 'stance' | 'valuation' | 'updatedAt'>,
  price: number | null | undefined,
  now: Date = new Date(),
): ThesisCheckResult {
  const current = num(price);
  const staleDays = daysBetween(card.updatedAt, now);
  const stale = staleDays !== null && staleDays >= THESIS_STALE_DAYS;
  const staleReasons = stale && staleDays !== null ? ['观点已 ' + staleDays + ' 天未复核'] : [];

  if (current === null) {
    return {
      verdict: 'unknown',
      label: THESIS_CHECK_LABEL.unknown,
      reasons: ['缺少最新行情，未做判断', ...staleReasons],
      price: null,
      staleDays,
      priceTriggered: false,
      priceReasons: [],
    };
  }

  const judged = judgeByStance(card.stance, card.valuation, current);
  if (!judged) {
    return {
      verdict: 'unknown',
      label: THESIS_CHECK_LABEL.unknown,
      reasons: ['未填写估值区间，无法对照价格', ...staleReasons],
      price: current,
      staleDays,
      priceTriggered: false,
      priceReasons: [],
    };
  }

  const priceTriggered = judged.verdict === 'invalid' || judged.verdict === 'warning';
  // 报价支持观点但观点太久没更新时，不直接给「有效」，降为存疑等人复核。
  const verdict: ThesisCheckVerdict = stale && judged.verdict === 'valid' ? 'warning' : judged.verdict;

  return {
    verdict,
    label: THESIS_CHECK_LABEL[verdict],
    reasons: [...judged.reasons, ...staleReasons],
    price: current,
    staleDays,
    priceTriggered,
    priceReasons: priceTriggered ? judged.reasons : [],
  };
}

export type ThesisReviewKind =
  | 'overdue'
  | 'due_today'
  | 'price_triggered'
  | 'stale'
  | 'upcoming'
  | 'unscheduled';

export interface ThesisReviewStatus {
  needsReview: boolean;
  kind: ThesisReviewKind;
  label: string;
  reasons: string[];
  overdueDays: number;
  /** 数字越小越靠前；同级按逾期天数倒序，再保持原顺序。 */
  priority: number;
}

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const SHANGHAI_DATE_FMT = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

/** 取给定时刻在上海时区下的 YYYY-MM-DD 日期键，避免 UTC 凌晨偏移一天。 */
export function shanghaiDateKey(now: Date = new Date()): string {
  return SHANGHAI_DATE_FMT.format(now);
}

function parseCalendarDateUtcMs(raw: string | undefined): { key: string; utcMs: number } | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = DATE_ONLY_RE.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utcMs = Date.UTC(year, month - 1, day);
  const probe = new Date(utcMs);
  if (
    probe.getUTCFullYear() !== year
    || probe.getUTCMonth() !== month - 1
    || probe.getUTCDate() !== day
  ) {
    return null;
  }
  return { key: trimmed, utcMs };
}

/**
 * 判断观点卡是否进入「待复查」队列（N2-2）。
 *
 * 只给出提示与原因，绝不自动改写观点立场或结论。
 * - 缺证据/缺字段时 `check` 为 null，自动判定仍保持隐藏，但逾期/到期/久未复核依然提示；
 * - 缺行情时 `check.verdict === 'unknown'`，不会误触发价格越界。
 */
export function getThesisReviewStatus(
  card: Pick<ThesisCard, 'reviewOn' | 'updatedAt'>,
  check: ThesisCheckResult | null,
  now: Date = new Date(),
): ThesisReviewStatus {
  const todayKey = shanghaiDateKey(now);
  const today = parseCalendarDateUtcMs(todayKey);
  const review = parseCalendarDateUtcMs(card.reviewOn);

  const reasons: string[] = [];
  let overdueDays = 0;
  let dateKind: 'overdue' | 'due_today' | 'upcoming' | 'unscheduled' = 'unscheduled';

  if (review && today) {
    const diffDays = Math.round((today.utcMs - review.utcMs) / 86400000);
    if (diffDays > 0) {
      dateKind = 'overdue';
      overdueDays = diffDays;
      reasons.push(`复查日 ${review.key} 已逾期 ${diffDays} 天`);
    } else if (diffDays === 0) {
      dateKind = 'due_today';
      reasons.push(`复查日 ${review.key} 到期`);
    } else {
      dateKind = 'upcoming';
    }
  }

  const hasPriceTrigger = Boolean(check?.priceTriggered);
  if (hasPriceTrigger && check) {
    reasons.push(...(check.priceReasons ?? check.reasons));
  }

  const staleDays = check?.staleDays ?? daysBetween(card.updatedAt, now);
  const isStale = staleDays !== null && staleDays >= THESIS_STALE_DAYS;
  if (isStale && staleDays !== null) {
    reasons.push(`观点已 ${staleDays} 天未复核`);
  }

  if (dateKind === 'overdue') {
    return { needsReview: true, kind: 'overdue', label: '复查已逾期', reasons, overdueDays, priority: 0 };
  }
  if (dateKind === 'due_today') {
    return { needsReview: true, kind: 'due_today', label: '今日到期', reasons, overdueDays: 0, priority: 1 };
  }
  if (hasPriceTrigger && check) {
    return {
      needsReview: true,
      kind: 'price_triggered',
      label: '价格越界待复核',
      reasons,
      overdueDays: 0,
      priority: check.verdict === 'invalid' ? 2 : 3,
    };
  }
  if (isStale) {
    return { needsReview: true, kind: 'stale', label: '久未复核', reasons, overdueDays: 0, priority: 4 };
  }
  if (dateKind === 'upcoming') {
    return { needsReview: false, kind: 'upcoming', label: '未到期', reasons: [], overdueDays: 0, priority: 5 };
  }
  return { needsReview: false, kind: 'unscheduled', label: '未设复查日', reasons: [], overdueDays: 0, priority: 6 };
}
