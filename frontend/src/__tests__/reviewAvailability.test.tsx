import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import WatchlistHubPage from '../pages/WatchlistHubPage';
import { getPageDataSource, setPageDataSource } from '../utils/pageDataSource';

const list = ['600000.SH', '600001.SH'].map((symbol, i) => ({
  symbol, name: i ? '合成乙' : '合成甲', groupId: 'default', market: 'SH', sortIndex: i,
}));
const quotes = list.map(s => ({ ...s, latestQuote: { closePrice: 8, changePercent: 9, change: 0, volume: 0 } }));
const batch = (stocks: unknown[], dataSource = 'real') =>
  Response.json({ success: true, dataSource, data: { stocks, dataSource } });
const tech = (values: (number | null)[], dataSource = 'real') => Response.json({
  success: true, dataSource,
  data: {
    dataSource,
    message: dataSource === 'real' ? undefined : '合成缺口',
    data: Object.fromEntries(values.map((changeRange, i) => [
      list[i].symbol, { symbol: list[i].symbol, changeRange, dataSource: changeRange == null ? 'unavailable' : 'real' },
    ])),
  },
});
const fail = () => Response.json({ success: false }, { status: 503 });
type Reply = (days: number) => Response | Promise<Response>;
function mount(quoteReply: Reply, techReply: Reply) {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/stocks/batch/quotes') return quoteReply(0);
    if (url === '/api/tech/batch') return techReply(JSON.parse(String(init?.body)).days);
    if (url.startsWith('/api/alerts')) return Response.json({ success: true, data: { alerts: [] } });
    return Response.json({ success: false, dataSource: 'unavailable' });
  }));
  return render(<MemoryRouter initialEntries={['/watchlist?tab=review']}><WatchlistHubPage /></MemoryRouter>);
}

// 表格提交后，复盘页才在 useEffect 广播来源。让 getBy* 和来源共用一次等待，
// 旧请求回放、清空清单和卸载后的断言仍立即检查，不能等待错误状态自行恢复。
function waitForReview(expected: 'real' | 'partial' | 'unavailable', getContent: () => unknown) {
  return waitFor(() => {
    getContent();
    expect(getPageDataSource()).toBe(expected);
  });
}

beforeEach(() => {
  vi.stubEnv('VITE_SHOWCASE', '0');
  localStorage.setItem('astock_watchlist_v2', JSON.stringify([
    { id: 'default', name: '默认分组', isDefault: true, stocks: list },
  ]));
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  setPageDataSource(null);
});

it.each([
  ['行情空集', () => batch([], 'unavailable')],
  ['行情 HTTP 503', fail],
  ['只有档案', () => batch(list)],
  ['业务不可用仍携带旧行情', () => batch(quotes, 'unavailable')],
] as const)('%s 且无区间数据时保留两只及名称，缺价不显示假零', async (_, reply) => {
  mount(reply, () => tech([], 'unavailable'));
  await waitForReview('unavailable', () => screen.getByText('近30天涨跌幅', { selector: 'th' }));
  expect(screen.getByText('自选股票数').closest('.ant-statistic')?.textContent).toContain('自选股票数2');
  expect(screen.getByText('共 2 只')).toBeTruthy();
  expect(screen.getByText('合成乙', { selector: 'td span' })).toBeTruthy();
  expect(screen.getByTestId('review-quote-gap').textContent).toContain('最新价');
  expect(document.body.textContent).not.toMatch(/¥0\.00|NaN|0\.00%/);
  expect(screen.getAllByText('记录判断').every(t => t.closest('button')?.disabled)).toBe(true);
});

it.each([
  ['区间全零', () => tech([0, 0]), 'real', 2],
  ['部分缺口', () => tech([0, null], 'partial'), 'partial', 1],
  ['少返但自报 real', () => tech([0]), 'partial', 1],
  ['区间不可用带旧数', () => tech([0, 0], 'unavailable'), 'unavailable', 0],
  ['区间请求失败', fail, 'unavailable', 0],
] as const)('%s 按区间样本广播，不用当日涨跌替代', async (_, reply, expected, count) => {
  const page = mount(() => batch(quotes), reply);
  await waitForReview(expected, () => screen.getAllByText('¥8.00'));
  expect(screen.queryAllByText('0.00%', { selector: 'td span' })).toHaveLength(count);
  expect(document.body.textContent).not.toContain('+9.00%');
  if (count === 1) expect(document.body.textContent).toContain('有效样本 1/2');
  if (!count) expect(screen.getByTestId('review-technical-gap')).toBeTruthy();
  if (count === 2) expect(document.body.textContent).toContain('平盘 (2)');
  page.unmount();
  expect(getPageDataSource()).toBeNull();
});

it('行情缺一只，另一个市场和重复行不能补齐。保留独立区间数据，刷新恢复', async () => {
  let recovered = false;
  mount(() => batch(recovered ? quotes : [quotes[0], quotes[0], { ...quotes[1], symbol: '600001.SZ' }]),
    () => tech([0, -2]));
  await waitForReview('partial', () => screen.getAllByText('¥8.00'));
  expect(screen.getAllByText('¥8.00')).toHaveLength(1);
  expect(screen.getByText('-2.00%', { selector: 'td span' })).toBeTruthy();
  expect(screen.getByTestId('review-quote-gap').textContent).toContain('1/2');
  recovered = true;
  const refresh = screen.getByRole('button', { name: /刷\s*新/ });
  await waitFor(() => expect(refresh.classList.contains('ant-btn-loading')).toBe(false));
  fireEvent.click(refresh);
  expect(vi.mocked(fetch).mock.calls.filter(([path]) => path === '/api/tech/batch')).toHaveLength(2);
  await waitFor(() => expect(getPageDataSource()).toBe('real'));
  expect(screen.queryByTestId('review-quote-gap')).toBeNull();
});

