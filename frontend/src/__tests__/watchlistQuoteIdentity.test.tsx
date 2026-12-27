import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import ReviewPage from '../pages/ReviewPage';
import { getPageDataSource, setPageDataSource } from '../utils/pageDataSource';
import { loadWatchlistBatch } from '../utils/watchlistBatches';

const sh = '000001.SH';
const sz = '000001.SZ';
const identityReason = '无法核实股票代码与交易所';
const cases = [[sz, sh], [sh, sz], [sz], [sh]];
const workerQuote = (symbol: string) => ({
  symbol: '000001',
  requested: symbol,
  name: symbol === sz ? 'SZ-control' : 'SH-control',
  market: 'SZ',
  industry: '银行',
  latestQuote: {
    closePrice: symbol === sz ? 76 : 4100,
    changePercent: symbol === sz ? 2 : -2,
    turnoverRate: 0, volume: 100000, turnover: 0,
  },
});
const expectedDays = [
  '2026-11-13', '2026-11-16', '2026-11-17', '2026-11-18', '2026-11-19',
  '2026-11-20', '2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26',
  '2026-11-27', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03',
  '2026-12-04', '2026-12-07', '2026-12-08', '2026-12-09', '2026-12-10',
  '2026-12-11', '2026-12-14', '2026-12-15', '2026-12-16', '2026-12-17',
  '2026-12-18', '2026-12-21', '2026-12-22', '2026-12-23', '2026-12-24', '2026-12-25',
];
const techRows = {
  [sh]: {
    symbol: sh, change5d: null, change20d: null, changeRange: null, ma20: null, maDeviation: null,
    rsi14: null, volatility20d: null, dataSource: 'unavailable', unavailableReason: identityReason,
  },
  [sz]: {
    symbol: sz, dataSource: 'real', change5d: 24.59, change20d: 72.73, changeRange: 442.86,
    ma20: 60.8, maDeviation: 25, rsi14: 62, volatility20d: 137.35,
  },
};

// 与 Core 归档 pair-feed.json 的四组报价、技术回包一致，包括上海行情的错误 market。
const rawQuotes = (symbols: string[]) => ({ data: symbols.map(workerQuote), success: true });
function tech(symbols: string[]) {
  const hasSh = symbols.includes(sh);
  const hasSz = symbols.includes(sz);
  const dataSource = !hasSz ? 'unavailable' : hasSh ? 'partial' : 'real';
  const unavailableReason = hasSh ? identityReason : undefined;
  return {
    success: true, dataSource, unavailableReason,
    data: {
      ...Object.fromEntries(([sh, sz] as const).filter(symbol => symbols.includes(symbol)).map(symbol => [symbol, techRows[symbol]])),
      dataSource, unavailableReason, expectedDays, message: unavailableReason,
    },
  };
}

function mockBatch(quotes: unknown, techReply: unknown = {}) {
  return vi.fn(async (url: string, options?: RequestInit) => {
    const body = JSON.parse(String(options?.body));
    if (url === '/api/stocks/batch/quotes') return Response.json(quotes);
    if (url === '/api/tech/batch') return Response.json(techReply);
    if (url === '/api/ai/watchlist-summary' && Array.isArray(body.quotes)) {
      return Response.json({ success: false, dataSource: 'unavailable' });
    }
    throw new Error(`Unexpected fetch ${url}`);
  });
}

async function mount(symbols: string[], quotes: unknown, techReply: unknown = tech(symbols)) {
  localStorage.setItem('astock_watchlist_v2', JSON.stringify([
    { id: 'default', name: '合成分组', stocks: symbols.map(symbol => ({ symbol, name: `本地 ${symbol}` })) },
  ]));
  const request = mockBatch(quotes, techReply);
  vi.stubGlobal('fetch', request);
  await act(async () => { render(<MemoryRouter><ReviewPage /></MemoryRouter>); });
  return request;
}

const cells = (symbol: string) => {
  const row = screen.getByText(symbol, { selector: 'td span' }).closest('tr')!;
  return within(row).getAllByRole('cell').map(cell => cell.textContent);
};

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  setPageDataSource(null);
});

