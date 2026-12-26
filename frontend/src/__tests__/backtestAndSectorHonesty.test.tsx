// @vitest-environment jsdom
/**
 * N2-5 诚实渲染回归测试（BacktestPage & SectorDetailPage）：
 * 1. BacktestPage：benchmarkReturn / annualizedReturn / sharpeRatio / profitFactor 为 null 时
 *    不得追加「%」后缀、不得套用红/绿涨跌色（应使用中性色）；合法 0 值仍保留 % 与着色。
 * 2. SectorDetailPage：板块 score / avg_change_percent 为 null 时，
 *    不得显示「0/100」「+0.00%」「+—%」「冷门」等伪造结论，应显示「—」与「暂无评分」。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import BacktestPage from '../pages/BacktestPage';
import SectorDetailPage from '../pages/SectorDetailPage';

function stubFetch(handler: (url: string) => { status?: number; body: unknown }) {
  vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
    const url = String(input);
    const hit = handler(url);
    const status = hit.status ?? 200;
    const text = JSON.stringify(hit.body);
    return {
      ok: status < 400,
      status,
      json: () => Promise.resolve(hit.body),
      text: () => Promise.resolve(text),
    } as unknown as Response;
  }));
}

describe('N2-5 · BacktestPage 缺失指标不得误着色或带 %', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('benchmarkReturn / annualizedReturn / sharpeRatio / profitFactor 为 null 时中性无后缀', async () => {
    stubFetch((url) => {
      if (url.includes('/api/backtest/run')) {
        return {
          body: {
            success: true,
            dataSource: 'real',
            data: {
              symbol: '600519',
              strategy: 'ma_cross',
              initialCapital: 1000000,
              finalValue: 1000000,
              totalReturn: 0,
              benchmarkReturn: null,
              annualizedReturn: null,
              maxDrawdown: 0,
              sharpeRatio: null,
              winRate: 0,
              totalTrades: 0,
              winningTrades: 0,
              losingTrades: 0,
              profitFactor: null,
              trades: [],
              equityCurve: [],
            },
          },
        };
      }
      return { status: 404, body: { success: false } };
    });

    render(
      <MemoryRouter initialEntries={['/backtest']}>
        <BacktestPage />
      </MemoryRouter>,
    );

    const input = screen.getByPlaceholderText(/输入股票代码/);
    fireEvent.change(input, { target: { value: '600519' } });
    fireEvent.click(screen.getByRole('button', { name: /开始回测/ }));

    await screen.findByText('基准收益（买入持有）');

    const statOf = (label: string) => {
      const node = screen.getByText(label).closest('.ant-statistic') as HTMLElement;
      expect(node).toBeTruthy();
      return node.querySelector('.ant-statistic-content') as HTMLElement;
    };

    for (const label of ['基准收益（买入持有）', '超额收益', '年化收益', '夏普比率', '盈亏比']) {
      const content = statOf(label);
      expect(content.textContent?.trim(), `${label} 不得带 % 或伪造数字`).toBe('—');
      expect(content.style.color, `${label} 不得误染涨红`).not.toBe('rgb(239, 68, 68)');
      expect(content.style.color, `${label} 不得误染跌绿`).not.toBe('rgb(34, 197, 94)');
    }
  });
});

describe('N2-5 · SectorDetailPage 缺失评分与涨跌幅不得伪造', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('score 与 avg_change_percent 为 null 时不渲染 0/100、+0.00%、+—% 或冷门', async () => {
    stubFetch((url) => {
      if (url.includes('/api/sectors/momentum')) {
        return {
          body: {
            success: true,
            dataSource: 'real',
            data: {
              sectors: [
                {
                  industry: '测试行业',
                  score: null,
                  avg_change_percent: null,
                  stock_count: 10,
                  total_turnover: 0,
                  limit_up_count: null,
                },
              ],
            },
          },
        };
      }
      if (url.includes('/api/sectors/')) {
        return { body: { success: true, dataSource: 'real', data: { stocks: [] } } };
      }
      return { status: 404, body: { success: false } };
    });

    render(
      <MemoryRouter initialEntries={['/sector/%E6%B5%8B%E8%AF%95%E8%A1%8C%E4%B8%9A']}>
        <Routes>
          <Route path="/sector/:industry" element={<SectorDetailPage />} />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getAllByText('测试行业').length).toBeGreaterThanOrEqual(1));
    await waitFor(() => {
      expect(screen.queryByText('冷门')).toBeNull();
      expect(screen.queryByText(/\+—%/)).toBeNull();
      expect(screen.queryByText('+0.00%')).toBeNull();
      expect(screen.queryByText(/\/100/)).toBeNull();
      expect(screen.getByText('暂无评分')).toBeTruthy();
    });
  });
});
