/**
 * 数据新鲜度视图判定（N0-3 / N1-5）— 纯函数测试
 * 守护：缺口必须报出最新行情日/应到日/缺几日；不可达或 unavailable 不得显示正常态。
 */
import { describe, it, expect } from 'vitest';
import { describeFreshness } from '../utils/dataFreshnessView';

const okBody = {
  success: true,
  dataSource: 'real',
  data: {
    dataSource: 'real',
    latestTradeDate: '2026-12-18',
    expectedTradeDate: '2026-12-18',
    lagTradingDays: 0,
    windowTradingDays: 12,
    maxLag: 0,
    missingTradingDays: [],
    gapTradingDays: 0,
    coverageMismatch: [],
    unverifiedDays: [], unexpectedTradingDays: [],
    calendarPrecision: 'official',
    quotesLatestDate: '2026-12-18',
    fundamentalsAsOf: '2026-12-18',
    fundamentalsStatus: 'aligned',
    fundamentalsUniverse: 2, fundamentalsMatched: 2, clockSkewDays: 0,
    verdict: 'PASS',
    reason: 'lagTradingDays=0 <= maxLag=0',
  },
};

const gapBody = {
  success: true,
  dataSource: 'real',
  data: {
    dataSource: 'real',
    latestTradeDate: '2026-12-16',
    expectedTradeDate: '2026-12-18',
    lagTradingDays: 2,
    windowTradingDays: 12,
    maxLag: 0,
    missingTradingDays: ['2026-12-17', '2026-12-18'],
    gapTradingDays: 2,
    coverageMismatch: [],
    unverifiedDays: [], unexpectedTradingDays: [],
    verdict: 'FAIL',
    reason: '最近 12 个应到交易日缺 2026-12-17, 2026-12-18',
  },
};

describe('describeFreshness', () => {
  it('PASS → ok，摘要给出数据截至日且无细节', () => {
    const v = describeFreshness(okBody);
    expect(v.state).toBe('ok');
    expect(v.summary).toBe('收盘行情已核验至 2026-12-18 · 基本面快照 2026-12-18');
    expect(v.detail).toBeNull();
  });

  it('FAIL 缺口 → gap，摘要含最新行情日、应到日与缺几日/缺哪些日', () => {
    const v = describeFreshness(gapBody);
    expect(v.state).toBe('gap');
    expect(v.summary).toContain('库内最新行情日 2026-12-16');
    expect(v.summary).toContain('应到 2026-12-18');
    expect(v.summary).toContain('缺 2 个交易日');
    expect(v.summary).toContain('2026-12-17、2026-12-18');
    expect(v.detail).toContain('缺口期间不得计算跨缺口连续收益与多日指标');
    expect(v.detail).toContain('缺失交易日：2026-12-17、2026-12-18');
  });

  it('FAIL 但缺日为 null（后端未能核对）→ 不得当作「无缺口」正常态', () => {
    const v = describeFreshness({
      dataSource: 'real',
      data: { latestTradeDate: '2026-12-18', verdict: 'FAIL', missingTradingDays: null, reason: '凭证缺失' },
    });
    expect(v.state).toBe('gap');
    expect(v.summary).not.toContain('缺 0 个交易日');
    expect(v.detail).toContain('凭证缺失');
  });

  it('FAIL 且库内无任何有效交易日 → 明确说没有有效交易日', () => {
    const v = describeFreshness({
      dataSource: 'real',
      data: {
        latestTradeDate: null,
        expectedTradeDate: '2026-12-18',
        verdict: 'FAIL',
        missingTradingDays: ['2026-12-17', '2026-12-18'],
        reason: 'daily_quotes 无任何 trade_date（空表），无法判定数据新鲜度',
      },
    });
    expect(v.state).toBe('gap');
    expect(v.summary).toContain('库内没有任何有效交易日');
    expect(v.summary).toContain('缺 2 个交易日');
  });

  it('FAIL 证券集合不符 / 缺回执 → 细节逐项列出', () => {
    const v = describeFreshness({
      dataSource: 'real',
      data: {
        latestTradeDate: '2026-12-18',
        expectedTradeDate: '2026-12-18',
        verdict: 'FAIL',
        missingTradingDays: [],
        coverageMismatch: ['2026-12-18'],
        unverifiedDays: ['2026-12-17'],
        reason: '证券集合不符 2026-12-18，缺收盘核验 2026-12-17',
      },
    });
    expect(v.state).toBe('gap');
    expect(v.summary).toContain('库内最新行情日 2026-12-18');
    expect(v.detail).toContain('证券集合不符：2026-12-18');
    expect(v.detail).toContain('缺收盘回执核验：2026-12-17');
  });

  it('WARN（provisional 日历）→ warn，显示日期并注明精度', () => {
    const v = describeFreshness({
      dataSource: 'real',
      data: {
        latestTradeDate: '2027-01-04',
        verdict: 'WARN',
        reason: '当年日历为 provisional（2027-01-04 来源待官方公告确认），按规范降级 WARN',
      },
    });
    expect(v.state).toBe('warn');
    expect(v.summary).toContain('库内最新行情日 2027-01-04');
    expect(v.detail).toContain('provisional');
  });

  it('后端 dataSource=unavailable（PG 未连接）→ unavailable，带原因且不冒充正常', () => {
    const v = describeFreshness({
      success: true,
      dataSource: 'unavailable',
      unavailableReason: '本地 PostgreSQL 未连接（当前为内存降级）',
      data: {
        latestTradeDate: null,
        expectedTradeDate: '2026-12-18',
        missingTradingDays: null,
        verdict: null,
        reason: '本地 PostgreSQL 未连接（当前为内存降级），无法核对库内最新行情日、缺口与收盘回执',
      },
    });
    expect(v.state).toBe('unavailable');
    expect(v.summary).toBe('无法确认行情数据新鲜度');
    expect(v.detail).toContain('PostgreSQL 未连接');
    expect(v.summary).not.toContain('截至');
  });

  it('请求失败 → unavailable，明确说不代表正常/最新', () => {
    const v = describeFreshness(null, { requestFailed: true });
    expect(v.state).toBe('unavailable');
    expect(v.detail).toContain('不代表行情数据正常或最新');
  });

  it('响应体不是对象 / PASS 却缺最新日期 → 一律 unavailable', () => {
    expect(describeFreshness('oops').state).toBe('unavailable');
    expect(describeFreshness({ dataSource: 'real', data: { verdict: 'PASS' } }).state).toBe('unavailable');
    expect(describeFreshness(null).state).toBe('unavailable');
  });
});

