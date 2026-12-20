// @vitest-environment jsdom
/**
 * ScreenerPage 诚实契约回归测试
 *
 * 守卫的缺陷（改前实测）：
 *   后端 /api/screener/* 在「筛选字段在数据库中不存在」时返回
 *   `dataSource:'unavailable'` + `unsupportedFields` + `unavailableReason`，
 *   但页面把任何空结果都渲染成「未找到匹配股票 / 建议尝试放宽筛选条件」——
 *   用户读到的是「市场上没有符合条件的股票」，事实却是「这个字段根本不存在，
 *   条件无法评估」。把「取不到」说成「不存在」，是本项目点名的诚实红线违规。
 *
 * 本文件钉死三条契约：
 *   1. dataSource:'unavailable' → 不得出现「未找到匹配股票」「建议放宽条件」，
 *      必须透出 unavailableReason 并列出 unsupportedFields；
 *   2. dataSource:'real' + 0 条 → 空态文案保持原样（证明没误伤正常空态）；
 *   3. dataSource:'partial' → 必须明说「结果只反映了部分条件」并列出被跳过的字段。
 *
 * HTTP 恒 200 / success 恒 true —— 断言只认 dataSource，不认状态码。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import ScreenerPage from '../pages/ScreenerPage';

// ── 夹具：与后端 backend/src/api/screener.ts 的实际返回同形 ───────────────

/** 后端不可评估时的诚实信封（AND 语义含不支持字段） */
const TEMPLATE_UNAVAILABLE = {
  success: true,
  dataSource: 'unavailable',
  unavailableReason: '筛选字段 roe 在数据库中不存在，条件无法评估；空结果不代表「没有符合条件的股票」',
  data: {
    dataSource: 'unavailable',
    unavailableReason: '筛选字段 roe 在数据库中不存在，条件无法评估；空结果不代表「没有符合条件的股票」',
    unsupportedFields: ['roe'],
    template: { id: 'dividend_stocks', name: '高股息', nameEn: 'Dividend', description: '', category: 'income', icon: '💰' },
    stocks: [],
    pagination: { page: 1, pageSize: 100, totalCount: 0, totalPages: 0 },
  },
  timestamp: '2026-12-13T00:00:00.000Z',
};

/** 字段全部可评估、真实 0 结果：此时「未找到匹配股票」才是真话 */
const TEMPLATE_REAL_EMPTY = {
  success: true,
  dataSource: 'real',
  data: {
    dataSource: 'real',
    unsupportedFields: [],
    template: { id: 'value_stocks', name: '价值股', nameEn: 'Value', description: '', category: 'value', icon: '🏛️' },
    stocks: [],
    pagination: { page: 1, pageSize: 100, totalCount: 0, totalPages: 0 },
  },
  timestamp: '2026-12-13T00:00:00.000Z',
};

/** OR 语义下仍有可支持条件：结果只反映部分条件 */
const TEMPLATE_PARTIAL = {
  success: true,
  dataSource: 'partial',
  unavailableReason: '筛选字段 roe、dividend_yield 在数据库中不存在，对应条件已被跳过，结果仅反映其余条件',
  data: {
    dataSource: 'partial',
    unavailableReason: '筛选字段 roe、dividend_yield 在数据库中不存在，对应条件已被跳过，结果仅反映其余条件',
    unsupportedFields: ['roe', 'dividend_yield'],
    template: { id: 'income_or', name: '收益或成长', nameEn: 'Income or Growth', description: '', category: 'income', icon: '💰' },
    stocks: [],
    pagination: { page: 1, pageSize: 100, totalCount: 0, totalPages: 0 },
  },
  timestamp: '2026-12-13T00:00:00.000Z',
};

/** 基本面快照日与行情日错位：双时钟门控停用基本面字段 */
const TEMPLATE_FUNDAMENTAL_CLOCK = {
  success: true,
  dataSource: 'unavailable',
  unavailableReason:
    '基本面快照日 2026-12-16 与行情最新日 2026-12-18 不一致或无法核验，相关字段已停用；空结果不代表「没有符合条件的股票」',
  data: {
    dataSource: 'unavailable',
    unavailableReason:
      '基本面快照日 2026-12-16 与行情最新日 2026-12-18 不一致或无法核验，相关字段已停用；空结果不代表「没有符合条件的股票」',
    unsupportedFields: ['roe'],
    fundamentalFreshness: {
      quotesLatestDate: '2026-12-18',
      fundamentalsAsOf: '2026-12-16',
      fundamentalsStatus: 'mismatch',
    },
    template: { id: 'value_stocks', name: '价值股', nameEn: 'Value', description: '', category: 'value', icon: '🏛️' },
    stocks: [],
    pagination: { page: 1, pageSize: 100, totalCount: 0, totalPages: 0 },
  },
  timestamp: '2026-12-20T00:00:00.000Z',
};

// ── fetch 桩 ────────────────────────────────────────────────────────────

type Hit = { body?: unknown; status?: number };

