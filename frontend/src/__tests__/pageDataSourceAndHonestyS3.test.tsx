/**
 * S2 / S3 回归测试：H7 useSyncPageDataSource + PortfolioPage/RiskCenterPage 去硬编码红绿
 * + 业务页 dataSource/ApiStatusNotice 诚实提示与全站主要页面 H7 覆盖
 */
import React from 'react';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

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

describe('S3 · 代表页面 503 / unavailable 诚实提示与 H7 广播', () => {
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
