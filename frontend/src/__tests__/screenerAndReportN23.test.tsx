// @vitest-environment jsdom
/**
 * N2-3 / N2-5 回归测试：
 * 1. ScreenerPage AI 筛选结果缺 price / changePercent / turnoverRate 时不得伪造为 0，
 *    合法 0 值仍必须正常展示（0.00 / +0.00% / 0.0%）；
 * 2. ScreenerPage 自选按钮具备可访问 aria-label（包含标的名称或代码）；
 * 3. ReportDetailPage 提供直达个股观点卡的「写/更新观点」内链（#stock-thesis）。
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import ScreenerPage from '../pages/ScreenerPage';
import ReportDetailPage from '../pages/ReportDetailPage';

function stubFetch(handler: (url: string) => { ok?: boolean; status?: number; body: unknown }) {
  const fn = vi.fn(async (input: unknown) => {
    const url = String(input);
    const hit = handler(url);
    const status = hit.status ?? 200;
    const text = JSON.stringify(hit.body);
    return {
      ok: hit.ok ?? status < 400,
      status,
      json: () => Promise.resolve(hit.body),
      text: () => Promise.resolve(text),
    } as unknown as Response;
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

describe('N2-3 / N2-5 · ScreenerPage 空值诚实与无障碍', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('AI 筛选结果缺失价格/涨跌幅/换手率时渲染「—」，合法 0 仍保留，且自选按钮有 aria-label', async () => {
    stubFetch((url) => {
      if (url.includes('/api/ai/filter')) {
        return {
          body: {
            success: true,
            dataSource: 'real',
            data: {
              results: [
                {
                  symbol: '600519',
                  name: '贵州茅台',
                  industry: '白酒',
                  price: null,
                  change_amount: null,
                  changePercent: null,
                  turnoverRate: null,
                  marketCap: null,
                },
                {
                  symbol: '000001',
                  name: '平安银行',
                  industry: '银行',
                  price: 0,
                  change_amount: 0,
                  changePercent: 0,
                  turnoverRate: 0,
                  marketCap: 10000,
                },
              ],
            },
          },
        };
      }
      if (url.includes('/api/screener/templates')) {
        return { body: { success: true, data: { templates: [] } } };
      }
      if (url.includes('/api/stocks')) {
        return { body: { success: true, data: { stocks: [], pagination: { totalCount: 0 } } } };
      }
      if (url.includes('/api/tech/batch')) {
        return { body: { success: true, data: {} } };
      }
      return { status: 404, body: { success: false, error: 'not found' } };
    });

    render(
      <MemoryRouter initialEntries={['/screener']}>
        <ScreenerPage />
      </MemoryRouter>,
    );

    const input = await screen.findByPlaceholderText(/输入条件|例如|自然语言/);
    fireEvent.change(input, { target: { value: '白酒龙头' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    const maoRow = await waitFor(() => {
      const row = screen.getByText('贵州茅台').closest('tr');
      expect(row).toBeTruthy();
      return row as HTMLElement;
    }, { timeout: 5000 });

    expect(within(maoRow).queryByText('0.00')).toBeNull();
    expect(within(maoRow).queryByText('+0.00%')).toBeNull();
    expect(within(maoRow).queryByText('0.0%')).toBeNull();
    expect(within(maoRow).getAllByText('—').length).toBeGreaterThanOrEqual(3);
    expect(within(maoRow).getByRole('button', { name: /加入自选.*贵州茅台/ })).toBeTruthy();

    const pinganRow = screen.getByText('平安银行').closest('tr') as HTMLElement;
    expect(within(pinganRow).getByText('0.00')).toBeTruthy();
    expect(within(pinganRow).getByText('+0.00%')).toBeTruthy();
    expect(within(pinganRow).getByText('0.0%')).toBeTruthy();
  });
});

describe('N2-3 · ReportDetailPage 直链观点卡', () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('研报正文页提供「写/更新观点」1 跳入口，直达 /stocks/:code#stock-thesis', async () => {
    stubFetch((url) => {
      if (url.includes('/api/news/research/reports/AP123')) {
        return {
          body: {
            success: true,
            dataSource: 'real',
            data: {
              id: 'AP123',
              title: '贵州茅台渠道跟踪报告',
              stockCode: '600519',
              stockName: '贵州茅台',
              orgName: '示例券商',
              authors: ['研究员甲'],
              publishDate: '2026-12-20',
              industryName: '白酒',
              paragraphs: ['第一段真实正文内容。'],
              paragraphCount: 1,
              pages: 6,
              pdfUrl: 'https://example.com/report.pdf',
              sourceUrl: 'https://example.com/source',
            },
          },
        };
      }
      return { status: 404, body: { success: false } };
    });

    render(
      <MemoryRouter initialEntries={['/report-center/AP123']}>
        <Routes>
          <Route path="/report-center/:reportId" element={<ReportDetailPage />} />
        </Routes>
      </MemoryRouter>,
    );

    const link = await screen.findByRole('link', { name: /写\/更新观点/ });
    expect(link.getAttribute('href')).toBe('/stocks/600519#stock-thesis');
  });
});
