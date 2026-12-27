import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import StockThesisPanel from '../components/Stock/StockThesisPanel';
import { useThesisStore, type ThesisCard } from '../store/useThesisStore';
import { apiService } from '../services/api';
import { deleteEntry } from '../utils/knowledgeStore';

const makeCard = (): ThesisCard => ({
  id: 'thesis_archive_1',
  symbol: '600519',
  name: '贵州茅台',
  stance: 'bullish',
  thesis: '高端酒需求稳定。',
  catalysts: '春节动销',
  risks: '批价下行',
  invalidation: '营收转负',
  valuation: { buy: 1200, fair: 1500, sell: 1800 },
  confidence: 'medium',
  evidence: [{ type: 'data', label: '本页行情与财务数据', url: '/stocks/600519' }],
  research: [],
  revisions: [{ at: '2026-11-06T10:00:00.000Z', note: '创建观点卡' }],
  createdAt: '2026-11-06T10:00:00.000Z',
  updatedAt: '2026-11-06T10:00:00.000Z',
});

const seedNote = () => {
  localStorage.setItem('clair_knowledge_base', JSON.stringify([{
    id: 'note_archive_1',
    question: '白酒批价与渠道跟踪',
    answer: '批价企稳，渠道库存回落。',
    category: '学习笔记',
    tags: ['白酒'],
    page: '手动笔记',
    symbol: '600519',
    createdAt: '2026-11-05T02:00:00.000Z',
  }]));
};

const seedMultiParagraphNote = () => {
  localStorage.setItem('clair_knowledge_base', JSON.stringify([{
    id: 'note_para_1',
    question: '渠道库存多段复盘',
    answer: '批价企稳，渠道库存回落。\n\n合同负债改善，重点看春节动销。\n\n仍需跟踪动销数据。',
    category: '学习笔记',
    tags: ['白酒'],
    page: '手动笔记',
    symbol: '600519',
    createdAt: '2026-11-05T02:00:00.000Z',
  }]));
};

const renderPanel = () => render(
  <MemoryRouter>
    <StockThesisPanel symbol="600519" name="贵州茅台" />
  </MemoryRouter>,
);

