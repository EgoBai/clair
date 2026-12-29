import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import SectorDetailPage from '../pages/SectorDetailPage';
import { getPageDataSource } from '../utils/pageDataSource';

const keys = [
  'crowding', 'diffusion', 'concentration', 'retail', 'recovery', 'panic', 'volatility',
  'momIndex', 'searchHeat', 'spreadDegree', 'momentumPosition', 'zScore', 'leverage', 'fundFlow',
];
const dimensions = Object.fromEntries(keys.map(k => [k, { score: 0, label: '合成' }]));
const matrix = { dimensions, totalScore: 0, boomScore: 0, crowdingScore: 0, availableDimCount: 14, nullDimCount: 0 };
const list = { sectors: ['银行', '汽车'].map(industry => ({ industry, score: 0, avg_change_percent: 0 })) };
const stocks = { items: [{ symbol: '990001', name: '合成样本', latestQuote: { changePercent: 0 } }] };

function reply(data: object, source = 'real', status = 200) {
  return Response.json({ success: true, dataSource: source, data: { dataSource: source, ...data } }, { status });
}

type Part = 'list' | 'matrix' | 'stocks';
function show(overrides: Partial<Record<Part, (url: string) => Response | Promise<Response>>> = {}) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const part = url.endsWith('momentum') ? 'list' : url.endsWith('multidim-v3') ? 'matrix' : 'stocks';
    return overrides[part]?.(decodeURIComponent(url)) ?? reply({ list, matrix, stocks }[part]);
  }));
  return render(
    <MemoryRouter initialEntries={['/sectors/银行']}>
      <Link to="/sectors/汽车">切换路由</Link>
      <Routes><Route path="/sectors/:symbol" element={<SectorDetailPage />} /></Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('板块详情页和 AI 共用三路数据可用性', () => {
  it('三路完整，零分、零涨幅仍可用，卸载后清空', async () => {
    const { unmount } = show();
    await screen.findByText('合成样本');
    expect(getPageDataSource()).toBe('real');
    expect(screen.getByText(/综合 0 · 可算 14/)).toBeTruthy();
    expect(screen.getAllByText('+0.00%').length).toBeGreaterThan(0);
    expect(screen.queryByRole('alert')).toBeNull();
    unmount();
    expect(getPageDataSource()).toBeNull();
  });

  it.each([
    ['stocks', '成分股', () => reply({ items: [] }, 'unavailable')],
    ['stocks', '成分股', () => reply(stocks, 'real', 503)],
    ['stocks', '成分股', () => reply({ items: [null] })],
    ['stocks', '成分股', () => reply({ ...stocks, dataSource: 'unavailable' })],
    ['matrix', '多维矩阵', () => reply({}, 'unavailable')],
    ['matrix', '多维矩阵', () => reply({ ...matrix, nullDimCount: 1, dimensions: { ...dimensions, panic: { score: null } } })],
    ['list', '板块列表', () => reply(list, 'real', 503)],
    ['list', '板块列表', () => reply({ sectors: [] })],
  ] as const)('%s 缺失时保留其余数据并说明缺口 %#', async (part, label, response) => {
    show({ [part]: response });
    await screen.findByText(part === 'stocks' ? /综合 0 · 可算/ : '合成样本');
    expect(getPageDataSource()).toBe('partial');
    expect(screen.getByRole('alert').textContent).toContain(label);
    if (part === 'stocks') expect(screen.queryByText('合成样本')).toBeNull();
  });

  it('旧版 Worker 无来源标记时保留有效结果，不宣称完整', async () => {
    show({ stocks: () => Response.json({ success: true, data: stocks }) });
    await screen.findByText('合成样本');
    expect(getPageDataSource()).toBe('partial');
    expect(screen.getByRole('alert').textContent).toContain('成分股');
  });

  it('三路均无可信数据时不可用，不采信错误正文', async () => {
    show({ list: () => reply(list, 'unavailable'), matrix: () => reply({}, 'unavailable'), stocks: () => reply(stocks, 'real', 503) });
    await screen.findByText(/板块多维矩阵暂不可用/);
    expect(getPageDataSource()).toBe('unavailable');
    expect(screen.queryByText('合成样本')).toBeNull();
    expect(screen.queryByText('冷门')).toBeNull();
  });

  it('重试能重新获取列表及成分股', async () => {
    let ready = false;
    show({ list: () => reply(list, ready ? 'real' : 'unavailable'), stocks: () => reply(ready ? stocks : { items: [] }) });
    await screen.findByText(/综合 0 · 可算/);
    ready = true;
    fireEvent.click(screen.getByRole('button', { name: /重\s*试/ }));
    await screen.findByText('合成样本');
    expect(getPageDataSource()).toBe('real');
  });

  it.each(['card', 'route'])('成分股未确认不发 real，经 %s 切换后忽略旧结果', async mode => {
    let finish!: (value: Response) => void;
    const late = new Promise<Response>(resolve => { finish = resolve; });
    show({ stocks: url => url.includes('银行') ? late : reply({ items: [{ symbol: '990002', name: '汽车样本' }] }) });
    await screen.findByText(/综合 0 · 可算/);
    expect(getPageDataSource()).not.toBe('real');
    fireEvent.click(screen.getByText(mode === 'card' ? '汽车' : '切换路由'));
    await screen.findByText('汽车样本');
    await act(async () => { finish(reply(stocks)); });
    await waitFor(() => expect(getPageDataSource()).toBe('real'));
    expect(screen.queryByText('合成样本')).toBeNull();
    expect(screen.getByText('汽车样本')).toBeTruthy();
  });
});
