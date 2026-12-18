// @vitest-environment jsdom
/**
 * useWatchlistSync 云端自选读回 / 上传链路（完整版：多分组）测试
 *
 * 契约：
 *   0. 未登录（无 access token）→ hook 直接 no-op：不发任何请求、不写 localStorage、不写 marker；
 *   1. 本地空（无自选/无 key）+ 服务端有自选 → 挂载后 GET /api/watchlist，
 *      按 data.groups（sortIndex 升序）+ 行上的 groupId/sortIndex 重建**多分组**写入
 *      astock_watchlist_v2（组内按 sortIndex 排序并重编号；default 组带 isDefault:true）；
 *      行 groupId 不在 groups 里 → 追加虚拟组（不丢股票）；无 default 组 → 前面补空默认组；
 *   2. 本地非空 → 挂载不写入。用户比较版本且确认后向 /api/watchlist/sync
 *      上传完整快照（groups: [{id,name,isDefault,stocks:[{symbol,name,market,groupId,sortIndex}]}]）；
 *   3. GET 失败 / 服务端为空 → 不写本地、不抛错，不影响本地使用；
 *   4. 已同步/已恢复过（marker 置位）后本地被清空 → 不把服务端旧备份“复活”回本地；
 *   5. 恢复成功后不立即回传（不再 POST）。
 *
 * 每个用例 vi.resetModules() 后动态 import，隔离 hook 的模块级节流状态。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';

const STORAGE_KEY = 'astock_watchlist_v2:user:u1';
const MARKER_KEY = 'astock_watchlist_restore_marker_v1:user:u1';
const TOKEN_KEY = 'clair_auth_token';

function login() {
  localStorage.setItem(TOKEN_KEY, 'test-access-token');
  localStorage.setItem('clair_auth_user', JSON.stringify({id:'u1'}));
}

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

/** 旧形态单组响应：行上没有 groupId/sortIndex，groups 只有默认组 */
const SERVER_BODY = {
  success: true,
  data: { ownerId:'u1',revision:'a'.repeat(64),
    watchlist: [
      { id: 1, symbol: '600519', name: '贵州茅台', market: 'SH', industry: '白酒', addedAt: '2026-12-01T00:00:00.000Z', notes: null },
      { id: 2, symbol: '000858', name: '五粮液', market: 'SZ', industry: '白酒', addedAt: '2026-12-02T00:00:00.000Z', notes: null },
    ],
    groups: [{ id: 'default', name: '默认分组', sortIndex: 0 }],
    groupsUnavailable: false,
    dataSource: 'real',
  },
};

/** 完整版多分组响应：groups 故意乱序；g2 组内行也乱序；601318 归属一个 groups 里没有的组 */
const MULTI_GROUP_BODY = {
  success: true,
  data: { ownerId:'u1',revision:'a'.repeat(64),
    watchlist: [
      { id: 1, symbol: '600519', name: '贵州茅台', market: 'SH', groupId: 'g2', sortIndex: 1 },
      { id: 2, symbol: '000858', name: '五粮液', market: 'SZ', groupId: 'g2', sortIndex: 0 },
      { id: 3, symbol: '300750', name: '宁德时代', market: 'SZ', groupId: 'default', sortIndex: 0 },
      { id: 4, symbol: '601318', name: '中国平安', market: 'SH', groupId: 'g-orphan', sortIndex: 0 },
    ],
    groups: [
      { id: 'g2', name: '科技成长', sortIndex: 1 },
      { id: 'default', name: '默认分组', sortIndex: 0 },
    ],
    groupsUnavailable: false,
    dataSource: 'real',
  },
};

