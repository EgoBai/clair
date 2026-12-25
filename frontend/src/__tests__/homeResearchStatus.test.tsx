// @vitest-environment jsdom
/**
 * N2-1 首页与 N2-2 待复查队列 / M2 研究档案融合回归测试：
 * - 零额外网络请求：不拉取批量行情，诚实声明「价格越界请在观点页核对」；
 * - 无观点卡时引导建立或导入本机档案，不展示假计数；
 * - 有逾期/今日到期/久未复核卡时汇总真实计数，并直链 /knowledge?tab=theses&review=1；
 * - AI 行情诊脉返回 dataSource:'unavailable' 时显式展示「数据源不可得」中性标签。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import DiscoverPage from '../pages/DiscoverPage';
import { useThesisStore, type ThesisCard } from '../store/useThesisStore';

const makeCard = (overrides: Partial<ThesisCard>): ThesisCard => ({
  id: 'home_c1',
  symbol: '600519',
  name: '贵州茅台',
  stance: 'bullish',
  thesis: '高端酒需求稳定。',
  catalysts: '动销',
  risks: '批价波动',
  invalidation: '营收转负',
  valuation: { buy: 1200, fair: 1500, sell: 1800 },
  confidence: 'medium',
  reviewOn: '2027-01-15',
  evidence: [{ type: 'data', label: '估值快照', url: '/stocks/600519' }],
  research: [],
  revisions: [{ at: '2026-12-20T00:00:00.000Z', note: '创建' }],
  createdAt: '2026-12-20T00:00:00.000Z',
  updatedAt: '2026-12-20T00:00:00.000Z',
  ...overrides,
});

function stubDiscoverFetch(pulseBody: unknown) {
  const fn = vi.fn(async (input: unknown) => {
    const url = String(input);
    const json = (body: unknown, status = 200) => ({
      ok: status < 400,
      status,
      json: () => Promise.resolve(body),
      text: () => Promise.resolve(JSON.stringify(body)),
    }) as unknown as Response;

    if (url.includes('/api/ai/market-pulse')) return json(pulseBody);
    if (url.includes('/api/news')) return json({ success: true, data: { items: [] } });
    if (url.includes('/api/market/indices')) return json({ success: true, data: { indices: [] } });
    if (url.includes('/api/sectors/momentum')) return json({ success: true, data: { sectors: [] } });
    if (url.includes('/api/market/summary')) return json({ success: false, error: 'boom' }, 500);
    return json({ success: false, error: 'not found' }, 404);
  });
  vi.stubGlobal('fetch', fn);
  return fn;
}

describe('DiscoverPage · 本地观点状态条与诊脉不可得标注', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-25T08:00:00.000Z'));
    localStorage.clear();
    useThesisStore.setState({ cards: [] });
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('无观点卡时诚实提示建立或导入本机档案，不伪造计数且不请求批量行情', async () => {
    const fetchSpy = stubDiscoverFetch({
      success: true,
      dataSource: 'unavailable',
      data: {
        dataSource: 'unavailable',
        llmUsed: false,
        temperature: { score: null, label: '未知' },
        breadth: null,
        limitUp: null,
        themes: [],
        risks: [],
        candidates: [],
        narrative: '暂无可用信号',
      },
    });

    render(
      <MemoryRouter initialEntries={['/']}>
        <DiscoverPage />
      </MemoryRouter>,
    );

    const status = await screen.findByTestId('home-thesis-status');
    expect(status.textContent).toContain('本机暂无观点卡');
    expect(screen.getByRole('link', { name: /建立或导入本机档案/ }).getAttribute('href')).toBe('/knowledge?tab=theses');
    await waitFor(
      () => expect(screen.getByText('数据源不可得', { selector: '.ant-tag' })).toBeTruthy(),
      { timeout: 5000 },
    );
    expect(fetchSpy.mock.calls.some(([u]) => String(u).includes('/api/stocks/batch/quotes'))).toBe(false);
  });

  it('有待复查观点时汇总逾期/今日到期/久未复核并直链 ?review=1，诚实不冒充价格越界检测', async () => {
    useThesisStore.setState({
      cards: [
        makeCard({ id: 'overdue_1', symbol: '600519', name: '贵州茅台', reviewOn: '2026-12-20' }),
        makeCard({ id: 'today_1', symbol: '000858', name: '五粮液', reviewOn: '2026-12-25' }),
        makeCard({ id: 'stale_1', symbol: '000002', name: '万科A', reviewOn: '2027-02-01', updatedAt: '2026-09-01T00:00:00.000Z' }),
        makeCard({ id: 'future_1', symbol: '000333', name: '美的集团', reviewOn: '2027-02-01' }),
      ],
    });
    stubDiscoverFetch({ success: false, error: 'down' });

    render(
      <MemoryRouter initialEntries={['/']}>
        <DiscoverPage />
      </MemoryRouter>,
    );

    const status = await screen.findByTestId('home-thesis-status');
    expect(status.textContent).toContain('本机观点 4 条');
    expect(status.textContent).toContain('待复查 3 条');
    expect(status.textContent).toContain('逾期 1');
    expect(status.textContent).toContain('今日到期 1');
    expect(status.textContent).toContain('久未复核 1');
    expect(status.textContent).toContain('价格越界请在观点页核对');
    expect(screen.getByRole('link', { name: /去复查 3 条/ }).getAttribute('href')).toBe('/knowledge?tab=theses&review=1');
  });

  it('全部观点未到期时直链观点档案页，不误报待复查', async () => {
    useThesisStore.setState({
      cards: [makeCard({ id: 'future_only', symbol: '000333', name: '美的集团', reviewOn: '2027-02-01' })],
    });
    stubDiscoverFetch({ success: false, error: 'down' });

    render(
      <MemoryRouter initialEntries={['/']}>
        <DiscoverPage />
      </MemoryRouter>,
    );

    const status = await screen.findByTestId('home-thesis-status');
    expect(status.textContent).toContain('本机观点 1 条');
    expect(status.textContent).toContain('暂未到复查日');
    expect(screen.getByRole('link', { name: /管理观点与档案/ }).getAttribute('href')).toBe('/knowledge?tab=theses');
  });
});
