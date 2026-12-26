import { StrictMode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { AppLayout } from '../components/Layout/AppLayout';
import NavigationMenu from '../components/Layout/NavigationMenu';
import { fetchBackendBuildInfo, resolveBuildInfo } from '../config/buildInfo';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

const runtime = { appVersion: ' 2.1.0 ', commit: '1234567abc', buildTime: 'runtime-time' };

function backend(
  version: (url: string, signal: AbortSignal) => Promise<Response>,
  health = async (_signal: AbortSignal) => Response.json({ degraded: false }),
) {
  const versions = vi.fn(version);
  const checks = vi.fn(health);
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
    if (url.endsWith('/api/version')) return versions(url, init.signal!);
    if (url.endsWith('/health')) return checks(init.signal!);
    return new Response(null, { status: 404 });
  }));
  return { versions, checks };
}

const menu = () => render(<MemoryRouter><NavigationMenu /></MemoryRouter>);

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('首页版本请求', () => {
  it.each([false, true])('实际布局首载只取一次，页脚保留前端提交，侧栏独立读取降级状态（严格模式 %s）', async strict => {
    vi.stubEnv('VITE_GIT_COMMIT_SHA', 'abcdef0123456');
    vi.stubEnv('VITE_APP_VERSION', 'old');
    const pending = deferred<Response>();
    const { versions, checks } = backend(() => pending.promise, async () => Response.json({ degraded: true }));
    const layout = <MemoryRouter><AppLayout><div>合成首页</div></AppLayout></MemoryRouter>;
    render(strict ? <StrictMode>{layout}</StrictMode> : layout);
    const response = Response.json(runtime);
    const read = vi.spyOn(response, 'json');
    await act(async () => { pending.resolve(response); });
    expect(versions).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
    expect(checks).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('global-version-indicator').textContent).toBe('v2.1.0 · abcdef0');
    expect(screen.getByText('服务降级')).toBeTruthy();
    expect(screen.getByText('v2.1.0')).toBeTruthy();
  });

  it('正文未读取完时后来的消费者也能加入，版本优先用运行期、提交和时间优先用构建期', async () => {
    vi.stubEnv('VITE_GIT_COMMIT_SHA', 'abc1234567890');
    vi.stubEnv('VITE_BUILD_TIME', 'build-time');
    const body = deferred<typeof runtime>();
    const response = Response.json(runtime);
    const read = vi.spyOn(response, 'json').mockReturnValue(body.promise);
    const { versions } = backend(async () => response);
    const footer = resolveBuildInfo();
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    menu();
    await act(async () => { body.resolve(runtime); });
    expect(await footer).toMatchObject({ appVersion: '2.1.0', fullCommit: 'abc1234567890', buildTime: 'build-time' });
    expect(screen.getByText('服务正常')).toBeTruthy();
    expect(versions).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['网络错误', async () => { throw new TypeError('offline'); }],
    ['HTTP 503', async () => new Response(null, { status: 503 })],
    ['非 JSON', async () => new Response('<html>')],
  ] as const)('%s 两处均降级，手动再读恢复', async (_label, fail) => {
    const { versions, checks } = backend(fail);
    const nav = menu();
    expect(await fetchBackendBuildInfo()).toBeNull();
    await screen.findByText('服务异常');
    expect(screen.getByText('—')).toBeTruthy();
    expect(checks).not.toHaveBeenCalled();
    expect(versions).toHaveBeenCalledTimes(1);
    nav.unmount();
    versions.mockResolvedValueOnce(Response.json(runtime));
    expect(await fetchBackendBuildInfo()).toMatchObject({ appVersion: '2.1.0' });
    expect(versions).toHaveBeenCalledTimes(2);
  });

  it('有效 JSON 无版本字段时页脚未知，健康探测失败不抹去已确认的可达性', async () => {
    const { versions, checks } = backend(async () => Response.json({}), async () => { throw new Error('offline'); });
    menu();
    expect(await fetchBackendBuildInfo()).toBeNull();
    await screen.findByText('服务正常');
    expect(screen.getByText('—')).toBeTruthy();
    expect(checks).toHaveBeenCalledTimes(1);
    expect(versions).toHaveBeenCalledTimes(1);
  });

  it('页脚 3 秒超时只退出自己的等待，侧栏仍能取得版本和健康状态', async () => {
    vi.useFakeTimers();
    const pending = deferred<Response>();
    const { versions } = backend((_url, signal) => {
      signal.addEventListener('abort', () => pending.resolve(new Response(null, { status: 503 })));
      return pending.promise;
    });
    const footer = fetchBackendBuildInfo();
    menu();
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(await footer).toBeNull();
    expect(versions.mock.calls[0][1].aborted).toBe(false);
    await act(async () => { pending.resolve(Response.json(runtime)); });
    expect(screen.getByText('v2.1.0')).toBeTruthy();
    expect(versions).toHaveBeenCalledTimes(1);
  });

  it('侧栏先超时时不取消仍有预算的版本读取', async () => {
    vi.useFakeTimers();
    const pending = deferred<Response>();
    const { versions, checks } = backend(() => pending.promise);
    menu();
    const reader = fetchBackendBuildInfo('', 6000);
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(screen.getByText('服务异常')).toBeTruthy();
    expect(versions.mock.calls[0][1].aborted).toBe(false);
    pending.resolve(Response.json(runtime));
    expect(await reader).toMatchObject({ appVersion: '2.1.0' });
    expect(versions).toHaveBeenCalledTimes(1);
    expect(checks).not.toHaveBeenCalled();
  });

  it('版本已耗时 4 秒时健康探测只剩 1 秒，超时后版本仍可用', async () => {
    vi.useFakeTimers();
    const pending = deferred<Response>();
    const { checks } = backend(() => pending.promise, signal =>
      new Promise<Response>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))));
    menu();
    await act(async () => { await vi.advanceTimersByTimeAsync(4000); });
    await act(async () => { pending.resolve(Response.json(runtime)); });
    expect(checks).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(checks.mock.calls[0][0].aborted).toBe(true);
    expect(screen.getByText('服务正常')).toBeTruthy();
    expect(screen.getByText('v2.1.0')).toBeTruthy();
  });

  it('侧栏卸载不取消页脚，不再触发健康请求和轮询', async () => {
    vi.useFakeTimers();
    const pending = deferred<Response>();
    const { versions, checks } = backend(() => pending.promise);
    const nav = menu();
    const footer = fetchBackendBuildInfo();
    nav.unmount();
    expect(versions.mock.calls[0][1].aborted).toBe(false);
    pending.resolve(Response.json(runtime));
    expect(await footer).toMatchObject({ appVersion: '2.1.0' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(checks).not.toHaveBeenCalled();
    expect(versions).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('最后一个订阅者卸载后立即释放；旧响应迟到不干扰新请求', async () => {
    const old = deferred<Response>();
    const next = deferred<Response>();
    const { versions, checks } = backend(() => next.promise);
    versions.mockReturnValueOnce(old.promise);
    menu().unmount();
    const aborted = versions.mock.calls[0][1].aborted;
    const footer = fetchBackendBuildInfo();
    await act(async () => { old.resolve(Response.json({ appVersion: 'old' })); });
    menu();
    await act(async () => { next.resolve(Response.json(runtime)); });
    expect(aborted).toBe(true);
    expect(await footer).toMatchObject({ appVersion: '2.1.0' });
    expect(versions).toHaveBeenCalledTimes(2);
    expect(checks).toHaveBeenCalledTimes(1);
    expect(screen.getByText('v2.1.0')).toBeTruthy();
  });

  it('只合并规范化后相同地址，成功后再读使用新值', async () => {
    const { versions } = backend(async url => Response.json({ appVersion: url }));
    const all = await Promise.all([
      fetchBackendBuildInfo('https://one.invalid/'), fetchBackendBuildInfo('https://one.invalid'),
      fetchBackendBuildInfo('https://two.invalid'), fetchBackendBuildInfo(),
    ]);
    expect(all.map(item => item?.appVersion)).toEqual([
      'https://one.invalid/api/version', 'https://one.invalid/api/version',
      'https://two.invalid/api/version', '/api/version',
    ]);
    expect(versions).toHaveBeenCalledTimes(3);
    versions.mockResolvedValueOnce(Response.json(runtime));
    expect(await fetchBackendBuildInfo('https://one.invalid')).toMatchObject({ appVersion: '2.1.0' });
    expect(versions).toHaveBeenCalledTimes(4);
  });

  it('侧栏 5 秒超时，60 秒重新探测，卸载取消健康请求', async () => {
    vi.useFakeTimers();
    const { versions, checks } = backend(async () => Response.json(runtime), signal =>
      new Promise<Response>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))));
    versions.mockImplementationOnce((_url, signal) =>
      new Promise<Response>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason))));
    const nav = menu();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(versions.mock.calls[0][1].aborted).toBe(true);
    expect(screen.getByText('服务异常')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(55_000); });
    expect(versions).toHaveBeenCalledTimes(2);
    expect(checks).toHaveBeenCalledTimes(1);
    nav.unmount();
    expect(checks.mock.calls[0][0].aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(versions).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});
