import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import WatchlistHubPage from '../pages/WatchlistHubPage';
import { getPageDataSource, setPageDataSource } from '../utils/pageDataSource';

const stocks = Array.from({ length: 100 }, (_, i) => ({
  symbol: (600001 + i) + '.SH', name: '合成' + (i + 1), market: 'SH', sortIndex: i,
}));
const initial = stocks.slice(0, 2).map(s => s.symbol);
const ok = (data: object) => Response.json({ success: true, dataSource: 'real', data });
const failure = () => Response.json({ success: false }, { status: 503 });
const prices = (codes: string[], closePrice: number) => ok({
  stocks: codes.map(symbol => ({ symbol, latestQuote: { closePrice, changePercent: 0 } })),
});
const groups = (count: number) => JSON.stringify([
  { id: 'default', name: '当前组', stocks: stocks.slice(0, count) },
  ...(count < 100 ? [{ id: 'other', name: '另一组', stocks: [stocks[2]] }] : []),
]);
const at = (minute: number) => vi.setSystemTime(new Date(2026, 11, 25, 10, minute));
const refresh = () => act(async () => { fireEvent.click(screen.getByText(/刷\s*新/, { selector: 'button span' })); });
const times = () => document.body.textContent?.match(/\d\d:\d\d(?::\d\d)? 更新/g)?.map(s => s.slice(0, 5)) ?? [];

beforeEach(() => {
  vi.stubEnv('VITE_SHOWCASE', '0');
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  at(0);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  localStorage.clear();
  setPageDataSource(null);
});

function mount(tab: string, count = 2) {
  localStorage.setItem('astock_watchlist_v2', groups(count));
  const calls = { quotes: [] as string[][], alerts: [] as string[], tech: 0, summary: 0, chat: 0 };
  const replies = {
    price: (codes: string[]): Response | Promise<Response> => prices(codes, 10),
    alert: (_symbol: string): Response | Promise<Response> => ok({ alerts: [] }),
    summary: (): Response | Promise<Response> => failure(),
    bad: false,
  };
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    const { symbols } = JSON.parse(String(init?.body ?? '{}')) as { symbols: string[] };
    if (url === '/api/stocks/batch/quotes') {
      calls.quotes.push(symbols);
      return replies.bad ? failure() : replies.price(symbols);
    }
    if (url === '/api/tech/batch') {
      calls.tech++;
      return replies.bad ? failure() : ok({ data: Object.fromEntries(symbols.map(s => [s, { changeRange: 0 }])) });
    }
    if (url.startsWith('/api/alerts')) {
      const symbol = new URLSearchParams(url.split('?')[1]).get('symbol') ?? '';
      calls.alerts.push(symbol);
      return replies.alert(symbol);
    }
    if (url === '/api/ai/watchlist-summary') {
      calls.summary++;
      return replies.summary();
    }
    if (url === '/api/ai/chat') calls.chat++;
    return failure();
  }));
  const page = (owner: string) => <MemoryRouter key={owner} initialEntries={['/watchlist?tab=' + tab]}>
    <WatchlistHubPage />
  </MemoryRouter>;
  const start = async () => {
    let view!: ReturnType<typeof render>;
    await act(async () => { view = render(page('anonymous')); });
    return view;
  };
  return { calls, replies, start, page };
}

it('100 只首屏只发一次行情和 100 个单标的预警', async () => {
  const { start, calls } = mount('tracking', 100);
  await start();
  await waitFor(() => expect(calls.alerts).toEqual(stocks.map(s => s.symbol)), { timeout: 5000 });
  expect(calls.quotes).toHaveLength(1);
  expect(getPageDataSource()).toBe('real');
}, 30_000);

it('追踪只轮询当前组，手动刷新、切组、切页不重复请求', async () => {
  const { start, calls, replies } = mount('tracking');
  await start();
  expect(calls.quotes).toEqual([initial]);
  expect(calls.alerts).toEqual(initial);
  replies.price = codes => prices(codes, 12);
  await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
  await waitFor(() => expect(calls.alerts).toEqual([...initial, ...initial]), { timeout: 5000 });
  expect(calls.quotes).toEqual([initial, initial]);
  await waitFor(() => expect(document.body.textContent).toContain('12.00'), { timeout: 5000 });
  at(2);
  await refresh();
  expect(times()).toEqual(['10:02', '10:02']);
  expect(calls).toMatchObject({ summary: 3, chat: 3 });
  await act(async () => { fireEvent.click(screen.getByText('另一组', { selector: 'span' })); });
  expect(calls.quotes).toEqual([initial, initial, initial, [stocks[2].symbol]]);
  expect(calls.alerts).toEqual([...initial, ...initial, ...initial, stocks[2].symbol]);
  await act(async () => { fireEvent.click(screen.getByText('AI复盘')); });
  await act(async () => { await vi.advanceTimersByTimeAsync(60000); });
  expect(calls.quotes).toHaveLength(5);
  expect(calls.alerts).toHaveLength(7);
  expect(calls.tech).toBe(1);
});

