/**
 * S4 用户体系 — 登录/注册/退出 + 令牌持久化 + 全局 fetch 注入 Authorization + 401 处理
 * ============================================================================
 * 覆盖点：
 *   1. LoginPage 登录成功：按后端契约发 POST /api/user/login → 写 localStorage
 *      (clair_auth_token / clair_auth_refresh) → apiService.setAuthToken 同步 → 回跳首页；
 *   2. 登录失败（401）：页面展示后端 error 文案，不写 token、不跳转；
 *   3. 注册成功：POST /api/user/register 契约字段 → 保存 token 并跳转；
 *   4. 已登录访问 /login：直接重定向（含 from 回跳）；
 *   5. AuthEntry：未登录 → /login；已登录 → 退出（POST logout + 清 token + setAuthToken(null) + 回首页）；
 *   6. installGlobalFetchAuth：/api 请求注入 Bearer、不覆盖已有 Authorization、保留 base 重写；
 *      401 → 先 refresh 重放一次，失败则清除 token 并回调 handler；
 *      登录端点 401 不触发；showcase 模式不触发。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation } from 'react-router-dom';
import React from 'react';
import LoginPage from '../pages/LoginPage';
import { AuthEntry } from '../components/Layout/AppLayout';
import { apiService } from '../services/api';
import { installGlobalFetchAuth } from '../utils/api';
import {
  getAuthToken,
  getRefreshToken,
  setAuthTokens,
  setStoredUser,
  setUnauthorizedHandler,
} from '../utils/authToken';

/** 构造最小 Response 替身（readJson 只依赖 status/text；refresh 解析依赖 json） */
function jsonResponse(status: number, body: unknown): Response {
  const text = JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
    json: async () => body,
  } as unknown as Response;
}

const ACCESS = 'access-token-abc';
const REFRESH = 'refresh-token-xyz';

function loginSuccessBody() {
  return {
    success: true,
    dataSource: 'real',
    data: {
      user: {
        id: 'user_1',
        email: 'ali***@example.com',
        nickname: '阿离',
        roles: ['user'],
        status: 'active',
        createdAt: '2026-12-16T00:00:00.000Z',
      },
      token: 'legacy-token',
      accessToken: ACCESS,
      refreshToken: REFRESH,
      expiresIn: 900,
    },
    timestamp: '2026-12-16T00:00:00.000Z',
  };
}

function LocationProbe() {
  const loc = useLocation();
  return <div data-testid="location">{`${loc.pathname}${loc.search}`}</div>;
}

