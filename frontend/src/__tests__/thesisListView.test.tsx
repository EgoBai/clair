import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import ThesisListView from '../components/Research/ThesisListView';
import { useThesisStore, type ThesisCard } from '../store/useThesisStore';

vi.mock('../hooks/useThesisPrices', () => ({
  useThesisPrices: vi.fn(() => ({})),
}));

import { useThesisPrices } from '../hooks/useThesisPrices';

const makeCard = (overrides: Partial<ThesisCard>): ThesisCard => ({
  id: 'thesis_test_1',
  symbol: '600519',
  name: '贵州茅台',
  stance: 'bullish',
  thesis: '高端酒需求稳定。',
  catalysts: '春节动销',
  risks: '批价下行',
  invalidation: '营收转负',
  valuation: { buy: 1200, fair: 1500, sell: 1800 },
  confidence: 'medium',
  reviewOn: '2027-01-15',
  evidence: [{ type: 'data', label: '本页行情与财务数据', url: '/stocks/600519' }],
  research: [],
  revisions: [{ at: '2026-11-06T10:00:00.000Z', note: '创建观点卡' }],
  createdAt: '2026-11-06T10:00:00.000Z',
  updatedAt: '2026-11-06T10:00:00.000Z',
  ...overrides,
});

const renderList = () => render(
  <MemoryRouter>
    <ThesisListView />
  </MemoryRouter>,
);

