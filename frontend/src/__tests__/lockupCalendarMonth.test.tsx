import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import LockupCalendarPage from '../pages/LockupCalendarPage';
import { getPageDataSource } from '../utils/pageDataSource';

function records(period: string, empty = false) {
  const date = period + '-03';
  const expiries = empty ? [] : [{
    id: 1, symbol: '990001', name: '合成' + period, expiryDate: date, lockupType: '测试解禁',
    shareholder: '合成股东', totalShares: 10000, circulatingBefore: 0, unlockRatio: 0, marketValue: 0, price: 0,
  }];
  return Response.json({
    success: true,
    data: {
      dataSource: 'real', expiries, byDate: empty ? {} : { [date]: expiries },
      summary: {
        totalStocks: expiries.length, totalEvents: expiries.length, totalMarketValue: 0,
        totalShares: 10000 * expiries.length, avgUnlockRatio: 0,
      },
    },
  });
}

async function show(second?: (period: string) => Response | Promise<Response>) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const params = new URL(url, 'http://localhost').searchParams;
    const period = params.get('year') + '-' + params.get('month')?.padStart(2, '0');
    calls.push(period);
    return calls.length === 2 && second ? second(period) : records(period);
  }));
  render(<MemoryRouter><LockupCalendarPage /></MemoryRouter>);
  await screen.findByText('合成2026-12');
  expect(calls).toEqual(['2026-12']);
  return calls;
}

function panel() {
  return document.querySelector('.ant-picker-calendar .ant-picker-cell-in-view[title]')?.getAttribute('title')?.slice(0, 7);
}

function selectDate(date: string) {
  fireEvent.click(screen.getByTitle(date));
}

async function refreshMonth(calls: string[], period: string) {
  // 记录或空态已显示时，AntD 仍可能拦截 loading 按钮的点击，原生 disabled 此时仍为 false。
  const refresh = await waitFor(() => {
    const button = screen.getByRole('button', { name: /刷\s*新/ });
    expect(getPageDataSource()).toBe('real');
    expect(button.matches(':disabled, .ant-btn-loading')).toBe(false);
    return button;
  });
  expect(calls).toEqual(['2026-12', period]);
  expect(fireEvent.click(refresh)).toBe(true);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-26T13:10:00+08:00'));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('解禁日历面板与查询年月同步', () => {
  it.each(['2026-11-30', '2027-01-01'])('切换到 %s 后刷新沿用同一账期并保留零值', async date => {
    const calls = await show();
    const period = date.slice(0, 7);
    selectDate(date);
    await screen.findByText('合成' + period);
    expect(panel()).toBe(period);
    expect(screen.getByText('0.00%')).toBeTruthy();
    expect(screen.queryByText('合成2026-12')).toBeNull();
    await refreshMonth(calls, period);
    await screen.findByText('合成' + period);
    expect(calls).toEqual(['2026-12', period, period]);
    expect(panel()).toBe(period);
    expect(getPageDataSource()).toBe('real');
  });

  it('同月选日不重取，打开当日详情再换月清除弹窗和旧条目', async () => {
    const calls = await show();
    selectDate('2026-12-27');
    expect(screen.getByTitle('2026-12-27').classList.contains('ant-picker-cell-selected')).toBe(true);
    const badge = screen.getByTitle('2026-12-03').querySelector('.ant-badge');
    expect(badge).toBeTruthy();
    fireEvent.click(badge!);
    await screen.findByText('2026-12-03 解禁详情');
    expect(calls).toEqual(['2026-12']);
    selectDate('2026-11-30');
    await screen.findByText('合成2026-11');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText('2026-12-03 解禁详情')).toBeNull();
    expect(screen.queryByText('合成2026-12')).toBeNull();
    expect(calls).toEqual(['2026-12', '2026-11']);
  });

  it('真实空月没有统计卡，提示、面板与刷新请求均为所选月', async () => {
    const calls = await show(period => records(period, true));
    selectDate('2026-11-30');
    await screen.findByText('本期确实没有解禁记录');
    expect(screen.getByText(/2026-11 内确实没有/)).toBeTruthy();
    expect(screen.queryByText('总解禁市值')).toBeNull();
    expect(panel()).toBe('2026-11');
    await refreshMonth(calls, '2026-11');
    await screen.findByText('合成2026-11');
    expect(calls).toEqual(['2026-12', '2026-11', '2026-11']);
  });

  it.each([
    ['解禁数据请求失败', () => new Response('', { status: 503 })],
    ['暂无可用数据', () => Response.json({ success: true, data: { dataSource: 'unavailable', notes: '合成源不可达' } })],
  ] as const)('%s 仍停在 11 月，重试恢复 11 月', async (title, response) => {
    const calls = await show(response);
    selectDate('2026-11-30');
    await screen.findByText(title);
    expect(screen.queryByText('本期确实没有解禁记录')).toBeNull();
    expect(screen.queryByText('总解禁市值')).toBeNull();
    expect(getPageDataSource()).toBe('unavailable');
    expect(panel()).toBe('2026-11');
    fireEvent.click(screen.getByRole('button', { name: /重\s*试/ }));
    await screen.findByText('合成2026-11');
    expect(calls).toEqual(['2026-12', '2026-11', '2026-11']);
    expect(panel()).toBe('2026-11');
    expect(screen.queryByTestId('api-status-notice')).toBeNull();
    expect(getPageDataSource()).toBe('real');
  });

  it('已收到响应头但正文未到时换月，忽略迟到的空记录', async () => {
    let finish!: (body: unknown) => void;
    const body = new Promise(resolve => { finish = resolve; });
    const pending = records('2026-11', true);
    const read = vi.spyOn(pending, 'json').mockReturnValue(body);
    await show(() => pending);
    await act(async () => { selectDate('2026-11-30'); });
    expect(read).toHaveBeenCalledOnce();
    selectDate('2026-12-01');
    await screen.findByText('合成2026-12');
    await act(async () => { finish(await records('2026-11', true).json()); });
    expect(panel()).toBe('2026-12');
    expect(screen.getByText('合成2026-12')).toBeTruthy();
    expect(screen.queryByText('本期确实没有解禁记录')).toBeNull();
    expect(getPageDataSource()).toBe('real');
  });

  it.each(['success', 'failure'])('跨月连续切换忽略迟到的 %s 响应', async mode => {
    let finish!: (response: Response) => void;
    const late = new Promise<Response>(resolve => { finish = resolve; });
    const calls = await show(() => late);
    selectDate('2026-11-30');
    expect(panel()).toBe('2026-11');
    expect(screen.queryByText('合成2026-12')).toBeNull();
    expect(getPageDataSource()).not.toBe('real');
    selectDate('2026-12-01');
    await screen.findByText('合成2026-12');
    await act(async () => { finish(mode === 'success' ? records('2026-11') : new Response('', { status: 503 })); });
    expect(calls).toEqual(['2026-12', '2026-11', '2026-12']);
    expect(panel()).toBe('2026-12');
    expect(screen.queryByText('合成2026-11')).toBeNull();
    expect(screen.getByText('合成2026-12')).toBeTruthy();
    expect(getPageDataSource()).toBe('real');
  });
});

