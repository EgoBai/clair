// @vitest-environment jsdom
/**
 * 静默失败收尾回归测试（DiscoverPage 资讯 / ScreenerPage 技术指标）
 *
 * 守卫的缺陷（改前实测）：
 *   1. DiscoverPage `/api/news` 的 `.catch(() => {})` 把失败吞掉，news 为空数组时
 *      整块 `{news.length > 0 && (...)}` 直接消失——用户看到的是「没有任何资讯」，
 *      事实却是「资讯请求失败了」。失败态与「无资讯」无法分辨。
 *   2. ScreenerPage `/api/tech/batch` 的 `catch { // Silent fail }` 把整批技术指标
 *      失败吞掉，表格里 5日/20日/MA偏离/RSI 渲染为「—」，与「该股真的没有指标」
 *      完全同形，用户无法分辨。
 *
 * 本文件钉死：
 *   - 资讯请求 reject / HTTP 500 / 后端 dataSource:'unavailable' 时，页面必须出现
 *     明确的资讯获取失败提示（含「不代表无资讯」语义），且不得与成功态混淆；
 *   - 技术指标批次 reject 时，页面必须出现技术指标获取失败提示，说明「—」不等于无指标；
 *   - 技术指标批次成功时不得出现该失败提示（防止误伤）。
 *
 * 另附：验证 insight / pulse 的 catch 确实会落到页面既有空态文案（回归锁，不需要改实现）。
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import React from 'react';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import DiscoverPage from '../pages/DiscoverPage';
import ScreenerPage from '../pages/ScreenerPage';

// DiscoverPage 挂载的 MarketBreadthSection 会经 axios 请求 /api/breadth/current；
// 本文件只桩了 global.fetch，真实 XHR 失败会排入 1s/2s 重试定时器并在测试收尾后打日志，
// 触发 Vitest worker teardown 的 onUserConsoleLog 竞态。此处用固定数据隔离该区块。
vi.mock('../services/breadthService', () => ({
  default: {
    getCurrent: () => Promise.resolve({
      timestamp: 0, advancing: 0, declining: 0, unchanged: 0, totalStocks: 0,
      advanceDeclineRatio: 0, newHighs: null, newLows: null, upVolume: 0, downVolume: 0,
      volumeRatio: 0, marketSentiment: 'neutral', sentimentScore: 0,
    }),
    getHistory: () => Promise.resolve({ data: [], period: '5d' }),
    getMcClellan: () => Promise.resolve({ value: 0, signal: 'neutral', trend: 'flat' }),
    getSectors: () => Promise.resolve([]),
  },
}));

// ── fetch 桩 ────────────────────────────────────────────────────────────

type Hit = { body?: unknown; status?: number; reject?: boolean };

const stubFetch = (routes: Array<[string, Hit]>) => {
  const fn = vi.fn(async (input: unknown) => {
    const url = String(input);
    for (const [key, hit] of routes) {
      if (url.includes(key)) {
        if (hit.reject) throw new TypeError('Failed to fetch');
        const status = hit.status ?? 200;
        const payload = hit.body ?? {};
        const text = JSON.stringify(payload);
        return {
          ok: status < 400,
          status,
          json: () => Promise.resolve(payload),
          text: () => Promise.resolve(text),
        } as unknown as Response;
      }
    }
    return {
      ok: false,
      status: 404,
      json: () => Promise.resolve({ success: false, error: 'Not found' }),
      text: () => Promise.resolve('{"success":false,"error":"Not found"}'),
    } as unknown as Response;
  });
  vi.stubGlobal('fetch', fn);
  return fn;
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ── DiscoverPage：实时资讯失败不得消失 ──────────────────────────────────

const discoverBaseRoutes = (news: Hit): Array<[string, Hit]> => [
  ['/api/news', news],
  ['/api/market/indices', { body: { success: true, data: { indices: [] } } }],
  ['/api/sectors/momentum', { body: { success: true, data: { sectors: [] } } }],
  ['/api/market/summary', { status: 500, body: { success: false, error: 'boom' } }],
  ['/api/ai/market-insight', { reject: true }],
  ['/api/ai/market-insight-llm', { reject: true }],
  ['/api/ai/market-pulse', { reject: true }],
];

const renderDiscover = () =>
  render(
    <MemoryRouter initialEntries={['/']}>
      <DiscoverPage />
    </MemoryRouter>,
  );

describe('DiscoverPage · 资讯失败不得冒充「没有资讯」', () => {
  it('GET /api/news 网络层 reject → 页面出现资讯获取失败提示', async () => {
    stubFetch(discoverBaseRoutes({ reject: true }));
    renderDiscover();

    await waitFor(
      () => expect(screen.getByTestId('discover-news-failed')).toBeTruthy(),
      { timeout: 8000 },
    );
    const text = screen.getByTestId('discover-news-failed').textContent ?? '';
    expect(text).toContain('资讯获取失败');
    expect(text).toContain('不代表');
  }, 15000);

  it('GET /api/news HTTP 500 → 同样出现资讯获取失败提示', async () => {
    stubFetch(discoverBaseRoutes({ status: 500, body: { success: false, error: 'news upstream down' } }));
    renderDiscover();

    await waitFor(
      () => expect(screen.getByTestId('discover-news-failed')).toBeTruthy(),
      { timeout: 8000 },
    );
    expect(screen.getByTestId('discover-news-failed').textContent).toContain('资讯获取失败');
  }, 15000);

  it("GET /api/news 200 但后端标注 dataSource:'unavailable' → 也不能显示成「无资讯」", async () => {
    stubFetch(
      discoverBaseRoutes({
        body: {
          success: true,
          dataSource: 'unavailable',
          data: { items: [], dataSource: 'unavailable', message: '东方财富快讯源暂不可用' },
        },
      }),
    );
    renderDiscover();

    await waitFor(
      () => expect(screen.getByTestId('discover-news-failed')).toBeTruthy(),
      { timeout: 8000 },
    );
  }, 15000);

  it('GET /api/news 成功且有数据 → 正常渲染资讯，不出现失败提示', async () => {
    stubFetch(
      discoverBaseRoutes({
        body: {
          success: true,
          dataSource: 'real',
          data: [
            {
              title: '两市成交额连续放大',
              sentiment: 'positive',
              time: '2026-12-14 09:30:00',
              url: 'https://example.com/news/1',
            },
          ],
        },
      }),
    );
    renderDiscover();

    await waitFor(
      () => expect(document.body.textContent).toContain('两市成交额连续放大'),
      { timeout: 8000 },
    );
    expect(document.body.textContent).toContain('2026-12-14');
    expect(screen.queryByTestId('discover-news-failed')).toBeNull();
  }, 15000);

  it('后端 publishTime 优先于旧 Worker 的 time 字段显示日期', async () => {
    stubFetch(
      discoverBaseRoutes({
        body: {
          success: true,
          dataSource: 'real',
          data: [{
            title: '后端时间字段资讯',
            sentiment: 'neutral',
            publishTime: '2026-12-14T01:30:00.000Z',
            time: '2025-01-01 00:00:00',
            url: 'https://example.com/news/backend-time',
          }],
        },
      }),
    );
    renderDiscover();

    await waitFor(() => expect(document.body.textContent).toContain('后端时间字段资讯'), { timeout: 8000 });
    expect(document.body.textContent).toContain('2026-12-14');
    expect(document.body.textContent).not.toContain('2025-01-01');
  }, 15000);

  it('资讯没有有效日期时明确显示未知日期', async () => {
    stubFetch(
      discoverBaseRoutes({
        body: {
          success: true,
          dataSource: 'real',
          data: [{
            title: '未知日期资讯',
            sentiment: 'neutral',
            publishTime: null,
            url: 'https://example.com/news/unknown-time',
          }],
        },
      }),
    );
    renderDiscover();

    await waitFor(() => expect(document.body.textContent).toContain('未知日期资讯'), { timeout: 8000 });
    expect(document.body.textContent).toContain('未知日期');
  }, 15000);
});

describe('DiscoverPage · insight / pulse 的 catch 确实落到既有空态文案', () => {
  it('market-insight 与 market-pulse 均 reject → 页面出现两条既有「暂不可用」文案', async () => {
    stubFetch(discoverBaseRoutes({ body: { success: true, data: [] } }));
    renderDiscover();

    await waitFor(
      () => {
        const body = document.body.textContent ?? '';
        expect(body).toContain('AI 市场解读暂不可用，请稍后重试');
        expect(body).toContain('行情诊脉暂不可用，请稍后重试');
      },
      { timeout: 8000 },
    );
  }, 15000);
});

// ── ScreenerPage：技术指标批次失败不得静默 ──────────────────────────────

const STOCK_FIXTURE = {
  symbol: '600519.SH',
  name: '贵州茅台',
  industry: '白酒',
  price: 1500.5,
  changePercent: 1.2,
  turnoverRate: 0.5,
  marketCap: 188000000,
  pe: 25,
  pb: 8,
};

const screenerRoutes = (tech: Hit): Array<[string, Hit]> => [
  ['/api/stocks', { body: { success: true, data: { stocks: [STOCK_FIXTURE] } } }],
  ['/api/tech/batch', tech],
  ['/api/market/top-gainers', { body: { success: true, data: { topGainers: [] } } }],
  ['/api/market/top-losers', { body: { success: true, data: { topLosers: [] } } }],
  ['/api/ai/gems', { body: { success: true, data: { gems: [] } } }],
];

const renderScreener = () =>
  render(
    <MemoryRouter initialEntries={['/screener']}>
      <ScreenerPage />
    </MemoryRouter>,
  );

describe('ScreenerPage · 技术指标批次失败必须可见', () => {
  it('POST /api/tech/batch reject → 页面出现技术指标获取失败提示，说明「—」不代表无指标', async () => {
    stubFetch(screenerRoutes({ reject: true }));
    renderScreener();

    await waitFor(
      () => expect(screen.getByTestId('screener-tech-failed')).toBeTruthy(),
      { timeout: 8000 },
    );
    const text = screen.getByTestId('screener-tech-failed').textContent ?? '';
    expect(text).toContain('技术指标');
    expect(text).toContain('失败');
    expect(text).toContain('—');
    expect(text).toContain('不代表');
  }, 15000);

  it('POST /api/tech/batch 成功 → 不出现技术指标失败提示（防误伤）', async () => {
    stubFetch(
      screenerRoutes({
        body: {
          success: true,
          dataSource: 'real',
          data: {
            data: {
              '600519.SH': { change5d: 1.2, change20d: 2.3, maDeviation: 0.5, rsi14: 55 },
            },
          },
        },
      }),
    );
    renderScreener();

    await waitFor(
      () => {
        const called = (globalThis.fetch as unknown as ReturnType<typeof vi.fn>).mock.calls.some(([u]) =>
          String(u).includes('/api/tech/batch'),
        );
        expect(called).toBe(true);
      },
      { timeout: 8000 },
    );
    // 等批次响应落地后再断言
    await waitFor(() => expect(document.body.textContent).toContain('55'), { timeout: 8000 });
    expect(screen.queryByTestId('screener-tech-failed')).toBeNull();
  }, 15000);
});
