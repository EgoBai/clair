/**
 * 数据新鲜度可观测（N1-5 / N0-3 接口侧）— 回归测试
 *
 * 守护的行为：
 *   1. 最新有效交易日不得因时区换算回退一天（旧实现 `new Date(max).toISOString().slice(0,10)`
 *      在 UTC+8 把 2026-12-18 报成 2026-12-17；本机真实库已复现）；
 *   2. 应到交易日、12 日窗口、滞后、缺口、覆盖异常与 E5（scripts/guard/data-freshness.ts）同口径：
 *      19:00 上海分界、周末/休市跳过、证券集合摘要与最后成功收盘回执核对；
 *   3. 无 PG / 查询失败时返回 unavailable + 中文原因，缺口/滞后为 null，不得用 0 / 空数组冒充「无缺口」。
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { createHash } from 'node:crypto';
import {
  coverageFingerprint,
  evaluateDataFreshness,
  freshnessCalendar,
  toTradeDateKey,
  type FreshnessRawData,
} from '../services/dataFreshness';
import request from './helpers/localRequest';

/** 固定时钟：2026-12-19（周六）13:00 上海 = 05:00Z */
const NOW_SAT_13CST = new Date('2026-12-19T05:00:00Z');

const sha = (ids: number[]) =>
  createHash('sha256').update([...ids].sort((a, b) => a - b).join(','), 'utf8').digest('hex');

/** 构造「窗口内每天都有 3 只证券且收盘回执一致」的健康原始事实 */
function healthyRaw(now: Date = NOW_SAT_13CST, ids: number[] = [1, 2, 3]): FreshnessRawData {
  const cal = freshnessCalendar(now, 12);
  return {
    latestTradeDate: cal.expectedTradeDate,
    seenDays: [...cal.expectedDays],
    actualCoverage: cal.expectedDays.map((day) => ({
      day,
      fingerprint: sha(ids),
      duplicateOrNull: 0,
    })),
    verifiedReceipts: cal.expectedDays.map((day) => ({ day, sha256: sha(ids) })),
  };
}

describe('toTradeDateKey：日期归一不得时区偏移', () => {
  it('pg DATE 的本地零点 Date 取本地日历日，保持原日期', () => {
    // 本地构造的 2026-12-18 零点；无论测试机在 +08 还是 UTC，本地分量都是 12-18
    expect(toTradeDateKey(new Date(2026, 11, 18))).toBe('2026-12-18');
    expect(toTradeDateKey(new Date(2026, 0, 1))).toBe('2026-01-01');
  });

  it('字符串日期取前 10 位；空值返回 null', () => {
    expect(toTradeDateKey('2026-12-18')).toBe('2026-12-18');
    expect(toTradeDateKey('2026-12-18T00:00:00.000Z')).toBe('2026-12-18');
    expect(toTradeDateKey(null)).toBeNull();
    expect(toTradeDateKey(undefined)).toBeNull();
    expect(toTradeDateKey('')).toBeNull();
    expect(toTradeDateKey('not-a-date')).toBeNull();
  });
});

describe('freshnessCalendar：与 data:validate 同口径的应到日 / 窗口', () => {
  it('周六 13:00 上海 → 应到日取周五 2026-12-18，窗口 12 个交易日且跳过周末', () => {
    const cal = freshnessCalendar(NOW_SAT_13CST, 12);
    expect(cal.expectedTradeDate).toBe('2026-12-18');
    expect(cal.expectedDays).toHaveLength(12);
    expect(cal.expectedDays[cal.expectedDays.length - 1]).toBe('2026-12-18');
    expect(cal.expectedDays).toContain('2026-12-17');
    expect(cal.expectedDays.some((d) => ['2026-12-19', '2026-12-13'].includes(d))).toBe(false);
    expect(cal.calendarPrecision).toBe('official');
    expect(cal.nowInMarketTz).toBe('2026-12-19 13:00');
    expect(cal.marketTz).toBe('Asia/Shanghai');
    expect([...cal.expectedDays].sort()).toEqual(cal.expectedDays);
  });

  it('19:00 上海分界：18:59 仍看前一交易日，19:00 才收当日', () => {
    const before = new Date('2026-12-18T10:59:00Z'); // 18:59 CST
    const after = new Date('2026-12-18T11:00:00Z'); // 19:00 CST
    expect(freshnessCalendar(before, 1).expectedTradeDate).toBe('2026-12-17');
    expect(freshnessCalendar(after, 1).expectedTradeDate).toBe('2026-12-18');
  });

  it('休市日不制造应到日（国庆期间 2026-10-05 → 节前 2026-09-30）', () => {
    const holiday = new Date('2026-10-05T04:00:00Z'); // 12:00 CST，国庆休市
    expect(freshnessCalendar(holiday, 1).expectedTradeDate).toBe('2026-09-30');
  });

  it('2027 年日历仅为 provisional，窗口跨年时精度取最保守档', () => {
    const now2027 = new Date('2027-01-05T04:00:00Z'); // 12:00 CST
    const cal = freshnessCalendar(now2027, 12);
    expect(cal.calendarPrecision).toBe('provisional');
  });
});