function renderLogin(initialEntry: string | { pathname: string; state?: unknown } = '/login') {
  return render(
    <MemoryRouter initialEntries={[initialEntry]}>
      <LocationProbe />
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/" element={<div data-testid="home-route">home</div>} />
        <Route path="/portfolio" element={<div data-testid="portfolio-route">portfolio</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

function clearAuth() {
  localStorage.removeItem('clair_auth_token');
  localStorage.removeItem('clair_auth_refresh');
  localStorage.removeItem('clair_auth_user');
  setUnauthorizedHandler(null);
  apiService.setAuthToken(null);
}

beforeEach(() => {
  clearAuth();
});

afterEach(() => {
  cleanup();
  clearAuth();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// ==================== LoginPage ====================

describe('LoginPage — 登录', () => {
  it('登录成功：按契约发请求、写 localStorage、同步 axios、跳回首页', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, loginSuccessBody()));
    global.fetch = fetchMock as unknown as typeof fetch;
    const setTokenSpy = vi.spyOn(apiService, 'setAuthToken');

    renderLogin();

    fireEvent.change(screen.getByTestId('login-account'), {
      target: { value: 'alice@example.com' },
    });
    fireEvent.change(screen.getByTestId('login-password'), {
      target: { value: 'secret123' },
    });
    fireEvent.click(screen.getByTestId('auth-submit'));

    await waitFor(() => expect(screen.getByTestId('home-route')).toBeTruthy());

    expect(localStorage.getItem('clair_auth_token')).toBe(ACCESS);
    expect(localStorage.getItem('clair_auth_refresh')).toBe(REFRESH);
    expect(getAuthToken()).toBe(ACCESS);
    expect(getRefreshToken()).toBe(REFRESH);
    expect(setTokenSpy).toHaveBeenCalledWith(ACCESS);
    expect(screen.getByTestId('location').textContent).toBe('/');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/user/login');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({
      email: 'alice@example.com',
      password: 'secret123',
    });
  });

  it('账号不含 @ 时按手机号字段提交（POST /api/user/login { phone, password }）', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, loginSuccessBody()));
    global.fetch = fetchMock as unknown as typeof fetch;

    renderLogin();
    fireEvent.change(screen.getByTestId('login-account'), {
      target: { value: '13800138000' },
    });
    fireEvent.change(screen.getByTestId('login-password'), {
      target: { value: 'secret123' },
    });
    fireEvent.click(screen.getByTestId('auth-submit'));

    await waitFor(() => expect(screen.getByTestId('home-route')).toBeTruthy());
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body))).toEqual({
      phone: '13800138000',
      password: 'secret123',
    });
  });

  it('登录失败（401）：页面显示后端 error 文案，不存 token、不跳转', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(401, {
        success: false,
        dataSource: 'unavailable',
        error: '用户不存在或密码错误',
        message: '用户不存在或密码错误',
      }),
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    renderLogin();
    fireEvent.change(screen.getByTestId('login-account'), {
      target: { value: 'alice@example.com' },
    });
    fireEvent.change(screen.getByTestId('login-password'), {
      target: { value: 'wrong-pass' },
    });
    fireEvent.click(screen.getByTestId('auth-submit'));

    const errorBox = await screen.findByTestId('auth-error');
    expect(errorBox.textContent).toContain('用户不存在或密码错误');
    expect(localStorage.getItem('clair_auth_token')).toBeNull();
    expect(localStorage.getItem('clair_auth_refresh')).toBeNull();
    expect(screen.queryByTestId('home-route')).toBeNull();
    expect(screen.getByTestId('location').textContent).toBe('/login');
  });

  it('登录成功但 backend 返回 from 状态时跳回 from 指定页', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, loginSuccessBody()));
    global.fetch = fetchMock as unknown as typeof fetch;

    renderLogin({ pathname: '/login', state: { from: '/portfolio' } });
    fireEvent.change(screen.getByTestId('login-account'), {
      target: { value: 'alice@example.com' },
    });
    fireEvent.change(screen.getByTestId('login-password'), {
      target: { value: 'secret123' },
    });
    fireEvent.click(screen.getByTestId('auth-submit'));

    await waitFor(() => expect(screen.getByTestId('portfolio-route')).toBeTruthy());
    expect(screen.getByTestId('location').textContent).toBe('/portfolio');
  });

  it('已登录访问 /login 直接重定向到首页（不渲染登录表单）', async () => {
    setAuthTokens(ACCESS, REFRESH);
    renderLogin();
    await waitFor(() => expect(screen.getByTestId('home-route')).toBeTruthy());
    expect(screen.queryByTestId('login-page')).toBeNull();
    expect(screen.getByTestId('location').textContent).toBe('/');
  });

  it('query ?from=/portfolio 时已登录访问 /login 也跳回 from（且拒绝外部地址）', async () => {
    setAuthTokens(ACCESS, REFRESH);
    renderLogin('/login?from=%2Fportfolio');
    await waitFor(() => expect(screen.getByTestId('portfolio-route')).toBeTruthy());

    cleanup();
    renderLogin('/login?from=https%3A%2F%2Fevil.example.com');
    await waitFor(() => expect(screen.getByTestId('home-route')).toBeTruthy());
    expect(screen.getByTestId('location').textContent).toBe('/');
  });
});

