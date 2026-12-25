// @vitest-environment jsdom
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { act } from 'react';
import { clearAuthTokens, setAuthTokens, setStoredUser } from '../utils/authToken';
import { getEntries, saveManualNote, type KnowledgeEntry } from '../utils/knowledgeStore';
import { useThesisStore, type ThesisCard } from '../store/useThesisStore';
import { getThesisReviewStatus } from '../utils/thesisCheck';
import {
  RESEARCH_ARCHIVE_FORMAT,
  RESEARCH_ARCHIVE_MAX_BYTES,
  RESEARCH_ARCHIVE_VERSION,
  applyResearchArchiveImport,
  exportResearchArchive,
  previewResearchArchiveImport,
} from '../utils/researchArchive';
import ThesisListView from '../components/Research/ThesisListView';

async function login(id: string) {
  await act(async () => {
    setAuthTokens(`token-${id}`);
    setStoredUser({ id });
    await Promise.resolve();
  });
}

function buildTenSyntheticRecords(today = '2026-12-25') {
  const symbols = [
    ['600519', '贵州茅台', '消费', '2026-12-20'],
    ['000858', '五粮液', '消费', '2026-12-25'],
    ['300750', '宁德时代', '新能源', '2027-01-15'],
    ['601318', '中国平安', '金融', '2026-12-10'],
    ['000333', '美的集团', '家电', '2027-02-01'],
    ['600036', '招商银行', '金融', '2026-12-25'],
    ['600276', '恒瑞医药', '医药', '2027-03-01'],
    ['002594', '比亚迪', '新能源', '2026-12-18'],
    ['601012', '隆基绿能', '新能源', '2027-01-30'],
    ['600900', '长江电力', '公用事业', '2027-04-01'],
  ] as const;

  const notes: KnowledgeEntry[] = symbols.map(([symbol, name, tag], idx) => ({
    id: `note_syn_${idx + 1}`,
    question: `${name}跟踪笔记 ${idx + 1}`,
    answer: `第一段：${name}核心假设记录。\n\n第二段：需要核对的披露与反例 ${idx + 1}。`,
    category: idx % 2 === 0 ? '产业知识' : '学习笔记',
    tags: [tag, '合成样本'],
    page: '手动笔记',
    symbol,
    createdAt: `2026-12-${String(idx + 1).padStart(2, '0')}T08:00:00.000Z`,
  }));

  const cards: ThesisCard[] = symbols.map(([symbol, name, tag, reviewOn], idx) => ({
    id: `thesis_syn_${idx + 1}`,
    symbol,
    name,
    stance: idx % 4 === 0 ? 'bullish' : idx % 4 === 1 ? 'watch' : idx % 4 === 2 ? 'neutral' : 'bearish',
    thesis: `${name}核心论点：验证订单与现金流质量 #${idx + 1}`,
    catalysts: `${name}催化条件 #${idx + 1}`,
    risks: `${name}风险因素 #${idx + 1}`,
    invalidation: `${name}连续两季收入转负`,
    valuation: { buy: 10 + idx, fair: 15 + idx, sell: 20 + idx },
    confidence: idx % 3 === 0 ? 'high' : idx % 3 === 1 ? 'medium' : 'low',
    reviewOn,
    tags: [tag, idx < 5 ? '重点跟踪' : '观察池'],
    evidence: [
      {
        type: 'data',
        field: 'roe',
        evidenceId: `ev_syn_${idx + 1}`,
        rawValue: 10 + idx,
        unit: '%',
        source: '东方财富',
        period: '2026-09-30',
        tradeDate: today,
        label: `ROE ${10 + idx}%`,
        url: `/stocks/${symbol}?evidence=ev_syn_${idx + 1}#stock-thesis`,
      },
    ],
    research: [
      {
        kind: 'note',
        id: notes[idx].id,
        title: notes[idx].question,
        meta: `${notes[idx].category} · ${symbol}`,
        locator: { paragraph: 1, excerpt: `需要核对的披露与反例 ${idx + 1}。` },
        addedAt: '2026-12-20T09:00:00.000Z',
      },
    ],
    revisions: [
      { at: '2026-12-10T09:00:00.000Z', note: '创建观点卡' },
      {
        at: '2026-12-20T09:00:00.000Z',
        note: '更新了核心逻辑',
        previous: {
          thesis: `${name}旧论点 #${idx + 1}`,
          invalidation: `${name}旧证伪`,
          stance: 'watch',
          reviewOn: '2026-12-31',
          evidence: [],
        },
      },
    ],
    createdAt: '2026-12-10T09:00:00.000Z',
    updatedAt: '2026-12-20T09:00:00.000Z',
  }));

  return { cards, notes };
}

