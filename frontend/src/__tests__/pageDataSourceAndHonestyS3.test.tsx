/**
 * S2 / S3 回归测试：H7 useSyncPageDataSource + PortfolioPage/RiskCenterPage 去硬编码红绿
 * + 业务页 dataSource/ApiStatusNotice 诚实提示与全站主要页面 H7 覆盖
 */
import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import FloatingChat from '../components/AI/FloatingChat';
import MacroPage from '../pages/MacroPage';
import NorthBoundPage from '../pages/NorthBoundPage';

import {
  getPageDataSource,
  setPageDataSource,
  statusToDataSource,
  useSyncPageDataSource,
} from '../utils/pageDataSource';

const Probe: React.FC<{ source: string | null | undefined }> = ({ source }) => {
  useSyncPageDataSource(source);
  return <div>probe</div>;
};

describe('S2 · useSyncPageDataSource 与 statusToDataSource', () => {
  afterEach(() => {
    cleanup();
    setPageDataSource(null);
  });

  it('挂载同步、变更更新、卸载自动清空为 null', () => {
    const { rerender, unmount } = render(<Probe source="unavailable" />);
    expect(getPageDataSource()).toBe('unavailable');

    rerender(<Probe source="partial" />);
    expect(getPageDataSource()).toBe('partial');

    rerender(<Probe source="real" />);
    expect(getPageDataSource()).toBe('real');

    unmount();
    expect(getPageDataSource()).toBeNull();
  });

  it('statusToDataSource 将 ApiStatus 准确映射到 dataSource', () => {
    expect(statusToDataSource({ kind: 'ok' })).toBe('real');
    expect(statusToDataSource({ kind: 'unavailable' })).toBe('unavailable');
    expect(statusToDataSource({ kind: 'failed' })).toBe('unavailable');
    expect(statusToDataSource({ kind: 'not-deployed' })).toBe('unavailable');
    expect(statusToDataSource(null)).toBeNull();
  });
});

