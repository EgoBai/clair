import { accountId, accountStorageKey } from './authToken';
import { requireOwner, withLocalWrite } from './accountStore';
import { CATEGORIES, type KnowledgeCategory, type KnowledgeEntry } from './knowledgeStore';
import {
  THESIS_STORAGE_KEY,
  normalizeThesisTags,
  useThesisStore,
  type ThesisCard,
  type ThesisConfidence,
  type ThesisStance,
} from '../store/useThesisStore';
import { resolveImportedLocator, resolveNoteTarget } from './noteParagraphs';
import { shanghaiDateKey } from './thesisCheck';

/**
 * 个人研究档案本机导出与导入（M2）。
 *
 * 纪律：
 * 1. 只处理当前登录/匿名账号分区内的观点卡与投资笔记，不上传、不冒充云端备份。
 * 2. 导出/导入完整保留原始 ID、关联、段落定位、版本历史与标签；重复跳过、冲突默认保留本机。
 * 3. 本机原始存储损坏、跨账号切换、跨标签页竞态或写盘失败时拒绝覆盖并回滚。
 */

export const RESEARCH_ARCHIVE_FORMAT = 'clair-research-archive';
export const RESEARCH_ARCHIVE_VERSION = 1;
export const RESEARCH_ARCHIVE_MAX_BYTES = 5_000_000;
export const RESEARCH_ARCHIVE_UPDATED_EVENT = 'clair-research-archive-updated';

const KNOWLEDGE_STORAGE_KEY = 'clair_knowledge_base';
const VALID_STANCES = new Set<ThesisStance>(['bullish', 'neutral', 'bearish', 'watch']);
const VALID_CONFIDENCES = new Set<ThesisConfidence>(['low', 'medium', 'high']);
const VALID_EVIDENCE_TYPES = new Set(['data', 'report', 'note', 'link']);
const VALID_CATEGORIES = new Set<KnowledgeCategory>(CATEGORIES.map((item) => item.key));

export interface ResearchArchiveBundle {
  format: typeof RESEARCH_ARCHIVE_FORMAT;
  formatVersion: typeof RESEARCH_ARCHIVE_VERSION;
  exportedAt: string;
  localOnly: true;
  cards: ThesisCard[];
  notes: KnowledgeEntry[];
}

export interface ResearchArchiveConflictItem<T> {
  key: string;
  kind: 'card' | 'note';
  reason: 'id_mismatch' | 'symbol_mismatch';
  id: string;
  symbol?: string;
  title: string;
  existing: T;
  incoming: T;
}

export type ResearchArchiveConflictDecision = 'skip' | 'replace';

export interface BrokenResearchLink {
  cardId: string;
  symbol: string;
  cardName: string;
  noteId: string;
  title: string;
  meta: string;
}

interface LinkReview {
  brokenLinks: BrokenResearchLink[];
  paragraphNotices: Array<{ cardName: string; title: string; noteId: string; excerpt: string; notice: string }>;
}

export interface ResearchArchivePreview extends LinkReview {
  owner: string | null;
  cardKey: string;
  noteKey: string;
  rawCards: string | null;
  rawNotes: string | null;
  exportedAt: string;
  existingCards: ThesisCard[];
  existingNotes: KnowledgeEntry[];
  addedCards: ThesisCard[];
  identicalCards: ThesisCard[];
  cardConflicts: ResearchArchiveConflictItem<ThesisCard>[];
  addedNotes: KnowledgeEntry[];
  identicalNotes: KnowledgeEntry[];
  noteConflicts: ResearchArchiveConflictItem<KnowledgeEntry>[];
}

export interface ResearchArchiveApplyResult extends LinkReview {
  addedCards: number;
  replacedCards: number;
  skippedCards: number;
  addedNotes: number;
  replacedNotes: number;
  skippedNotes: number;
  totalCards: number;
  totalNotes: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function optionalFiniteNumber(value: unknown): value is number | null {
  return value === null || (typeof value === 'number' && Number.isFinite(value));
}

function canonicalValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalValue);
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] !== undefined) out[key] = canonicalValue(value[key]);
    }
    return out;
  }
  return value;
}