function seedAccount(owner: string, cards: ThesisCard[], notes: KnowledgeEntry[]) {
  const cardKey = `clair-thesis-cards-v1:user:${owner}`;
  const noteKey = `clair_knowledge_base:user:${owner}`;
  localStorage.setItem(cardKey, JSON.stringify({ state: { cards }, version: 2 }));
  localStorage.setItem(noteKey, JSON.stringify(notes));
  useThesisStore.setState({ cards });
}

beforeEach(() => {
  localStorage.clear();
  clearAuthTokens();
  useThesisStore.setState({ cards: [] });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
  clearAuthTokens();
});

describe('M2 · 个人研究档案导出/导入（10 条合成记录全链路）', () => {
  it('10 条合成记录导出 → 导入空白配置保留 ID/关联/段落定位/版本/标签 → 重复导入 0 新增', async () => {
    const { cards, notes } = buildTenSyntheticRecords();
    await login('exportA');
    seedAccount('exportA', cards, notes);

    const exported = exportResearchArchive('exportA');
    expect(exported.bundle.format).toBe(RESEARCH_ARCHIVE_FORMAT);
    expect(exported.bundle.formatVersion).toBe(RESEARCH_ARCHIVE_VERSION);
    expect(exported.bundle.localOnly).toBe(true);
    expect(exported.bundle.cards).toHaveLength(10);
    expect(exported.bundle.notes).toHaveLength(10);
    expect(exported.filename).toMatch(/^clair-research-archive-\d{4}-\d{2}-\d{2}\.json$/);

    // 切换到全新的空白账号（不修改 exportA 原区）
    await login('blankB');
    expect(useThesisStore.getState().cards).toEqual([]);
    expect(getEntries()).toEqual([]);

    const preview = previewResearchArchiveImport(exported.json, 'blankB');
    expect(preview.addedCards).toHaveLength(10);
    expect(preview.identicalCards).toHaveLength(0);
    expect(preview.cardConflicts).toHaveLength(0);
    expect(preview.addedNotes).toHaveLength(10);
    expect(preview.identicalNotes).toHaveLength(0);
    expect(preview.noteConflicts).toHaveLength(0);
    expect(preview.brokenLinks).toEqual([]);

    const result = await applyResearchArchiveImport(preview);
    expect(result.addedCards).toBe(10);
    expect(result.addedNotes).toBe(10);
    expect(result.brokenLinks).toEqual([]);

    const restoredCards = useThesisStore.getState().cards;
    const restoredNotes = getEntries();
    expect(restoredCards).toHaveLength(10);
    expect(restoredNotes).toHaveLength(10);
    for (const orig of cards) {
      const hit = restoredCards.find((item) => item.id === orig.id);
      expect(hit, orig.id).toBeTruthy();
      expect(hit?.symbol).toBe(orig.symbol);
      expect(hit?.tags).toEqual(orig.tags);
      expect(hit?.revisions).toEqual(orig.revisions);
      expect(hit?.evidence).toEqual(orig.evidence);
      expect(hit?.research).toEqual(orig.research);
      const linkedNote = restoredNotes.find((n) => n.id === orig.research[0].id);
      expect(linkedNote?.question).toBe(orig.research[0].title);
    }

    // 再次导入同一份文件：10 条全重复跳过，不产生双份
    const secondPreview = previewResearchArchiveImport(exported.json, 'blankB');
    expect(secondPreview.addedCards).toHaveLength(0);
    expect(secondPreview.identicalCards).toHaveLength(10);
    expect(secondPreview.cardConflicts).toHaveLength(0);
    expect(secondPreview.addedNotes).toHaveLength(0);
    expect(secondPreview.identicalNotes).toHaveLength(10);
    expect(secondPreview.noteConflicts).toHaveLength(0);
    const secondResult = await applyResearchArchiveImport(secondPreview);
    expect(secondResult.addedCards).toBe(0);
    expect(secondResult.replacedCards).toBe(0);
    expect(secondResult.skippedCards).toBe(10);
    expect(useThesisStore.getState().cards).toHaveLength(10);
    expect(getEntries()).toHaveLength(10);

    // exportA 分区未被改动
    await login('exportA');
    expect(useThesisStore.getState().cards).toHaveLength(10);
  });

  it('冲突默认保留本机；逐项选择覆盖后仅替换选定条目（含同股票不同 ID）', async () => {
    const { cards, notes } = buildTenSyntheticRecords();
    await login('conflictU');
    const localCards = structuredClone(cards);
    const localNotes = structuredClone(notes);
    // 1) 同 ID 内容不同
    localCards[0].thesis = '本机已修订的新论点';
    // 2) 同股票不同 ID
    localCards[1] = { ...localCards[1], id: 'thesis_local_alt_2', thesis: '本机另一张同股观点' };
    // 3) 同 ID 笔记内容不同
    localNotes[2].answer = '本机已更新的笔记正文';
    seedAccount('conflictU', localCards, localNotes);

    const bundleJson = JSON.stringify({
      format: RESEARCH_ARCHIVE_FORMAT,
      formatVersion: RESEARCH_ARCHIVE_VERSION,
      exportedAt: '2026-12-25T10:00:00.000Z',
      localOnly: true,
      cards,
      notes,
    });

    const preview = previewResearchArchiveImport(bundleJson, 'conflictU');
    expect(preview.addedCards).toHaveLength(0);
    expect(preview.identicalCards).toHaveLength(8);
    expect(preview.cardConflicts).toHaveLength(2);
    expect(preview.cardConflicts.map((c) => c.reason).sort()).toEqual(['id_mismatch', 'symbol_mismatch']);
    expect(preview.identicalNotes).toHaveLength(9);
    expect(preview.noteConflicts).toHaveLength(1);

    // 默认策略：全部 skip，本机原件保持不动
    const skipped = await applyResearchArchiveImport(preview);
    expect(skipped.replacedCards).toBe(0);
    expect(skipped.replacedNotes).toBe(0);
    expect(useThesisStore.getState().findBySymbol('600519')?.thesis).toBe('本机已修订的新论点');
    expect(useThesisStore.getState().findBySymbol('000858')?.id).toBe('thesis_local_alt_2');
    expect(getEntries().find((n) => n.id === 'note_syn_3')?.answer).toBe('本机已更新的笔记正文');

    // 显式选择仅覆盖同 ID 的观点卡与笔记，保留同股异 ID 的本机卡
    const idCardConflict = preview.cardConflicts.find((c) => c.reason === 'id_mismatch')!;
    const symbolCardConflict = preview.cardConflicts.find((c) => c.reason === 'symbol_mismatch')!;
    const noteConflict = preview.noteConflicts[0];
    const replaced = await applyResearchArchiveImport(
      previewResearchArchiveImport(bundleJson, 'conflictU'),
      {
        [idCardConflict.key]: 'replace',
        [symbolCardConflict.key]: 'skip',
        [noteConflict.key]: 'replace',
      },
    );
    expect(replaced.replacedCards).toBe(1);
    expect(replaced.skippedCards).toBe(9);
    expect(replaced.replacedNotes).toBe(1);
    expect(useThesisStore.getState().findBySymbol('600519')?.thesis).toBe(cards[0].thesis);
    expect(useThesisStore.getState().findBySymbol('000858')?.id).toBe('thesis_local_alt_2');
    expect(getEntries().find((n) => n.id === 'note_syn_3')?.answer).toBe(notes[2].answer);
    expect(useThesisStore.getState().cards).toHaveLength(10);
  });

  it('删除观点卡与关联笔记后，再导入可完整恢复 ID、关联与版本', async () => {
    const { cards, notes } = buildTenSyntheticRecords();
    await login('restoreU');
    seedAccount('restoreU', cards, notes);
    const exported = exportResearchArchive('restoreU');

    // 删除 2 张观点卡和 1 条关联笔记（保留第 3 张观点卡，它原本引用 note_syn_3）
    const remainingCards = cards.filter((c) => c.id !== 'thesis_syn_1' && c.id !== 'thesis_syn_2');
    const remainingNotes = notes.filter((n) => n.id !== 'note_syn_3');
    seedAccount('restoreU', remainingCards, remainingNotes);
    expect(useThesisStore.getState().cards).toHaveLength(8);
    expect(getEntries()).toHaveLength(9);

    const preview = previewResearchArchiveImport(exported.json, 'restoreU');
    expect(preview.addedCards.map((c) => c.id).sort()).toEqual(['thesis_syn_1', 'thesis_syn_2']);
    expect(preview.addedNotes.map((n) => n.id)).toEqual(['note_syn_3']);
    expect(preview.brokenLinks).toEqual([]);

    const result = await applyResearchArchiveImport(preview);
    expect(result.addedCards).toBe(2);
    expect(result.addedNotes).toBe(1);
    expect(useThesisStore.getState().cards).toHaveLength(10);
    expect(getEntries()).toHaveLength(10);
    expect(useThesisStore.getState().findBySymbol('600519')?.revisions).toHaveLength(2);
    expect(getEntries().find((n) => n.id === 'note_syn_3')?.question).toBe(notes[2].question);
  });

  it('负例：拒绝损坏文件、非法格式、超大文件、重复键及本机存储损坏', async () => {
    const { cards, notes } = buildTenSyntheticRecords();
    await login('guardU');

    expect(() => previewResearchArchiveImport('{not-json', 'guardU')).toThrow();
    expect(() => previewResearchArchiveImport(JSON.stringify({ format: 'other', formatVersion: 1, cards: [], notes: [] }), 'guardU')).toThrow(/格式/);
    expect(() => previewResearchArchiveImport(JSON.stringify({ format: RESEARCH_ARCHIVE_FORMAT, formatVersion: 2, cards: [], notes: [] }), 'guardU')).toThrow(/版本/);
    expect(() => previewResearchArchiveImport('x'.repeat(RESEARCH_ARCHIVE_MAX_BYTES + 1), 'guardU')).toThrow(/5 MB/);

    // 包内重复股票
    const dupSymbolCards = [cards[0], { ...cards[1], symbol: cards[0].symbol }];
    expect(() => previewResearchArchiveImport(JSON.stringify({
      format: RESEARCH_ARCHIVE_FORMAT,
      formatVersion: RESEARCH_ARCHIVE_VERSION,
      exportedAt: '2026-12-25T10:00:00.000Z',
      localOnly: true,
      cards: dupSymbolCards,
      notes: [],
    }), 'guardU')).toThrow(/重复/);

    // 缺失关联笔记时保留记录并显式列出 brokenLinks
    const partialPreview = previewResearchArchiveImport(JSON.stringify({
      format: RESEARCH_ARCHIVE_FORMAT,
      formatVersion: RESEARCH_ARCHIVE_VERSION,
      exportedAt: '2026-12-25T10:00:00.000Z',
      localOnly: true,
      cards: [cards[0]],
      notes: [],
    }), 'guardU');
    expect(partialPreview.brokenLinks).toHaveLength(1);
    expect(partialPreview.brokenLinks[0].noteId).toBe(notes[0].id);

    // 本机原始存储损坏时拒绝导出和导入，且不覆盖原件
    localStorage.setItem('clair-thesis-cards-v1:user:guardU', '{broken');
    expect(() => exportResearchArchive('guardU')).toThrow(/损坏|异常/);
    expect(() => previewResearchArchiveImport(JSON.stringify({
      format: RESEARCH_ARCHIVE_FORMAT,
      formatVersion: RESEARCH_ARCHIVE_VERSION,
      exportedAt: '2026-12-25T10:00:00.000Z',
      localOnly: true,
      cards: [cards[0]],
      notes: [notes[0]],
    }), 'guardU')).toThrow(/原件|异常/);
    expect(localStorage.getItem('clair-thesis-cards-v1:user:guardU')).toBe('{broken');
  });

  it('负例：换号、其他标签页竞态与二次写入失败都会拒绝或回滚', async () => {
    const { cards, notes } = buildTenSyntheticRecords();
    await login('raceA');
    const json = JSON.stringify({
      format: RESEARCH_ARCHIVE_FORMAT,
      formatVersion: RESEARCH_ARCHIVE_VERSION,
      exportedAt: '2026-12-25T10:00:00.000Z',
      localOnly: true,
      cards: [cards[0]],
      notes: [notes[0]],
    });

    // 1) 换号后迟到确认被拒绝，不写入新账号
    const previewA = previewResearchArchiveImport(json, 'raceA');
    await login('raceB');
    await expect(applyResearchArchiveImport(previewA)).rejects.toThrow(/账号/);
    expect(localStorage.getItem('clair-thesis-cards-v1:user:raceB')).toBeNull();
    expect(localStorage.getItem('clair_knowledge_base:user:raceB')).toBeNull();

    // 2) 预览后其他标签页修改磁盘被拒绝
    const previewB = previewResearchArchiveImport(json, 'raceB');
    saveManualNote({ title: '并发新笔记', content: '别处写入', category: '学习笔记' }, 'raceB');
    await expect(applyResearchArchiveImport(previewB)).rejects.toThrow(/变化|刷新/);

    // 3) 写入观点卡失败时回滚刚刚写入的笔记
    await login('rollbackU');
    const previewR = previewResearchArchiveImport(json, 'rollbackU');
    const originalSetItem = localStorage.setItem.bind(localStorage);
    let calls = 0;
    const setItemSpy = vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      calls += 1;
      if (calls === 2) throw new Error('QuotaExceededError');
      return originalSetItem(key, value);
    });
    await expect(applyResearchArchiveImport(previewR)).rejects.toThrow(/QuotaExceededError/);
    expect(calls).toBeGreaterThanOrEqual(2);
    setItemSpy.mockRestore();
    expect(localStorage.getItem('clair_knowledge_base:user:rollbackU')).toBeNull();
    expect(localStorage.getItem('clair-thesis-cards-v1:user:rollbackU')).toBeNull();
  });

  it('应用内到期复查状态严格校验日期（上海时区），且不调用系统通知', () => {
    const now = new Date('2026-12-25T08:00:00.000Z');
    const updatedAt = '2026-12-20T00:00:00.000Z';
    expect(getThesisReviewStatus({ reviewOn: '2026-12-20', updatedAt }, null, now).kind).toBe('overdue');
    expect(getThesisReviewStatus({ reviewOn: '2026-12-25', updatedAt }, null, now).kind).toBe('due_today');
    expect(getThesisReviewStatus({ reviewOn: '2026-12-26', updatedAt }, null, now).kind).toBe('upcoming');
    expect(getThesisReviewStatus({ reviewOn: '', updatedAt }, null, now).kind).toBe('unscheduled');
    expect(getThesisReviewStatus({ reviewOn: '2026-02-30', updatedAt }, null, now).kind).toBe('unscheduled');
    expect(getThesisReviewStatus({ reviewOn: '2026-12-25', updatedAt }, null, now).needsReview).toBe(true);
    expect(getThesisReviewStatus({ reviewOn: '2026-12-26', updatedAt }, null, now).needsReview).toBe(false);
  });

  it('空白观点列表仍可从导入弹窗核对并恢复研究档案', async () => {
    const { cards, notes } = buildTenSyntheticRecords();
    await login('uiBlank');
    render(
      <MemoryRouter>
        <ThesisListView />
      </MemoryRouter>,
    );
    expect(screen.getByText('还没有观点卡')).toBeTruthy();
    expect(screen.getByText(/不等于云端备份/)).toBeTruthy();

    const fileInput = screen.getByLabelText('选择研究档案文件') as HTMLInputElement;
    const file = {
      name: 'archive.json',
      size: 1000,
      text: async () => JSON.stringify({
        format: RESEARCH_ARCHIVE_FORMAT,
        formatVersion: RESEARCH_ARCHIVE_VERSION,
        exportedAt: '2026-12-25T10:00:00.000Z',
        localOnly: true,
        cards: cards.slice(0, 2),
        notes: notes.slice(0, 2),
      }),
    } as unknown as File;
    fireEvent.change(fileInput, { target: { files: [file] } });

    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/核对研究档案导入/)).toBeTruthy();
    expect(within(dialog).getByText(/观点卡：新增 2/)).toBeTruthy();
    expect(within(dialog).getByText(/笔记：新增 2/)).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: '确认导入本机' }));
    await waitFor(() => {
      expect(screen.getByText('贵州茅台')).toBeTruthy();
      expect(screen.getByText('五粮液')).toBeTruthy();
    });
    expect(screen.queryByText('已失效')).toBeNull();
    expect(getEntries()).toHaveLength(2);
  });
});
