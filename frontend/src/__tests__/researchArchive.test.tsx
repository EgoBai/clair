// @vitest-environment jsdom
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
  mergeArchivePreview,
  previewResearchArchiveImport,
} from '../utils/researchArchive';
import { noteExcerpt, resolveNoteTarget } from '../utils/noteParagraphs';
import KnowledgeBase from '../pages/KnowledgeBase';
import ThesisListView from '../components/Research/ThesisListView';

// 档案和笔记定位均只依赖本机数据，阻止列表加载外部行情。
vi.mock('../hooks/useThesisPrices', () => ({ useThesisPrices: () => ({}) }));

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

describe('档案回链按合并后的笔记核验段落', () => {
  const excerpt = '目标签注，原始披露为零。';
  const original = '导入的第一段。\n\n' + excerpt;
  const other = '本机第一段。\n\n无关的本机段落。';
  function sample() {
    const { cards: [card], notes: [note] } = buildTenSyntheticRecords();
    card.research[0].locator = { paragraph: 1, excerpt };
    card.valuation.buy = 0;
    card.evidence[0].rawValue = 0;
    note.answer = original;
    const json = JSON.stringify({
      format: RESEARCH_ARCHIVE_FORMAT, formatVersion: 1, localOnly: true,
      exportedAt: card.updatedAt, cards: [card], notes: [note],
    });
    return { card, note, json };
  }

  function openArchive() {
    return render(<MemoryRouter initialEntries={['/knowledge?tab=theses']}><KnowledgeBase /></MemoryRouter>);
  }

  it.each([
    ['同 ID 内容不同', other, null, '原段内容与摘要不符'],
    ['移位', '新增段。\n' + original, 2, '已移至第 3 段'],
    ['重复', excerpt + '\n其他段。\n' + excerpt, null, '多段与摘要相符'],
    ['越界', '只剩一段。', null, '原段号超出范围'],
    ['一致', original, 1, ''],
  ] as const)('%s，默认保留本机，重载后从观点卡进入实际笔记核对高亮', async (_, answer, para, notice) => {
    const { card, note, json } = sample();
    const local = { ...note, answer };
    localStorage.setItem('clair_knowledge_base', JSON.stringify([local]));
    const preview = previewResearchArchiveImport(json);
    expect(preview.brokenLinks).toEqual([]);
    expect(preview.paragraphNotices).toHaveLength(notice ? 1 : 0);
    if (notice) expect(preview.paragraphNotices[0].notice).toContain(notice);
    const result = await applyResearchArchiveImport(preview);
    expect(result.paragraphNotices).toEqual(preview.paragraphNotices);
    await useThesisStore.persist.rehydrate();
    const page = openArchive();
    const link = await screen.findByRole('link', { name: note.question });
    const base = '/knowledge?note=' + note.id;
    expect(link.getAttribute('href')).toBe(para === null ? base : base + '&para=' + para);
    expect(page.container.textContent).toContain(excerpt);
    if (notice) expect(page.container.textContent).toContain(notice);
    fireEvent.click(link);
    await waitFor(() => expect(page.container.querySelector('[data-note-paragraph]')).toBeTruthy());
    const highlighted = Array.from(page.container.querySelectorAll('[data-highlight="true"]'), el => el.textContent);
    expect(highlighted).toEqual(para === null ? [] : [excerpt]);
    const exported = exportResearchArchive();
    expect(exported.bundle.formatVersion).toBe(1);
    expect(exported.bundle.cards).toEqual([card]);
    expect(exported.bundle.notes).toEqual([local]);
    expect(previewResearchArchiveImport(exported.json).paragraphNotices).toEqual(preview.paragraphNotices);
  });

  it('冲突选择实时更新预览，明确覆盖后才恢复原定位，期间本机原件未改', async () => {
    const { note, card, json } = sample();
    const local = { ...note, answer: other };
    localStorage.setItem('clair_knowledge_base', JSON.stringify([local]));
    openArchive();
    fireEvent.change(screen.getByLabelText('选择研究档案文件'), { target: { files: [{ size: json.length, text: async () => json }] } });
    const dialog = within(await screen.findByRole('dialog'));
    expect(dialog.getByText(/原段内容与摘要不符/)).toBeTruthy();
    expect(dialog.getByText('「' + excerpt + '」')).toBeTruthy();
    fireEvent.click(dialog.getByText('用导入覆盖'));
    expect(dialog.queryByText(/原段内容与摘要不符/)).toBeNull();
    fireEvent.click(dialog.getByText('保留本机'));
    expect(dialog.getByText(/原段内容与摘要不符/)).toBeTruthy();
    expect(getEntries()).toEqual([local]);
    expect(useThesisStore.getState().cards).toEqual([]);
    fireEvent.click(dialog.getByText('用导入覆盖'));
    fireEvent.click(dialog.getByRole('button', { name: '确认导入本机' }));
    const link = await screen.findByRole('link', { name: note.question });
    expect(link.getAttribute('href')).toBe('/knowledge?note=' + note.id + '&para=1');
    expect(exportResearchArchive().bundle).toMatchObject({ cards: [card], notes: [note] });
  });

  it('手写短摘要只出现在原段中间或末尾时不把它当作整段匹配', async () => {
    const { cards, notes } = buildTenSyntheticRecords();
    const card = cards[0];
    const note = notes[0];
    const preview = previewResearchArchiveImport(JSON.stringify({
      format: RESEARCH_ARCHIVE_FORMAT, formatVersion: 1, cards: [card], notes: [note],
    }));
    expect(preview.brokenLinks).toEqual([]);
    expect(preview.paragraphNotices[0]).toMatchObject({ noteId: note.id, excerpt: card.research[0].locator?.excerpt });
    await applyResearchArchiveImport(preview);
    openArchive();
    expect(screen.getByRole('link', { name: note.question }).getAttribute('href')).toBe('/knowledge?note=' + note.id);
    expect(screen.getByText(/不高亮/)).toBeTruthy();
  });

  it('按最终保留的卡和笔记核验，两类冲突可分别选择，换号后仍只读自己的笔记', async () => {
    const { note, card, json } = sample();
    const local = { ...note, answer: other };
    const oldCard = structuredClone(card);
    oldCard.research[0].locator = { paragraph: 0, excerpt: '本机第一段。' };
    await login('localA');
    seedAccount('localA', [oldCard], [local]);
    const preview = previewResearchArchiveImport(json);
    const replaceCard = { [preview.cardConflicts[0].key]: 'replace' } as const;
    const replaceNote = { [preview.noteConflicts[0].key]: 'replace' } as const;
    expect(preview.paragraphNotices).toEqual([]);
    expect(mergeArchivePreview(preview, replaceNote).result.paragraphNotices).toHaveLength(1);
    expect(mergeArchivePreview(preview, replaceCard).result.paragraphNotices).toHaveLength(1);
    expect(mergeArchivePreview(preview, { ...replaceCard, ...replaceNote }).result.paragraphNotices).toEqual([]);
    await applyResearchArchiveImport(preview, replaceCard);
    await login('localB');
    await applyResearchArchiveImport(previewResearchArchiveImport(json));
    const pageB = openArchive();
    expect(screen.getByRole('link', { name: note.question }).getAttribute('href')).toContain('&para=1');
    expect(exportResearchArchive().bundle.notes).toEqual([note]);
    pageB.unmount();
    await login('localA');
    openArchive();
    expect(screen.getByRole('link', { name: note.question }).getAttribute('href')).toBe('/knowledge?note=' + note.id);
    expect(exportResearchArchive().bundle.notes).toEqual([local]);
    expect(exportResearchArchive().bundle.cards).toEqual([card]);
  });

  it('回链渲染后原文发生变化，点击不能沿旧段号进入笔记', async () => {
    const { note, json } = sample();
    await applyResearchArchiveImport(previewResearchArchiveImport(json));
    const page = openArchive();
    const link = screen.getByRole('link', { name: note.question });
    expect(link.getAttribute('href')).toContain('&para=1');
    localStorage.setItem('clair_knowledge_base', JSON.stringify([{ ...note, answer: other }]));
    fireEvent.click(link);
    expect(await screen.findByText(/原段内容与摘要不符/)).toBeTruthy();
    expect(page.container.querySelector('[data-highlight="true"]')).toBeNull();
    expect(screen.getByRole('link', { name: note.question }).getAttribute('href')).toBe('/knowledge?note=' + note.id);
  });

  it('无段落地标的旧记录和真正缺失的笔记分别处理，补回原件即可恢复整篇链接', async () => {
    const { note, card } = sample();
    delete card.research[0].locator;
    const json = JSON.stringify({ format: RESEARCH_ARCHIVE_FORMAT, formatVersion: 1, cards: [card], notes: [] });
    const preview = previewResearchArchiveImport(json);
    expect(preview.brokenLinks).toHaveLength(1);
    expect(preview.paragraphNotices).toEqual([]);
    await applyResearchArchiveImport(preview);
    const page = openArchive();
    expect(screen.getByText('已失效')).toBeTruthy();
    expect(screen.queryByRole('link', { name: note.question })).toBeNull();
    await act(async () => {
      await applyResearchArchiveImport(previewResearchArchiveImport(JSON.stringify({
        format: RESEARCH_ARCHIVE_FORMAT, formatVersion: 1, cards: [], notes: [note],
      })));
    });
    const link = await screen.findByRole('link', { name: note.question });
    expect(link.getAttribute('href')).toBe('/knowledge?note=' + note.id);
    fireEvent.click(link);
    await waitFor(() => expect(page.container.querySelector('[data-note-paragraph]')).toBeTruthy());
    expect(page.container.querySelector('[data-highlight="true"]')).toBeNull();
    expect(exportResearchArchive().bundle.cards).toEqual([card]);
  });

  const prefix = '甲公司本期经营情况与上年同期比较，'.repeat(5);
  const collisions = [
    ['截断', prefix + '净现金流为正。', prefix + '净现金流为负。'],
    ['链接', '[原始公告](https://example.invalid/2026/Q1)', '[原始公告](https://example.invalid/2026/Q2)'],
  ] as const;

  function collisionSample(source: string, retained: string) {
    const { card, note } = sample();
    const locator = { paragraph: 1, excerpt: noteExcerpt(source) };
    expect(noteExcerpt(retained)).toBe(locator.excerpt);
    expect(source).not.toBe(retained);
    card.research[0].locator = locator;
    note.answer = '第一段。\n\n' + source;
    const local = { ...note, answer: '第一段。\n\n' + retained };
    localStorage.setItem('clair_knowledge_base', JSON.stringify([local]));
    const json = JSON.stringify({ format: RESEARCH_ARCHIVE_FORMAT, formatVersion: 1, cards: [card], notes: [note] });
    return { card, local, note, locator, json };
  }

  it.each(collisions)('%s碰撞，保留本机不误指，明确覆盖才能核对，预览不改原件', async (_, source, retained) => {
    const { card, local, note, locator, json } = collisionSample(source, retained);
    const preview = previewResearchArchiveImport(json);
    const before = JSON.stringify(preview);
    const replace = { [preview.noteConflicts[0].key]: 'replace' } as const;
    const keep = mergeArchivePreview(preview);
    const overwrite = mergeArchivePreview(preview, replace);
    expect(keep.mergedNotes).toEqual([local]);
    expect(overwrite.mergedNotes).toEqual([note]);
    expect(resolveNoteTarget(local.answer, keep.mergedCards[0].research[0].locator).kind).toBe('unverified');
    expect(keep.result.paragraphNotices).toHaveLength(1);
    expect(keep.mergedCards[0].research[0].locator).toMatchObject(locator);
    expect(overwrite.result.paragraphNotices).toEqual([]);
    expect(resolveNoteTarget(note.answer, overwrite.mergedCards[0].research[0].locator)).toEqual({ kind: 'exact', paragraph: 1 });
    expect(JSON.stringify(preview)).toBe(before);
    expect(preview.addedCards).toEqual([card]);
    expect(getEntries()).toEqual([local]);

    await applyResearchArchiveImport(preview);
    await useThesisStore.persist.rehydrate();
    const page = openArchive();
    const link = screen.getByRole('link', { name: note.question });
    expect(link.getAttribute('href')).toBe('/knowledge?note=' + note.id);
    expect(page.container.textContent).toContain(locator.excerpt);
    expect(page.container.textContent).toContain('不高亮');
    fireEvent.click(link);
    await waitFor(() => expect(page.container.querySelector('[data-note-paragraph]')).toBeTruthy());
    expect(page.container.querySelector('[data-highlight="true"]')).toBeNull();
    page.unmount();
    const exported = exportResearchArchive();
    expect(exported.bundle.notes).toEqual([local]);
    expect(exported.bundle.cards[0]).toMatchObject(card);
    expect(exported.bundle.cards[0].revisions).toEqual(card.revisions);
    await login('blankCollision');
    const again = previewResearchArchiveImport(exported.json);
    expect(again.paragraphNotices).toHaveLength(1);
    await applyResearchArchiveImport(again);
    expect(exportResearchArchive().bundle.cards).toEqual(exported.bundle.cards);
    openArchive();
    expect(screen.getByRole('link', { name: note.question }).getAttribute('href')).not.toContain('para=');
  });

  it('同名链接被换成纯文本也不能洗掉冲突，重导后仍需核实', async () => {
    const [, source, retained] = collisions[1];
    const { json, locator } = collisionSample(source, retained);
    await applyResearchArchiveImport(previewResearchArchiveImport(json));
    const exported = exportResearchArchive();
    expect(exported.json).not.toContain(source);
    const saved = exported.bundle.cards[0].research[0].locator;
    expect(saved).toEqual({ ...locator, sourceParagraph: null });
    expect(resolveNoteTarget('第一段。\n' + locator.excerpt, saved).kind).toBe('unverified');
    await login('plainText');
    const local = { ...exported.bundle.notes[0], answer: '第一段。\n' + locator.excerpt };
    seedAccount('plainText', [], [local]);
    const preview = previewResearchArchiveImport(exported.json);
    expect(preview.paragraphNotices).toHaveLength(1);
    await applyResearchArchiveImport(preview);
    expect(exportResearchArchive().bundle.cards).toEqual(exported.bundle.cards);
  });

  it('原段号不符、重复摘要或已保存的原段不符时，覆盖笔记也不能自动重绑', () => {
    const [, source, retained] = collisions[1];
    const { json } = collisionSample(source, retained);
    for (const [answer, saved] of [
      [source + '\n其他段。', undefined],
      [source + '\n' + retained, undefined],
      ['第一段。\n' + source, retained],
    ] as const) {
      const bundle = JSON.parse(json);
      bundle.notes[0].answer = answer;
      bundle.cards[0].research[0].locator.sourceParagraph = saved;
      const preview = previewResearchArchiveImport(JSON.stringify(bundle));
      const merged = mergeArchivePreview(preview, { [preview.noteConflicts[0].key]: 'replace' });
      expect(merged.result.paragraphNotices).toHaveLength(1);
      expect(resolveNoteTarget(answer, merged.mergedCards[0].research[0].locator).kind).toBe('unverified');
    }
    const malformed = JSON.parse(json);
    malformed.cards[0].research[0].locator.sourceParagraph = 0;
    expect(() => previewResearchArchiveImport(JSON.stringify(malformed))).toThrow(/非法段落定位/);
  });

  it.each(collisions)('%s碰撞，弹窗取消零写入，确认覆盖后可重载、重导并识别后续异文', async (_, source, retained) => {
    const { json, card, note, local } = collisionSample(source, retained);
    const page = openArchive();
    const choose = async () => {
      fireEvent.change(screen.getByLabelText('选择研究档案文件'), { target: { files: [{ size: json.length, text: async () => json }] } });
      const dialog = within(await screen.findByRole('dialog'));
      expect(await dialog.findByText(/不高亮/)).toBeTruthy();
      expect(dialog.getByText(/对照本机和导入原文/).parentElement?.textContent).toContain(source);
      expect(dialog.getByText(/对照本机和导入原文/).parentElement?.textContent).toContain(retained);
      fireEvent.click(dialog.getByText('用导入覆盖'));
      expect(dialog.queryByText(/不高亮/)).toBeNull();
      return dialog;
    };
    const before = [localStorage.getItem('clair-thesis-cards-v1'), localStorage.getItem('clair_knowledge_base')];
    const writes = vi.spyOn(localStorage, 'setItem');
    fireEvent.click((await choose()).getByRole('button', { name: /取.*消/ }));
    expect(writes.mock.calls.filter(([key]) => key === 'clair-thesis-cards-v1' || key === 'clair_knowledge_base')).toEqual([]);
    writes.mockRestore();
    expect([localStorage.getItem('clair-thesis-cards-v1'), localStorage.getItem('clair_knowledge_base')]).toEqual(before);
    fireEvent.click((await choose()).getByRole('button', { name: '确认导入本机' }));
    const link = await screen.findByRole('link', { name: note.question });
    expect(link.getAttribute('href')).toContain('&para=1');
    fireEvent.click(link);
    await waitFor(() => expect(page.container.querySelector('[data-highlight="true"]')).toBeTruthy());
    const highlighted = page.container.querySelector('[data-highlight="true"]')!;
    expect(highlighted.textContent).toBe(source);
    page.unmount();

    await useThesisStore.persist.rehydrate();
    const exported = exportResearchArchive();
    expect(exported.bundle.notes).toEqual([note]);
    expect(exported.bundle.cards[0]).toMatchObject(card);
    const loc = exported.bundle.cards[0].research[0].locator;
    expect(resolveNoteTarget(local.answer, loc).kind).toBe('unverified');
    expect(resolveNoteTarget('新增。\n' + note.answer, loc)).toMatchObject({ kind: 'moved', paragraph: 2 });
    expect(resolveNoteTarget(note.answer + '\n' + source, loc).kind).toBe('unverified');
    await login('blankReplace');
    const again = previewResearchArchiveImport(exported.json);
    expect(again.paragraphNotices).toEqual([]);
    await applyResearchArchiveImport(again);
    expect(exportResearchArchive().bundle.cards).toEqual(exported.bundle.cards);
    openArchive();
    expect(screen.getByRole('link', { name: note.question }).getAttribute('href')).toContain('&para=1');
  });

  async function seedReverse(source: string, proof?: string | null) {
    const { card, note } = sample();
    const locator = { paragraph: 1, excerpt: noteExcerpt(source), ...(proof !== undefined ? { sourceParagraph: proof } : {}) };
    card.research[0].locator = locator;
    card.revisions[1].previous!.evidence = structuredClone(card.evidence);
    note.answer = '首段。\n\n' + source;
    const full = { format: RESEARCH_ARCHIVE_FORMAT, formatVersion: 1, cards: [card], notes: [note] };
    await applyResearchArchiveImport(previewResearchArchiveImport(JSON.stringify(full)));
    const update = (body: string, cards: ThesisCard[] = []) => JSON.stringify({
      ...full, cards, notes: [{ ...note, answer: '替换首段。\n\n' + body }],
    });
    return { card, locator, note, update };
  }

  it.each(collisions)('反向%s碰撞，仅导入笔记不能把纯摘要认成旧卡原文，重载及再导入保留保护', async (_, source) => {
    const { card, locator, note, update } = await seedReverse(source);
    const json = update(locator.excerpt);
    const preview = previewResearchArchiveImport(json);
    const choices = { [preview.noteConflicts[0].key]: 'replace' } as const;
    const before = JSON.stringify(preview);
    const merged = mergeArchivePreview(preview, choices);
    expect(resolveNoteTarget(merged.mergedNotes[0].answer, merged.mergedCards[0].research[0].locator).kind).toBe('unverified');
    expect(merged.result.paragraphNotices[0]).toMatchObject({ excerpt: locator.excerpt, notice: expect.stringContaining('不高亮') });
    expect(JSON.stringify(preview)).toBe(before);
    expect(mergeArchivePreview(preview).mergedCards).toEqual([card]);
    expect(exportResearchArchive().bundle.notes).toEqual([note]);

    const result = await applyResearchArchiveImport(preview, choices);
    expect(result).toEqual(merged.result);
    expect(result).toMatchObject({ replacedNotes: 1, addedCards: 0, replacedCards: 0 });
    const protectedCard = structuredClone(card);
    Object.assign(protectedCard.research[0].locator!, { sourceParagraph: null });
    expect(useThesisStore.getState().cards).toEqual([protectedCard]);
    await useThesisStore.persist.rehydrate();
    const exported = exportResearchArchive();
    expect(exported.bundle.cards).toEqual([protectedCard]);
    expect(exported.bundle.notes).toEqual(JSON.parse(json).notes);
    expect(exported.json).not.toContain(source);
    expect(exported.bundle.cards[0].revisions[1].previous?.evidence[0].rawValue).toBe(0);
    await login('newOwner');
    const again = previewResearchArchiveImport(exported.json);
    expect(again.paragraphNotices).toEqual(result.paragraphNotices);
    await applyResearchArchiveImport(again);
    expect(exportResearchArchive().bundle.cards).toEqual([protectedCard]);
    const page = openArchive();
    const link = screen.getByRole('link', { name: note.question });
    expect(link.getAttribute('href')).toBe('/knowledge?note=' + note.id);
    expect(page.container.textContent).toContain('不高亮');
    fireEvent.click(link);
    await waitFor(() => expect(page.container.querySelector('[data-note-paragraph]')).toBeTruthy());
    expect(page.container.querySelector('[data-highlight="true"]')).toBeNull();
  });

  it('反向替换同时含冲突卡或重复卡，保留的卡只依赖替换前原件', async () => {
    const { card, locator, update } = await seedReverse(collisions[1][1]);
    for (const incoming of [card, { ...card, thesis: '另一版观点' }]) {
      const preview = previewResearchArchiveImport(update(locator.excerpt, [incoming]));
      const replaceNote = { [preview.noteConflicts[0].key]: 'replace' } as const;
      const keep = mergeArchivePreview(preview, replaceNote);
      expect(keep.result).toMatchObject({ skippedCards: 1, replacedCards: 0, replacedNotes: 1 });
      expect(keep.mergedCards[0].research[0].locator).toEqual({ ...locator, sourceParagraph: null });
      expect(keep.mergedCards[0].thesis).toBe(card.thesis);
      if (preview.cardConflicts.length) {
        const both = mergeArchivePreview(preview, { ...replaceNote, [preview.cardConflicts[0].key]: 'replace' });
        expect(both.mergedCards).toEqual([incoming]);
        expect(both.result.paragraphNotices).toEqual([]);
      }
    }
  });

  it.each([
    ['短原文', '原始公告', undefined, '原始公告', 'exact', 1],
    ['短原文移位', '原始公告', undefined, '新段。\n原始公告', 'moved', 2],
    ['完整快照移位', collisions[1][1], collisions[1][1], '新段。\n' + collisions[1][1], 'moved', 2],
    ['快照不符', collisions[1][1], collisions[1][1], '原始公告', 'unverified', undefined],
    ['既有保护', '原始公告', null, '原始公告', 'unverified', undefined],
  ] as const)('反向替换保留%s，不改写定位或卡片', async (_, source, proof, body, kind, para) => {
    const { card, update } = await seedReverse(source, proof);
    const preview = previewResearchArchiveImport(update(body));
    const writes = vi.spyOn(localStorage, 'setItem');
    await applyResearchArchiveImport(preview, { [preview.noteConflicts[0].key]: 'replace' });
    expect(writes.mock.calls.map(([key]) => key)).toEqual([preview.noteKey]);
    const { cards, notes } = exportResearchArchive().bundle;
    expect(cards).toEqual([card]);
    const target = resolveNoteTarget(notes[0].answer, cards[0].research[0].locator);
    expect(target.kind).toBe(kind);
    expect(target.paragraph).toBe(para);
  });

  it('反向替换取消不写入，确认时保护标记写入失败回滚笔记和旧卡', async () => {
    const { card, locator, note, update } = await seedReverse(collisions[1][1]);
    const json = update(locator.excerpt);
    const page = openArchive();
    const writes = vi.spyOn(localStorage, 'setItem');
    fireEvent.change(screen.getByLabelText('选择研究档案文件'), { target: { files: [{ size: json.length, text: async () => json }] } });
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.click(dialog.getByText('用导入覆盖'));
    expect(dialog.getByText(/不高亮/)).toBeTruthy();
    fireEvent.click(dialog.getByRole('button', { name: /取.*消/ }));
    expect(writes).not.toHaveBeenCalled();
    writes.mockRestore();
    page.unmount();
    const preview = previewResearchArchiveImport(json);
    const original = localStorage.setItem;
    vi.spyOn(localStorage, 'setItem').mockImplementation((key, value) => {
      if (key === preview.cardKey && value !== preview.rawCards) throw new Error('QuotaExceededError');
      original(key, value);
    });
    await expect(applyResearchArchiveImport(preview, { [preview.noteConflicts[0].key]: 'replace' })).rejects.toThrow(/QuotaExceeded/);
    expect(exportResearchArchive().bundle).toMatchObject({ cards: [card], notes: [note] });
    expect(useThesisStore.getState().cards).toEqual([card]);
  });
});
