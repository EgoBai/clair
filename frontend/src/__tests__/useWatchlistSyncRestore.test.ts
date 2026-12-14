// @vitest-environment jsdom
/**
 * useWatchlistSync 云端自选读回链路（本地单用户版）测试
 *
 * 契约：
 *   1. 本地空（无自选/无 key）+ 服务端有自选 → 挂载后 GET /api/watchlist，
 *      把服务端数据恢复成本地分组格式（单组）写入 astock_watchlist_v2；
 *   2. 本地非空 → 本地为真源，不 GET、不覆盖本地，只做原有 POST /sync；
 *   3. GET 失败 / 服务端为空 → 不写本地、不抛错，不影响本地使用；
 *   4. 已同步/已恢复过（marker 置位）后本地被清空 → 不把服务端旧备份“复活”回本地。
 *
 * 每个用例 vi.resetModules() 后动态 import，隔离 hook 的模块级节流状态。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

const STORAGE_KEY = 'astock_watchlist_v2';
const MARKER_KEY = 'astock_watchlist_restore_marker_v1';

async function loadHook() {
  vi.resetModules();
  const mod = await import('../hooks/useWatchlistSync');
  return mod.useWatchlistSync;
}

async function fireTimer() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3000);
  });
}

const SERVER_BODY = {
  success: true,
  data: {
    watchlist: [
      { id: 1, symbol: '600519', name: '贵州茅台', market: 'SH', industry: '白酒', addedAt: '2026-12-01T00:00:00.000Z', notes: null },
      { id: 2, symbol: '000858', name: '五粮液', market: 'SZ', industry: '白酒', addedAt: '2026-12-02T00:00:00.000Z', notes: null },
    ],
    groups: [{ id: 'default', name: '默认分组', sortIndex: 0 }],
    groupsUnavailable: false,
    dataSource: 'real',
  },
};

describe('useWatchlistSync —— 本地空时从云端读回自选（本地单用户版）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
    localStorage.clear();
  });

  it('本地为空 + 服务端有自选 → GET /api/watchlist 并恢复为单组写入 localStorage', async () => {
    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url === '/api/watchlist' && (!init?.method || init.method === 'GET')) {
        return { ok: true, status: 200, json: async () => SERVER_BODY };
      }
      throw new Error(`unexpected fetch: ${url} ${init?.method || 'GET'}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const useWatchlistSync = await loadHook();
    const { unmount } = renderHook(() => useWatchlistSync());
    await fireTimer();
    unmount();

    // 只应发起 GET 读回，不应紧接着再 POST 同步（数据本就来自服务端）
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/watchlist');

    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    expect(Array.isArray(stored)).toBe(true);
    expect(stored).toHaveLength(1);
    expect(stored[0].id).toBe('default');
    expect(stored[0].stocks.map((s: any) => s.symbol)).toEqual(['600519', '000858']);
    expect(stored[0].stocks[0]).toMatchObject({
      symbol: '600519',
      name: '贵州茅台',
      market: 'SH',
      sortIndex: 0,
      groupId: 'default',
    });
    expect(stored[0].stocks[1]).toMatchObject({ symbol: '000858', name: '五粮液', sortIndex: 1, groupId: 'default' });
  });

  it('本地非空 → 不 GET、不覆盖本地，仍走 POST /api/watchlist/sync', async () => {
    const localGroups = [
      {
        id: 'g1',
        name: '我的分组',
        stocks: [{ symbol: '300750', name: '宁德时代', market: 'SZ', sortIndex: 0, groupId: 'g1' }],
      },
    ];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(localGroups));

    const urls: string[] = [];
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      urls.push(url);
      return { ok: true, status: 200, json: async () => ({ success: true, synced: 1, failed: 0 }) };
    });
    vi.stubGlobal('fetch', fetchMock);

    const useWatchlistSync = await loadHook();
    const { unmount } = renderHook(() => useWatchlistSync());
    await fireTimer();
    unmount();

    expect(urls).toEqual(['/api/watchlist/sync']);
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null')).toEqual(localGroups);
  });

  it('本地为空 + 服务端返回空 watchlist → 不写本地、不抛错', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        data: { watchlist: [], groups: [{ id: 'default', name: '默认分组', sortIndex: 0 }], groupsUnavailable: false, dataSource: 'real' },
      }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const useWatchlistSync = await loadHook();
    const { unmount } = renderHook(() => useWatchlistSync());
    await fireTimer();
    unmount();

    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('本地为空 + GET 失败（500）→ 不写本地、console.warn 留痕', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      json: async () => ({ success: false }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const useWatchlistSync = await loadHook();
    const { unmount } = renderHook(() => useWatchlistSync());
    await fireTimer();
    unmount();

    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(warnSpy).toHaveBeenCalled();
  });

  it('已同步/已恢复过（marker 置位）后本地为空 → 不再恢复服务端旧备份（防“复活”已删自选）', async () => {
    localStorage.setItem(MARKER_KEY, '1');
    localStorage.setItem(STORAGE_KEY, JSON.stringify([
      { id: 'default', name: '默认分组', stocks: [], isDefault: true },
    ]));
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => SERVER_BODY });
    vi.stubGlobal('fetch', fetchMock);

    const useWatchlistSync = await loadHook();
    const { unmount } = renderHook(() => useWatchlistSync());
    await fireTimer();
    unmount();

    expect(fetchMock).not.toHaveBeenCalled();
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    expect(stored[0].stocks).toEqual([]);
  });
});
