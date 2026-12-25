import { bindAccountStore } from '../utils/accountStore';
import { accountId, accountStorageKey } from '../utils/authToken';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';

/**
 * 观点卡：一只股票一张，随结论变化追加复盘记录。
 *
 * 为什么不放后端：设计稿明确「先本地存储，验证使用频率后再上后端」。
 * 数据只存在当前浏览器 localStorage，不冒充云端同步，也不上报。
 */

export type ThesisStance = 'bullish' | 'neutral' | 'bearish' | 'watch';
export type ThesisConfidence = 'low' | 'medium' | 'high';
export type ThesisEvidenceType = 'data' | 'report' | 'note' | 'link';

export interface ThesisEvidence {
  field?:string;
  evidenceId?:string;
  rawValue?:number;
  inputs?:string;
  unit?:string;
  source?:string;
  period?:string;
  tradeDate?:string;
  fetchedAt?:string;
  type: ThesisEvidenceType;
  label: string;
  url?: string;
}

export interface ThesisRevision {
  at: string;
  note: string;
  previous?: Pick<ThesisCard,'thesis'|'invalidation'|'stance'|'reviewOn'|'evidence'>;
}

export interface ThesisValuation {
  buy: number | null;
  fair: number | null;
  sell: number | null;
}

/** 研究档案：把一条笔记或一篇研报的快照挂到观点卡上。 */
export type ThesisResearchKind = 'note' | 'report';

/** 笔记来源的段落地标：0 基段落序号（对应 splitNoteParagraphs 的结果下标）+ 该段摘要。 */
export interface ThesisResearchLocator {
  paragraph: number;
  excerpt: string;
}

export interface ThesisResearchLink {
  kind: ThesisResearchKind;
  id: string;
  title: string;
  meta: string;
  url?: string;
  /** 仅笔记使用：定位到原笔记的哪一段；摘要用于来源失效后保留必要信息。 */
  locator?: ThesisResearchLocator;
  addedAt: string;
}

export type ThesisResearchInput = Omit<ThesisResearchLink, 'addedAt'>;

export interface ThesisCard {
  id: string;
  symbol: string;
  name: string;
  stance: ThesisStance;
  thesis: string;
  catalysts: string;
  risks: string;
  invalidation: string;
  valuation: ThesisValuation;
  confidence: ThesisConfidence;
  reviewOn?:string;
  tags?: string[];
  evidence: ThesisEvidence[];
  research: ThesisResearchLink[];
  revisions: ThesisRevision[];
  createdAt: string;
  updatedAt: string;
}

export interface ThesisInput {
  symbol: string;
  name: string;
  stance: ThesisStance;
  thesis: string;
  catalysts: string;
  risks: string;
  invalidation: string;
  valuation: ThesisValuation;
  confidence: ThesisConfidence;
  reviewOn?:string;
  tags?: string[];
  evidence: ThesisEvidence[];
}

export const THESIS_STORAGE_KEY = 'clair-thesis-cards-v1';
const STORAGE_KEY = THESIS_STORAGE_KEY;
let seq = 0;

/** 规范化观点卡标签：去空白、限长、保序去重、限数量。 */
export function normalizeThesisTags(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of value) {
    if (typeof raw !== 'string') continue;
    const tag = raw.trim().slice(0, 24);
    if (!tag || seen.has(tag)) continue;
    seen.add(tag);
    result.push(tag);
    if (result.length >= 20) break;
  }
  return result;
}

function nextId(): string {
  seq += 1;
  return `thesis_${Date.now().toString(36)}_${seq.toString(36)}`;
}

function clean(value: string): string {
  return value.trim();
}

function changedFields(prev: ThesisCard, next: ThesisInput): string[] {
  const labels: string[] = [];
  if (prev.stance !== next.stance) labels.push('结论');
  if (prev.thesis !== clean(next.thesis)) labels.push('核心逻辑');
  if (prev.catalysts !== clean(next.catalysts)) labels.push('催化');
  if (prev.risks !== clean(next.risks)) labels.push('风险');
  if (prev.invalidation !== clean(next.invalidation)) labels.push('证伪条件');
  if (prev.confidence !== next.confidence) labels.push('置信度');
  if ((prev.reviewOn||'')!==(next.reviewOn||'')) labels.push('复查日');
  if (JSON.stringify(prev.evidence)!==JSON.stringify(next.evidence)) labels.push('证据');
  const pv = prev.valuation;
  const nv = next.valuation;
  if (pv.buy !== nv.buy || pv.fair !== nv.fair || pv.sell !== nv.sell) labels.push('估值区间');
  return labels;
}

interface ThesisState {
  cards: ThesisCard[];
  upsert: (input: ThesisInput) => { card: ThesisCard; created: boolean };
  remove: (id: string) => void;
  setTags: (symbol: string, tags: string[]) => void;
  findBySymbol: (symbol: string) => ThesisCard | undefined;
  linkResearch: (symbol: string, link: ThesisResearchInput) => boolean;
  unlinkResearch: (symbol: string, kind: ThesisResearchKind, id: string) => void;
  removeResearchSource: (kind: ThesisResearchKind, id: string) => void;
}