describe('收盘日与基本面证据分别展示', () => {
  it.each([
    {missingTradingDays: null}, {missingTradingDays: [null]}, {gapTradingDays: 1},
    {unverifiedDays: ['2026-12-18']}, {coverageMismatch: null}, {lagTradingDays: 2},
    {latestTradeDate: '2026-12-16'}, {calendarPrecision: 'unavailable'},
    {dataSource: 'unavailable'}, {expectedTradeDate: '2026-02-31'},
  ])('矛盾 PASS 不显示为正常 %o', (override) => {
    const view = describeFreshness({...okBody, data: {...okBody.data, ...override}});
    expect(view.state).not.toBe('ok');
  });
  it('盘中单行不改变已经核验的收盘日', () => {
    const view = describeFreshness({...okBody, data: {...okBody.data, expectedTradeDate:'2026-12-17'}});
    expect(view.summary).toContain('2026-12-17');
    expect(view.summary).not.toContain('截至 2026-12-18');
  });
  it('行情通过但基本面错日，明示两个日期与同日限制', () => {
    const v = describeFreshness({...okBody, data: {...okBody.data, quotesLatestDate:'2026-12-18',
      fundamentalsAsOf:'2026-12-16', clockSkewDays:2, fundamentalsStatus:'mismatch'}});
    expect(v.state).toBe('warn');
    expect(v.summary).toContain('2026-12-18');
    expect(v.summary).toContain('2026-12-16');
    expect(v.detail).toContain('同日');
  });
  it('日历不可用和暂定公告分别说明', () => {
    const v = describeFreshness({data:{verdict:'WARN',calendarPrecision:'unavailable'}});
    expect(v.detail).toContain('周末');
    expect(v.detail).not.toContain('provisional');
  });
});

it('不接受异常日期、未知结论或自相矛盾的匹配数', () => {
  const view = (overrides: Record<string, unknown>) => describeFreshness({...okBody,data:{...okBody.data,...overrides}});
  expect(view({unexpectedTradingDays:['2026-12-13']}).state).toBe('unavailable');
  expect(view({verdict:'UNKNOWN'}).state).toBe('unavailable');
  expect(view({fundamentalsStatus:'partial', fundamentalsMatched:3}).detail).not.toContain('3/2');
  expect(view({clockSkewDays:3}).summary).not.toContain('相差');
});