it.each([
  ['stale', 'real'], ['real', ' STALE '], ['real', 'mock'], ['demo', 'real'],
  ['real', 'unknown'], ['real', 'unavailable'], ['unverified', 'real'],
])('来源 %s / %s 不展示残余记录或总量，不广播 real', async (outer, inner) => {
  const body = await records('2026-12').json();
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    ...body, dataSource: outer, data: { ...body.data, dataSource: inner },
  })));
  const page = render(<MemoryRouter><LockupCalendarPage /></MemoryRouter>);
  await waitFor(() => expect(getPageDataSource()).not.toBeNull());
  expect(getPageDataSource()).toBe('unavailable');
  expect(screen.queryByText('合成2026-12')).toBeNull();
  expect(page.container.querySelector('.ant-statistic')).toBeNull();
  expect(page.container.textContent).not.toContain('确实没有');
  if ((outer + inner).toLowerCase().includes('stale')) expect(page.container.textContent).toContain('过期');
});

it.each([['partial', 'real'], ['real', 'degraded']])(
  '解禁 %s / %s 只显示已确认记录与真零，不显示全月合计', async (outer, inner) => {
    const body = await records('2026-12').json();
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      ...body, dataSource: outer, data: { ...body.data, dataSource: inner },
    })));
    const page = render(<MemoryRouter><LockupCalendarPage /></MemoryRouter>);
    await screen.findByText('合成2026-12');
    expect(getPageDataSource()).toBe('partial');
    expect(screen.getByText('0.00%')).toBeTruthy();
    expect(page.container.textContent).toContain('仅覆盖部分');
    expect(page.container.querySelector('.ant-statistic')).toBeNull();
  },
);

it('部分来源的空数组不能宣称确实没有解禁', async () => {
  const body = await records('2026-12', true).json();
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ...body, dataSource: 'partial' })));
  const page = render(<MemoryRouter><LockupCalendarPage /></MemoryRouter>);
  await waitFor(() => expect(getPageDataSource()).not.toBeNull());
  expect(getPageDataSource()).toBe('unavailable');
  expect(page.container.textContent).not.toContain('确实没有');
});