describe('evaluateDataFreshness：缺口 / 滞后 / 覆盖核验', () => {
  it('本机当前事实（最新 12-18、回执一致）→ PASS、lag 0、无缺口', () => {
    const r = evaluateDataFreshness({ now: NOW_SAT_13CST, raw: healthyRaw() });
    expect(r).toMatchObject({
      expectedTradeDate: '2026-12-18',
      latestTradeDate: '2026-12-18',
      lagTradingDays: 0,
      missingTradingDays: [],
      gapTradingDays: 0,
      coverageMismatch: [],
      unverifiedDays: [],
      verdict: 'PASS',
      windowTradingDays: 12,
      maxLag: 0,
    });
    expect(r.gate).toEqual({ windowTradingDays: 12, maxLag: 0, requireCoverage: true });
    expect(r.reason).toContain('lagTradingDays=0');
    expect(r.evaluatedAt).toBe(NOW_SAT_13CST.toISOString());
  });

  it('停机跨两个应到交易日（最新 12-16）→ FAIL、缺 17/18、lag 2', () => {
    const raw = healthyRaw();
    raw.latestTradeDate = '2026-12-16';
    raw.seenDays = raw.seenDays.filter((d) => d !== '2026-12-17' && d !== '2026-12-18');
    raw.actualCoverage = raw.actualCoverage.filter(
      (d) => d.day !== '2026-12-17' && d.day !== '2026-12-18',
    );
    raw.verifiedReceipts = raw.verifiedReceipts.filter(
      (d) => d.day !== '2026-12-17' && d.day !== '2026-12-18',
    );
    const r = evaluateDataFreshness({ now: NOW_SAT_13CST, raw });
    expect(r.verdict).toBe('FAIL');
    expect(r.latestTradeDate).toBe('2026-12-16');
    expect(r.missingTradingDays).toEqual(['2026-12-17', '2026-12-18']);
    expect(r.gapTradingDays).toBe(2);
    expect(r.lagTradingDays).toBe(2);
    expect(r.reason).toContain('最近 12 个应到交易日缺 2026-12-17, 2026-12-18');
  });

  it('中间缺一天即使最大日期是应到日也必须 FAIL', () => {
    const raw = healthyRaw();
    raw.seenDays = raw.seenDays.filter((d) => d !== '2026-12-15');
    const r = evaluateDataFreshness({ now: NOW_SAT_13CST, raw });
    expect(r.verdict).toBe('FAIL');
    expect(r.missingTradingDays).toEqual(['2026-12-15']);
    expect(r.lagTradingDays).toBe(0);
  });

  it('证券集合摘要不符 → FAIL 且列出该日；单日重复/空值同样算不符', () => {
    const mismatch = healthyRaw();
    mismatch.actualCoverage = mismatch.actualCoverage.map((row) =>
      row.day === '2026-12-18' ? { ...row, fingerprint: sha([1, 2, 999]) } : row,
    );
    const r1 = evaluateDataFreshness({ now: NOW_SAT_13CST, raw: mismatch });
    expect(r1.verdict).toBe('FAIL');
    expect(r1.coverageMismatch).toEqual(['2026-12-18']);
    expect(r1.missingTradingDays).toEqual([]);
    expect(r1.reason).toContain('证券集合不符 2026-12-18');

    const dup = healthyRaw();
    dup.actualCoverage = dup.actualCoverage.map((row) =>
      row.day === '2026-12-17' ? { ...row, duplicateOrNull: 1 } : row,
    );
    const r2 = evaluateDataFreshness({ now: NOW_SAT_13CST, raw: dup });
    expect(r2.verdict).toBe('FAIL');
    expect(r2.coverageMismatch).toEqual(['2026-12-17']);
  });

  it('有行但缺最后成功收盘回执 → FAIL 且列入 unverifiedDays', () => {
    const raw = healthyRaw();
    raw.verifiedReceipts = raw.verifiedReceipts.filter((r) => r.day !== '2026-12-18');
    const r = evaluateDataFreshness({ now: NOW_SAT_13CST, raw });
    expect(r.verdict).toBe('FAIL');
    expect(r.unverifiedDays).toEqual(['2026-12-18']);
    expect(r.coverageMismatch).toEqual([]);
    expect(r.reason).toContain('缺收盘核验 2026-12-18');
  });

  it('空表（无任何 trade_date）→ FAIL、lag null、12 日全部列为缺日', () => {
    const cal = freshnessCalendar(NOW_SAT_13CST, 12);
    const r = evaluateDataFreshness({
      now: NOW_SAT_13CST,
      raw: { latestTradeDate: null, seenDays: [], actualCoverage: [], verifiedReceipts: [] },
    });
    expect(r.verdict).toBe('FAIL');
    expect(r.latestTradeDate).toBeNull();
    expect(r.lagTradingDays).toBeNull();
    expect(r.missingTradingDays).toEqual(cal.expectedDays);
    expect(r.gapTradingDays).toBe(12);
    expect(r.reason).toContain('空表');
  });

  it('provisional 日历且数据完整 → WARN（不得冒充满分 PASS）', () => {
    const now2027 = new Date('2027-01-05T04:00:00Z');
    const raw = healthyRaw(now2027);
    const r = evaluateDataFreshness({ now: now2027, raw });
    expect(r.calendarPrecision).toBe('provisional');
    expect(r.verdict).toBe('WARN');
    expect(r.reason).toContain('provisional');
  });

  it('coverageFingerprint 与 data:validate 均按升序 stock_id 用逗号拼接后取 sha256', () => {
    expect(coverageFingerprint([3, 1, 2])).toBe(sha([1, 2, 3]));
  });
});

