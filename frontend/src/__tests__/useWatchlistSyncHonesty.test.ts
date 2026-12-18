// @vitest-environment jsdom
// 失败不得污染恢复状态。首次加载只读，明确的清空不能当作新设备。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { useWatchlistSync } from '../hooks/useWatchlistSync';

const STORAGE_KEY = 'astock_watchlist_v2:user:u1';
const MARKER_KEY = 'astock_watchlist_restore_marker_v1:user:u1';
const TOKEN_KEY = 'clair_auth_token';

describe('useWatchlistSync —— 云同步失败不得记为已同步', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // 完整版起未登录（无 access token）hook 直接 no-op，不再发任何请求；本文件测的是已登录同步失败/节流
    localStorage.setItem(TOKEN_KEY, 'test-access-token');
    localStorage.setItem('clair_auth_user',JSON.stringify({id:'u1'}));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(MARKER_KEY);
    localStorage.removeItem(TOKEN_KEY);
    localStorage.removeItem('clair_auth_user');
  });

  async function fireSyncTimer() {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
  }

  it('fetch 返回 401 → 不设恢复标志，第二次挂载会重试', async () => {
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

    // 关键：若 401 被当作已恢复，第二次挂载就不会重试
    const second = renderHook(() => useWatchlistSync());
    await fireSyncTimer();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    second.unmount();

    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('数据仍保存在本地'),expect.stringContaining('401'));
  });

  it('fetch 返回 200 + success:true → 仅成功后设标志，第二次挂载不再请求', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ success: true, data: { ownerId:'u1',revision:'f'.repeat(64),watchlist:[{symbol:'600519.SH'}] } }),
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