describe('LoginPage — 注册', () => {
  it('注册成功：按契约提交 register 字段并保存 token 跳转', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(201, loginSuccessBody()));
    global.fetch = fetchMock as unknown as typeof fetch;
    const setTokenSpy = vi.spyOn(apiService, 'setAuthToken');

    renderLogin();
    fireEvent.click(screen.getByTestId('auth-mode-register'));

    fireEvent.change(await screen.findByTestId('register-email'), {
      target: { value: 'bob@example.com' },
    });
    fireEvent.change(screen.getByTestId('register-nickname'), {
      target: { value: '小博' },
    });
    fireEvent.change(screen.getByTestId('register-password'), {
      target: { value: 'secret123' },
    });
    fireEvent.click(screen.getByTestId('auth-submit'));

    await waitFor(() => expect(screen.getByTestId('home-route')).toBeTruthy());

    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/user/register');
    expect(JSON.parse(String(init.body))).toEqual({
      email: 'bob@example.com',
      nickname: '小博',
      password: 'secret123',
    });
    expect(localStorage.getItem('clair_auth_token')).toBe(ACCESS);
    expect(localStorage.getItem('clair_auth_refresh')).toBe(REFRESH);
    expect(setTokenSpy).toHaveBeenCalledWith(ACCESS);
  });

  it('注册时邮箱与手机号都为空：前端拦截，不发请求、显示错误文案', async () => {
    const fetchMock = vi.fn(async () => jsonResponse(200, loginSuccessBody()));
    global.fetch = fetchMock as unknown as typeof fetch;

    renderLogin();
    fireEvent.click(screen.getByTestId('auth-mode-register'));
    fireEvent.change(await screen.findByTestId('register-nickname'), {
      target: { value: '小博' },
    });
    fireEvent.change(screen.getByTestId('register-password'), {
      target: { value: 'secret123' },
    });
    fireEvent.click(screen.getByTestId('auth-submit'));

    const errorBox = await screen.findByTestId('auth-error');
    expect(errorBox.textContent).toContain('请填写邮箱或手机号');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(localStorage.getItem('clair_auth_token')).toBeNull();
  });

  it('注册冲突（409 邮箱已注册）：显示后端文案，不存 token', async () => {
    const fetchMock = vi.fn(async () =>
      jsonResponse(409, {
        success: false,
        dataSource: 'unavailable',
        error: '邮箱已注册',
        message: '邮箱已注册',
      }),
    );
    global.fetch = fetchMock as unknown as typeof fetch;

    renderLogin();
    fireEvent.click(screen.getByTestId('auth-mode-register'));
    fireEvent.change(await screen.findByTestId('register-email'), {
      target: { value: 'bob@example.com' },
    });
    fireEvent.change(screen.getByTestId('register-phone'), {
      target: { value: '13800138000' },
    });
    fireEvent.change(screen.getByTestId('register-nickname'), {
      target: { value: '小博' },
    });
    fireEvent.change(screen.getByTestId('register-password'), {
      target: { value: 'secret123' },
    });
    fireEvent.click(screen.getByTestId('auth-submit'));

    const errorBox = await screen.findByTestId('auth-error');
    expect(errorBox.textContent).toContain('邮箱已注册');
    expect(localStorage.getItem('clair_auth_token')).toBeNull();
  });
});

// ==================== AuthEntry（顶部登录/退出入口） ====================

describe('AuthEntry — 顶部登录/退出入口', () => {
  it('未登录：显示「登录」按钮，点击进入 /login', async () => {
    render(
      <MemoryRouter initialEntries={['/']}>
        <LocationProbe />
        <Routes>
          <Route path="/" element={<AuthEntry />} />
          <Route path="/login" element={<div data-testid="login-route">login route</div>} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByTestId('auth-login-entry'));
    await waitFor(() => expect(screen.getByTestId('login-route')).toBeTruthy());
    expect(screen.getByTestId('location').textContent).toBe('/login');
  });

  it('已登录：显示昵称，点击退出 → POST logout、清 localStorage、setAuthToken(null)、回首页', async () => {
    setAuthTokens(ACCESS, REFRESH);
    setStoredUser({ id: 'user_1', nickname: '阿离', email: 'ali***@example.com' });
    apiService.setAuthToken(ACCESS);

    const fetchMock = vi.fn(async () =>
      jsonResponse(200, { success: true, data: { message: '已登出' } }),
    );
    global.fetch = fetchMock as unknown as typeof fetch;
    const setTokenSpy = vi.spyOn(apiService, 'setAuthToken');

    render(
      <MemoryRouter initialEntries={['/portfolio']}>
        <LocationProbe />
        <Routes>
          <Route path="/portfolio" element={<AuthEntry />} />
          <Route path="/" element={<div data-testid="home-route">home</div>} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByTestId('auth-entry-user').textContent).toBe('阿离');
    fireEvent.click(screen.getByTestId('auth-logout-entry'));

    await waitFor(() => expect(screen.getByTestId('home-route')).toBeTruthy());
    expect(screen.getByTestId('location').textContent).toBe('/');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/user/logout');
    expect(init.method).toBe('POST');
    expect(localStorage.getItem('clair_auth_token')).toBeNull();
    expect(localStorage.getItem('clair_auth_refresh')).toBeNull();
    expect(localStorage.getItem('clair_auth_user')).toBeNull();
    expect(setTokenSpy).toHaveBeenCalledWith(null);
  });
});