function isSameRecord(left: unknown, right: unknown): boolean {
  return JSON.stringify(canonicalValue(left)) === JSON.stringify(canonicalValue(right));
}

function cloneJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function validateCard(raw: unknown, context: string): ThesisCard {
  if (!isPlainObject(raw)) throw new Error(`${context}观点卡格式异常`);
  if (!nonEmptyString(raw.id)) throw new Error(`${context}观点卡缺少有效 id`);
  if (!nonEmptyString(raw.symbol)) throw new Error(`${context}观点卡 ${raw.id} 缺少有效 symbol`);
  if (!nonEmptyString(raw.name)) throw new Error(`${context}观点卡 ${raw.id} 缺少有效 name`);
  if (typeof raw.stance !== 'string' || !VALID_STANCES.has(raw.stance as ThesisStance)) {
    throw new Error(`${context}观点卡 ${raw.id} stance 非法`);
  }
  if (typeof raw.confidence !== 'string' || !VALID_CONFIDENCES.has(raw.confidence as ThesisConfidence)) {
    throw new Error(`${context}观点卡 ${raw.id} confidence 非法`);
  }
  for (const field of ['thesis', 'catalysts', 'risks', 'invalidation', 'createdAt', 'updatedAt'] as const) {
    if (typeof raw[field] !== 'string') throw new Error(`${context}观点卡 ${raw.id} 缺少文本字段 ${field}`);
  }
  if (!isPlainObject(raw.valuation)) throw new Error(`${context}观点卡 ${raw.id} valuation 格式异常`);
  if (
    !optionalFiniteNumber(raw.valuation.buy)
    || !optionalFiniteNumber(raw.valuation.fair)
    || !optionalFiniteNumber(raw.valuation.sell)
  ) {
    throw new Error(`${context}观点卡 ${raw.id} valuation 数值非法`);
  }
  if (raw.reviewOn !== undefined && typeof raw.reviewOn !== 'string') {
    throw new Error(`${context}观点卡 ${raw.id} reviewOn 格式异常`);
  }
  if (raw.tags !== undefined && (!Array.isArray(raw.tags) || raw.tags.some((tag) => typeof tag !== 'string'))) {
    throw new Error(`${context}观点卡 ${raw.id} tags 格式异常`);
  }
  if (!Array.isArray(raw.evidence)) throw new Error(`${context}观点卡 ${raw.id} evidence 格式异常`);
  for (const item of raw.evidence) {
    if (!isPlainObject(item) || typeof item.type !== 'string' || !VALID_EVIDENCE_TYPES.has(item.type) || typeof item.label !== 'string') {
      throw new Error(`${context}观点卡 ${raw.id} 存在非法证据条目`);
    }
  }
  if (!Array.isArray(raw.research)) throw new Error(`${context}观点卡 ${raw.id} research 格式异常`);
  for (const item of raw.research) {
    if (
      !isPlainObject(item)
      || (item.kind !== 'note' && item.kind !== 'report')
      || !nonEmptyString(item.id)
      || typeof item.title !== 'string'
      || typeof item.meta !== 'string'
      || typeof item.addedAt !== 'string'
    ) {
      throw new Error(`${context}观点卡 ${raw.id} 存在非法研究档案关联`);
    }
    if (item.locator !== undefined) {
      if (
        !isPlainObject(item.locator)
        || typeof item.locator.paragraph !== 'number'
        || !Number.isInteger(item.locator.paragraph)
        || item.locator.paragraph < 0
        || typeof item.locator.excerpt !== 'string'
        || (item.locator.sourceParagraph != null && typeof item.locator.sourceParagraph !== 'string')
      ) {
        throw new Error(`${context}观点卡 ${raw.id} 存在非法段落定位`);
      }
    }
  }
  if (!Array.isArray(raw.revisions)) throw new Error(`${context}观点卡 ${raw.id} revisions 格式异常`);
  for (const item of raw.revisions) {
    if (!isPlainObject(item) || typeof item.at !== 'string' || typeof item.note !== 'string') {
      throw new Error(`${context}观点卡 ${raw.id} 存在非法版本记录`);
    }
  }
  const cloned = cloneJson(raw) as unknown as ThesisCard;
  if (raw.tags !== undefined) cloned.tags = normalizeThesisTags(raw.tags);
  return cloned;
}

