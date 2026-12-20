// @vitest-environment jsdom
/**
 * ReviewPage N0-3 缺口门控回归。
 *
 * 页面必须尊重 tech/batch 的 dataSource。行情缺口时展示不可用并保留原因，
 * 不能把实时日涨跌幅冒充所选区间涨跌。窗口完整时仍展示真实区间涨跌。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

vi.mock('../utils/authToken', () => ({
  accountId: vi.fn(() => 'acct-review-test'),
  accountStorageKey: vi.fn((key: string) => `acct-review-test:${key}`),
}));

vi.mock('../hooks/useWatchlistGroups', () => ({
  watchlistKey: vi.fn(() => 'review-test-watchlist'),
}));

vi.mock('../services/reviewSnapshot', () => ({
  loadSnapshots: vi.fn(() => []),
  createSnapshot: vi.fn(),
  removeSnapshot: vi.fn(),
  computeOutcome: vi.fn(() => ({ status: 'unavailable' })),
  fetchBenchmarkLevel: vi.fn(async () => null),
  fetchCurrentPrices: vi.fn(async () => ({})),
  pickCurrentPrice: vi.fn(() => null),
  LOOKBACK_MIN_AGE_DAYS: 1,
}));

vi.mock('../components/review/LookbackCard', () => ({
  default: () => null,
}));

vi.mock('../utils/accountStore', () => ({
  withLocalWrite: vi.fn(async (_owner: string, write: () => unknown) => write()),
}));

vi.mock('../utils/api', () => ({
  apiFetch: vi.fn(),
}));

vi.mock('../utils/aiResponse', () => ({
  readAiResponse: vi.fn(),
}));

vi.mock('../utils/markdown', () => ({
  renderMarkdown: vi.fn(() => ''),
}));

import ReviewPage from '../pages/ReviewPage';

const quotePayload = {
  success: true,
  dataSource: 'real',
  data: {
    stocks: [{
      symbol: '600519.SH',
      name: '贵州茅台',
      industry: '食品饮料',
      latestQuote: {
        closePrice: 1500,
        changePercent: 2,
        changeAmount: 30,
        volume: 100000,
      },
    }],
  },
};

const response = (body: unknown, ok = true) => ({
  ok,
  status: ok ? 200 : 503,
  json: async () => body,
} as Response);

function renderReviewPage(techPayload: unknown) {
  vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url.includes('/api/stocks/batch/quotes')) return response(quotePayload);
    if (url.includes('/api/tech/batch')) return response(techPayload);
    return response({ success: false }, false);
  }));

  return render(
    <MemoryRouter>
      <ReviewPage />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('review-test-watchlist', JSON.stringify([
    { name: '默认分组', stocks: [{ symbol: '600519.SH', name: '贵州茅台' }] },
  ]));
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: vi.fn().mockImplementation(() => ({
      matches: false,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('ReviewPage 区间涨跌 freshness 门控', () => {
  it('tech/batch unavailable → 显示缺口提示与不可用，不回退到当日涨跌幅', async () => {
    renderReviewPage({
      success: true,
      dataSource: 'unavailable',
      unavailableReason: '技术指标不可用：最近 21 个应到交易日缺 2026-12-17。',
      data: {
        message: '技术指标不可用：最近 21 个应到交易日缺 2026-12-17。',
        data: {},
      },
    });

    const notice = await screen.findByTestId('review-technical-gap');
    expect(notice.textContent).toContain('缺 2026-12-17');
    expect(screen.getAllByText('不可用').length).toBeGreaterThan(0);
    expect(document.body.textContent).not.toContain('+2.00%');
    expect(document.body.textContent).toContain('区间涨跌不可用');
  });

  it('tech/batch real → 展示真实区间涨跌且不显示缺口提示', async () => {
    renderReviewPage({
      success: true,
      dataSource: 'real',
      data: {
        data: {
          '600519.SH': {
            symbol: '600519.SH',
            changeRange: 5.25,
            dataSource: 'real',
          },
        },
      },
    });

    await waitFor(() => expect(screen.getAllByText('+5.25%').length).toBeGreaterThan(0));
    expect(screen.queryByTestId('review-technical-gap')).toBeNull();
    expect(document.body.textContent).not.toContain('+2.00%');
  });
});
