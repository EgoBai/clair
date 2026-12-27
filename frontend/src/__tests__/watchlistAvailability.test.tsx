import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import WatchlistPage from '../pages/WatchlistPage';
import WatchlistHubPage from '../pages/WatchlistHubPage';
import { getPageDataSource, setPageDataSource } from '../utils/pageDataSource';

const stocks = ['600000.SH', '600001.SH', '600002.SH'].map((symbol, i) => ({
  symbol, name: ['合成甲', '合成乙', '合成丙'][i], market: 'SH', sortIndex: i,
  groupId: i < 2 ? 'default' : 'other',
}));
const zero = stocks.map(stock => ({ ...stock, latestQuote: { closePrice: 8, changePercent: 0 } }));
const batch = (rows: unknown[], dataSource = 'real') =>
  Response.json({ success: true, dataSource, data: { stocks: rows } });

function mount(quotes: (symbols: string[]) => Response | Promise<Response>, hub = false) {
  vi.stubGlobal('fetch', vi.fn(async (path: string, options?: RequestInit) => {
    if (path === '/api/stocks/batch/quotes') return quotes(JSON.parse(String(options?.body)).symbols);
    if (path.startsWith('/api/alerts')) return Response.json({ success: true, data: { alerts: [] } });
    return Response.json({ success: false, dataSource: 'unavailable' });
  }));
  return render(<MemoryRouter>{hub ? <WatchlistHubPage /> : <WatchlistPage />}</MemoryRouter>);
}

beforeEach(() => {
  vi.stubEnv('VITE_SHOWCASE', '0');
  localStorage.setItem('astock_watchlist_v2', JSON.stringify([
    { id: 'default', name: '默认分组', isDefault: true, stocks: stocks.slice(0, 2) },
    { id: 'other', name: '另一组', stocks: stocks.slice(2) },
  ]));
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  setPageDataSource(null);
});

it('两只仅一只有行情，保留零涨跌，重载后仍为部分可用', async () => {
  for (let i = 0; i < 2; i++) {
    const page = mount(() => batch([zero[0]]));
    await screen.findByText(/1\/2 只有数据/);
    expect(getPageDataSource()).toBe('partial');
    expect(screen.getByText('+0.00%', { selector: 'td span' })).toBeTruthy();
    expect(screen.getByTestId('watchlist-quotes-notice').textContent).toContain('部分');
    page.unmount();
    expect(getPageDataSource()).toBeNull();
  }
});

it.each([
  ['只有股票档案', stocks],
  ['空集', []],
  ['其他标的', [zero[2]]],
  ['非法数值', [{ ...stocks[0], latestQuote: { closePrice: ' ', changePercent: false } }]],
] as const)('%s 无有效行情', async (_, rows) => {
  mount(() => batch([...rows]));
  await waitFor(() => expect(getPageDataSource()).toBe('unavailable'));
  expect(screen.getByTestId('watchlist-quotes-notice').textContent).toContain('暂无');
  expect(document.body.textContent).not.toMatch(/0\.00%|NaN/);
});

it('后端 partial 即使有全部数值也不升级', async () => {
  mount(() => batch(zero.slice(0, 2), 'partial'));
  await screen.findAllByText('+0.00%');
  expect(getPageDataSource()).toBe('partial');
});

it('切组后旧组迟到的完整行情不能改写新组的空行情', async () => {
  let finish!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  mount(symbols => symbols.includes(stocks[0].symbol) ? pending : batch([], 'unavailable'));
  fireEvent.click(screen.getByText('另一组', { selector: 'span' }));
  await waitFor(() => expect(getPageDataSource()).toBe('unavailable'));
  await act(async () => { finish(batch(zero.slice(0, 2))); });
  expect(getPageDataSource()).toBe('unavailable');
  expect(screen.getByText('合成丙')).toBeTruthy();
  expect(document.body.textContent).not.toContain('0.00%');
});

it('追踪 → 复盘 → 追踪，区间请求失败不沿用追踪来源，退出后清空', async () => {
  const page = mount(() => batch(zero), true);
  await waitFor(() => expect(getPageDataSource()).toBe('real'));
  fireEvent.click(screen.getByText('AI复盘'));
  await screen.findByTestId('review-technical-gap');
  expect(getPageDataSource()).toBe('unavailable');
  fireEvent.click(screen.getByText('自选追踪'));
  await waitFor(() => expect(getPageDataSource()).toBe('real'));
  expect(screen.getAllByText('+0.00%', { selector: 'td span' })).toHaveLength(2);
  page.unmount();
  expect(getPageDataSource()).toBeNull();
});

it('同组手动刷新后旧请求失败不覆盖新行情，跨组添加仍打开目标组弹窗', async () => {
  let fail!: (reason: Error) => void;
  const pending = new Promise<Response>((_, reject) => { fail = reject; });
  let calls = 0;
  mount(() => ++calls === 1 ? pending : batch(zero));
  fireEvent.click(screen.getByText(/刷\s*新/));
  await waitFor(() => expect(getPageDataSource()).toBe('real'));
  await act(async () => { fail(new Error('old request')); });
  expect(getPageDataSource()).toBe('real');
  const group = screen.getByText('另一组', { selector: 'span' }).parentElement!;
  fireEvent.click(group.querySelector('button')!);
  expect(await screen.findByRole('dialog')).toBeTruthy();
  expect(screen.getByText('合成丙')).toBeTruthy();
});