// ==================== installGlobalFetchAuth ====================

describe('installGlobalFetchAuth — 全局 fetch 认证包装器', () => {
  let underlying: ReturnType<typeof vi.fn>;
  let uninstall: (() => void) | null = null;

  beforeEach(() => {
    underlying = vi.fn(async () => jsonResponse(200, { success: true }));
    window.fetch = underlying as unknown as typeof fetch;
  });

  afterEach(() => {
    if (uninstall) {
      uninstall();
      uninstall = null;
    }
  });

  it('/api 请求注入 Authorization: Bearer <token>，并把相对路径重写为 apiBase + 原路径', async () => {
    setAuthTokens('tok-1', 'ref-1');
    uninstall = installGlobalFetchAuth({
      apiBase: 'https://api.example.com',
      rewriteApiBase: true,
    });

    await window.fetch('/api/portfolio');

    expect(underlying).toHaveBeenCalledTimes(1);
    const [url, init] = underlying.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://api.example.com/api/portfolio');
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer tok-1');
  });

  it('调用方已显式设置 Authorization 时不覆盖（兼容 Headers 实例）', async () => {
    setAuthTokens('tok-1', 'ref-1');
    uninstall = installGlobalFetchAuth({ apiBase: 'https://api.example.com', rewriteApiBase: true });

    await window.fetch('/api/watchlist', {
      headers: new Headers({ Authorization: 'Bearer caller-token' }),
    });

    const [, init] = underlying.mock.calls[0] as unknown as [string, RequestInit];
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer caller-token');
  });

  it('非 /api 请求不注入 Authorization、不重写地址', async () => {
    setAuthTokens('tok-1', 'ref-1');
    uninstall = installGlobalFetchAuth({
      apiBase: 'https://api.example.com',
      rewriteApiBase: true,
    });

    await window.fetch('https://other.example.com/data');

    expect(underlying).toHaveBeenCalledWith('https://other.example.com/data', undefined);
  });

  it('dev 模式（不重写地址）仍注入 Authorization，相对路径保持原样', async () => {
    setAuthTokens('tok-dev', 'ref-dev');
    uninstall = installGlobalFetchAuth({ rewriteApiBase: false });

    await window.fetch('/api/alerts');

    const [url, init] = underlying.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/alerts');
    expect(new Headers(init.headers).get('Authorization')).toBe('Bearer tok-dev');
  });

  it('未登录（无 token）时不注入 Authorization 头', async () => {
    uninstall = installGlobalFetchAuth({});
    await window.fetch('/api/portfolio');
    const [, init] = underlying.mock.calls[0] as unknown as [string, RequestInit];
    expect(new Headers(init.headers).has('Authorization')).toBe(false);
  });

  it('/api/user/login 的 401（登录失败）不触发 401 处理：不清 token、不回调 handler', async () => {
    setAuthTokens('tok-1', 'ref-1');
    const handler = vi.fn();
    setUnauthorizedHandler(handler);
    underlying.mockResolvedValueOnce(
      jsonResponse(401, { success: false, error: '用户不存在或密码错误' }),
    );
    uninstall = installGlobalFetchAuth({});

    const resp = await window.fetch('/api/user/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'a@b.com', password: 'x' }),
    });

    expect(resp.status).toBe(401);
    expect(getAuthToken()).toBe('tok-1');
    expect(handler).not.toHaveBeenCalled();
  });

  it('业务接口 401 且无 refreshToken：清除本地 token 并回调 handler（跳登录由 handler 负责）', async () => {
    setAuthTokens('tok-1', null);
    const handler = vi.fn();
    setUnauthorizedHandler(handler);
    underlying.mockResolvedValueOnce(jsonResponse(401, { success: false, error: '令牌无效或已过期' }));
    uninstall = installGlobalFetchAuth({});

    const resp = await window.fetch('/api/portfolio');

    expect(resp.status).toBe(401);
    expect(getAuthToken()).toBeNull();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('业务接口 401 且 refresh 成功：写回新 token 并带新 Authorization 重放一次（不触发登出）', async () => {
    setAuthTokens('old-access', 'old-refresh');
    const handler = vi.fn();
    setUnauthorizedHandler(handler);

    let portfolioCalls = 0;
    underlying.mockImplementation(async (url: unknown, init?: RequestInit) => {
      if (String(url).includes('/api/auth/refresh')) {
        expect(JSON.parse(String(init?.body))).toEqual({ refreshToken: 'old-refresh' });
        return jsonResponse(200, {
          success: true,
          data: { accessToken: 'new-access', refreshToken: 'new-refresh', expiresIn: 900 },
        });
      }
      portfolioCalls += 1;
      const auth = new Headers(init?.headers).get('Authorization');
      if (auth === 'Bearer old-access') {
        return jsonResponse(401, { success: false, error: '令牌无效或已过期' });
      }
      return jsonResponse(200, { success: true, data: { ok: true } });
    });
    uninstall = installGlobalFetchAuth({});

    const resp = await window.fetch('/api/portfolio');

    expect(resp.status).toBe(200);
    expect(portfolioCalls).toBe(2);
    expect(getAuthToken()).toBe('new-access');
    expect(getRefreshToken()).toBe('new-refresh');
    expect(handler).not.toHaveBeenCalled();
  });

  it('业务接口 401 且 refresh 失败：清除 token 并回调 handler', async () => {
    setAuthTokens('old-access', 'old-refresh');
    const handler = vi.fn();
    setUnauthorizedHandler(handler);
    underlying.mockImplementation(async (url: unknown) => {
      if (String(url).includes('/api/auth/refresh')) {
        return jsonResponse(401, { success: false, error: '刷新令牌无效或已过期，请重新登录' });
      }
      return jsonResponse(401, { success: false, error: '令牌无效或已过期' });
    });
    uninstall = installGlobalFetchAuth({});

    const resp = await window.fetch('/api/portfolio');

    expect(resp.status).toBe(401);
    expect(getAuthToken()).toBeNull();
    expect(getRefreshToken()).toBeNull();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('并发多个 401 只触发一次 refresh（单飞）', async () => {
    setAuthTokens('old-access', 'old-refresh');
    const handler = vi.fn();
    setUnauthorizedHandler(handler);

    let refreshCalls = 0;
    underlying.mockImplementation(async (url: unknown, init?: RequestInit) => {
      if (String(url).includes('/api/auth/refresh')) {
        refreshCalls += 1;
        return jsonResponse(200, {
          success: true,
          data: { accessToken: 'new-access', refreshToken: 'new-refresh' },
        });
      }
      const auth = new Headers(init?.headers).get('Authorization');
      if (auth === 'Bearer old-access') {
        return jsonResponse(401, { success: false, error: 'expired' });
      }
      return jsonResponse(200, { success: true });
    });
    uninstall = installGlobalFetchAuth({});

    const [r1, r2] = await Promise.all([
      window.fetch('/api/portfolio'),
      window.fetch('/api/alerts'),
    ]);

    expect(r1.status).toBe(200);
    expect(r2.status).toBe(200);
    expect(refreshCalls).toBe(1);
    expect(handler).not.toHaveBeenCalled();
  });

  it('showcase 模式：401 不触发清 token / 跳转（无后端静态站点不乱跳）', async () => {
    setAuthTokens('tok-1', 'ref-1');
    const handler = vi.fn();
    setUnauthorizedHandler(handler);
    underlying.mockResolvedValueOnce(jsonResponse(401, { success: false, error: '未部署' }));
    uninstall = installGlobalFetchAuth({ showcase: true });

    const resp = await window.fetch('/api/portfolio');

    expect(resp.status).toBe(401);
    expect(getAuthToken()).toBe('tok-1');
    expect(handler).not.toHaveBeenCalled();
  });

  it('Request 对象输入：保留 body 与方法，同时注入 Authorization', async () => {
    if (typeof Request === 'undefined') return;
    setAuthTokens('tok-req', 'ref-req');
    uninstall = installGlobalFetchAuth({});

    const req = new Request(new URL('/api/portfolio',window.location.origin), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: '组合A' }),
    });
    await window.fetch(req);

    const sent = underlying.mock.calls[0][0] as Request;
    expect(sent instanceof Request).toBe(true);
    expect(sent.method).toBe('POST');
    expect(sent.headers.get('Authorization')).toBe('Bearer tok-req');
    expect(await sent.text()).toBe(JSON.stringify({ name: '组合A' }));
  });
});
