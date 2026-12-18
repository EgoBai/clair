/**
 * API 基础配置 — 统一数据层
 * 所有请求一律走相对路径(/api/...)，由 main.tsx 的全局 fetch wrapper 统一路由：
 *   开发: 相对路径 → Vite proxy → localhost:3001
 *   生产: 相对路径 → main.tsx wrapper 加上 VITE_API_BASE(默认 clair-api.pages.dev)
 * 此处不再拼接任何 base，未来切换后端只改 main.tsx 一处。
 */
import {
  getAuthToken,
  accountId,
  getRefreshToken,
  setAuthTokens,
  handleUnauthorized,
} from './authToken';

export function apiUrl(path: string): string {
  if (path.startsWith('http')) return path;
  return path;
}

/**
 * 读取 JSON 响应体，把「空响应 / 非法 JSON」变成可解释的错误。
 *
 * 背景：后端不可达时（vite proxy 502、网关截断），`response.json()` 抛
 * `Failed to execute 'json' on 'Response': Unexpected end of JSON input`。
 * 若该 Promise 未被 catch（如 useEffect 里直接 await），浏览器记为未捕获异常：
 * 页面既不提示「取不到数据」也不报错——e2e 的 pageerror 守卫正是抓到这一点。
 */
export class ApiResponseError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiResponseError';
    this.status = status;
  }
}

export async function readJson<T = unknown>(response: Response): Promise<T> {
  const text = await response.text().catch(() => '');
  const label = `HTTP ${response.status}`;
  if (!text.trim()) {
    throw new ApiResponseError(`响应为空（${label}），未拿到任何数据`, response.status);
  }
  try {
    return JSON.parse(text) as T;
  } catch {
    throw new ApiResponseError(`响应不是合法 JSON（${label}）`, response.status);
  }
}

export async function apiFetch(path: string, options?: RequestInit): Promise<Response> {
  const response = await fetch(apiUrl(path), options);

  // 统一处理HTTP错误
  if (!response.ok) {
    const errorData = await response.json().catch(() => ({}));
    const errorMessage = errorData.message || errorData.error || `请求失败: ${response.status}`;
    throw new Error(errorMessage);
  }

  return response;
}

// ==================== 全局 fetch 认证包装器（S4 用户体系） ====================
//
// 为什么需要它：
//   1) 携带令牌：前端大量页面直接调用 `fetch('/api/...')` 或经由 apiFetch，
//      不经过 axios 拦截器。以前只有 axios（services/api.ts）有 Authorization，
//      其余请求切换强制鉴权后会全部 401。这里在全局 fetch 层统一注入
//      `Authorization: Bearer <accessToken>`（已有 Authorization 时不覆盖）。
//   2) 保留原有 base URL 重写：生产环境把相对 `/api/...` 重写为 `VITE_API_BASE + /api/...`
//      （原 main.tsx 内联 wrapper 的职责迁移到这里，行为不变；dev 模式只注入头、不改地址）。
//   3) 401 处理：`/api` 响应 401 时先用 refreshToken 换新 token 并重放一次；
//      刷新不可用/仍 401 → 清除失效令牌 + 触发 handleUnauthorized()（main.tsx 注册的
//      handler 负责 `window.location.assign` 到登录页）。
//      - 登录/注册/登出/刷新 这几条认证端点自身的 401 不触发跳转（否则登录失败=死循环）；
//      - showcase 模式（无后端）整体跳过 401 处理，避免静态站点乱跳。

export interface InstallFetchAuthOptions {
  /** 后端根地址（如 https://clair-api.pages.dev）；仅 rewriteApiBase=true 时使用 */
  apiBase?: string;
  /** 是否把相对 `/api/...` 重写为 apiBase + 原路径（生产非 showcase 为 true） */
  rewriteApiBase?: boolean;
  /** 展示模式：跳过 401 处理（无后端，请求全失败也不能乱跳登录页） */
  showcase?: boolean;
  /** 测试用：指定底层 fetch 实现（不传则取 window.fetch） */
  fetchImpl?: typeof fetch;
}