it.each(cases.map(symbols => [symbols.join('、'), symbols] as const))('原始 Worker 回包 %s', async (_, symbols) => {
  const request = await mount(symbols, rawQuotes(symbols));
  expect(request.mock.calls.map(([url, options]) => [url, JSON.parse(String(options?.body))])).toEqual([
    ['/api/stocks/batch/quotes', { symbols }],
    ['/api/tech/batch', { symbols, days: 30 }],
  ]);
  const hasSh = symbols.includes(sh);
  const hasSz = symbols.includes(sz);
  expect(screen.getAllByRole('row').slice(1).map(row => within(row).getAllByRole('cell')[0].textContent)).toEqual(symbols);

  if (hasSz) {
    const row = cells(sz);
    expect(row.slice(0, 4)).toEqual([sz, 'SZ-control', '¥76.00', '+442.86%']);
    expect(row[6]).toContain('银行');
    expect(screen.getByText('上涨 (1)')).toBeTruthy();
  }
  if (hasSh) {
    const row = cells(sh);
    expect(row.slice(0, 4)).toEqual([sh, `本地 ${sh}`, '—', '不可用']);
    expect(row[6]).toBe('—');
    expect(screen.getByTestId('review-quote-gap').textContent).toMatch(/000001\.SH.*冲突|冲突.*000001\.SH/);
    const gap = screen.getByTestId('review-technical-gap');
    expect(gap.textContent).toContain(hasSz ? '有效样本 1/2' : '区间涨跌暂不可用');
    if (!hasSz) expect(screen.getByText('上涨 (—)')).toBeTruthy();
  }
  expect(getPageDataSource()).toBe(hasSz ? 'partial' : 'unavailable');
});

it('data.stocks 补后缀也不能掩盖错市场，零值报价和区间可用', async () => {
  const symbols = [sh, sz];
  const stocks = [
    { ...workerQuote(sz), symbol: sz, latestQuote: { closePrice: 0, changePercent: 0, volume: 0 } },
    { ...workerQuote(sh), symbol: sh },
  ];
  const t = tech(symbols);
  const techReply = { ...t, data: { ...t.data, [sz]: { ...techRows[sz], changeRange: 0 } } };
  await mount(symbols, { success: true, dataSource: 'real', data: { stocks } }, techReply);
  expect(cells(sh).slice(2, 4)).toEqual(['—', '不可用']);
  expect(cells(sh)[6]).toBe('—');
  expect(cells(sz).slice(2, 4)).toEqual(['¥0.00', '0.00%']);
  expect(screen.getByText('平盘 (1)')).toBeTruthy();
  expect(getPageDataSource()).toBe('partial');
});

it('原始数组可逆序，错代码的请求回执不污染另一市场', async () => {
  const wrong = { ...workerQuote(sh), symbol: '000002.SH', market: 'SH' };
  vi.stubGlobal('fetch', mockBatch({ success: true, data: [wrong, workerQuote(sz)] }));
  const result = await loadWatchlistBatch([sz, sh], new AbortController().signal);
  expect(Array.from(result.rows.keys())).toEqual(['sz000001']);
  expect(result.rows.get('sz000001')?.name).toBe('SZ-control');
  expect(result.source).toBe('partial');
  expect(result.reason).toContain(sh);
});

it('只带裸码的缺失行情不能匹配完整市场，也不能借另一只的真零', async () => {
  vi.stubGlobal('fetch', mockBatch({ success: true, dataSource: 'real', data: { stocks: [
    { symbol: '000001', latestQuote: { closePrice: 0, changePercent: 0 } },
    { symbol: sh, latestQuote: null },
  ] } }));
  const result = await loadWatchlistBatch([sz, sh], new AbortController().signal);
  expect(result.rows.has('sz000001')).toBe(false);
  expect(result.rows.get('sh000001')?.latestQuote).toBeNull();
});

it('同一标的同时有真实标识和冲突记录时，两种顺序都隔离该标的', async () => {
  const verified = { ...workerQuote(sh), symbol: 'sh000001', market: 'SH', industry: null };
  for (const conflict of [[verified, workerQuote(sh)], [workerQuote(sh), verified]]) {
    vi.stubGlobal('fetch', mockBatch({ success: true, data: [...conflict, workerQuote(sz)] }));
    const result = await loadWatchlistBatch([sh, sz], new AbortController().signal);
    expect(result.rows.has('sh000001')).toBe(false);
    expect(result.rows.has('sz000001')).toBe(true);
    expect(result.reason).toMatch(/000001\.SH.*冲突/);
  }
});
