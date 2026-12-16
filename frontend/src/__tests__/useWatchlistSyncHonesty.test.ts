// @vitest-environment jsdom
/**
 * useWatchlistSync 诚实红线测试：
 *   - fetch 返回 401 → 不得设 lastSyncTime / synced.current，允许下次挂载重试
 *   - fetch 返回 200 + success:true → 仅成功后才节流（不重试风暴）
 *
 * 通过「挂载两次、看 fetch 是否被调用两次」间接断言模块级 lastSyncTime 是否被
 * 失败响应污染——这正是旧实现「401 当成功、永久锁死」的可观测后果。
 *
 * 完整版补充：未登录（无 clair_auth_token）时 hook 直接 no-op（不请求、不写 marker），
 * 未登录 no-op 用例见 useWatchlistSyncRestore.test.ts；本文件 beforeEach 先置 token。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useWatchlistSync } from '../hooks/useWatchlistSync';

const STORAGE_KEY = 'astock_watchlist_v2';
const MARKER_KEY = 'astock_watchlist_restore_marker_v1';
const TOKEN_KEY = 'clair_auth_token';

describe('useWatchlistSync —— 云同步失败不得记为已同步', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // 完整版起未登录（无 access token）hook 直接 no-op，不再发任何请求；本文件测的是已登录同步失败/节流
    localStorage.setItem(TOKEN_KEY, 'test-access-token');
    localStorage.setItem(STORAGE_KEY, JSON.stringify([
      { id: 'default', name: '默认分组', stocks: [{ symbol: '600519', name: '贵州茅台' }] },
    ]));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(MARKER_KEY);
    localStorage.removeItem(TOKEN_KEY);
  });

  async function fireSyncTimer() {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
  }

  it('fetch 返回 401 → 不设 lastSyncTime，第二次挂载会重试', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({ success: false }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const first = renderHook(() => useWatchlistSync());
    await fireSyncTimer();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    first.unmount();

    // 关键：若 401 被当成功并写入 lastSyncTime，第二次挂载会被 5 分钟节流挡住 → 仍为 1
    const second = renderHook(() => useWatchlistSync());
    await fireSyncTimer();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    second.unmount();

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('数据仍保存在本地'),
    );
  });

  it('fetch 返回 200 + success:true → 仅成功后节流，第二次挂载不再请求', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ success: true, synced: 1, failed: 0 }),
    });
    vi.stubGlobal('fetch', fetchMock);

    const first = renderHook(() => useWatchlistSync());
    await fireSyncTimer();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    first.unmount();

    const second = renderHook(() => useWatchlistSync());
    await fireSyncTimer();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    second.unmount();
  });
});