const createThesisStore = (name: string) => create<ThesisState>()(
  persist(
    (commit, get) => {
      function set(change: (state: ThesisState) => Pick<ThesisState, 'cards'>) {
        if (accountId() === '' || accountStorageKey(STORAGE_KEY) !== name)
          throw Error('账号已切换，观点未保存');
        const raw = localStorage.getItem(name);
        const disk = raw === null ? [] : JSON.parse(raw)?.state?.cards;
        if (!Array.isArray(disk) || JSON.stringify(get().cards) !== JSON.stringify(disk))
          throw Error('另一标签页已编辑观点，请先复制草稿再刷新比较');
        const next = change(get());
        // 持久化在内存切换前完成，写入失败不能显示已保存。
        localStorage.setItem(name, JSON.stringify({state: next, version: 2}));
        commit(next);
      }
      return {
      cards: [],
      findBySymbol: (symbol) => get().cards.find((card) => card.symbol === symbol),
      upsert: (input) => {
        const now = new Date().toISOString();
        const existing = get().cards.find((card) => card.symbol === input.symbol);
        const incomingName = clean(input.name);
        const resolvedName = existing
          && (!incomingName || incomingName === input.symbol)
          && existing.name
          && existing.name !== existing.symbol
          ? existing.name
          : (incomingName || input.symbol);
        const base = {
          symbol: input.symbol,
          name: resolvedName,
          stance: input.stance,
          thesis: clean(input.thesis),
          catalysts: clean(input.catalysts),
          risks: clean(input.risks),
          invalidation: clean(input.invalidation),
          valuation: input.valuation,
          confidence: input.confidence,
          reviewOn:input.reviewOn,
          ...(input.tags !== undefined ? { tags: normalizeThesisTags(input.tags) } : {}),
          evidence: input.evidence,
          updatedAt: now,
        };

        if (!existing) {
          const card: ThesisCard = {
            ...base,
            id: nextId(),
            research: [],
            createdAt: now,
            revisions: [{ at: now, note: '创建观点卡' }],
          };
          set((state) => ({ cards: [card, ...state.cards] }));
          return { card, created: true };
        }

        const changed = changedFields(existing, input);
        const card: ThesisCard = {
          ...existing,
          ...base,
          // 未传 tags 时保留已有标签（避免未支持标签编辑的入口静默清空）。
          ...(input.tags === undefined && existing.tags !== undefined ? { tags: existing.tags } : {}),
          // 内容没变时保留原更新时间，避免「更新时间变了但没有复盘记录」
          updatedAt: changed.length ? now : existing.updatedAt,
          revisions: changed.length
            ? [...existing.revisions, { at: now, note: '更新了'+changed.join('、'), previous:{
                thesis:existing.thesis,invalidation:existing.invalidation,stance:existing.stance,
                reviewOn:existing.reviewOn,evidence:existing.evidence,
              } }]
            : existing.revisions,
        };
        set((state) => ({ cards: state.cards.map((item) => (item.id === existing.id ? card : item)) }));
        return { card, created: false };
      },
      remove: (id) => set((state) => ({ cards: state.cards.filter((card) => card.id !== id) })),
      setTags: (symbol, tags) => {
        const card = get().cards.find((item) => item.symbol === symbol);
        if (!card) return;
        const nextTags = normalizeThesisTags(tags);
        if (JSON.stringify(card.tags ?? []) === JSON.stringify(nextTags)) return;
        // 整理标签不代表重新复核观点，不改写 updatedAt，也不追加虚假复盘记录。
        set((state) => ({
          cards: state.cards.map((item) => (item.id === card.id ? { ...item, tags: nextTags } : item)),
        }));
      },
      linkResearch: (symbol, link) => {
        const card = get().cards.find((item) => item.symbol === symbol);
        if (!card) return false;
        const current = card.research ?? [];
        if (current.some((item) => item.kind === link.kind && item.id === link.id)) return false;
        const entry: ThesisResearchLink = {
          ...link,
          title: link.title.trim() || '未命名',
          meta: link.meta.trim(),
          addedAt: new Date().toISOString(),
        };
        // 关联档案不改写观点内容，也不伪造一条「复盘」；档案自身记录 addedAt。
        set((state) => ({
          cards: state.cards.map((item) => (item.id === card.id
            ? { ...item, research: [...current, entry] }
            : item)),
        }));
        return true;
      },
      unlinkResearch: (symbol, kind, id) => set((state) => ({
        cards: state.cards.map((card) => (card.symbol === symbol
          ? { ...card, research: (card.research ?? []).filter((item) => !(item.kind === kind && item.id === id)) }
          : card)),
      })),
      removeResearchSource: (kind, id) => set((state) => ({
        cards: state.cards.map((card) => ({
          ...card,
          research: (card.research ?? []).filter((item) => !(item.kind === kind && item.id === id)),
        })),
      })),
      };
    },
    {
      name,
      version: 2,
      storage: createJSONStorage(() => ({
        getItem: key => localStorage.getItem(key),
        removeItem: key => localStorage.removeItem(key),
        // 正常编辑已在提交内存前写过一次，仍需允许版本迁移落盘。
        setItem: (key, value) => {
          if (localStorage.getItem(key) !== value) localStorage.setItem(key, value);
        },
      })),
      migrate: (persisted) => {
        const state = persisted as { cards?: Array<ThesisCard & { research?: ThesisResearchLink[] }> };
        return {
          cards: (state.cards ?? []).map((card) => ({ ...card, research: card.research ?? [] })),
        };
      },
      partialize: (state) => ({ cards: state.cards }),
    },
  ),
);

export let useThesisStore = bindAccountStore(STORAGE_KEY, createThesisStore,
  store => { useThesisStore = store; });

export const THESIS_STANCE_LABEL: Record<ThesisStance, string> = {
  bullish: '看多',
  neutral: '中性',
  bearish: '看空',
  watch: '观察',
};

export const THESIS_STANCE_COLOR: Record<ThesisStance, string> = {
  bullish: 'var(--color-up)',
  neutral: 'var(--text-secondary)',
  bearish: 'var(--color-down)',
  watch: 'var(--color-warning)',
};

export const THESIS_CONFIDENCE_LABEL: Record<ThesisConfidence, string> = {
  low: '低',
  medium: '中',
  high: '高',
};
