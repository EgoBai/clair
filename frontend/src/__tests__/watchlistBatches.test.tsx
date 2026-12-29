import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import ReviewPage from '../pages/ReviewPage';
import WatchlistPage from '../pages/WatchlistPage';
import { getPageDataSource, setPageDataSource } from '../utils/pageDataSource';

const items = Array.from({ length: 101 }, (_, i) => ({
  symbol: (600001 + i) + '.SH', name: '合成' + (i + 1), market: 'SH', sortIndex: i,
}));
const symbols = items.map(i => i.symbol);
const ok = (data: object) => Response.json({ success: true, dataSource: 'real', data });
const fail = (status = 503) => Response.json({ success: false }, { status });
const quotes = (codes: string[]) => ok({ stocks: codes.slice().reverse().map(symbol => ({
  symbol, latestQuote: { closePrice: symbols.indexOf(symbol) + 1, changePercent: 9 },
})) });
const tech = (codes: string[], meta = {}) => ok({ ...meta,
  data: Object.fromEntries(codes.slice(0, 40).reverse().map(symbol =>
    [symbol, { symbol, changeRange: symbol === symbols[0] ? 0 : 10 }])),
});

type Reply = (codes: string[], days: number, signal: AbortSignal) => Response | Promise<Response>;
async function mount(groups: typeof items[], tracking = false, range: Reply = codes => tech(codes),
  price: Reply = codes => codes.length > 100 ? fail(400) : quotes(codes)) {
  localStorage.setItem('astock_watchlist_v2', JSON.stringify(groups.map((stocks, i) => ({
    id: i ? 'other' : 'default', name: '分组' + i, stocks,
  }))));
  const calls = { prices: [] as string[][], ranges: [] as string[][], days: [] as number[] };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    if (url === '/api/stocks/batch/quotes') {
      calls.prices.push(body.symbols);
      return price(body.symbols, body.days, init!.signal!);
    }
    if (url === '/api/tech/batch') {
      calls.ranges.push(body.symbols);
      calls.days.push(body.days);
      return range(body.symbols, body.days, init!.signal!);
    }
    if (url.startsWith('/api/alerts?symbol=')) return ok({ alerts: [] });
    return fail();
  }));
  await act(async () => { render(<MemoryRouter>{tracking ? <WatchlistPage /> : <ReviewPage />}</MemoryRouter>); });
  return calls;
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  setPageDataSource(null);
});

it.each([40, 41, 100, 101])('复盘 %i 只按上限请求，响应倒序仍按本地顺序展示', async n => {
  const calls = await mount([items.slice(0, 25), items.slice(25, n)]);
  expect(calls.prices.map(c => c.length)).toEqual(n > 100 ? [100, 1] : [n]);
  expect(calls.ranges.map(c => c.length)).toEqual(n > 80 ? [40, 40, n - 80] : n > 40 ? [40, 1] : [40]);
  expect(calls.days.every(d => d === 30)).toBe(true);
  expect(getPageDataSource()).toBe('real');
  const rows = document.querySelectorAll('tr[data-row-key]');
  expect(rows).toHaveLength(n);
  expect(rows[0].textContent).toContain('0.00%');
  expect(rows[n - 1].textContent).toContain('¥' + n + '.00');
  expect(rows[n - 1].textContent).toContain('+10.00%');
});

it('倒序跨组重复成员只请求一次，保留本地行和市场', async () => {
  const other = { ...items[0], symbol: '600001.SZ', market: 'SZ' };
  const calls = await mount([items.slice(0, 41).reverse(), [items[0], other]]);
  expect(calls.prices.flat()).toEqual([...symbols.slice(0, 41).reverse(), other.symbol]);
  expect(calls.ranges.flat()).toEqual(calls.prices.flat());
  expect(document.querySelectorAll('tr[data-row-key]')).toHaveLength(43);
  expect(getPageDataSource()).toBe('real');
});