const routeFetch = (routes: Record<string, Hit>) => {
  const fn = vi.fn(async (input: unknown) => {
    const url = String(input);
    for (const [key, hit] of Object.entries(routes)) {
      if (url.includes(key)) {
        return {
          ok: (hit.status ?? 200) < 400,
          status: hit.status ?? 200,
          json: () => Promise.resolve(hit.body ?? {}),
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

/**
 * 全市场列表端点一律回空：让页面只能靠模板端点的诚实字段决定空态怎么说。
 * （若 /api/stocks 有数据，改前的页面会渲染一整屏股票，掩盖不了「未找到匹配股票」这句谎话。）
 */
const baseRoutes = (template: Hit) => ({
  '/api/screener/templates/': template,
  '/api/stocks': { body: { success: true, data: { stocks: [] } } },
  '/api/market/top-gainers': { body: { success: true, data: { topGainers: [] } } },
  '/api/market/top-losers': { body: { success: true, data: { topLosers: [] } } },
  '/api/tech/batch': { body: { success: true, data: { data: {} } } },
  '/api/ai/gems': { body: { success: true, data: { gems: [] } } },
});

const renderPage = (templateId = 'dividend_stocks') =>
  render(
    <MemoryRouter initialEntries={[`/screener?template=${templateId}`]}>
      <ScreenerPage />
    </MemoryRouter>,
  );

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ── 场景一：unavailable —— 绝不能说「未找到匹配股票」────────────────────

describe("dataSource:'unavailable' —— 条件无法评估，不得说成「没有符合条件的股票」", () => {
  let fetchMock: ReturnType<typeof routeFetch>;
  beforeEach(() => {
    fetchMock = routeFetch(baseRoutes({ body: TEMPLATE_UNAVAILABLE }));
  });

  it('页面必须真的请求了模板端点（否则诚实字段根本进不来）', async () => {
    renderPage();
    await waitFor(() => {
      const called = fetchMock.mock.calls.some(([u]) =>
        String(u).includes('/api/screener/templates/dividend_stocks/run'),
      );
      expect(called).toBe(true);
    });
  });

  it('不得出现「未找到匹配股票」与「建议放宽筛选条件」', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByTestId('screener-unavailable')).toBeTruthy());

    const body = document.body.textContent ?? '';
    expect(body).not.toContain('未找到匹配股票');
    expect(body).not.toContain('建议尝试放宽筛选条件');
  });

  it('必须透出后端 unavailableReason，并列出无法评估的字段 roe', async () => {
    renderPage();
    await waitFor(() => expect(screen.getByTestId('screener-unavailable')).toBeTruthy());

    const panel = screen.getByTestId('screener-unavailable');
    expect(panel.textContent).toContain('筛选字段 roe 在数据库中不存在');
    expect(panel.textContent).toContain('roe');
    expect(panel.textContent).toContain('无法评估');
  });
});

// ── 场景二：real + 0 条 —— 正常空态不许被误伤 ───────────────────────────

describe("dataSource:'real' + 0 条 —— 空态文案保持原样", () => {
  beforeEach(() => {
    routeFetch(baseRoutes({ body: TEMPLATE_REAL_EMPTY }));
  });

  it('仍然显示「未找到匹配股票」，且不出现不可评估面板', async () => {
    renderPage('value_stocks');
    await waitFor(() => expect(document.body.textContent).toContain('未找到匹配股票'));

    expect(document.body.textContent).toContain('建议尝试放宽筛选条件');
    expect(screen.queryByTestId('screener-unavailable')).toBeNull();
    expect(screen.queryByTestId('screener-partial')).toBeNull();
  });
});

// ── 场景三：partial —— 结果只反映部分条件 ───────────────────────────────

describe("dataSource:'partial' —— 必须明说结果不完整", () => {
  beforeEach(() => {
    routeFetch(baseRoutes({ body: TEMPLATE_PARTIAL }));
  });

  it('提示「结果只反映了部分条件」并列出被跳过的字段', async () => {
    renderPage('income_or');
    await waitFor(() => expect(screen.getByTestId('screener-partial')).toBeTruthy());

    const banner = screen.getByTestId('screener-partial');
    expect(banner.textContent).toContain('部分条件');
    expect(banner.textContent).toContain('roe');
    expect(banner.textContent).toContain('dividend_yield');
    expect(banner.textContent).toContain('在数据库中不存在');
  });

  it('partial 下空结果同样不得说成「未找到匹配股票」', async () => {
    renderPage('income_or');
    await waitFor(() => expect(screen.getByTestId('screener-partial')).toBeTruthy());

    expect(document.body.textContent).not.toContain('未找到匹配股票');
  });
});

// ── 场景四：基本面双时钟错位 —— 显示两张表日期并停用基本面字段 ─────────────

describe('基本面快照日与行情日错位 —— 页面必须显示两张表日期和原因', () => {
  beforeEach(() => {
    routeFetch(baseRoutes({ body: TEMPLATE_FUNDAMENTAL_CLOCK }));
  });

  it('显示 2026-12-16 / 2026-12-18 与不可用字段，不说「未找到匹配股票」', async () => {
    renderPage('value_stocks');
    await waitFor(() => expect(screen.getByTestId('screener-unavailable')).toBeTruthy());

    const panel = screen.getByTestId('screener-unavailable');
    expect(panel.textContent).toContain('2026-12-16');
    expect(panel.textContent).toContain('2026-12-18');
    expect(panel.textContent).toContain('roe');

    const body = document.body.textContent ?? '';
    expect(body).not.toContain('未找到匹配股票');
    expect(body).not.toContain('建议尝试放宽筛选条件');
  });
});
