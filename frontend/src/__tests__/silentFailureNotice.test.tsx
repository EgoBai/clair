// @vitest-environment jsdom
/**
 * E3 红绿双跑 —— 「取数失败」不得被误读成「没有数据」
 *
 * 守卫的缺陷（改前实测）：
 *   1. WatchlistPage.fetchQuotes 的 catch 完全静默：行情接口 reject/500 后
 *      quotes 保持 {}，页面看起来就是「这些股票没有行情」。
 *   2. RadarPage.fetchData 的 catch（非展示分支）只 setGems([]) 等清空状态，
 *      而同函数的空数据分支已经 message.error('数据加载失败')——异常比空数据
 *      更安静，用户看到的是「没有潜力股」而不是「取数失败」。
 *
 * 契约：失败态必须显式提示，且失败提示不得在正常/真空态出现。
 * 展示模式（VITE_SHOWCASE=1）分支不在本文件改动范围内，仅做不回归断言。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { message } from 'antd';

import WatchlistPage from '../pages/WatchlistPage';
import RadarPage from '../pages/RadarPage';

const WATCHLIST_KEY = 'astock_watchlist_v2';

function seedWatchlist() {
  localStorage.setItem(
    WATCHLIST_KEY,
    JSON.stringify([
      {
        id: 'default',
        name: '默认分组',
        isDefault: true,
        stocks: [
          { symbol: '600519', name: '贵州茅台', market: 'SH', sortIndex: 0, groupId: 'default' },
        ],
      },
    ]),
  );
}

type Hit = { status?: number; body?: unknown; reject?: boolean };

/** 按 URL 子串路由 fetch；未命中一律 404。 */
function routeFetch(routes: Record<string, Hit>) {
  const fn = vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url.includes('/api/alerts')) {
      return {
        ok: true,
        status: 200,
        json: () => Promise.resolve({ success: true, data: { alerts: [] } }),
      } as unknown as Response;
    }
    for (const [key, hit] of Object.entries(routes)) {
      if (!url.includes(key)) continue;
      if (hit.reject) throw new Error('TypeError: Failed to fetch');
      const status = hit.status ?? 200;
      return {
        ok: status < 400,
        status,
        json: () => Promise.resolve(hit.body ?? {}),
      } as unknown as Response;
    }
    return {
      ok: false,
      status: 404,
      json: () => Promise.resolve({ success: false, error: 'Not found' }),
    } as unknown as Response;
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

beforeEach(() => {
  localStorage.clear();
  vi.stubEnv('VITE_SHOWCASE', '0'); // 强制非展示模式
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('WatchlistPage · 行情批量接口失败必须显式提示', () => {
  it('HTTP 500 → 页面出现行情获取失败提示（不是「没行情」）', async () => {
    routeFetch({ '/api/stocks/batch/quotes': { status: 500 } });
    seedWatchlist();

    render(
      <MemoryRouter initialEntries={['/watchlist']}>
        <WatchlistPage />
      </MemoryRouter>,
    );

    const notice = await screen.findByTestId('watchlist-quotes-notice', {}, { timeout: 5000 });
    expect(notice.textContent).toContain('行情获取失败');
    expect(notice.textContent).toContain('空白不代表');
  });

  it('fetch reject → 同样出现失败提示', async () => {
    routeFetch({ '/api/stocks/batch/quotes': { reject: true } });
    seedWatchlist();

    render(
      <MemoryRouter initialEntries={['/watchlist']}>
        <WatchlistPage />
      </MemoryRouter>,
    );

    const notice = await screen.findByTestId('watchlist-quotes-notice', {}, { timeout: 5000 });
    expect(notice.textContent).toContain('行情获取失败');
  });

  it('成功返回行情 → 不得出现失败提示（失败态与正常态可分辨）', async () => {
    routeFetch({
      '/api/stocks/batch/quotes': {
        status: 200,
        body: {
          success: true,
          data: {
            stocks: [
              { symbol: '600519', name: '贵州茅台', latestQuote: { closePrice: 1500, changePercent: 1.2 } },
            ],
          },
        },
      },
    });
    seedWatchlist();

    render(
      <MemoryRouter initialEntries={['/watchlist']}>
        <WatchlistPage />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.queryByText('贵州茅台')).not.toBeNull());
    expect(screen.queryByTestId('watchlist-quotes-notice')).toBeNull();
  });
});

describe('RadarPage · /api/ai/gems 异常必须 message.error', () => {
  it('非展示模式 fetch reject → message.error("数据加载失败") 被调用', async () => {
    routeFetch({ '/api/ai/gems': { reject: true } });
    const errorSpy = vi.spyOn(message, 'error').mockImplementation(() => undefined as never);

    render(
      <MemoryRouter initialEntries={['/radar']}>
        <RadarPage />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(errorSpy).toHaveBeenCalledWith('数据加载失败');
    }, { timeout: 5000 });
  });

  it('展示模式 reject → 仍走演示数据，且不弹失败提示（不回归）', async () => {
    vi.stubEnv('VITE_SHOWCASE', '1');
    routeFetch({ '/api/ai/gems': { reject: true } });
    const errorSpy = vi.spyOn(message, 'error').mockImplementation(() => undefined as never);

    render(
      <MemoryRouter initialEntries={['/radar']}>
        <RadarPage />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(screen.getAllByText('演示数据').length).toBeGreaterThan(0);
    }, { timeout: 5000 });
    expect(errorSpy).not.toHaveBeenCalledWith('数据加载失败');
  });
});
