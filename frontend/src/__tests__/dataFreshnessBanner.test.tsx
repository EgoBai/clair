// @vitest-environment jsdom
/**
 * 全局数据新鲜度提示组件（N0-3 / N1-5）— 渲染测试
 * 守护：缺口横幅真的渲染到 DOM；正常态只显示日期 chip；接口失败不得出现「截至」类正常文案。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import React from 'react';
import { act, render, screen, cleanup } from '@testing-library/react';
import { DataFreshnessBanner } from '../components/Common/DataFreshnessBanner';

const stubFetch = (impl: () => Promise<unknown>) => {
  vi.stubGlobal('fetch', vi.fn(impl));
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('DataFreshnessBanner', () => {
  it('缺口响应 → 渲染 gap 横幅（最新行情日 / 应到日 / 缺几日），不出现正常 chip', async () => {
    stubFetch(async () => ({
      ok: true,
      json: async () => ({
        success: true,
        dataSource: 'real',
        data: {
          latestTradeDate: '2026-12-16',
          expectedTradeDate: '2026-12-18',
          lagTradingDays: 2,
          missingTradingDays: ['2026-12-17', '2026-12-18'],
          gapTradingDays: 2,
          coverageMismatch: [],
          unverifiedDays: [], unexpectedTradingDays: [],
          verdict: 'FAIL',
          reason: '最近 12 个应到交易日缺 2026-12-17, 2026-12-18',
        },
      }),
    }));
    render(<DataFreshnessBanner />);
    const banner = await screen.findByTestId('data-freshness-banner');
    expect(banner.getAttribute('data-state')).toBe('gap');
    expect(banner.textContent).toContain('库内最新行情日 2026-12-16');
    expect(banner.textContent).toContain('应到 2026-12-18');
    expect(banner.textContent).toContain('缺 2 个交易日');
    expect(banner.textContent).toContain('2026-12-17、2026-12-18');
    expect(screen.queryByTestId('data-freshness-chip')).toBeNull();
  });

  it('PASS 响应 → 显示「收盘行情已核验至 2026-12-18 · 基本面快照 2026-12-18」chip，无缺口横幅', async () => {
    stubFetch(async () => ({
      ok: true,
      json: async () => ({
        success: true,
        dataSource: 'real',
        data: {
          latestTradeDate: '2026-12-18',
          expectedTradeDate: '2026-12-18',
          lagTradingDays: 0,
          missingTradingDays: [],
          coverageMismatch: [],
          unverifiedDays: [], unexpectedTradingDays: [],
          gapTradingDays: 0,
          calendarPrecision: 'official',
          quotesLatestDate: '2026-12-18',
          fundamentalsAsOf: '2026-12-18',
          fundamentalsStatus: 'aligned',
          fundamentalsUniverse: 2, fundamentalsMatched: 2, clockSkewDays: 0,
          verdict: 'PASS',
          reason: 'lagTradingDays=0 <= maxLag=0',
        },
      }),
    }));
    render(<DataFreshnessBanner />);
    const chip = await screen.findByTestId('data-freshness-chip');
    expect(chip.textContent).toBe('收盘行情已核验至 2026-12-18 · 基本面快照 2026-12-18');
    expect(screen.queryByTestId('data-freshness-banner')).toBeNull();
  });

  it('接口 HTTP 503 → unavailable，文案不得冒充正常/最新', async () => {
    stubFetch(async () => ({ ok: false, status: 503, json: async () => ({}) }));
    render(<DataFreshnessBanner />);
    const banner = await screen.findByTestId('data-freshness-banner');
    expect(banner.getAttribute('data-state')).toBe('unavailable');
    expect(banner.textContent).toContain('无法确认行情数据新鲜度');
    expect(banner.textContent).toContain('不代表行情数据正常或最新');
    expect(banner.textContent).not.toContain('截至');
    expect(screen.queryByTestId('data-freshness-chip')).toBeNull();
  });

  it('fetch 抛错（断网）→ unavailable，同样如实降级', async () => {
    stubFetch(async () => {
      throw new Error('network down');
    });
    render(<DataFreshnessBanner />);
    const banner = await screen.findByTestId('data-freshness-banner');
    expect(banner.getAttribute('data-state')).toBe('unavailable');
    expect(banner.textContent).toContain('无法确认行情数据新鲜度');
  });
});

it('切回页面复查，过期响应不得覆盖后到的核验结论', async () => {
  let resolve!: (value: unknown) => void;
  const first = new Promise(r => { resolve = r; });
  const requests = vi.fn().mockReturnValueOnce(first).mockResolvedValue({ok:false});
  vi.stubGlobal('fetch', requests);
  const { unmount } = render(<DataFreshnessBanner />);
  document.dispatchEvent(new Event('visibilitychange'));
  expect(requests).toHaveBeenCalledTimes(2);
  await screen.findByTestId('data-freshness-banner');
  await act(async () => { resolve({ok:true,json: async () => ({ data: {verdict:'FAIL',latestTradeDate:'2026-12-16'} })}); });
  expect(screen.getByTestId('data-freshness-banner').getAttribute('data-state')).toBe('unavailable');
  unmount();
  document.dispatchEvent(new Event('visibilitychange'));
  expect(requests).toHaveBeenCalledTimes(2);
});