describe('useWatchlistSync —— 本地空时从云端读回自选（完整版多分组）', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    login();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
    localStorage.clear();
  });

  it('未登录（无 token）本地为空 → 不 GET、不写本地、不写 marker、不 warn', async () => {
    localStorage.removeItem(TOKEN_KEY);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const useWatchlistSync = await loadHook();
    const { unmount } = renderHook(() => useWatchlistSync());
    await fireTimer();
    unmount();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
    expect(localStorage.getItem(MARKER_KEY)).toBeNull();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('未登录（无 token）本地非空 → 也不 POST（避免 401 触发全局跳登录页）', async () => {
    localStorage.removeItem(TOKEN_KEY);
    const localGroups = [{ id: 'default', name: '默认分组', stocks: [{ symbol: '600519', name: '贵州茅台' }] }];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(localGroups));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    const useWatchlistSync = await loadHook();
    const { unmount } = renderHook(() => useWatchlistSync());
    await fireTimer();
    unmount();

    expect(fetchMock).not.toHaveBeenCalled();
    expect(localStorage.getItem(MARKER_KEY)).toBeNull();
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null')).toEqual(localGroups);
  });

  it('本地为空 + 服务端旧形态单组数据 → GET /api/watchlist 并恢复为默认组写入 localStorage', async () => {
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
    expect(stored[0].isDefault).toBe(true);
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

  it('本地为空 + 服务端多分组（乱序 groups/组内乱序 rows + 孤儿组）→ 按 groups.sortIndex 与行 sortIndex 重建多分组', async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => MULTI_GROUP_BODY });
    vi.stubGlobal('fetch', fetchMock);

    const useWatchlistSync = await loadHook();
    const { unmount } = renderHook(() => useWatchlistSync());
    await fireTimer();
    unmount();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    expect(stored).toEqual([
      {
        id: 'default',
        name: '默认分组',
        isDefault: true,
        stocks: [
          { symbol: '300750', name: '宁德时代', market: 'SZ', sortIndex: 0, groupId: 'default' },
        ],
      },
      {
        id: 'g2',
        name: '科技成长',
        isDefault: false,
        stocks: [
          { symbol: '000858', name: '五粮液', market: 'SZ', sortIndex: 0, groupId: 'g2' },
          { symbol: '600519', name: '贵州茅台', market: 'SH', sortIndex: 1, groupId: 'g2' },
        ],
      },
      {
        id: 'g-orphan',
        name: 'g-orphan',
        isDefault: false,
        stocks: [
          { symbol: '601318', name: '中国平安', market: 'SH', sortIndex: 0, groupId: 'g-orphan' },
        ],
      },
    ]);
  });

  it('服务端只有自定义组（无 default）→ 前面补一个空的默认分组，保证 useWatchlistStore.add() 默认组可用', async () => {
    const body = {
      success: true,
      data: { ownerId:'u1',revision:'a'.repeat(64),
        watchlist: [
          { id: 1, symbol: '600519', name: '贵州茅台', market: 'SH', groupId: 'g9', sortIndex: 0 },
        ],
        groups: [{ id: 'g9', name: '自定义组', sortIndex: 0 }],
        groupsUnavailable: false,
        dataSource: 'real',
      },
    };
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => body });
    vi.stubGlobal('fetch', fetchMock);

    const useWatchlistSync = await loadHook();
    const { unmount } = renderHook(() => useWatchlistSync());
    await fireTimer();
    unmount();

    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
    expect(stored.map((g: any) => g.id)).toEqual(['default', 'g9']);
    expect(stored[0]).toEqual({ id: 'default', name: '默认分组', isDefault: true, stocks: [] });
    expect(stored[1].stocks.map((s: any) => s.symbol)).toEqual(['600519']);
  });

  it('本地非空 → 自动不写。主动比较并确认才按版本提交完整多分组快照', async () => {
    const localGroups = [
      {
        id: 'default',
        name: '默认分组',
        isDefault: true,
        stocks: [{ symbol: '600519', name: '贵州茅台', market: 'SH', sortIndex: 0, groupId: 'default' }],
      },
      {
        id: 'g1',
        name: '我的分组',
        stocks: [
          { symbol: '300750', name: '宁德时代', market: 'SZ', sortIndex: 0, groupId: 'g1' },
          { symbol: '000858', name: '五粮液', market: 'SZ', sortIndex: 1, groupId: 'g1' },
        ],
      },
    ];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(localGroups));

    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if(!init?.method)return {ok:true,status:200,json:async()=>SERVER_BODY};
      return { ok: true, status: 200, json: async () => ({ success: true, synced: 3, failed: 0 }) };
    });
    vi.stubGlobal('fetch', fetchMock);

    const useWatchlistSync = await loadHook();
    const { unmount } = renderHook(() => useWatchlistSync());
    await fireTimer();
    unmount();

    expect(calls).toHaveLength(0);
    const {previewWatchlist,confirmWatchlist}=await import('../hooks/useWatchlistSync');
    const proposal=await previewWatchlist();
    expect(calls.map(c=>c.url)).toEqual(['/api/watchlist']);
    await confirmWatchlist(proposal);
    expect(calls.map((c) => c.url)).toEqual(['/api/watchlist','/api/watchlist/sync']);
    expect(calls[1].init?.method).toBe('POST');
    expect(new Headers(calls[1].init?.headers).get('If-Match')).toBe('"'+SERVER_BODY.data.revision+'"');
    const payload = JSON.parse(String(calls[1].init?.body));
    expect(payload).toEqual({
      groups: [
        {
          id: 'default',
          name: '默认分组',
          isDefault: true,
          stocks: [{ symbol: '600519', name: '贵州茅台', market: 'SH', groupId: 'default', sortIndex: 0 }],
        },
        {
          id: 'g1',
          name: '我的分组',
          isDefault: false,
          stocks: [
            { symbol: '300750', name: '宁德时代', market: 'SZ', groupId: 'g1', sortIndex: 0 },
            { symbol: '000858', name: '五粮液', market: 'SZ', groupId: 'g1', sortIndex: 1 },
          ],
        },
      ],
    });
    // 本地数据不被覆盖
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null')).toEqual(localGroups);
    // 上传成功后置 marker（之后本地清空不再从云端复活）
    expect(localStorage.getItem(MARKER_KEY)).toBe('1');
  });

  it('本地为空 + 服务端返回空 watchlist → 不写本地、不抛错', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        data: { ownerId:'u1',revision:'a'.repeat(64), watchlist: [], groups: [{ id: 'default', name: '默认分组', sortIndex: 0 }], groupsUnavailable: false, dataSource: 'real' },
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