describe('观点卡研究档案', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
    useThesisStore.setState({ cards: [makeCard()] });
    seedNote();
  });

  it('关联笔记：列出真实笔记、写入档案、可回到知识库定位并移除', async () => {
    renderPanel();
    expect(screen.getByText('研究档案')).toBeTruthy();
    expect(screen.getByText('还没有关联笔记或研报。把研究过程沉淀到这里，复盘时不用重新找。')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /关联笔记/ }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('白酒批价与渠道跟踪')).toBeTruthy();
    fireEvent.click(within(dialog).getByText('白酒批价与渠道跟踪'));
    fireEvent.click(await within(dialog).findByRole('button', { name: '关联选中（1）' }));

    await waitFor(() => {
      expect(useThesisStore.getState().cards[0].research).toHaveLength(1);
    });
    const link = await screen.findByRole('link', { name: '白酒批价与渠道跟踪' });
    expect(link.getAttribute('href')).toBe('/knowledge?note=note_archive_1');
    expect(screen.getAllByText('学习笔记 · 600519 · 2026-11-05').length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole('button', { name: '移除笔记：白酒批价与渠道跟踪' }));
    await waitFor(() => expect(useThesisStore.getState().cards[0].research).toHaveLength(0));
    expect(screen.getByText('还没有关联笔记或研报。把研究过程沉淀到这里，复盘时不用重新找。')).toBeTruthy();
  });

  it('沉淀研报：读取真实接口、保存来源与链接、站内打开正文', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    vi.spyOn(apiService, 'get').mockResolvedValue({
      success: true,
      data: {
        items: [{
          id: 'AP202611041831416424',
          title: '2026Q3点评：营收利润均超预期',
          orgName: '国信证券',
          publishDate: '2026-11-04',
          rating: '增持',
          url: 'https://example.com/report/1',
        }],
      },
    });

    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: /沉淀研报/ }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText('2026Q3点评：营收利润均超预期')).toBeTruthy();
    fireEvent.click(within(dialog).getByText('2026Q3点评：营收利润均超预期'));
    fireEvent.click(await within(dialog).findByRole('button', { name: '沉淀选中（1）' }));

    await waitFor(() => {
      const research = useThesisStore.getState().cards[0].research;
      expect(research).toHaveLength(1);
      expect(research[0]).toMatchObject({
        kind: 'report',
        id: 'AP202611041831416424',
        title: '2026Q3点评：营收利润均超预期',
        meta: '国信证券 · 2026-11-04',
        url: 'https://example.com/report/1',
      });
    });

    const detailLink = await screen.findByRole('link', { name: '2026Q3点评：营收利润均超预期' });
    expect(detailLink.getAttribute('href')).toBe('/report-center/AP202611041831416424');
    expect(open).not.toHaveBeenCalled();
  });

  it('关联多段笔记可选第 2 段：记录段落地标、链接带 para、展示该段摘要', async () => {
    localStorage.clear();
    useThesisStore.setState({ cards: [makeCard()] });
    seedMultiParagraphNote();

    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: /关联笔记/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByText('渠道库存多段复盘'));

    // 多段笔记勾选后出现段落选择，默认第 1 段
    const combo = await within(dialog).findByRole('combobox');
    expect(combo).toBeTruthy();
    expect(within(dialog).getByText('第 1 段：批价企稳，渠道库存回落。')).toBeTruthy();
    fireEvent.mouseDown(combo);
    fireEvent.click(await screen.findByText(/第 2 段：合同负债改善/));
    fireEvent.click(within(dialog).getByRole('button', { name: '关联选中（1）' }));

    await waitFor(() => {
      expect(useThesisStore.getState().cards[0].research).toHaveLength(1);
    });
    const stored = useThesisStore.getState().cards[0].research[0];
    expect(stored.locator).toEqual({
      paragraph: 1,
      excerpt: '合同负债改善，重点看春节动销。',
      sourceParagraph: '合同负债改善，重点看春节动销。',
    });

    const anchor = await screen.findByRole('link', { name: '渠道库存多段复盘' });
    expect(anchor.getAttribute('href')).toBe('/knowledge?note=note_para_1&para=1');
    expect(screen.getByText('「合同负债改善，重点看春节动销。」')).toBeTruthy();
    expect(screen.getAllByText('学习笔记 · 600519 · 2026-11-05').length).toBeGreaterThan(0);
  });

  it('关联时能核对并保留完整链接，重载后同名异址不高亮', async () => {
    seedMultiParagraphNote();
    const [note] = JSON.parse(localStorage.getItem('clair_knowledge_base')!);
    const raw = '[原始公告](https://example.invalid/Q1)';
    note.answer = raw + '\n第二段。';
    localStorage.setItem('clair_knowledge_base', JSON.stringify([note]));
    const page = renderPanel();
    fireEvent.click(screen.getByRole('button', { name: /关联笔记/ }));
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.click(dialog.getByText(note.question));
    expect(dialog.getByText(raw)).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: '关联选中（1）' }));
    expect((await screen.findByRole('link', { name: note.question })).getAttribute('href')).toContain('&para=0');
    page.unmount();
    note.answer = note.answer.replace('Q1', 'Q2');
    localStorage.setItem('clair_knowledge_base', JSON.stringify([note]));
    await useThesisStore.persist.rehydrate();
    expect(useThesisStore.getState().cards[0].research[0].locator).toEqual({
      paragraph: 0, excerpt: '原始公告', sourceParagraph: raw,
    });
    renderPanel();
    expect(screen.getByRole('link', { name: note.question }).getAttribute('href')).toBe('/knowledge?note=' + note.id);
    expect(screen.getByText(/不高亮/)).toBeTruthy();
  });

  it('来源笔记被删除后不再渲染死链，保留标题、元数据、摘要并标注已失效', async () => {
    localStorage.clear();
    useThesisStore.setState({
      cards: [{
        ...makeCard(),
        research: [{
          kind: 'note',
          id: 'note_para_1',
          title: '渠道库存多段复盘',
          meta: '学习笔记 · 600519 · 2026-11-05',
          locator: { paragraph: 1, excerpt: '合同负债改善，重点看春节动销。' },
          addedAt: '2026-11-06T10:00:00.000Z',
        }],
      }],
    });
    seedMultiParagraphNote();

    const { unmount } = renderPanel();
    const live = await screen.findByRole('link', { name: '渠道库存多段复盘' });
    expect(live.getAttribute('href')).toBe('/knowledge?note=note_para_1&para=1');
    unmount();

    deleteEntry('note_para_1');
    renderPanel();
    expect(screen.getByText('渠道库存多段复盘')).toBeTruthy();
    expect(screen.queryByRole('link', { name: '渠道库存多段复盘' })).toBeNull();
    expect(screen.getAllByText('学习笔记 · 600519 · 2026-11-05').length).toBeGreaterThan(0);
    expect(screen.getByText(/已失效（保留记录）/)).toBeTruthy();
    expect(screen.getByText(/合同负债改善，重点看春节动销。/)).toBeTruthy();
  });

  it('linkResearch 将段落地标随档案一并持久化', () => {
    act(() => {
      const ok = useThesisStore.getState().linkResearch('600519', {
        kind: 'note',
        id: 'note_loc_1',
        title: '定位笔记',
        meta: '学习笔记 · 2026-11-05',
        locator: { paragraph: 1, excerpt: '合同负债改善，重点看春节动销。' },
      });
      expect(ok).toBe(true);
    });
    const stored = useThesisStore.getState().cards[0].research[0];
    expect(stored.locator).toEqual({ paragraph: 1, excerpt: '合同负债改善，重点看春节动销。' });
  });
});