it('复盘时间只随采用的复盘结果变化，不后台刷新未消费的价格', async () => {
  const { start, calls, replies } = mount('review');
  await start();
  replies.price = codes => prices(codes, 12);
  await act(async () => { await vi.advanceTimersByTimeAsync(120000); });
  expect(times()).toEqual(['10:00']);
  expect(document.body.textContent).toContain('¥10.00');
  expect(calls.quotes).toHaveLength(1);
  expect(calls.alerts).toEqual([]);
  at(3);
  replies.price = codes => prices(codes, 13);
  await refresh();
  expect(times()).toEqual(['10:03']);
  expect(document.body.textContent).toContain('¥13.00');
  expect(calls).toMatchObject({ tech: 2, chat: 0, summary: 0 });
});

it.each(['tracking', 'review'])('%s 首次 503 无更新时间，手动恢复后再失败不标新时间', async tab => {
  const { start, replies } = mount(tab);
  replies.bad = true;
  await start();
  expect(getPageDataSource()).toBe('unavailable');
  expect(times()).toEqual([]);
  at(1);
  replies.bad = false;
  await refresh();
  expect(getPageDataSource()).toBe('real');
  expect(times()).toEqual(tab === 'review' ? ['10:01'] : ['10:01', '10:01']);
  at(2);
  replies.bad = true;
  await refresh();
  expect(getPageDataSource()).toBe('unavailable');
  expect(times()).toEqual([]);
  expect(document.body.textContent).not.toContain('已刷新');
});

it('手动刷新后首轮迟到的行情与预警不会覆盖，失败和截断各有提示', async () => {
  const { start, replies } = mount('tracking');
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  replies.price = async codes => { await pending; return prices(codes, 99); };
  replies.alert = async () => { await pending; return ok({ alerts: [{ message: '过期提醒' }] }); };
  await start();
  expect(times()).toEqual([]);
  at(1);
  replies.price = codes => prices(codes, 11);
  replies.alert = () => failure();
  await refresh();
  expect(document.body.textContent).toContain('部分标的查询失败');
  at(2);
  replies.alert = () => ok({ alerts: [{ message: '当前提醒' }], pagination: { totalCount: 5 } });
  await refresh();
  at(3);
  await act(async () => { finish(); });
  expect(times()).toEqual(['10:02', '10:02']);
  expect(document.body.textContent).toContain('当前提醒');
  expect(document.body.textContent).toContain('更早的预警未加载');
  expect(document.body.textContent).not.toMatch(/过期提醒|99\.00/);
});

it('账号分区重挂后，旧响应不能更新当前组时间', async () => {
  const { start, replies, page } = mount('tracking');
  let finish!: (result: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  replies.price = () => pending;
  const view = await start();
  at(1);
  localStorage.setItem('clair_auth_token', 'synthetic');
  localStorage.setItem('clair_auth_user', JSON.stringify({ id: 'synthetic-B' }));
  localStorage.setItem('astock_watchlist_v2:user:synthetic-B', groups(1));
  replies.price = () => failure();
  await act(async () => { view.rerender(page('synthetic-B')); });
  at(2);
  await act(async () => { finish(prices(initial, 99)); });
  expect(times()).toEqual([]);
  expect(getPageDataSource()).toBe('unavailable');
  expect(document.body.textContent).not.toMatch(/合成2|99\.00/);
});

it('首败自动恢复，迟到预警不触发第二次摘要，旧摘要不覆盖手动刷新', async () => {
  const { start, calls, replies } = mount('tracking');
  replies.bad = true;
  await start();
  expect(times()).toEqual([]);
  let showAlert!: () => void;
  let finish!: (result: Response) => void;
  const alerts = new Promise<void>(resolve => { showAlert = resolve; });
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  replies.bad = false;
  replies.summary = () => pending;
  replies.alert = async () => { await alerts; return ok({ alerts: [{ message: '合成预警' }] }); };
  await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
  expect(times()).toEqual(['10:00', '10:00']);
  expect(getPageDataSource()).toBe('real');
  await act(async () => { showAlert(); });
  expect(document.body.textContent).toContain('合成预警');
  expect(calls).toMatchObject({ summary: 1, chat: 1 });
  at(2);
  replies.summary = () => ok({ summary: '本轮摘要' });
  await refresh();
  await act(async () => { finish(ok({ summary: '过期摘要' })); });
  expect(calls).toMatchObject({ summary: 2, chat: 2 });
  expect(document.body.textContent).toContain('本轮摘要');
  expect(document.body.textContent).not.toContain('过期摘要');
});

it('同组成员重排后只分析本轮新结果，不复用旧价格多发摘要', async () => {
  const { start, calls } = mount('tracking');
  await start();
  const next = JSON.parse(groups(2));
  next[0].stocks.reverse();
  localStorage.setItem('astock_watchlist_v2', JSON.stringify(next));
  await act(async () => { window.dispatchEvent(new Event('storage')); });
  expect(calls.quotes).toEqual([initial, [...initial].reverse()]);
  expect(calls).toMatchObject({ chat: 2, summary: 2 });
});
