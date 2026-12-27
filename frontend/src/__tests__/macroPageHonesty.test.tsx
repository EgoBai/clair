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
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import MacroPage from '../pages/MacroPage';
import { clearNotDeployed } from '../services/apiGateway';
import { getPageDataSource } from '../utils/pageDataSource';

type Hit = { body?: unknown; status?: number; throws?: boolean; dataSource?: string; notes?: Record<string, string> };

/** 只桩宏观端点；其余一律 404，避免测试里误打到真实网络。 */
const macroFetch = (hit: Hit) => {
  const fn = vi.fn(async (input: unknown) => {
    const url = String(input);
    if (url.includes('/api/macro/overview')) {
      if (hit.throws) throw new Error(`Network Error (${url})`);
      return {
        ok: (hit.status ?? 200) < 400,
        status: hit.status ?? 200,
        json: () => Promise.resolve({ success: true, data: hit.body, dataSource: hit.dataSource, notes: hit.notes }),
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
const ZERO_CARD = {
  label: '上涨家数', valueText: '0', unit: '只', direction: 'down', deltaText: '0%', series: [2, 0], available: true,
};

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
    await waitFor(() => expect(getPageDataSource()).toBe('unavailable'));
  });
});

describe('MacroPage：真实空数据不得被误报为失败', () => {
  it('接口 200 + 空数据 → 保持空态，但不出现任何失败提示', async () => {
    macroFetch({ body: EMPTY_DATA });
    renderPage();

    // 加载结束：空数据时标题旁仍有「数据未接入」标记
    await waitFor(() => expect(screen.getByText('数据未接入')).toBeTruthy());

    await waitFor(() => expect(getPageDataSource()).toBe('unavailable'));
    expect(screen.queryByTestId('api-status-notice')).toBeNull();
    expect(screen.queryByText(/宏观数据获取失败/)).toBeNull();
  });
});

describe('MacroPage · 指标和数据来源', () => {
  it('partial 按块列出缺口，保留可用卡片、合法零和回退交易日', async () => {
    macroFetch({
      dataSource: 'partial',
      body: {
        ...EMPTY_DATA,
        core: [ZERO_CARD, { ...ZERO_CARD, label: '涨停家数', valueText: '不可用', available: false, series: [] }],
        blockDataSource: { core: 'real', coreSectors: 'unavailable', trend24: 'unavailable', rates: 'unavailable', calendar: 'unavailable' },
        asOf: '2026-12-25', asOfIsFallback: true, asOfNote: '非交易日，已回退至最近交易日',
      },
      notes: {
        core: '本地行情库合成', coreSectors: '当日板块缺失', trend24: 'CPI/PPI 数据源未接入',
        rates: '利率与流动性数据源未接入', calendar: '宏观日历数据源未接入',
      },
    });
    renderPage();
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('部分可用');
    expect(alert.textContent).toContain('当日板块缺失');
    expect(alert.textContent).toContain('CPI/PPI 数据源未接入');
    expect(alert.textContent).toContain('利率与流动性数据源未接入');
    expect(alert.textContent).toContain('宏观日历数据源未接入');
    expect(alert.textContent).not.toContain('本地行情库合成');
    expect(screen.getByText(/本地行情库合成/)).toBeTruthy();
    expect(screen.getByText(/2026-12-25/)).toBeTruthy();
    expect(screen.getByText(/非交易日，已回退至最近交易日/)).toBeTruthy();
    expect(screen.getByText('上涨家数')).toBeTruthy();
    expect(screen.getByText('0')).toBeTruthy();
    expect(screen.getByText('不可用')).toBeTruthy();
    await waitFor(() => expect(getPageDataSource()).toBe('partial'));
  });

  it('完整响应渲染卡片、趋势和表格，不被 ok 提示分支吞掉', async () => {
    macroFetch({
      dataSource: 'real',
      body: {
        core: [ZERO_CARD], trend24: [{ month: '2026-11', cpi: 0, ppi: 0.1 }],
        rates: [{ name: '利率样本', current: 0, change: 0, unit: '%' }],
        calendar: [{ id: 'a', date: '2026-12-28', name: '披露样本', importance: 'low', previous: 0, forecast: 0 }],
      },
    });
    renderPage();
    expect(await screen.findByText('上涨家数')).toBeTruthy();
    expect(screen.getByText(/CPI vs PPI/)).toBeTruthy();
    expect(screen.getByText('利率样本')).toBeTruthy();
    expect(screen.getByText('披露样本')).toBeTruthy();
    expect(screen.queryByRole('alert')).toBeNull();
    await waitFor(() => expect(getPageDataSource()).toBe('real'));
  });

  it('仅有部分表格数据时，保留 0 并明确区分缺失值，不依赖核心卡片', async () => {
    macroFetch({
      body: {
        dataSource: 'partial',
        rates: [{ name: '利率样本', current: 0, change: null, unit: '%' }],
        calendar: [{ id: 'b', name: '日历样本', previous: 0, unit: '%' }],
        blockDataSource: { core: 'unavailable' },
      },
    });
    renderPage();
    expect((await screen.findByRole('alert')).textContent).toContain('核心指标暂无数据');
    expect(screen.queryByText('数据未接入')).toBeNull();
    expect(screen.getByText('利率样本').closest('tr')?.textContent).toBe('利率样本0.00%—');
    const event = screen.getByText('日历样本').closest('tr');
    expect(event?.textContent).toContain('0 %—');
    await waitFor(() => expect(getPageDataSource()).toBe('partial'));
  });

  it('unavailable 时仅显示缺数原因，不能因存在占位卡片而广播 real', async () => {
    macroFetch({
      dataSource: 'unavailable',
      body: { ...EMPTY_DATA, core: [{ ...ZERO_CARD, valueText: '不可用', available: false }], blockDataSource: { core: 'unavailable' } },
      notes: { core: '本地行情库无当日数据' },
    });
    renderPage();
    const notice = await screen.findByTestId('api-status-notice');
    expect(notice.getAttribute('data-status')).toBe('unavailable');
    expect(notice.textContent).toContain('本地行情库无当日数据');
    expect(screen.queryByText('上涨家数')).toBeNull();
    await waitFor(() => expect(getPageDataSource()).toBe('unavailable'));
  });
});
