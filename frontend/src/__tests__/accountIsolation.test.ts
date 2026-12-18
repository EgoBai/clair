// @vitest-environment jsdom
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { act, renderHook, cleanup } from '@testing-library/react';
import { clearAuthTokens, setAuthTokens, setStoredUser, getAuthToken } from '../utils/authToken';
import { installGlobalFetchAuth } from '../utils/api';
import { useWatchlistSync } from '../hooks/useWatchlistSync';
import { useWatchlistStore } from '../hooks/useWatchlistStore';
import { getEntries, saveEntry } from '../utils/knowledgeStore';

const key = 'astock_watchlist_v2';
const groups = [
  { id: 'default', name: '我保存的组', stocks: [{ symbol: '600519.SH', name: 'A only' }] },
];
function signIn(id: string) {
  setAuthTokens('session-' + id, 'test-refresh-' + id);
  setStoredUser({ id });
}
function pending<T>() {
  let finish!: (t: T) => void;
  const promise = new Promise<T>((resolve) => {
    finish = resolve;
  });
  return { promise, finish };
}
const tick = async () => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3000);
  });
};
beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('同浏览器内账号切换', () => {
  it('匿名旧版自选原样保留，不允许挂到 B 后自动整份上传', async () => {
    localStorage.setItem(key, JSON.stringify(groups));
    signIn('B');
    const send = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ success: true, data: { ownerId: 'B', watchlist: [] } }),
    });
    vi.stubGlobal('fetch', send);
    renderHook(() => useWatchlistSync());
    await tick();
    expect(send.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(0);
    expect(localStorage.getItem(key)).toBe(JSON.stringify(groups));
    expect(renderHook(() => useWatchlistStore()).result.current.items).toHaveLength(0);
  });
  it('A 写入的自选和笔记，B 浏览时应为空。A 返回时可读', () => {
    signIn('A');
    const a = renderHook(() => useWatchlistStore());
    act(() => a.result.current.add({ symbol: '600519.SH', market: 'SH', name: 'A only' }));
    saveEntry({ question: 'A', answer: 'A only', category: '学习笔记', tags: [], page: 'A' });
    a.unmount();
    clearAuthTokens();
    signIn('B');
    expect(getEntries()).toEqual([]);
    const b = renderHook(() => useWatchlistStore());
    expect(b.result.current.items).toHaveLength(0);
    b.unmount();
    clearAuthTokens();
    signIn('A');
    expect(getEntries()[0].answer).toBe('A only');
    expect(renderHook(() => useWatchlistStore()).result.current.items[0].name).toBe('A only');
  });
  it('A 的读取在 B 登录后返回，不得写入任何本地自选', async () => {
    signIn('Alice');
    const request = pending<unknown>();
    const send = vi.fn().mockReturnValue(request.promise);
    vi.stubGlobal('fetch', send);
    renderHook(() => useWatchlistSync());
    await tick();
    expect(send).toHaveBeenCalledTimes(1);
    clearAuthTokens();
    signIn('Bob');
    await act(async () => {
      request.finish({
        ok: true,
        json: async () => ({
          success: true,
          data: { ownerId: 'Alice', watchlist: groups[0].stocks },
        }),
      });
    });
    for (const item of [key, key + ':user:Alice', key + ':user:Bob'])
      expect(localStorage.getItem(item)).toBeNull();
  });
  it('旧请求迟到的 401 不能注销 B 或使用 B 的令牌重放', async () => {
    signIn('A');
    const first = pending<Response>();
    const transport = vi
      .fn()
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue(new Response('', { status: 401 }));
    const undo = installGlobalFetchAuth({ fetchImpl: transport });
    try {
      const req = window.fetch('/api/watchlist');
      clearAuthTokens();
      signIn('B');
      first.finish(new Response('', { status: 401 }));
      await req.catch(() => undefined);
      expect(getAuthToken()).toBe('session-B');
      expect(transport).toHaveBeenCalledTimes(1);
    } finally {
      undo();
    }
  });
});

it('A 续期未完成就切到 B，迟到的 A 新令牌不能取代 B', async () => {
  vi.useFakeTimers();
  const refresh = pending<Response>();
  const started = pending<void>();
  const handler = vi
    .fn()
    .mockResolvedValueOnce(new Response('', { status: 401 }))
    .mockImplementationOnce(() => {
      started.finish();
      return refresh.promise;
    });
  signIn('A');
  const undo = installGlobalFetchAuth({ fetchImpl: handler });
  try {
    const req = window.fetch('/api/watchlist');
    await started.promise;
    clearAuthTokens();
    signIn('B');
    refresh.finish(
      Response.json({
        success: true,
        data: { accessToken: 'old-renewed', refreshToken: 'old-refresh' },
      }),
    );
    await req.catch(() => undefined);
    expect(handler).toHaveBeenCalledTimes(2);
    expect(getAuthToken()).toBe('session-B');
  } finally {
    undo();
  }
});
it('外站同名 API 路径不携带本机认证', async () => {
  signIn('A');
  const transport = vi.fn().mockResolvedValue(new Response(''));
  const undo = installGlobalFetchAuth({ fetchImpl: transport });
  try {
    await window.fetch('https://example.org/api/watchlist');
    expect(new Headers(transport.mock.calls[0][1]?.headers).has('Authorization')).toBe(false);
  } finally {
    undo();
  }
});
it('登录资料缺失时不读历史匿名空间，不请求账号同步', async () => {
  localStorage.setItem(key, JSON.stringify(groups));
  setAuthTokens('missing-user');
  const send = vi.fn();
  vi.stubGlobal('fetch', send);
  renderHook(() => useWatchlistSync());
  await tick();
  expect(send).not.toHaveBeenCalled();
  expect(renderHook(() => useWatchlistStore()).result.current.items).toHaveLength(0);
});

it('同标签切换观点库后原账号异步动作仍只写原分区', async () => {
  const module = await import('../store/useThesisStore');
  signIn('A');
  await tick();
  const old = module.useThesisStore;
  old
    .getState()
    .upsert({
      symbol: '600519',
      name: '甲',
      stance: 'watch',
      thesis: '甲笔记',
      catalysts: '',
      risks: '',
      invalidation: '',
      valuation: {},
      confidence: 'low',
      evidence: [],
    });
  expect(old.getState().cards).toHaveLength(1);
  clearAuthTokens();
  signIn('B');
  await tick();
  expect(module.useThesisStore.getState().cards).toHaveLength(0);
  old.setState({ cards: [{ ...old.getState().cards[0], thesis: '甲迟到的更新' }] });
  expect(module.useThesisStore.getState().cards).toHaveLength(0);
  clearAuthTokens();
  signIn('A');
  await tick();
  expect(module.useThesisStore.getState().cards[0]?.thesis).toBe('甲迟到的更新');
});
it('同一账号两个编辑者添加股票时读取最新分组，不用旧状态覆盖已写入的记录', () => {
  signIn('twin');
  const { result: first } = renderHook(() => useWatchlistStore());
  const { result: second } = renderHook(() => useWatchlistStore());
  const add = second.current.add;
  act(() => first.current.add({ symbol: '600519.SH', market: 'SH', name: '一' }));
  act(() => add({ symbol: '000001.SZ', market: 'SZ', name: '二' }));
  expect(first.current.items.map((row) => row.symbol)).toEqual(['600519.SH', '000001.SZ']);
  expect(second.current.items.map((row) => row.symbol)).toEqual(
    first.current.items.map((row) => row.symbol),
  );
});