describe('/api/data/freshness 路由：诚实降级（无 PostgreSQL）', () => {
  let app: Parameters<typeof request>[0];

  beforeAll(async () => {
    delete process.env.DATABASE_URL;
    delete process.env.CLAIR_SYNC_MODE;
    const { initDatabase } = await import('../db/dbFactory');
    const init = await initDatabase();
    expect(init.type).toBe('memory');
    app = (await import('../app')).app as unknown as Parameters<typeof request>[0];
  });

  it('200 + unavailable：缺口/滞后为 null 并给原因，日历应到日仍真实可读', async () => {
    const res = await request(app).get('/api/data/freshness').expect(200);
    expect(res.body.success).toBe(true);
    expect(res.body.dataSource).toBe('unavailable');
    expect(typeof res.body.unavailableReason).toBe('string');
    expect(res.body.unavailableReason).toContain('PostgreSQL');
    expect(res.body.data.dataSource).toBe('unavailable');
    expect(res.body.data).toMatchObject({
      latestTradeDate: null,
      lagTradingDays: null,
      missingTradingDays: null,
      gapTradingDays: null,
      coverageMismatch: null,
      unverifiedDays: null,
      unexpectedTradingDays: null,
      verdict: null,
      windowTradingDays: 12,
      maxLag: 0,
      marketTz: 'Asia/Shanghai',
    });
    // 不得把「查不到」伪装成「无缺口」
    expect(res.body.data.missingTradingDays).not.toEqual([]);
    expect(res.body.data.reason).toContain('PostgreSQL');
    expect(res.body.data.expectedTradeDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(res.body.data.calendarPrecision).toMatch(/^(official|provisional|unavailable)$/);
  });
});

describe('收盘核验的反例', () => {
  it('有日期但无实际摘要时不得通过', () => {
    const raw = healthyRaw();
    raw.actualCoverage.pop();
    const r = evaluateDataFreshness({ now: NOW_SAT_13CST, raw });
    expect(r.verdict).toBe('FAIL');
    expect(r.coverageMismatch).toEqual(['2026-12-18']);
  });
  it('已有回执但摘要空，归入集合不符，和缺回执分别报告', () => {
    const raw = healthyRaw();
    raw.verifiedReceipts[0].sha256 = null;
    raw.actualCoverage[1].duplicateOrNull = NaN;
    const r = evaluateDataFreshness({ now: NOW_SAT_13CST, raw });
    expect(r.coverageMismatch).toEqual(raw.seenDays.slice(0, 2));
    expect(r.unverifiedDays).toEqual([]);
  });
  it('同一上海自然日 19 点前后分别读取缓存', async () => {
    const { freshnessCacheKey } = await import('../services/dataFreshness');
    const before = new Date('2026-12-18T10:59:59Z');
    const after = new Date('2026-12-18T11:00:00Z');
    expect(freshnessCacheKey(before)).not.toEqual(freshnessCacheKey(after));
    expect(freshnessCacheKey(after)).not.toEqual(freshnessCacheKey(NOW_SAT_13CST));
  });
});

describe('行情日与基本面快照日', () => {
  it.each([
    ['2026-12-18', '2026-12-16', 0, 2, 'mismatch'],
    ['2026-12-18', '2026-12-16', 1, 2, 'unavailable'],
    ['2026-12-21', '2026-12-18', 0, 1, 'mismatch'],
    ['2026-12-18', '2026-12-18', 2, 0, 'aligned'],
    ['2026-12-18', '2026-12-18', 1, 0, 'partial'],
    ['2026-12-18', '2026-12-18', 0, 0, 'unavailable'],
    ['2026-12-18', null, 0, null, 'unavailable'],
    ['2026-12-18', '2026-02-31', 0, null, 'unavailable'],
    ['2026-12-18', '2026-12-21', 0, -1, 'mismatch'],
    ['2034-12-18', '2034-12-15', 0, null, 'mismatch'],
  ] as const)('%s 对 %s，匹配 %i 只', async (quote, asOf, matched, skew, status) => {
    const { fundamentalFreshness } = await import('../services/fundamentalFreshness');
    expect(fundamentalFreshness(quote, [quote, asOf, '2', String(matched)])).toMatchObject({
      quotesLatestDate: quote, clockSkewDays: skew, fundamentalsStatus: status,
    });
  });
});

describe('只认可交易所时区内合法的行情日', () => {
  it.each(['2026-12-13', '2026-12-19', '2026-12-21'])('拒绝休市或未来日期 %s', (day) => {
    const raw = healthyRaw();
    raw.seenDays.push(day);
    raw.latestTradeDate = [...raw.seenDays].sort().at(-1)!;
    expect(evaluateDataFreshness({ now: NOW_SAT_13CST, raw })).toMatchObject({
      verdict: 'FAIL', unexpectedTradingDays: [day],
    });
  });
  it('允许今天盘中行，不将其当成收盘回执', () => {
    const now = new Date('2026-12-18T03:15:00Z');
    const raw = healthyRaw(now);
    raw.latestTradeDate = '2026-12-18';
    raw.seenDays.push(raw.latestTradeDate);
    expect(evaluateDataFreshness({ now, raw })).toMatchObject({ verdict: 'PASS', expectedTradeDate: '2026-12-17' });
  });
  it('日期与匹配数冲突不能宣称全量对齐', async () => {
    const { fundamentalFreshness } = await import('../services/fundamentalFreshness');
    const day = '2026-12-18';
    for (const asOf of ['2026-12-16', '2026-12-21']) {
      expect(fundamentalFreshness(day, [day, asOf, 2, 2]).fundamentalsStatus).toBe('unavailable');
    }
  });
});
