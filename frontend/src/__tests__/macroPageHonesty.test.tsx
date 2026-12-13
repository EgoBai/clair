// @vitest-environment jsdom
/**
 * MacroPage 诚实数据回归测试（E3 红绿双跑）
 *
 * 守卫的缺陷（改前实测）：
 *   `/api/macro/overview` reject / 5xx 时，MacroPage 只在 catch 里 logger.warn
 *   然后保持空态。生产构建 drop_console 会连 logger 一起删掉，于是用户看到
 *   「整页宏观卡片空白 + 零提示」，把「接口挂了」误读成「没有宏观数据」。
 *
 * 本文件钉死两条契约：
 *   1. 取数失败（网络 reject / HTTP 500）→ 必须出现用户可见的失败提示，且判别为 failed；
 *   2. 接口连通但数据为空 → 不得出现失败提示（真无数据 ≠ 取数失败，不能误伤）。
 * 两条都不允许注入演示数据。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import MacroPage from '../pages/MacroPage';
import { clearNotDeployed } from '../services/apiGateway';

type Hit = { body?: unknown; status?: number; throws?: boolean };

/** 只桩宏观端点；其余一律 404，避免测试里误打到真实网络。 */
const macroFetch = (hit: Hit) => {
  const fn = vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url.includes('/api/macro/overview')) {
      if (hit.throws) throw new Error(`Network Error (${url})`);
      return {
        ok: (hit.status ?? 200) < 400,
        status: hit.status ?? 200,
        json: () => Promise.resolve({ success: true, data: hit.body }),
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
};

/** 接口连通、结构完整但没有任何数据 —— 真实空态，不是失败 */
const EMPTY_DATA = { core: [], trend24: [], rates: [], calendar: [] };

const renderPage = () =>
  render(
    <MemoryRouter>
      <MacroPage />
    </MemoryRouter>,
  );

beforeEach(() => {
  clearNotDeployed();
  vi.stubGlobal('AbortController', globalThis.AbortController);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  clearNotDeployed();
});

describe('MacroPage：取数失败必须用户可见（诚实红线）', () => {
  it('网络层 reject → 显示失败提示，形态为 failed，不说「暂无数据」', async () => {
    macroFetch({ throws: true });
    renderPage();

    await waitFor(() => expect(screen.getByTestId('api-status-notice')).toBeTruthy());

    const notice = screen.getByTestId('api-status-notice');
    expect(notice.getAttribute('data-status')).toBe('failed');
    expect(notice.textContent).toContain('请求失败');
    expect(notice.textContent).toContain('宏观数据获取失败');
    expect(notice.textContent).not.toContain('暂无数据');
  });

  it('HTTP 500 → 同样显示失败提示，不能是空白页', async () => {
    macroFetch({ status: 500 });
    renderPage();

    await waitFor(() => expect(screen.getByTestId('api-status-notice')).toBeTruthy());

    const notice = screen.getByTestId('api-status-notice');
    expect(notice.getAttribute('data-status')).toBe('failed');
    expect(notice.textContent).toContain('宏观数据获取失败');
    expect(notice.textContent).toContain('HTTP 500');
  });
});

describe('MacroPage：真实空数据不得被误报为失败', () => {
  it('接口 200 + 空数据 → 保持空态，但不出现任何失败提示', async () => {
    macroFetch({ body: EMPTY_DATA });
    renderPage();

    // 加载结束：空数据时标题旁仍有「数据未接入」标记
    await waitFor(() => expect(screen.getByText('数据未接入')).toBeTruthy());

    expect(screen.queryByTestId('api-status-notice')).toBeNull();
    expect(screen.queryByText(/宏观数据获取失败/)).toBeNull();
  });
});
