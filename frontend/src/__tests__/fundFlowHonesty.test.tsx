// @vitest-environment jsdom
/**
 * FundFlowPage · 失败态诚实红线回归（E3 红绿双跑）
 *
 * 缺陷（改前实测）：/api/fund-flow/meta | industry | global 请求失败时，catch 只做
 * `setXxx(null)`，页面退到 `<EmptyState title="暂无数据" />`，用户会把「接口挂了」
 * 误读成「今天真的没有数据」——这是诚实红线违规。
 *
 * 本文件钉死两条契约：
 *   1. 任一端点失败 → 对应卡片出现 failed 提示，且该卡片内不出现「暂无数据」类空态文案；
 *   2. 端点正常返回空数据 → 原有空态保持，且不出现任何 failed 提示（证明没误伤真无数据）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import FundFlowPage from '../pages/FundFlowPage';

// ── 夹具：成功但「真空」的响应（与后端 /api/fund-flow/* 同形）────────────
const META_EMPTY = { activeProviders: [], keysConfigured: {} };
const INDUSTRY_EMPTY = {
  industries: [],
  count: 0,
  updateTime: '2026-12-13T00:00:00.000Z',
  dataSource: 'unavailable',
  asOf: null,
  note: '行业资金流：东方财富 push2 与腾讯板块排行两个真实源均不可达',
};
const GLOBAL_EMPTY = { indicators: [], dataSource: 'unavailable' };
const MARKET_OK = {
  tiers: { main: 1, superLarge: 1, large: 1, medium: 1, small: 1 },
  market: {
    tradeDate: '2026-12-12', totalTurnover: 1e11, risingStocks: 2000,
    fallingStocks: 2000, unchangedStocks: 100, limitUpCount: 10,
    limitDownCount: 5, totalStocks: 4100,
  },
  updateTime: '2026-12-12T07:00:00.000Z',
  source: 'eastmoney', asOf: '2026-12-12', asOfIsFallback: false,
};
const STOCK_EMPTY = { current: null, history: [], dataSource: 'unavailable' };

type Hit = { body?: unknown; status?: number; throws?: boolean };

/** 以 URL 片段为 key 打桩；throws:true 表示 fetch reject（网络层失败） */
const routeFetch = (routes: Record<string, Hit>) => {
  const fn = vi.fn(async (input: unknown) => {
    const url = String(input);
    for (const [key, hit] of Object.entries(routes)) {
      if (url.includes(key)) {
        if (hit.throws) throw new Error(`Network Error (${key})`);
        return {
          ok: (hit.status ?? 200) < 400,
          status: hit.status ?? 200,
          json: () => Promise.resolve({ success: true, data: hit.body }),
        } as unknown as Response;
      }
    }
    return {
      ok: false,
      status: 404,
      json: () => Promise.resolve({ success: false, error: 'Not found' }),
    } as unknown as Response;
  });
  vi.stubGlobal('fetch', fn);
  return fn;
};

/** 默认全块返回「真空」，只把被测端点替换成失败桩 */
const allEmpty = (overrides: Record<string, Hit> = {}): Record<string, Hit> => ({
  '/api/fund-flow/market': { body: MARKET_OK },
  '/api/fund-flow/meta': { body: META_EMPTY },
  '/api/fund-flow/industry': { body: INDUSTRY_EMPTY },
  '/api/fund-flow/global': { body: GLOBAL_EMPTY },
  '/api/fund-flow/': { body: STOCK_EMPTY },
  ...overrides,
});

const renderPage = () => render(<MemoryRouter><FundFlowPage /></MemoryRouter>);

beforeEach(() => {
  vi.stubGlobal('AbortController', globalThis.AbortController);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('FundFlowPage 失败态诚实红线：接口失败不得冒充「暂无数据」', () => {
  it('meta 返回 500 → meta 卡片显示请求失败，不显示「暂无诊断信息」空态', async () => {
    routeFetch(allEmpty({ '/api/fund-flow/meta': { status: 500 } }));
    renderPage();

    await waitFor(() => expect(screen.getByTestId('fund-flow-meta-failed')).toBeTruthy());
    const box = screen.getByTestId('fund-flow-meta-failed');
    expect(box.getAttribute('data-status')).toBe('failed');
    expect(box.textContent).toContain('请求失败');
    expect(box.textContent).not.toContain('暂无诊断信息');
  });

  it('industry 网络 reject → 行业卡片显示请求失败，不显示空态文案', async () => {
    routeFetch(allEmpty({ '/api/fund-flow/industry': { throws: true } }));
    renderPage();

    await waitFor(() => expect(screen.getByTestId('fund-flow-industry-failed')).toBeTruthy());
    const box = screen.getByTestId('fund-flow-industry-failed');
    expect(box.getAttribute('data-status')).toBe('failed');
    expect(box.textContent).toContain('请求失败');
    expect(box.textContent).not.toContain('行业资金流：数据源未取到');
    expect(box.textContent).not.toContain('暂无数据');
  });

  it('global 返回 500 → 外资卡片显示请求失败，不显示裸的「暂无数据」', async () => {
    routeFetch(allEmpty({ '/api/fund-flow/global': { status: 500 } }));
    renderPage();

    await waitFor(() => expect(screen.getByTestId('fund-flow-global-failed')).toBeTruthy());
    const box = screen.getByTestId('fund-flow-global-failed');
    expect(box.getAttribute('data-status')).toBe('failed');
    expect(box.textContent).toContain('请求失败');
    expect(box.textContent).not.toContain('暂无数据');
  });

  it('三端点均正常返回空数据 → 原空态保持，且不出现任何 failed 提示', async () => {
    routeFetch(allEmpty());
    renderPage();

    // 等行业卡片空态出现，证明取数已完成（而非停在 loading）
    await waitFor(() => expect(screen.getByText('行业资金流：数据源未取到')).toBeTruthy());
    expect(screen.getAllByText('暂无数据').length).toBeGreaterThan(0);
    expect(
      document.querySelector('[data-testid="api-status-notice"][data-status="failed"]'),
    ).toBeNull();
  });
});