describe('观点卡列表', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-25T08:00:00.000Z'));
    vi.mocked(useThesisPrices).mockReturnValue({});
    localStorage.clear();
    useThesisStore.setState({
      cards: [
        makeCard({}),
        makeCard({
          id: 'thesis_test_2',
          symbol: '000002',
          name: '万科A',
          stance: 'watch',
          thesis: '等待销售数据企稳。',
          valuation: { buy: null, fair: null, sell: null },
          evidence: [{ type: 'data', label: '该股公告', url: '/stocks/000002' }],
        }),
      ],
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('展示全部观点卡并提供个股与证据链接', () => {
    renderList();
    expect(screen.getByText('贵州茅台')).toBeTruthy();
    expect(screen.getByText('万科A')).toBeTruthy();
    expect(screen.getByText('看多')).toBeTruthy();
    expect(screen.getByText('观察')).toBeTruthy();
    expect(screen.getByText('估值 未填写')).toBeTruthy();
    const links = screen.getAllByRole('link').filter((a) => a.getAttribute('href') === '/stocks/600519');
    expect(links.length).toBeGreaterThanOrEqual(2);
    expect(screen.getByRole('link', { name: '本页行情与财务数据' }).getAttribute('href')).toBe('/stocks/600519');
    // 观点检查区必须渲染；测试环境无行情，结论只能是「待验证」，不能伪造「有效」
    expect(screen.getAllByText(/观点检查/).length).toBe(2);
    expect(screen.getAllByText(/待验证/).length).toBe(2);
    // 375px 下筛选条不能撑破页面，只允许自身横滚
    const filterGroup = screen.getByRole('radiogroup');
    expect(filterGroup.parentElement?.style.overflowX).toBe('auto');
  });

  it('按结论与关键词过滤，不显示不匹配的卡', () => {
    renderList();
    fireEvent.click(screen.getByText('看多 1'));
    expect(screen.getByText('贵州茅台')).toBeTruthy();
    expect(screen.queryByText('万科A')).toBeNull();

    fireEvent.click(screen.getByText('全部 2'));
    const input = screen.getByPlaceholderText('搜索公司、论点、标签、风险或证伪条件');
    fireEvent.change(input, { target: { value: '销售数据' } });
    expect(screen.queryByText('贵州茅台')).toBeNull();
    expect(screen.getByText('万科A')).toBeTruthy();
  });

  it('展示研究档案，并可按档案标题或来源检索观点', () => {
    // 档案里的来源笔记必须真实存在，否则按「来源已失效」保留记录、不渲染死链。
    localStorage.setItem('clair_knowledge_base', JSON.stringify([{
      id: 'n1',
      question: '白酒批价跟踪',
      answer: '批价企稳，渠道库存回落。',
      category: '学习笔记',
      tags: [],
      page: '手动笔记',
      createdAt: '2026-11-05T02:00:00.000Z',
    }]));
    useThesisStore.setState({
      cards: [
        makeCard({
          research: [
            { kind: 'note', id: 'n1', title: '白酒批价跟踪', meta: '学习笔记 · 600519', addedAt: '2026-11-06T10:00:00.000Z' },
            { kind: 'report', id: 'r1', title: 'Q3 点评', meta: '国信证券 · 2026-11-04', url: 'https://example.com/r1', addedAt: '2026-11-06T10:00:00.000Z' },
          ],
        }),
        makeCard({ id: 'thesis_test_2', symbol: '000002', name: '万科A', thesis: '等待销售数据企稳。' }),
      ],
    });
    renderList();
    expect(screen.getAllByText('研究档案').length).toBe(1);
    expect(screen.getByRole('link', { name: '白酒批价跟踪' }).getAttribute('href')).toBe('/knowledge?note=n1');
    expect(screen.getByRole('link', { name: 'Q3 点评' }).getAttribute('href')).toBe('/report-center/r1');

    const input = screen.getByPlaceholderText('搜索公司、论点、标签、风险或证伪条件');
    fireEvent.change(input, { target: { value: '国信证券' } });
    expect(screen.getByText('贵州茅台')).toBeTruthy();
    expect(screen.queryByText('万科A')).toBeNull();
  });

  it('空态告诉用户去哪里建立第一张观点卡', () => {
    useThesisStore.setState({ cards: [] });
    renderList();
    expect(screen.getByText('还没有观点卡')).toBeTruthy();
    expect(screen.getByRole('button', { name: /去个股写观点/ })).toBeTruthy();
  });

  it('缺证据或缺项时隐藏自动判定（不显示「观点检查」）', () => {
    useThesisStore.setState({
      cards: [
        makeCard({ id: 'thesis_complete', symbol: '600519', name: '贵州茅台' }),
        makeCard({ id: 'thesis_no_evidence', symbol: '000001', name: '平安银行', evidence: [] }),
        makeCard({ id: 'thesis_no_review', symbol: '000002', name: '万科A', reviewOn: '' }),
        makeCard({ id: 'thesis_no_invalidation', symbol: '000858', name: '五粮液', invalidation: '   ' }),
        makeCard({ id: 'thesis_no_thesis', symbol: '000333', name: '美的集团', thesis: '' }),
      ],
    });
    renderList();
    const cardOf = (name: string) => {
      const node = screen.getByText(name).closest('.ant-card');
      expect(node).toBeTruthy();
      return node as HTMLElement;
    };
    // 资料齐全的卡仍可显示自动判定（测试环境无行情 → 待验证，不伪造「有效」）
    expect(within(cardOf('贵州茅台')).getByText(/观点检查/)).toBeTruthy();
    // 缺证据或缺任一必填项：整个自动判定块隐藏，不出任何结论
    for (const name of ['平安银行', '万科A', '五粮液', '美的集团']) {
      expect(within(cardOf(name)).queryByText(/观点检查/)).toBeNull();
    }
    expect(screen.queryByText(/观点检查 · 有效/)).toBeNull();
  });

  it('待复查队列按逾期/到期/价格越界筛选排序，缺证据逾期仍提示且不改立场', () => {
    vi.mocked(useThesisPrices).mockReturnValue({ '600519': 1850, '000333': 60 });
    useThesisStore.setState({
      cards: [
        makeCard({
          id: 'future_ok',
          symbol: '000333',
          name: '美的集团',
          reviewOn: '2027-01-15',
          valuation: { buy: 55, fair: 70, sell: 85 },
          updatedAt: '2026-12-20T00:00:00.000Z',
        }),
        makeCard({
          id: 'price_hit',
          symbol: '600519',
          name: '贵州茅台',
          stance: 'bullish',
          reviewOn: '2027-01-15',
          valuation: { buy: 1200, fair: 1500, sell: 1800 },
          evidence: [{ type: 'data', label: '茅台估值快照', url: '/stocks/600519?evidence=ev1' }],
          updatedAt: '2026-12-20T00:00:00.000Z',
        }),
        makeCard({
          id: 'overdue_incomplete',
          symbol: '000001',
          name: '平安银行',
          reviewOn: '2026-12-22',
          evidence: [],
          updatedAt: '2026-12-10T00:00:00.000Z',
        }),
        makeCard({
          id: 'due_today',
          symbol: '000858',
          name: '五粮液',
          reviewOn: '2026-12-25',
          evidence: [{ type: 'data', label: '五粮液证据', url: '/stocks/000858?evidence=ev2' }],
          updatedAt: '2026-12-20T00:00:00.000Z',
        }),
      ],
    });
    renderList();

    const queueToggle = screen.getByRole('button', { name: /待复查\s*3/ });
    expect(queueToggle.getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByText(/不自动修改立场或结论/)).toBeTruthy();

    fireEvent.click(queueToggle);
    expect(queueToggle.getAttribute('aria-pressed')).toBe('true');

    // 未到期且未越界的美的集团被排除
    expect(screen.queryByText('美的集团')).toBeNull();
    const cards = screen.getAllByTestId('thesis-card');
    expect(cards).toHaveLength(3);
    // 排序：逾期 → 今日到期 → 价格越界
    expect(within(cards[0]).getByText('平安银行')).toBeTruthy();
    expect(within(cards[0]).getByText(/已逾期 3 天/)).toBeTruthy();
    expect(within(cards[0]).queryByText(/观点检查/)).toBeNull();

    expect(within(cards[1]).getByText('五粮液')).toBeTruthy();
    expect(within(cards[1]).getByText(/今日到期/)).toBeTruthy();
    expect(within(cards[1]).getByRole('link', { name: '回看证据' }).getAttribute('href')).toBe('/stocks/000858?evidence=ev2');

    expect(within(cards[2]).getByText('贵州茅台')).toBeTruthy();
    expect(within(cards[2]).getByText(/价格越界待复核/)).toBeTruthy();
    expect(within(cards[2]).getByText('看多')).toBeTruthy();
    expect(within(cards[2]).getByRole('link', { name: '去复核' }).getAttribute('href')).toBe('/stocks/600519#stock-thesis');
    expect(within(cards[0]).getByTestId('thesis-review-alert').style.borderLeft).toContain('var(--color-error)');
    expect(within(cards[0]).queryByRole('link', { name: '回看证据' })).toBeNull();
    expect(useThesisStore.getState().cards.find((c) => c.id === 'price_hit')?.stance).toBe('bullish');
  });

  it('复杂排序（多逾期倒序、已证伪先于存疑先于久未复核）与组合筛选及关闭恢复', () => {
    vi.mocked(useThesisPrices).mockReturnValue({ '600519': 1850, '000858': 160 });
    useThesisStore.setState({
      cards: [
        makeCard({
          id: 'stale_only',
          symbol: '000333',
          name: '美的集团',
          stance: 'watch',
          reviewOn: '2027-01-15',
          updatedAt: '2026-09-01T00:00:00.000Z',
          valuation: { buy: null, fair: null, sell: null },
        }),
        makeCard({
          id: 'price_warning',
          symbol: '000858',
          name: '五粮液',
          stance: 'bullish',
          reviewOn: '2027-01-15',
          updatedAt: '2026-12-20T00:00:00.000Z',
          valuation: { buy: 100, fair: 150, sell: 200 },
        }),
        makeCard({
          id: 'overdue_2',
          symbol: '000001',
          name: '平安银行',
          stance: 'watch',
          reviewOn: '2026-12-23',
          updatedAt: '2026-12-20T00:00:00.000Z',
        }),
        makeCard({
          id: 'price_invalid',
          symbol: '600519',
          name: '贵州茅台',
          stance: 'bullish',
          reviewOn: '2027-01-15',
          updatedAt: '2026-12-20T00:00:00.000Z',
          valuation: { buy: 1200, fair: 1500, sell: 1800 },
          evidence: [{ type: 'data', label: '纯文本无链接来源' }],
        }),
        makeCard({
          id: 'overdue_10',
          symbol: '600036',
          name: '招商银行',
          stance: 'bullish',
          reviewOn: '2026-12-15',
          updatedAt: '2026-12-10T00:00:00.000Z',
        }),
      ],
    });
    renderList();

    const queueToggle = screen.getByRole('button', { name: /待复查\s*5/ });
    fireEvent.click(queueToggle);
    const ordered = screen.getAllByTestId('thesis-card');
    expect(ordered.map((el) => el.textContent)).toEqual([
      expect.stringContaining('招商银行'),
      expect.stringContaining('平安银行'),
      expect.stringContaining('贵州茅台'),
      expect.stringContaining('五粮液'),
      expect.stringContaining('美的集团'),
    ]);
    // 证据无 url 时不渲染「回看证据」
    expect(within(ordered[2]).queryByRole('link', { name: '回看证据' })).toBeNull();

    // 叠加立场与关键词过滤
    fireEvent.click(screen.getByText('看多 3'));
    expect(screen.getAllByTestId('thesis-card')).toHaveLength(3);
    const input = screen.getByPlaceholderText('搜索公司、论点、标签、风险或证伪条件');
    fireEvent.change(input, { target: { value: '五粮液' } });
    expect(screen.getAllByTestId('thesis-card')).toHaveLength(1);
    expect(screen.getByText('五粮液')).toBeTruthy();

    // 清除筛选并关闭待复查，恢复原始存储顺序
    fireEvent.change(input, { target: { value: '' } });
    fireEvent.click(screen.getByText('全部 5'));
    fireEvent.click(queueToggle);
    expect(screen.getAllByTestId('thesis-card')[0].textContent).toContain('美的集团');
  });

  it('无待复查项时筛选展示诚实空态', () => {
    useThesisStore.setState({
      cards: [
        makeCard({
          id: 'future_clean',
          symbol: '000333',
          name: '美的集团',
          reviewOn: '2027-01-15',
          updatedAt: '2026-12-20T00:00:00.000Z',
        }),
      ],
    });
    renderList();
    const queueToggle = screen.getByRole('button', { name: /待复查\s*0/ });
    fireEvent.click(queueToggle);
    expect(screen.getByText('当前没有到期或触发复核的观点卡')).toBeTruthy();
  });

  it('支持按标签筛选、关键词搜标签以及与待复查队列协同过滤', () => {
    useThesisStore.setState({
      cards: [
        makeCard({
          id: 't_due',
          symbol: '600519',
          name: '贵州茅台',
          reviewOn: '2020-01-01',
          updatedAt: '2026-12-20T00:00:00.000Z',
          tags: ['白酒', '核心'],
        }),
        makeCard({
          id: 't_future',
          symbol: '000002',
          name: '万科A',
          reviewOn: '2099-12-31',
          updatedAt: '2026-12-20T00:00:00.000Z',
          tags: ['地产'],
        }),
      ],
    });
    renderList();

    // 到期筛选复用 N2-2 待复查队列
    const queueToggle = screen.getByRole('button', { name: /待复查\s*1/ });
    fireEvent.click(queueToggle);
    expect(screen.getByText('贵州茅台')).toBeTruthy();
    expect(screen.getByText('复查已逾期')).toBeTruthy();
    expect(screen.queryByText('万科A')).toBeNull();

    // 关闭待复查后按标签筛选
    fireEvent.click(queueToggle);
    fireEvent.click(screen.getByRole('button', { name: '地产 (1)' }));
    expect(screen.getByText('万科A')).toBeTruthy();
    expect(screen.queryByText('贵州茅台')).toBeNull();

    // 切回全部标签，通过搜索框匹配标签
    fireEvent.click(screen.getByRole('button', { name: '全部标签' }));
    const input = screen.getByPlaceholderText('搜索公司、论点、标签、风险或证伪条件');
    fireEvent.change(input, { target: { value: '白酒' } });
    expect(screen.getByText('贵州茅台')).toBeTruthy();
    expect(screen.queryByText('万科A')).toBeNull();
  });

  it('从首页带 ?review=1 进入时默认激活待复查队列，关闭后恢复全部', () => {
    useThesisStore.setState({
      cards: [
        makeCard({ id: 't_due', symbol: '600519', name: '贵州茅台', reviewOn: '2020-01-01', updatedAt: '2026-12-20T00:00:00.000Z' }),
        makeCard({ id: 't_future', symbol: '000002', name: '万科A', reviewOn: '2099-12-31', updatedAt: '2026-12-20T00:00:00.000Z' }),
      ],
    });
    render(
      <MemoryRouter initialEntries={['/knowledge?tab=theses&review=1']}>
        <ThesisListView />
      </MemoryRouter>,
    );
    const queueToggle = screen.getByRole('button', { name: /待复查\s*1/ });
    expect(queueToggle.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('贵州茅台')).toBeTruthy();
    expect(screen.queryByText('万科A')).toBeNull();

    fireEvent.click(queueToggle);
    expect(queueToggle.getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByText('万科A')).toBeTruthy();
  });
});