describe('S3 · 色值清零与 16 核心页面 H7 覆盖契约', () => {
  const pagesDir = resolve(__dirname, '../pages');

  it('PortfolioPage 与 RiskCenterPage 不再包含硬编码 #ef4444 / #22c55e 及缺值假 0 兜底', () => {
    for (const file of ['PortfolioPage.tsx', 'RiskCenterPage.tsx']) {
      const content = readFileSync(resolve(pagesDir, file), 'utf8');
      expect(content, `${file} 仍含硬编码 #ef4444/#22c55e`).not.toMatch(/#ef4444|#22c55e/i);
    }
    const portfolio = readFileSync(resolve(pagesDir, 'PortfolioPage.tsx'), 'utf8');
    expect(portfolio).not.toContain('${value ?? 0}%');
    const risk = readFileSync(resolve(pagesDir, 'RiskCenterPage.tsx'), 'utf8');
    expect(risk).not.toContain('h.currentPrice || h.costPrice || 0');
    expect(risk).not.toContain('returns[i] ?? 0');
  });

  it('16 个核心业务/研究页面均接入 useSyncPageDataSource 或 setPageDataSource', () => {
    const targetPages = [
      'PortfolioPage.tsx',
      'RiskCenterPage.tsx',
      'RadarPage.tsx',
      'SectorDetailPage.tsx',
      'StockComparePage.tsx',
      'IndustryMapPage.tsx',
      'WatchlistPage.tsx',
      'WatchlistHubPage.tsx',
      'BacktestPage.tsx',
      'LockupCalendarPage.tsx',
      'MacroPage.tsx',
      'NorthBoundPage.tsx',
      'TopTradersPage.tsx',
      'DiscoverPage.tsx',
      'ScreenerPage.tsx',
      'FinancialsPage.tsx',
    ];
    for (const file of targetPages) {
      const content = readFileSync(resolve(pagesDir, file), 'utf8');
      expect(content, `${file} 未接入 H7 页面数据可用性广播`).toMatch(
        /useSyncPageDataSource|setPageDataSource/,
      );
    }
  });
});

describe('S3 · 业务页诚实提示与 H7 广播', () => {
  beforeEach(() => {
    localStorage.clear();
    setPageDataSource(null);
  });

  afterEach(() => {
    cleanup();
    setPageDataSource(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    {
      path: '/macro', Page: MacroPage,
      data: { core: [{ label: '上涨家数', valueText: '0', unit: '只', series: [2, 0] }] },
      message: '利率数据源未接入',
    },
    {
      path: '/north-bound', Page: NorthBoundPage,
      data: { holdings: [{ ticker: '600519.SH', name: '样本股', holdMarketCap: 0 }] },
      message: '本次未取得沪深股通成交额',
    },
  ])('$path 有数据但 partial 时，AI 请求只注入一次部分可用约束，离页清空', async ({ path, Page, data, message }) => {
    const requests: Array<{ context: Array<{ role: string; content: string }> }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === `/api${path}/overview`) {
        return Response.json({ success: true, dataSource: 'partial', data, message });
      }
      if (url === '/api/ai/chat') {
        requests.push(JSON.parse(String(init?.body)));
        return new Response('data: {"content":"本地拦截验证"}\n\ndata: [DONE]\n\n', {
          headers: { 'Content-Type': 'text/event-stream' },
        });
      }
      return new Response(null, { status: 503 });
    }));
    const { unmount } = render(
      <MemoryRouter initialEntries={[path]}>
        <Page />
        <FloatingChat />
      </MemoryRouter>,
    );
    expect(getPageDataSource()).toBeNull();
    await waitFor(() => expect(getPageDataSource()).not.toBeNull());
    fireEvent.click(screen.getByRole('button', { name: '打开 AI 助手' }));
    const input = await screen.findByPlaceholderText(/输入|提问/);
    fireEvent.change(input, { target: { value: '当前有哪些数据缺口？' } });
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
    await screen.findByText('本地拦截验证');
    expect(requests).toHaveLength(1);
    const system = requests[0].context.filter(m => m.role === 'system').map(m => m.content).join('\n');
    expect.soft(getPageDataSource()).toBe('partial');
    expect.soft(system.match(/dataSource=partial/g) ?? []).toHaveLength(1);
    expect.soft(system).toContain('禁止推测或补零');
    expect.soft(screen.queryByText(message)).toBeTruthy();
    unmount();
    expect(getPageDataSource()).toBeNull();
  });

  it('RadarPage 接口返回 unavailable 时渲染 ApiStatusNotice 并广播 unavailable', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            success: true,
            dataSource: 'unavailable',
            message: '真实选股源不可用',
            data: { gems: [], total: 0 },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        ),
      ),
    );
    const { default: RadarPage } = await import('../pages/RadarPage');
    const { unmount } = render(
      <MemoryRouter>
        <RadarPage />
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(screen.getByTestId('api-status-notice')).toBeTruthy();
      expect(getPageDataSource()).toBe('unavailable');
    });
    unmount();
    expect(getPageDataSource()).toBeNull();
  });

  it('StockComparePage 接口 503 时渲染 ApiStatusNotice 并广播 unavailable', async () => {
    const { apiService } = await import('../services/api');
    const err = Object.assign(new Error('Request failed with status code 503'), {
      isAxiosError: true,
      response: { status: 503, data: { success: false, error: '服务暂时不可用' } },
    });
    vi.spyOn(apiService, 'get').mockRejectedValue(err);
    const { default: StockComparePage } = await import('../pages/StockComparePage');
    const { unmount } = render(
      <MemoryRouter>
        <StockComparePage />
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(screen.getByTestId('api-status-notice')).toBeTruthy();
      expect(getPageDataSource()).toBe('unavailable');
    });
    unmount();
    expect(getPageDataSource()).toBeNull();
  });
});