function validateNote(raw: unknown, context: string): KnowledgeEntry {
  if (!isPlainObject(raw)) throw new Error(`${context}笔记格式异常`);
  if (!nonEmptyString(raw.id)) throw new Error(`${context}笔记缺少有效 id`);
  if (typeof raw.question !== 'string' || typeof raw.answer !== 'string') {
    throw new Error(`${context}笔记 ${raw.id} 缺少标题或正文`);
  }
  if (typeof raw.category !== 'string' || !VALID_CATEGORIES.has(raw.category as KnowledgeCategory)) {
    throw new Error(`${context}笔记 ${raw.id} category 非法`);
  }
  if (!Array.isArray(raw.tags) || raw.tags.some((tag) => typeof tag !== 'string')) {
    throw new Error(`${context}笔记 ${raw.id} tags 格式异常`);
  }
  if (typeof raw.page !== 'string' || typeof raw.createdAt !== 'string') {
    throw new Error(`${context}笔记 ${raw.id} 缺少来源或时间字段`);
  }
  if (raw.symbol !== undefined && typeof raw.symbol !== 'string') {
    throw new Error(`${context}笔记 ${raw.id} symbol 格式异常`);
  }
  if (raw.polished !== undefined && typeof raw.polished !== 'boolean') {
    throw new Error(`${context}笔记 ${raw.id} polished 格式异常`);
  }
  return cloneJson(raw) as unknown as KnowledgeEntry;
}

function ensureNoDuplicates(cards: ThesisCard[], notes: KnowledgeEntry[], context: string): void {
  const cardIds = new Set<string>();
  const cardSymbols = new Set<string>();
  for (const card of cards) {
    if (cardIds.has(card.id)) throw new Error(`${context}存在重复观点卡 ID：${card.id}`);
    if (cardSymbols.has(card.symbol)) throw new Error(`${context}存在重复股票代码：${card.symbol}`);
    cardIds.add(card.id);
    cardSymbols.add(card.symbol);
  }
  const noteIds = new Set<string>();
  for (const note of notes) {
    if (noteIds.has(note.id)) throw new Error(`${context}存在重复笔记 ID：${note.id}`);
    noteIds.add(note.id);
  }
}

function readStrictCards(cardKey: string): { raw: string | null; cards: ThesisCard[] } {
  const raw = localStorage.getItem(cardKey);
  if (raw === null) return { raw: null, cards: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('本机观点卡原件格式异常，已保留原件，未覆盖');
  }
  const state = isPlainObject(parsed) && isPlainObject(parsed.state) ? parsed.state : null;
  if (!state || !Array.isArray(state.cards)) {
    throw new Error('本机观点卡原件格式异常，已保留原件，未覆盖');
  }
  const cards = state.cards.map((item) => validateCard(item, '本机'));
  ensureNoDuplicates(cards, [], '本机');
  return { raw, cards };
}

function readStrictNotes(noteKey: string): { raw: string | null; notes: KnowledgeEntry[] } {
  const raw = localStorage.getItem(noteKey);
  if (raw === null) return { raw: null, notes: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('本机笔记原件格式异常，已保留原件，未覆盖');
  }
  if (!Array.isArray(parsed)) {
    throw new Error('本机笔记原件格式异常，已保留原件，未覆盖');
  }
  const notes = parsed.map((item) => validateNote(item, '本机'));
  ensureNoDuplicates([], notes, '本机');
  return { raw, notes };
}

/** 缺笔记与段落变化分别提示。只核对冲突决策实际保留的卡片和笔记。 */
function reviewResearchLinks(cards: ThesisCard[], notes: KnowledgeEntry[]): LinkReview {
  const byId = new Map(notes.map(note => [note.id, note]));
  const brokenLinks: BrokenResearchLink[] = [];
  const paragraphNotices: LinkReview['paragraphNotices'] = [];
  for (const card of cards) {
    for (const item of card.research) {
      if (item.kind !== 'note') continue;
      const target = resolveNoteTarget(byId.get(item.id)?.answer, item.locator);
      const source = { cardName: card.name, noteId: item.id, title: item.title };
      if (target.kind === 'missing') {
        brokenLinks.push({ ...source, cardId: card.id, symbol: card.symbol, meta: item.meta });
      } else if (target.notice && item.locator) {
        paragraphNotices.push({ ...source, excerpt: item.locator.excerpt, notice: target.notice });
      }
    }
  }
  return { brokenLinks, paragraphNotices };
}