it('第 101 只缺价且中间技术批次 503，保留其它批次与摘要中的 null', async () => {
  await mount([items], false, codes => codes[0] === symbols[40] ? fail() : tech(codes),
    codes => quotes(codes.filter(c => c !== symbols[100])));
  expect(screen.getByTestId('review-quote-gap').textContent).toContain('100/101');
  expect(screen.getByTestId('review-technical-gap').textContent).toContain('61/101');
  expect(getPageDataSource()).toBe('partial');
  await act(async () => { fireEvent.click(screen.getByText('开始分析')); });
  const summary = vi.mocked(fetch).mock.calls.find(([url]) => url === '/api/ai/watchlist-summary');
  const rows = JSON.parse(String(summary?.[1]?.body)).quotes;
  expect(rows[0]).toMatchObject({ symbol: symbols[0], price: 1, changePercent: 9, rangeChangePct: 0 });
  expect(rows[40]).toMatchObject({ symbol: symbols[40], price: 41, changePercent: 9, rangeChangePct: null });
  expect(rows[100]).toMatchObject({ symbol: symbols[100], price: null, changePercent: null, rangeChangePct: 10 });
});

it('追踪 101 只只取当前组，末批 503 保留前 100 只', async () => {
  const calls = await mount([items, [items[0]]], true, undefined,
    codes => codes.length === 1 ? fail() : quotes(codes));
  await waitFor(() => expect(getPageDataSource()).toBe('partial'), { timeout: 5000 });
  expect(calls.prices.map(c => c.length)).toEqual([100, 1]);
  await waitFor(() => expect(document.body.textContent).toContain('100/101 只有数据'), { timeout: 5000 });
}, 30_000);

it('明确不同的窗口不能合成完整区间', async () => {
  await mount([items.slice(0, 41)], false, codes => tech(codes, {
    expectedDays: codes.length === 40 ? ['2026-12-23', '2026-12-24'] : ['2026-12-24', '2026-12-25'],
  }));
  await waitFor(() => expect(getPageDataSource()).toBe('partial'), { timeout: 5000 });
  await waitFor(() => expect(screen.getByTestId('review-technical-gap').textContent).toContain('40/41'), { timeout: 5000 });
});

it('切周期后 30 天在途批次不能覆盖 7 天，后续批次停止', async () => {
  let finish!: (r: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  const signals: AbortSignal[] = [];
  const calls = await mount([items], false, (codes, days, signal) => {
    if (days === 7) return tech(codes);
    signals.push(signal);
    return pending;
  });
  await act(async () => { fireEvent.click(screen.getByText('近7天', { selector: 'button span' })); });
  expect(signals.length).toBeLessThanOrEqual(2);
  expect(signals.every(s => s.aborted)).toBe(true);
  expect(calls.days.filter(d => d === 7)).toHaveLength(3);
  await act(async () => { finish(fail()); });
  expect(calls.days.filter(d => d === 30)).toHaveLength(signals.length);
  expect(getPageDataSource()).toBe('real');
});

it('跨批错代码和其它市场不能补缺，缺失的区间不以当日涨幅代替', async () => {
  await mount([items.slice(0, 41)], false, codes => codes.length === 40 ? tech([...codes.slice(1), symbols[40]]) :
    ok({ data: { [symbols[40]]: { symbol: '600041.SZ', changeRange: 19 } } }));
  expect(getPageDataSource()).toBe('partial');
  expect(screen.getByTestId('review-technical-gap').textContent).toContain('39/41');
  expect(document.body.textContent).not.toMatch(/\+9\.00%|\+19\.00%/);
});

it('90 天复盘保留首批，后批声明的周期不符时排除', async () => {
  const calls = await mount([items.slice(0, 41)], false, (codes, days) =>
    tech(codes, { days: codes.length === 1 ? 7 : days }));
  await act(async () => { fireEvent.click(screen.getByText('近90天', { selector: 'button span' })); });
  expect(calls.days).toEqual([30, 30, 90, 90]);
  expect(getPageDataSource()).toBe('partial');
  expect(screen.getByTestId('review-technical-gap').textContent).toContain('40/41');
});
