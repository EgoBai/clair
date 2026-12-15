/**
 * 认证令牌存储（S4 用户体系前端）
 * ============================================================================
 * 单一真源：accessToken / refreshToken / 当前用户的 localStorage 读写全部收口在此，
 * 其它模块（main.tsx / LoginPage / AppLayout / services/api.ts / utils/api.ts）
 * 一律调用本模块，不各自拼 key、不各自 try/catch localStorage。
 *
 * localStorage 键：
 *   - clair_auth_token    accessToken（JWT，15 分钟有效）
 *   - clair_auth_refresh  refreshToken（7 天有效，用于 /api/auth/refresh 换新）
 *   - clair_auth_user     登录/注册返回的脱敏 user（仅用于顶栏显示昵称/邮箱，非鉴权依据）
 *
 * 401 统一出口：
 *   `handleUnauthorized()` 清除本地令牌并调用由 main.tsx 注册的 handler。
 *   把「跳登录页」放在 main.tsx 注册的 handler 里而不是写死在本模块：
 *   单测里不会加载 main.tsx，于是 handleUnauthorized() 只清 token、不会触发
 *   jsdom 不支持的页面导航；运行时才真正跳转。顺带也让工具模块保持零副作用。
 */

export const AUTH_TOKEN_KEY = 'clair_auth_token';
export const AUTH_REFRESH_KEY = 'clair_auth_refresh';
export const AUTH_USER_KEY = 'clair_auth_user';

/** 登录/注册接口返回的脱敏用户（字段以后端 publicUser 为准，只取展示用到的） */
export interface StoredAuthUser {
  id?: string;
  email?: string;
  nickname?: string;
  roles?: string[];
  status?: string;
  [key: string]: unknown;
}

function readStorage(key: string): string | null {
  try {
    const value = localStorage.getItem(key);
    return value && value.trim() ? value : null;
  } catch {
    return null;
  }
}

function writeStorage(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* 隐私模式 / 配额超限：令牌存不下时仅本次会话有效，不抛给调用方 */
  }
}

function removeStorage(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    /* ignore */
  }
}

/** 读取 accessToken（无 / 空串均返回 null） */
export function getAuthToken(): string | null {
  return readStorage(AUTH_TOKEN_KEY);
}

/** 读取 refreshToken */
export function getRefreshToken(): string | null {
  return readStorage(AUTH_REFRESH_KEY);
}

/**
 * 写入令牌。
 * - refreshToken 传字符串：写入/覆盖；
 * - 传 null：显式清除旧 refreshToken（避免新会话沿用旧 refresh）；
 * - 不传（undefined）：保留现有 refreshToken。
 */
export function setAuthTokens(accessToken: string, refreshToken?: string | null): void {
  writeStorage(AUTH_TOKEN_KEY, accessToken);
  if (refreshToken === null) {
    removeStorage(AUTH_REFRESH_KEY);
  } else if (typeof refreshToken === 'string' && refreshToken) {
    writeStorage(AUTH_REFRESH_KEY, refreshToken);
  }
}

/** 清除全部认证信息（token / refresh / 用户缓存） */
export function clearAuthTokens(): void {
  removeStorage(AUTH_TOKEN_KEY);
  removeStorage(AUTH_REFRESH_KEY);
  removeStorage(AUTH_USER_KEY);
}

/** 是否存在本地 accessToken（仅本地判断，不代表后端一定认可） */
export function isLoggedIn(): boolean {
  return getAuthToken() !== null;
}

/** 读取缓存的脱敏用户信息（仅用于展示） */
export function getStoredUser(): StoredAuthUser | null {
  const raw = readStorage(AUTH_USER_KEY);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as StoredAuthUser) : null;
  } catch {
    return null;
  }
}

/** 写入脱敏用户信息（仅用于顶栏展示昵称/邮箱） */
export function setStoredUser(user: StoredAuthUser | null): void {
  if (!user) {
    removeStorage(AUTH_USER_KEY);
    return;
  }
  writeStorage(AUTH_USER_KEY, JSON.stringify(user));
}

// ==================== 统一的 authToken 门面 ====================

/**
 * 面向调用方的统一门面（get / set / clear）。
 * 新代码建议直接用本对象，语义一目了然：
 *   authToken.set(accessToken, refreshToken)
 *   authToken.get()
 *   authToken.clear()
 */
export const authToken = {
  get: getAuthToken,
  getRefresh: getRefreshToken,
  set: setAuthTokens,
  clear: clearAuthTokens,
  getUser: getStoredUser,
  setUser: setStoredUser,
  isLoggedIn,
};

// ==================== 401 统一处理 ====================

export type UnauthorizedHandler = () => void;

let unauthorizedHandler: UnauthorizedHandler | null = null;

/**
 * 注册「401 后该做什么」的处理器（由 main.tsx 启动时注册：同步 axios token + 跳登录页）。
 * 传 null 可注销（测试清理用）。
 */
export function setUnauthorizedHandler(handler: UnauthorizedHandler | null): void {
  unauthorizedHandler = handler;
}

/**
 * 401 统一出口：清除本地失效令牌 → 通知已注册的 handler（运行时=跳登录页）。
 * 注意：不在这里做 `window.location.assign`，单测环境无 handler 时只清 token。
 */
export function handleUnauthorized(): void {
  clearAuthTokens();
  if (unauthorizedHandler) {
    try {
      unauthorizedHandler();
    } catch {
      /* handler 失败不应影响调用方继续拿到 401 响应 */
    }
  }
}