export function computeBrokenResearchLinks(cards: ThesisCard[], notes: KnowledgeEntry[]): BrokenResearchLink[] {
  return reviewResearchLinks(cards, notes).brokenLinks;
}

/** 导出当前账号分区的观点卡与投资笔记为可复核 JSON。 */
export function exportResearchArchive(owner: string | null = accountId()): {
  bundle: ResearchArchiveBundle;
  json: string;
  filename: string;
} {
  requireOwner(owner);
  const cardKey = accountStorageKey(THESIS_STORAGE_KEY);
  const noteKey = accountStorageKey(KNOWLEDGE_STORAGE_KEY);
  const { cards } = readStrictCards(cardKey);
  const { notes } = readStrictNotes(noteKey);
  const bundle: ResearchArchiveBundle = {
    format: RESEARCH_ARCHIVE_FORMAT,
    formatVersion: RESEARCH_ARCHIVE_VERSION,
    exportedAt: new Date().toISOString(),
    localOnly: true,
    cards,
    notes,
  };
  return {
    bundle,
    json: JSON.stringify(bundle, null, 2),
    filename: `clair-research-archive-${shanghaiDateKey()}.json`,
  };
}

export function downloadResearchArchive(owner: string | null = accountId()): ResearchArchiveBundle {
  const { bundle, json, filename } = exportResearchArchive(owner);
  const blob = new Blob([json], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
  return bundle;
}

/** 预检导入文件并对比当前账号分区磁盘原件，绝不直接写入。 */
export function previewResearchArchiveImport(
  source: string,
  owner: string | null = accountId(),
): ResearchArchivePreview {
  requireOwner(owner);
  if (typeof source !== 'string') throw new Error('研究档案文件内容异常');
  const byteSize = typeof TextEncoder !== 'undefined'
    ? new TextEncoder().encode(source).byteLength
    : source.length;
  if (byteSize > RESEARCH_ARCHIVE_MAX_BYTES) {
    throw new Error('请选取不超过 5 MB 的研究档案文件');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw new Error('研究档案 JSON 无法解析，未导入任何记录');
  }
  if (!isPlainObject(parsed)) throw new Error('研究档案格式异常，请选择 Clair 导出的档案文件');
  if (parsed.format !== RESEARCH_ARCHIVE_FORMAT) {
    throw new Error('研究档案格式不匹配，请选择 Clair 研究档案文件');
  }
  if (parsed.formatVersion !== RESEARCH_ARCHIVE_VERSION) {
    throw new Error(`研究档案版本暂不支持：${String(parsed.formatVersion)}`);
  }
  if (!Array.isArray(parsed.cards) || !Array.isArray(parsed.notes)) {
    throw new Error('研究档案缺少 cards 或 notes 数组');
  }

  const incomingCards = parsed.cards.map((item) => validateCard(item, '导入文件'));
  const incomingNotes = parsed.notes.map((item) => validateNote(item, '导入文件'));
  ensureNoDuplicates(incomingCards, incomingNotes, '导入文件');

  const cardKey = accountStorageKey(THESIS_STORAGE_KEY);
  const noteKey = accountStorageKey(KNOWLEDGE_STORAGE_KEY);
  const { raw: rawCards, cards: existingCards } = readStrictCards(cardKey);
  const { raw: rawNotes, notes: existingNotes } = readStrictNotes(noteKey);

  const existingCardById = new Map(existingCards.map((card) => [card.id, card]));
  const existingCardBySymbol = new Map(existingCards.map((card) => [card.symbol, card]));
  const addedCards: ThesisCard[] = [];
  const identicalCards: ThesisCard[] = [];
  const cardConflicts: ResearchArchiveConflictItem<ThesisCard>[] = [];

  for (const incoming of incomingCards) {
    const byId = existingCardById.get(incoming.id);
    const bySymbol = existingCardBySymbol.get(incoming.symbol);
    if (byId && bySymbol && byId.id !== bySymbol.id) {
      throw new Error(`观点卡 ${incoming.id} 与本机多条记录冲突（同时匹配不同股票与 ID），已拒绝整批导入`);
    }
    if (byId) {
      if (isSameRecord(byId, incoming)) {
        identicalCards.push(incoming);
      } else {
        cardConflicts.push({
          key: `card:${incoming.id}`,
          kind: 'card',
          reason: 'id_mismatch',
          id: incoming.id,
          symbol: incoming.symbol,
          title: `${incoming.name}（${incoming.symbol}）`,
          existing: byId,
          incoming,
        });
      }
      continue;
    }
    if (bySymbol) {
      cardConflicts.push({
        key: `card:${incoming.id}`,
        kind: 'card',
        reason: 'symbol_mismatch',
        id: incoming.id,
        symbol: incoming.symbol,
        title: `${incoming.name}（${incoming.symbol}）`,
        existing: bySymbol,
        incoming,
      });
      continue;
    }
    addedCards.push(incoming);
  }

  const existingNoteById = new Map(existingNotes.map((note) => [note.id, note]));
  const addedNotes: KnowledgeEntry[] = [];
  const identicalNotes: KnowledgeEntry[] = [];
  const noteConflicts: ResearchArchiveConflictItem<KnowledgeEntry>[] = [];

  for (const incoming of incomingNotes) {
    const byId = existingNoteById.get(incoming.id);
    if (!byId) {
      addedNotes.push(incoming);
      continue;
    }
    if (isSameRecord(byId, incoming)) {
      identicalNotes.push(incoming);
    } else {
      noteConflicts.push({
        key: `note:${incoming.id}`,
        kind: 'note',
        reason: 'id_mismatch',
        id: incoming.id,
        symbol: incoming.symbol,
        title: incoming.question.trim() || incoming.id,
        existing: byId,
        incoming,
      });
    }
  }

  const preview: ResearchArchivePreview = {
    owner,
    cardKey,
    noteKey,
    rawCards,
    rawNotes,
    exportedAt: typeof parsed.exportedAt === 'string' ? parsed.exportedAt : '',
    existingCards,
    existingNotes,
    addedCards,
    identicalCards,
    cardConflicts,
    addedNotes,
    identicalNotes,
    noteConflicts,
    brokenLinks: [],
    paragraphNotices: [],
  };
  const { brokenLinks, paragraphNotices } = mergeArchivePreview(preview).result;
  preview.brokenLinks = brokenLinks;
  preview.paragraphNotices = paragraphNotices;
  return preview;
}

/** 按用户的逐项冲突选择计算合并结果（默认 skip 保留本机）。 */
export function mergeArchivePreview(
  preview: ResearchArchivePreview,
  decisions: Record<string, ResearchArchiveConflictDecision> = {},
): {
  mergedCards: ThesisCard[];
  mergedNotes: KnowledgeEntry[];
  result: ResearchArchiveApplyResult;
} {
  const noteConflicts = new Map(preview.noteConflicts.map(item => [item.id, item]));
  // 按卡片所属一侧的合并前正文核验。只覆盖笔记时，不能用新正文替旧卡证明原段。
  function cloneCardForMerge(original: ThesisCard, origin: 'existing' | 'incoming'): ThesisCard {
    const card = cloneJson(original);
    for (const link of card.research) {
      if (link.kind !== 'note' || !link.locator) continue;
      const conflict = noteConflicts.get(link.id);
      if (!conflict || conflict.existing.answer === conflict.incoming.answer) continue;
      const replaceNote = decisions[conflict.key] === 'replace';
      if (origin === 'existing' && !replaceNote) continue;
      // 只有同时选用导入卡和导入笔记才能明确绑定导入原文。旧卡只保留核验结果。
      link.locator = resolveImportedLocator(link.locator, conflict[origin].answer, origin === 'incoming' && replaceNote);
    }
    return card;
  }
  let mergedCards = preview.existingCards.map(card => cloneCardForMerge(card, 'existing'));
  let replacedCards = 0;
  let skippedCards = preview.identicalCards.length;

  for (const conflict of preview.cardConflicts) {
    const decision = decisions[conflict.key] ?? 'skip';
    if (decision !== 'replace') {
      skippedCards += 1;
      continue;
    }
    const nextCards = mergedCards.filter(
      (item) => item.id !== conflict.existing.id && item.symbol !== conflict.incoming.symbol,
    );
    nextCards.push(cloneCardForMerge(conflict.incoming, 'incoming'));
    mergedCards = nextCards;
    replacedCards += 1;
  }
  mergedCards = [...mergedCards, ...preview.addedCards.map(card => cloneCardForMerge(card, 'incoming'))];

  let mergedNotes = cloneJson(preview.existingNotes);
  let replacedNotes = 0;
  let skippedNotes = preview.identicalNotes.length;

  for (const conflict of preview.noteConflicts) {
    const decision = decisions[conflict.key] ?? 'skip';
    if (decision !== 'replace') {
      skippedNotes += 1;
      continue;
    }
    mergedNotes = mergedNotes.map((item) => (item.id === conflict.existing.id ? cloneJson(conflict.incoming) : item));
    replacedNotes += 1;
  }
  mergedNotes = [...mergedNotes, ...cloneJson(preview.addedNotes)];

  ensureNoDuplicates(mergedCards, mergedNotes, '合并结果');
  return {
    mergedCards,
    mergedNotes,
    result: {
      addedCards: preview.addedCards.length,
      replacedCards,
      skippedCards,
      addedNotes: preview.addedNotes.length,
      replacedNotes,
      skippedNotes,
      totalCards: mergedCards.length,
      totalNotes: mergedNotes.length,
      ...reviewResearchLinks(mergedCards, mergedNotes),
    },
  };
}

function restoreStorage(key: string, previous: string | null): void {
  try {
    if (previous === null) localStorage.removeItem(key);
    else localStorage.setItem(key, previous);
  } catch {
    /* 回滚失败时保留抛出的原始写入异常 */
  }
}

/** 在账号锁内校验磁盘快照并原子写入笔记与观点卡，任意一步失败即回滚。 */
export async function applyResearchArchiveImport(
  preview: ResearchArchivePreview,
  decisions: Record<string, ResearchArchiveConflictDecision> = {},
): Promise<ResearchArchiveApplyResult> {
  return withLocalWrite(preview.owner, () => {
    if (
      accountStorageKey(THESIS_STORAGE_KEY) !== preview.cardKey
      || accountStorageKey(KNOWLEDGE_STORAGE_KEY) !== preview.noteKey
    ) {
      throw new Error('账号已切换，未导入研究档案');
    }
    const currentRawCards = localStorage.getItem(preview.cardKey);
    const currentRawNotes = localStorage.getItem(preview.noteKey);
    if (currentRawCards !== preview.rawCards || currentRawNotes !== preview.rawNotes) {
      throw new Error('本机研究档案已变化，请刷新后重新选择导入文件');
    }

    const { mergedCards, mergedNotes, result } = mergeArchivePreview(preview, decisions);
    const hasChanges = result.addedCards > 0
      || result.replacedCards > 0
      || result.addedNotes > 0
      || result.replacedNotes > 0;
    if (!hasChanges) return result;

    const writeNotes = result.addedNotes > 0 || result.replacedNotes > 0;
    // 仅覆盖笔记也可能给保留卡增加无法核实的标记，须同笔记一起落盘和回滚。
    const writeCards = result.addedCards > 0 || result.replacedCards > 0
      || (result.replacedNotes > 0 && !isSameRecord(mergedCards, preview.existingCards));
    const nextNotesRaw = JSON.stringify(mergedNotes);
    const nextCardsRaw = JSON.stringify({ state: { cards: mergedCards }, version: 2 });

    try {
      if (writeNotes) localStorage.setItem(preview.noteKey, nextNotesRaw);
      if (writeCards) localStorage.setItem(preview.cardKey, nextCardsRaw);
    } catch (error) {
      if (writeNotes) restoreStorage(preview.noteKey, preview.rawNotes);
      if (writeCards) restoreStorage(preview.cardKey, preview.rawCards);
      throw error;
    }

    if (writeCards) useThesisStore.setState({ cards: mergedCards });
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new Event(RESEARCH_ARCHIVE_UPDATED_EVENT));
    }
    return result;
  });
}