it('切换区间和页签时忽略前一轮迟到的结果', async () => {
  let finish!: (value: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  mount(() => batch(quotes), days => days === 30 ? pending : tech([], 'unavailable'));
  expect(getPageDataSource()).toBeNull();
  fireEvent.click(screen.getByText('近7天', { selector: 'button span' }));
  await waitForReview('unavailable', () => screen.getByTestId('review-technical-gap'));
  await act(async () => { finish(tech([7, 7])); });
  expect(getPageDataSource()).toBe('unavailable');
  expect(document.body.textContent).not.toContain('+7.00%');
  fireEvent.click(screen.getByText('自选追踪'));
  await waitFor(() => expect(getPageDataSource()).toBe('real'));
  expect(screen.queryByTestId('review-technical-gap')).toBeNull();
});

it('复盘请求未完成时切回追踪，迟到的区间缺口不覆盖追踪的真实行情', async () => {
  let finish!: (value: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  mount(() => batch(quotes), () => pending);
  fireEvent.click(screen.getByText('自选追踪'));
  await waitFor(() => expect(getPageDataSource()).toBe('real'));
  await act(async () => { finish(tech([], 'unavailable')); });
  expect(getPageDataSource()).toBe('real');
  expect(screen.queryByTestId('review-technical-gap')).toBeNull();
});

it('成员变化后的旧结果不覆盖新清单，真正空清单清除来源', async () => {
  let finish!: (value: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  let count = 0;
  mount(() => batch(quotes), () => ++count === 1 ? pending : tech([], 'unavailable'));
  function update(stocks: typeof list) {
    localStorage.setItem('astock_watchlist_v2', JSON.stringify([{ id: 'default', name: '默认分组', stocks }]));
    window.dispatchEvent(new Event('storage'));
  }
  act(() => update(list.slice(1)));
  await waitForReview('unavailable', () => screen.getByTestId('review-technical-gap'));
  await act(async () => { finish(tech([7, 7])); });
  expect(screen.getByText('共 1 只')).toBeTruthy();
  expect(screen.queryByText('合成甲')).toBeNull();
  expect(getPageDataSource()).toBe('unavailable');
  act(() => update([]));
  expect(screen.getByText(/暂无自选股 — 请先/)).toBeTruthy();
  expect(getPageDataSource()).toBeNull();
});

it('部分行情与区间各自保留真实零，缺失值在复盘摘要请求中仍为 null', async () => {
  mount(() => batch([quotes[0]]), () => tech([0, null], 'partial'));
  await waitForReview('partial', () => screen.getByTestId('review-quote-gap'));
  fireEvent.click(screen.getByText('开始分析'));
  await screen.findByTestId('ai-analysis-notice');
  const call = vi.mocked(fetch).mock.calls.find(([path]) => path === '/api/ai/watchlist-summary');
  const payload = JSON.parse(String(call?.[1]?.body));
  expect(payload.periodLabel).toBe('近30天');
  expect(payload.rangeDays).toBe(30);
  expect(payload.quotes).toMatchObject([
    { price: 8, changePercent: 9, rangeChangePct: 0, turnoverRate: null },
    { price: null, changePercent: null, rangeChangePct: null, turnoverRate: null },
  ]);
});

it.each([
  ['0x0', '0x10', null, null],
  ['0b11', '0o10', null, null],
  [' +0.0 ', '-1.25e1', 0, -12.5],
])('复盘日涨跌只接受有限十进制值，区间独立保留（%s，%s）', async (first, second, a, b) => {
  const entries = [
    { ...list[0], latestQuote: { closePrice: '8.00', changePercent: first } },
    { ...list[1], latestQuote: { closePrice: 9, change_percent: second } },
  ];
  mount(() => batch(entries), () => tech([0, -3.5]));
  await waitForReview('real', () => screen.getByText('-3.50%', { selector: 'td span' }));
  fireEvent.click(screen.getByText('开始分析'));
  await screen.findByTestId('ai-analysis-notice');
  const call = vi.mocked(fetch).mock.calls.find(([path]) => path === '/api/ai/watchlist-summary');
  const payload = JSON.parse(String(call?.[1]?.body));
  expect(payload.quotes).toMatchObject([
    { price: 8, changePercent: a, rangeChangePct: 0 },
    { price: 9, changePercent: b, rangeChangePct: -3.5 },
  ]);
});

it('有区间涨跌但无当日涨跌幅时，复盘摘要请求体不把 rangeChangePct 冒充为 changePercent', async () => {
  const customQuotes = [
    { ...list[0], latestQuote: { closePrice: 12, changePercent: null, turnoverRate: null } },
    { ...list[1], latestQuote: { closePrice: 15, changePercent: 0 } },
  ];
  mount(() => batch(customQuotes), () => tech([-3.5, 0]));
  await waitForReview('real', () => screen.getByText('-3.50%', { selector: 'td span' }));
  fireEvent.click(screen.getByText('近7天', { selector: 'button span' }));
  await waitForReview('real', () => screen.getByText('近7天涨跌幅', { selector: 'th' }));
  fireEvent.click(screen.getByText('开始分析'));
  await screen.findByTestId('ai-analysis-notice');
  const call = vi.mocked(fetch).mock.calls.find(([path]) => path === '/api/ai/watchlist-summary');
  const payload = JSON.parse(String(call?.[1]?.body));
  expect(payload.periodLabel).toBe('近7天');
  expect(payload.rangeDays).toBe(7);
  expect(payload.quotes).toMatchObject([
    { price: 12, changePercent: null, rangeChangePct: -3.5, turnoverRate: null },
    { price: 15, changePercent: 0, rangeChangePct: 0, turnoverRate: null },
  ]);
});
