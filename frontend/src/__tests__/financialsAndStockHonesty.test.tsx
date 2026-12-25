// @vitest-environment jsdom
/**
 * N2-5 诚实着色与空值守卫回归测试：
 * 1. FinancialsPage：毛利率 null 不得染成预警黄（#faad14），经营现金流 null 不得染成负值红（#ff4d4f）；
 *    真实数值仍必须保持原语义着色。
 * 2. StockDetailPage：normalizeKlineQuotes 剔除缺 OHLC / 非正价的残缺 K 线，不得强转成 0 蜡烛，
 *    停牌/零成交量合法 0 值必须保留。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import FinancialsPage from '../pages/FinancialsPage';
import { normalizeKlineQuotes } from '../pages/StockDetailPage';
import { apiService } from '../services/api';

function makeSummary(overrides: {
  grossMargin?: number | null;
  netOperatingCashFlow?: number | null;
}) {
  return {
    balanceSheet: {
      symbol: '600519',
      period: '2025-12-31',
      totalAssets: 1000000000,
      currentAssets: 600000000,
      nonCurrentAssets: 400000000,
      cash: 300000000,
      accountsReceivable: 100000000,
      inventory: 100000000,
      fixedAssets: 200000000,
      totalLiabilities: 300000000,
      currentLiabilities: 200000000,
      totalEquity: 700000000,
      currentRatio: 3,
      debtToAssetRatio: 30,
    },
    incomeStatement: {
      symbol: '600519',
      period: '2025-12-31',
      totalRevenue: 500000000,
      operatingCost: 200000000,
      grossProfit: null,
      operatingProfit: 200000000,
      netProfit: 150000000,
      parentNetProfit: 140000000,
      eps: 1.5,
      grossMargin: overrides.grossMargin ?? null,
      netMargin: 28,
      roe: null,
      roa: null,
    },
    cashFlow: {
      symbol: '600519',
      period: '2025-12-31',
      netOperatingCashFlow: overrides.netOperatingCashFlow === undefined ? null : overrides.netOperatingCashFlow,
      netInvestingCashFlow: null,
      netFinancingCashFlow: null,
    },
    indicators: {
      roe: 20,
      roa: 14,
      grossMargin: overrides.grossMargin ?? null,
      netMargin: 28,
      debtToAssetRatio: 30,
      revenueGrowth: 10,
      profitGrowth: 12,
      currentRatio: 3,
    },
  };
}

function stubFinancialsFetch(summary: unknown) {
  vi.spyOn(apiService, 'get').mockImplementation(async (url: string) => {
    if (url.includes('/financials/summary')) {
      return { success: true, data: summary } as never;
    }
    return { success: true, data: { periods: [] } } as never;
  });
}

describe('N2-5 · FinancialsPage 缺失指标不得误着色', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('毛利率为 null 时不得染为琥珀黄，经营现金流为 null 时不得染为负数红', async () => {
    stubFinancialsFetch(makeSummary({ grossMargin: null, netOperatingCashFlow: null }));
    render(
      <MemoryRouter initialEntries={['/financials/600519']}>
        <Routes>
          <Route path="/financials/:symbol" element={<FinancialsPage />} />
        </Routes>
      </MemoryRouter>,
    );

    const grossTitle = await screen.findByText('毛利率');
    const grossCard = grossTitle.closest('.ant-statistic') as HTMLElement;
    const grossContent = grossCard.querySelector('.ant-statistic-content') as HTMLElement;
    expect(grossContent.textContent).toContain('—');
    expect(grossContent.style.color).not.toBe('rgb(250, 173, 20)');

    fireEvent.click(screen.getByRole('tab', { name: '现金流量表' }));
    const cfTitle = await screen.findByText('经营现金流');
    const cfCard = cfTitle.closest('.ant-statistic') as HTMLElement;
    const cfContent = cfCard.querySelector('.ant-statistic-content') as HTMLElement;
    expect(cfContent.textContent).toContain('—');
    expect(cfContent.style.color).not.toBe('rgb(255, 77, 79)');
  });

  it('真实毛利率>30% 仍为绿色，真实负经营现金流仍为红色', async () => {
    stubFinancialsFetch(makeSummary({ grossMargin: 45.2, netOperatingCashFlow: -100000000 }));
    render(
      <MemoryRouter initialEntries={['/financials/600519']}>
        <Routes>
          <Route path="/financials/:symbol" element={<FinancialsPage />} />
        </Routes>
      </MemoryRouter>,
    );

    const grossTitle = await screen.findByText('毛利率');
    const grossContent = grossTitle.closest('.ant-statistic')!.querySelector('.ant-statistic-content') as HTMLElement;
    expect(grossContent.style.color).toBe('rgb(82, 196, 26)');

    fireEvent.click(screen.getByRole('tab', { name: '现金流量表' }));
    const cfTitle = await screen.findByText('经营现金流');
    const cfContent = cfTitle.closest('.ant-statistic')!.querySelector('.ant-statistic-content') as HTMLElement;
    await waitFor(() => expect(cfContent.style.color).toBe('rgb(255, 77, 79)'));
  });
});

describe('N2-5 · StockDetailPage K 线空值不强转 0', () => {
  it('剔除缺 OHLC 或非正价格的异常行，保留合法零成交量停牌日', () => {
    const normalized = normalizeKlineQuotes([
      { tradeDate: '2026-12-23', open: null, close: 10, high: 11, low: 9, volume: 100, turnover: 1000 },
      { tradeDate: '2026-12-24', open: 10, close: 0, high: 11, low: 9, volume: 100, turnover: 1000 },
      { tradeDate: '2026-12-25', open: 10, close: 10.5, high: 10.8, low: 9.9, volume: 0, turnover: 0 },
    ]);
    expect(normalized).toEqual([
      { tradeDate: '2026-12-25', open: 10, close: 10.5, high: 10.8, low: 9.9, volume: 0, turnover: 0 },
    ]);
  });
});