/** 认证端点自身的 401 属于「登录失败/凭据错误」，不得触发清除+跳转 */
const AUTH_EXEMPT_PATH_RE = /^\/api\/(?:user\/(?:login|register|logout)|auth\/refresh)\/?$/;

/** 取出 URL 的 pathname（兼容相对路径与绝对地址） */
function toPathname(url: string): string | null {
  try {
    if (url.startsWith('/')) {
      return url.split('?')[0].split('#')[0];
    }
    const base =
      typeof window !== 'undefined' && window.location?.href
        ? window.location.href
        : 'http://localhost/';
    return new URL(url, base).pathname;
  } catch {
    return null;
  }
}

function isApiPath(pathname: string | null): pathname is string {
  return !!pathname && (pathname === '/api' || pathname.startsWith('/api/'));
}

function isAuthExemptPath(pathname: string): boolean {
  return AUTH_EXEMPT_PATH_RE.test(pathname);
}

function isLoginPathname(pathname: string): boolean {
  return /\/login\/?$/.test(pathname);
}

/** 读取 JSON（不抛错：解析失败返回 null） */
async function safeJson(resp: Response): Promise<Record<string, unknown> | null> {
  try {
    const body = await resp.json();
    return body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * 安装全局 fetch 认证包装器。幂等性由调用方保证（main.tsx 仅调用一次）。
 * @returns 卸载函数（测试用，恢复原始 window.fetch）
 */
export function installGlobalFetchAuth(options: InstallFetchAuthOptions = {}): () => void {
  if (typeof window === 'undefined') return () => {};
  const { apiBase = '', rewriteApiBase = false, showcase = false } = options;
  const baseFetch = options.fetchImpl ?? window.fetch;
  if (typeof baseFetch !== 'function') return () => {};
  const originalFetch: typeof fetch = baseFetch.bind(options.fetchImpl ?? window);

  /** 刷新在途 Promise（并发 401 共享同一次刷新，避免 refreshToken 被重复消费） */
  let refreshInFlight: { owner: string; task: Promise<string | null> } | null = null;
  /** 已触发过 401 登出处理：之后的 401 不再重复跳转（页面即将重载） */
  let unauthorizedHandled: string | null | undefined;

  const rewriteUrl = (rawUrl: string): string =>
    rewriteApiBase && apiBase && rawUrl.startsWith('/api/') ? apiBase + rawUrl : rawUrl;

  /** 用 refreshToken 换新 accessToken；成功写回本地并返回新 accessToken，否则 null */
  async function tryRefreshToken(): Promise<string | null> {
    const refreshToken = getRefreshToken();
    if (!refreshToken) return null;
    const originalToken = getAuthToken();
    const owner = accountId();
    if (!refreshInFlight || refreshInFlight.owner !== refreshToken) {
      const task = (async () => {
        try {
          const resp = await originalFetch(rewriteUrl('/api/auth/refresh'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
            body: JSON.stringify({ refreshToken }),
          });
          if (!resp.ok) return null;
          const body = await safeJson(resp);
          if (!body || body.success === false) return null;
          const data = body.data && typeof body.data === 'object'
            ? (body.data as Record<string, unknown>)
            : null;
          const accessToken = data && typeof data.accessToken === 'string' ? data.accessToken : null;
          if (!accessToken) return null;
          const nextRefresh = data && typeof data.refreshToken === 'string' ? data.refreshToken : undefined;
          if (getAuthToken() !== originalToken || getRefreshToken() !== refreshToken || accountId() !== owner) return null;
          setAuthTokens(accessToken, nextRefresh);
          if (getAuthToken() !== accessToken || accountId() !== owner ||
              getRefreshToken() !== (nextRefresh ?? refreshToken)) {
            if (getAuthToken() === accessToken) handleUnauthorized();
            return null;
          }
          return accessToken;
        } catch {
          return null;
        }
      })();
      refreshInFlight = { owner: refreshToken, task };
      void task.finally(() => { if (refreshInFlight?.task === task) refreshInFlight = null; });
    }
    return refreshInFlight.task;
  }

  const wrappedFetch = async function (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> {
    const isRequest = typeof Request !== 'undefined' && input instanceof Request;
    const rawUrl = typeof input === 'string'
      ? input
      : isRequest
        ? (input as Request).url
        : input.toString();
    const pathname = toPathname(rawUrl);
    const origin = new URL(rawUrl, window.location.href).origin;
    const allowedOrigin = origin === window.location.origin ||
      (apiBase && origin === new URL(apiBase, window.location.href).origin);
    const apiRequest = Boolean(allowedOrigin) && isApiPath(pathname);
    const owner = accountId();
    let sentToken = getAuthToken();
    const url = rewriteUrl(rawUrl);

    // 非 /api 且无需重写、非 Request 对象：原样透传，不改变任何行为
    if (!apiRequest && url === rawUrl && !isRequest) {
      return originalFetch(url, init);
    }

    // Request 对象输入：首次发送会消费原始 body，重试需要一份克隆（克隆失败则不重试）
    let replayableRequest: Request | null = null;
    if (isRequest && apiRequest) {
      try {
        replayableRequest = (input as Request).clone();
      } catch {
        replayableRequest = null;
      }
    }
    // init.body 是流（不可重放）时同样不重试
    const bodyReplayable =
      !init?.body ||
      !(typeof ReadableStream !== 'undefined' && init.body instanceof ReadableStream);

    const send = (source: RequestInfo | URL, tokenOverride?: string | null): Promise<Response> => {
      const headers = new Headers();
      if (source instanceof Request) {
        new Headers(source.headers).forEach((value, key) => headers.set(key, value));
      }
      if (init?.headers) {
        new Headers(init.headers).forEach((value, key) => headers.set(key, value));
      }
      if (apiRequest) {
        const token = tokenOverride !== undefined ? tokenOverride : getAuthToken();
        // 调用方已显式设置 Authorization 时不覆盖
        if (token && !headers.has('Authorization')) {
          headers.set('Authorization', `Bearer ${token}`);
        }
      }
      const callInit: RequestInit = { ...(init || {}), headers };
      if (source instanceof Request) {
        const baseReq = url !== source.url ? new Request(url, source) : source;
        return originalFetch(new Request(baseReq, callInit));
      }
      return originalFetch(url, callInit);
    };

    let response = await send(isRequest ? (input as Request) : url);

    if (!apiRequest || showcase || !pathname) return response;
    if (isAuthExemptPath(pathname)) return response;
    if (accountId() !== owner) throw new DOMException('账号已切换', 'AbortError');
    if (response.status !== 401 || getAuthToken() !== sentToken) return response;
    // 已经在登录页：不跳转（避免循环），交由登录表单自己展示错误
    if (typeof window !== 'undefined' && isLoginPathname(window.location?.pathname || '')) {
      return response;
    }
    if (unauthorizedHandled === sentToken) return response;

    // 1) 有 refreshToken 时先尝试续期并重放一次（accessToken 15 分钟过期的主要恢复路径）
    const canReplay = isRequest ? replayableRequest !== null : bodyReplayable;
    if (canReplay && getRefreshToken()) {
      const newToken = await tryRefreshToken();
      if (accountId() !== owner || getAuthToken() !== (newToken ?? sentToken)) return response;
      if (newToken) {
        sentToken = newToken;
        const source = isRequest ? (replayableRequest as Request) : url;
        response = await send(source, newToken);
        if (accountId() !== owner) throw new DOMException('账号已切换', 'AbortError');
        if (response.status !== 401 || getAuthToken() !== sentToken) return response;
      }
    }

    // 2) 续期不可用/仍 401：清除失效令牌并通知外部（运行时=跳登录页）
    unauthorizedHandled = sentToken;
    handleUnauthorized();
    return response;
  };

  window.fetch = wrappedFetch as typeof fetch;

  return () => {
    window.fetch = originalFetch;
  };
}
