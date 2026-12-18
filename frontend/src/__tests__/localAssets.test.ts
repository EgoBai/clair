// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { renderHook, act, cleanup } from '@testing-library/react';
import { accountId, clearAuthTokens, setAuthTokens, setStoredUser } from '../utils/authToken';
import { useStockStore } from '../store/useStockStore';
import { useAppStore } from '../store/useAppStore';
import { useGamificationStore } from '../store/useGamificationStore';
import { useSearchHistory } from '../hooks/useSearchHistory';
import { createSnapshot, loadSnapshots, SNAPSHOT_STORAGE_KEY } from '../services/reviewSnapshot';
import { deleteEntry, getEntries, saveManualNote, updateEntry } from '../utils/knowledgeStore';
import { useThesisStore, type ThesisInput } from '../store/useThesisStore';
import { getAiMetricSamples, startAiTimer } from '../utils/aiMetrics';

async function login(id: string) {
  await act(async () => {
    setAuthTokens('test-' + id);
    setStoredUser({id});
    await Promise.resolve();
  });
}
const note = {title:'题目', content:'原稿', category:'学习笔记' as const};
const snap = { symbol:'600519', name:'A', priceAtSnapshot:10, changePctAtSnapshot:0, thesis:'A的判断', benchmark:null, expectedDirection:null };
const thesis: ThesisInput = { symbol:'600519', name:'A', thesis:'A初稿', stance:'watch', confidence:'low',
  catalysts:'',risks:'',invalidation:'', valuation:{buy:null, fair:null, sell:null},evidence:[] };
afterEach(async () => { cleanup(); localStorage.clear(); clearAuthTokens(); await Promise.resolve(); });

describe('本机研究资料的归属和冲突', () => {
  it('换号时所有持久 store 切换实例，A 返回时恢复自己的记录', async () => {
    await login('A');
    useStockStore.getState().addToWatchlist('600519');
    const stock = useStockStore, app = useAppStore, game = useGamificationStore;
    const late = startAiTimer('A-only');
    await login('B');
    late.end(true);
    expect(getAiMetricSamples()).toHaveLength(0);
    expect(useStockStore.getState().watchlist).toEqual([]);
    expect(stock).not.toBe(useStockStore);
    expect(game).not.toBe(useGamificationStore);
    expect(app).not.toBe(useAppStore);
    await login('A');
    expect(useStockStore.getState().watchlist).toEqual(['600519']);
  });
  it('复盘和搜索只在原账号可见，原匿名记录不受影响', async () => {
    localStorage.setItem('search-history', '["匿名"]');
    await login('A');
    createSnapshot(snap);
    const a = renderHook(() => useSearchHistory());
    act(() => a.result.current.add('A的搜索'));
    a.unmount();
    await login('B');
    expect(loadSnapshots()).toEqual([]);
    expect(renderHook(() => useSearchHistory()).result.current.history).toEqual([]);
    expect(localStorage.getItem('search-history')).toBe('["匿名"]');
    await login('A');
    expect(loadSnapshots()[0].thesis).toBe('A的判断');
  });
  it('损坏的原始笔记和复盘数据不能被新记录覆盖', () => {
    for(const key of ['clair_knowledge_base',SNAPSHOT_STORAGE_KEY]) localStorage.setItem(key,'{');
    expect(() => saveManualNote(note)).toThrow();
    expect(() => createSnapshot(snap)).toThrow();
    for(const key of ['clair_knowledge_base',SNAPSHOT_STORAGE_KEY]) expect(localStorage.getItem(key)).toBe('{');
  });
  it('旧版润色稿和迟到笔记不能覆盖新原文或跟到另一个人', async () => {
    await login('A');
    const before = saveManualNote(note);
    const owner = accountId();
    updateEntry(before.id, {answer:'别处已编辑'});
    expect(() => updateEntry(before.id,{answer:'迟到的润色稿'}, {owner, before})).toThrow();
    expect(getEntries()[0].answer).toBe('别处已编辑');
    await login('B');
    expect(() => saveManualNote(note, owner)).toThrow();
    expect(getEntries()).toEqual([]);
  });
  it('解除观点关联失败时恢复原笔记，错误的版本依据不能删除其他条目', async () => {
    await login('delete-check');
    const owner = accountId();
    const before = saveManualNote(note);
    const second = saveManualNote(note);
    expect(() => deleteEntry(second.id, {owner,before})).toThrow();
    expect(() => deleteEntry(before.id, {owner,before}, () => { throw Error('冲突'); })).toThrow();
    expect(getEntries().map(e => e.id).sort()).toEqual([before.id,second.id].sort());
  });
  it('其他标签页修改观点后拒绝旧编辑，原存储与当前内存均不被旧稿覆盖', async () => {
    await login('C');
    const store = useThesisStore;
    store.getState().upsert(thesis);
    const key = 'clair-thesis-cards-v1:user:C';
    const disk = JSON.parse(localStorage.getItem(key)!);
    disk.state.cards[0].thesis = '新稿';
    localStorage.setItem(key,JSON.stringify(disk));
    expect(() => store.getState().upsert({...thesis,thesis:'旧稿'})).toThrow();
    expect(JSON.parse(localStorage.getItem(key)!).state.cards[0].thesis).toBe('新稿');
    expect(store.getState().cards[0].thesis).not.toBe('旧稿');
    await login('D');
    expect(() => store.getState().upsert(thesis)).toThrow();
  });
});
