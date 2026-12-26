/**
 * JWT 认证中间件
 * 提供：Token签发、验证、自动刷新、敏感数据脱敏
 *
 * 使用对称签名（HS256），生产环境应配置强 JWT_SECRET
 */

import { Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import type { Knex } from 'knex';
import { createLogger } from '../utils/logger';
import {
  authTokenStoreConfigured,
  configureAuthTokenStore,
  isJtiRevokedInStore,
  loadActiveRevokedJtis,
  persistRefreshToken,
  persistRevokedJti,
  purgeExpiredAuthRecords,
  revokeAllUserRefreshTokens,
  rotateRefreshToken,
} from '../db/authTokenStore';

const log = createLogger('Auth');

// ==================== 配置 ====================

/** JWT 密钥最小长度（HS256 建议 >= 32 字节） */
const MIN_SECRET_LENGTH = 32;

/**
 * 解析 JWT 密钥（F06）
 * - 密钥只能来自环境变量 JWT_SECRET，代码内不保留任何硬编码兜底值
 * - 生产环境缺失或强度不足 → 启动即失败（fail-fast）
 * - 非生产环境 → 生成一次性随机密钥（进程重启即失效），并打印醒目告警
 */
function resolveJwtSecret(): string {
  const secret = process.env.JWT_SECRET;
  const isProd = process.env.NODE_ENV === 'production';

  if (!secret || secret.trim().length === 0) {
    if (isProd) {
      throw new Error(
        '[FATAL] 缺少环境变量 JWT_SECRET：生产环境禁止使用默认密钥，请配置后再启动（参考 .env.example）'
      );
    }
    const ephemeral = crypto.randomBytes(48).toString('hex');
    log.warn('未配置 JWT_SECRET，已生成一次性随机密钥（重启后所有令牌失效）。请在 .env 中配置 JWT_SECRET');
    return ephemeral;
  }

  if (secret.trim().length < MIN_SECRET_LENGTH) {
    if (isProd) {
      throw new Error(
        `[FATAL] JWT_SECRET 长度不足 ${MIN_SECRET_LENGTH} 字符，强度不够，生产环境拒绝启动`
      );
    }
    log.warn(`JWT_SECRET 长度不足 ${MIN_SECRET_LENGTH} 字符，仅允许在非生产环境使用`);
  }

  return secret;
}

const JWT_SECRET = resolveJwtSecret();
const ACCESS_TOKEN_EXPIRY = 15 * 60 * 1000;   // 15分钟
const REFRESH_TOKEN_EXPIRY = 7 * 24 * 60 * 60 * 1000; // 7天
const ISSUER = 'a-stock-api';

// ==================== 类型定义 ====================

export interface TokenPayload {
  sub: string;       // 用户ID
  email: string;     // 用户邮箱
  roles?: string[];  // RBAC角色
  iat?: number;      // 签发时间
  exp?: number;      // 过期时间
  iss?: string;      // 签发者
  jti?: string;      // JWT ID (用于撤销)
}

export interface AuthenticatedRequest extends Request {
  userId?: string;
  userEmail?: string;
  userRoles?: string[];
  tokenPayload?: TokenPayload;
}

// ==================== Token 管理存储 ====================

/**
 * 已撤销的 JWT (jti -> 该访问令牌的过期时刻，毫秒时间戳)。
 * 同步验签直接读这份内存表；接入持久化后由 configureAuthSessionStore 启动时
 * 从未过期的落库记录重新载入，登出时同时写内存与落库（N1-4）。
 */
const revokedTokens = new Map<string, number>();

/** 刷新令牌存储 (refreshToken -> { userId, email, expiresAt })，仅未接持久化或降级态使用 */
interface RefreshTokenEntry {
  userId: string;
  email: string;
  expiresAt: number;
}
const refreshTokenStore = new Map<string, RefreshTokenEntry>();

/**
 * 配置登录会话持久化（N1-4）。
 * - 传入连接：刷新令牌与 jti 撤销记录落库，启动时把未过期的撤销记录载回内存；
 * - 不传：退回进程内存（测试与降级态）。
 */
export async function configureAuthSessionStore(connection?: Knex): Promise<void> {
  await configureAuthTokenStore(connection);
  const now = Date.now();
  for (const [jti, expiresAt] of revokedTokens) {
    if (now > expiresAt) revokedTokens.delete(jti);
  }
  if (!connection || !authTokenStoreConfigured()) return;
  let active: Array<{ jti: string; expiresAt: number }>;
  try {
    active = await loadActiveRevokedJtis(now);
  } catch (error) {
    // 回载失败不能留着半装配态：否则「已配置」会继续写库，但历史登出记录没进内存，
    // 重启后旧 accessToken 会被放行。撤销内存配置并向上抛出，由启动装配如实报未就绪。
    await configureAuthTokenStore(undefined);
    throw error;
  }
  for (const { jti, expiresAt } of active) {
    revokedTokens.set(jti, expiresAt);
  }
}

// ==================== JWT 编解码（简化实现）====================

/**
 * Base64 URL-safe 编码
 */
function base64UrlEncode(data: Buffer): string {
  return data.toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

/**
 * Base64 URL-safe 解码
 */
function base64UrlDecode(str: string): Buffer {
  str = str.replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  return Buffer.from(str, 'base64');
}

/**
 * HMAC-SHA256 签名
 */
function sign(input: string): string {
  return crypto.createHmac('sha256', JWT_SECRET).update(input).digest('base64');
}

/**
 * 签发访问令牌 (JWT)
 */
export function signAccessToken(payload: Omit<TokenPayload, 'iat' | 'exp' | 'iss' | 'jti'>): string {
  const now = Math.floor(Date.now() / 1000);
  const jti = crypto.randomBytes(16).toString('hex');

  const fullPayload: TokenPayload = {
    ...payload,
    iat: now,
    exp: now + Math.floor(ACCESS_TOKEN_EXPIRY / 1000),
    iss: ISSUER,
    jti,
  };

  const header = base64UrlEncode(Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const body = base64UrlEncode(Buffer.from(JSON.stringify(fullPayload)));
  const signature = base64UrlEncode(Buffer.from(sign(`${header}.${body}`)));

  return `${header}.${body}.${signature}`;
}

/**
 * 验证并解码访问令牌
 * 返回 null 表示无效或已过期
 */
export function verifyAccessToken(token: string): TokenPayload | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;

    const [headerB64, bodyB64, sigB64] = parts;

    // 验证签名
    const expectedSig = base64UrlEncode(Buffer.from(sign(`${headerB64}.${bodyB64}`)));
    if (sigB64 !== expectedSig) return null;

    // 解码 payload
    const payload: TokenPayload = JSON.parse(base64UrlDecode(bodyB64).toString('utf8'));

    // 检查过期
    const now = Math.floor(Date.now() / 1000);
    if (payload.exp && payload.exp < now) return null;

    // 检查是否已撤销
    if (payload.jti && revokedTokens.has(payload.jti)) return null;

    // 验证签发者
    if (payload.iss !== ISSUER) return null;

    return payload;
  } catch {
    return null;
  }
}

/**
 * 异步验证访问令牌：在同步验签通过后，若已接入共享持久化存储，
 * 再向 `clair_auth_revoked_tokens` 核验该 jti 是否已被其他实例撤销（M1-2）。
 * 存储查询抛错时向上传播，由调用方 fail-closed（503），不得静默放行。
 */
export async function verifyAccessTokenAsync(token: string): Promise<TokenPayload | null> {
  const payload = verifyAccessToken(token);
  if (!payload) return null;
  if (payload.jti && authTokenStoreConfigured()) {
    const revoked = await isJtiRevokedInStore(payload.jti);
    if (revoked) {
      const expiresAt = payload.exp ? payload.exp * 1000 + 1000 : Date.now() + ACCESS_TOKEN_EXPIRY + 1000;
      revokedTokens.set(payload.jti, expiresAt);
      return null;
    }
  }
  return payload;
}

/**
 * 签发刷新令牌
 */
export async function generateRefreshToken(
  userId: string,
  email: string,
  executor?: Knex | Knex.Transaction,
): Promise<string> {
  const token = crypto.randomBytes(32).toString('hex');
  const entry: RefreshTokenEntry = {
    userId,
    email,
    expiresAt: Date.now() + REFRESH_TOKEN_EXPIRY,
  };
  if (authTokenStoreConfigured()) {
    // 调用方给出事务时在事务内落库（注册时账号与刷新令牌要么同时成立、要么同时回滚）。
    // 会话存储未装配成功（启动降级态）时不走 executor：消费侧此时只认内存，
    // 落库会得到 201 却永远无法刷新的孤儿令牌。
    if (executor) await persistRefreshToken(token, entry, executor);
    else await persistRefreshToken(token, entry);
  } else {
    refreshTokenStore.set(token, entry);
  }
  return token;
}

/**
 * 撤回刚签发、尚未交付给客户端的刷新令牌（仅进程内存态）。
 * 降级路径下签发令牌后写回用户表失败时调用，避免留下客户端永远拿不到的孤儿令牌。
 */
export function discardRefreshToken(token: string): boolean {
  return refreshTokenStore.delete(token);
}

/**
 * 验证并消费刷新令牌
 * 返回新的一组 token (access + refresh)
 */
export async function consumeRefreshToken(token: string): Promise<{ accessToken: string; refreshToken: string; userId: string; email: string } | null> {
  if (authTokenStoreConfigured()) {
    // 持久化模式：删除旧行与写入新行在同一事务里完成。
    // 并发刷新同一个令牌只有一方能拿到旧行；新行写入失败会回滚，旧令牌仍可用（可重试）。
    const newRefreshToken = crypto.randomBytes(32).toString('hex');
    const entry = await rotateRefreshToken(token, newRefreshToken, Date.now() + REFRESH_TOKEN_EXPIRY);
    if (!entry) return null;
    return {
      accessToken: signAccessToken({ sub: entry.userId, email: entry.email }),
      refreshToken: newRefreshToken,
      userId: entry.userId,
      email: entry.email,
    };
  }

  // 未接持久化（测试/降级态）：进程内存实现，取出即删除。
  const entry = refreshTokenStore.get(token) ?? null;
  refreshTokenStore.delete(token);
  if (!entry) return null;
  // 检查过期（过期的记录已在上一步被移除）
  if (Date.now() > entry.expiresAt) return null;

  const accessToken = signAccessToken({ sub: entry.userId, email: entry.email });
  const newRefreshToken = await generateRefreshToken(entry.userId, entry.email);
  return {
    accessToken,
    refreshToken: newRefreshToken,
    userId: entry.userId,
    email: entry.email,
  };
}

/**
 * 撤销 JWT (通过 jti)
 */
export async function revokeToken(jti: string, expiresAt?: number): Promise<void> {
  // 撤销记录只需保留到该访问令牌自身过期；未给出时按访问令牌默认有效期计。
  // +1000ms：verifyAccessToken 在 exp == 当前整秒时仍视令牌有效，撤销记录必须比 exp 多留 1 秒，
  // 否则最后一秒内清理/回载命中时已撤销令牌会被放行。
  const recordExpiresAt = (expiresAt ?? Date.now() + ACCESS_TOKEN_EXPIRY) + 1000;
  // 先落库、后写内存：落库失败时内存不留下假撤销（否则重试会被 401 拦下且重启后令牌复活），
  // 由调用方如实返回 5xx，客户端可重试。
  if (authTokenStoreConfigured()) {
    await persistRevokedJti(jti, Date.now(), recordExpiresAt);
  }
  revokedTokens.set(jti, recordExpiresAt);

  // 清理已过期条目（撤销表只保留到访问令牌过期）
  const now = Date.now();
  for (const [key, expires] of revokedTokens) {
    if (now > expires) revokedTokens.delete(key);
  }
}

/**
 * 撤销用户的所有刷新令牌（强制重新登录）
 */
export async function revokeAllUserTokens(userId: string): Promise<number> {
  if (authTokenStoreConfigured()) {
    return revokeAllUserRefreshTokens(userId);
  }
  let count = 0;
  for (const [token, entry] of refreshTokenStore) {
    if (entry.userId === userId) {
      refreshTokenStore.delete(token);
      count++;
    }
  }
  return count;
}

// ==================== 清理过期刷新令牌 ====================

setInterval(() => {
  const now = Date.now();
  for (const [token, entry] of refreshTokenStore) {
    if (now > entry.expiresAt) {
      refreshTokenStore.delete(token);
    }
  }
  for (const [jti, expiresAt] of revokedTokens) {
    if (now > expiresAt) revokedTokens.delete(jti);
  }
  if (authTokenStoreConfigured()) {
    purgeExpiredAuthRecords(now).catch((error) => {
      log.warn(`清理过期登录会话记录失败: ${String(error)}`);
    });
  }
}, 60000); // 每分钟清理

// ==================== 中间件 ====================

/**
 * JWT 认证中间件
 * 从 Authorization header 提取并验证 Bearer token
 */
export function authMiddleware(req: Request, res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  if (!authHeader) {
    res.status(401).json({
      success: false,
      error: '未提供认证令牌',
      code: 'UNAUTHORIZED',
      timestamp: new Date().toISOString(),
    });
    return;
  }

  const parts = authHeader.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer') {
    res.status(401).json({
      success: false,
      error: '认证格式错误，请使用 Bearer token',
      code: 'UNAUTHORIZED',
      timestamp: new Date().toISOString(),
    });
    return;
  }

  const token = parts[1];
  const syncPayload = verifyAccessToken(token);
  if (!syncPayload) {
    res.status(401).json({
      success: false,
      error: '令牌无效或已过期',
      code: 'TOKEN_EXPIRED',
      timestamp: new Date().toISOString(),
    });
    return;
  }

  const attachAndNext = (payload: TokenPayload) => {
    (req as AuthenticatedRequest).userId = payload.sub;
    (req as AuthenticatedRequest).userEmail = payload.email;
    (req as AuthenticatedRequest).userRoles = payload.roles;
    (req as AuthenticatedRequest).tokenPayload = payload;
    next();
  };

  if (!syncPayload.jti || !authTokenStoreConfigured()) {
    attachAndNext(syncPayload);
    return;
  }

  void verifyAccessTokenAsync(token)
    .then((verified) => {
      if (!verified) {
        res.status(401).json({
          success: false,
          error: '令牌无效或已过期',
          code: 'TOKEN_EXPIRED',
          timestamp: new Date().toISOString(),
        });
        return;
      }
      attachAndNext(verified);
    })
    .catch((error) => {
      log.warn(`撤销令牌共享校验失败，按 fail-closed 返回 503: ${String(error)}`);
      res.status(503).json({
        success: false,
        error: '认证状态服务暂不可用，请稍后重试',
        code: 'SERVICE_UNAVAILABLE',
        timestamp: new Date().toISOString(),
      });
    });
}

/**
 * 可选认证中间件 — 有 token 则解析，无 token 也放行
 * 用于公开读端点（如股票列表），有认证则返回个性化数据
 */
export function optionalAuthMiddleware(req: Request, _res: Response, next: NextFunction): void {
  const authHeader = req.headers.authorization;
  if (!authHeader) {
    next();
    return;
  }
  const parts = authHeader.split(' ');
  if (parts.length !== 2 || parts[0] !== 'Bearer') {
    next();
    return;
  }
  const token = parts[1];
  const syncPayload = verifyAccessToken(token);
  if (!syncPayload) {
    next();
    return;
  }
  const attach = (payload: TokenPayload) => {
    (req as AuthenticatedRequest).userId = payload.sub;
    (req as AuthenticatedRequest).userEmail = payload.email;
    (req as AuthenticatedRequest).userRoles = payload.roles;
    (req as AuthenticatedRequest).tokenPayload = payload;
  };
  if (!syncPayload.jti || !authTokenStoreConfigured()) {
    attach(syncPayload);
    next();
    return;
  }
  void verifyAccessTokenAsync(token)
    .then((verified) => {
      if (verified) attach(verified);
      next();
    })
    .catch((error) => {
      // 可选认证查询故障时按 fail-closed 不附加身份，避免放行可能已登出的会话
      log.warn(`可选认证撤销校验失败，已忽略该令牌: ${String(error)}`);
      next();
    });
}

/**
 * RBAC 角色检查中间件工厂
 * @param allowedRoles - 允许访问的角色列表
 */
export function requireRole(...allowedRoles: string[]) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const aReq = req as AuthenticatedRequest;
    if (!aReq.userRoles || aReq.userRoles.length === 0) {
      res.status(403).json({
        success: false,
        error: '权限不足',
        code: 'FORBIDDEN',
        timestamp: new Date().toISOString(),
      });
      return;
    }

    const hasRole = aReq.userRoles.some(role => allowedRoles.includes(role));
    if (!hasRole) {
      res.status(403).json({
        success: false,
        error: `需要角色: ${allowedRoles.join(', ')}`,
        code: 'FORBIDDEN',
        timestamp: new Date().toISOString(),
      });
      return;
    }

    next();
  };
}

// ==================== Token 刷新端点处理函数 ====================

/**
 * POST /api/auth/refresh
 * 使用刷新令牌获取新的访问令牌
 */
export async function handleTokenRefresh(req: Request, res: Response): Promise<void> {
  const { refreshToken } = req.body;

  if (!refreshToken || typeof refreshToken !== 'string') {
    res.status(400).json({
      success: false,
      error: '缺少 refreshToken 参数',
      code: 'VALIDATION_ERROR',
      timestamp: new Date().toISOString(),
    });
    return;
  }

  let result: Awaited<ReturnType<typeof consumeRefreshToken>>;
  try {
    result = await consumeRefreshToken(refreshToken);
  } catch (error) {
    // 存储故障不是「令牌无效」：如实返回 5xx，且不把底层 SQL/驱动细节回显给客户端。
    console.error('刷新登录会话失败:', error);
    res.status(503).json({
      success: false,
      error: '登录会话存储暂不可用，请稍后重试',
      code: 'SERVICE_UNAVAILABLE',
      timestamp: new Date().toISOString(),
    });
    return;
  }
  if (!result) {
    res.status(401).json({
      success: false,
      error: '刷新令牌无效或已过期，请重新登录',
      code: 'REFRESH_TOKEN_INVALID',
      timestamp: new Date().toISOString(),
    });
    return;
  }

  log.info('Token refreshed', { userId: result.userId });

  res.json({
    success: true,
    data: {
      accessToken: result.accessToken,
      refreshToken: result.refreshToken,
      expiresIn: Math.floor(ACCESS_TOKEN_EXPIRY / 1000),
    },
    timestamp: new Date().toISOString(),
  });
}

/**
 * POST /api/auth/logout
 * 撤销当前访问令牌
 */
export async function handleLogout(req: Request, res: Response): Promise<void> {
  const aReq = req as AuthenticatedRequest;
  if (aReq.tokenPayload?.jti) {
    try {
      await revokeToken(aReq.tokenPayload.jti, aReq.tokenPayload.exp ? aReq.tokenPayload.exp * 1000 : undefined);
    } catch (error) {
      // 撤销未能落库时内存也未标记撤销：客户端仍持有效令牌，可稍后重试登出。
      console.error('登出撤销落库失败:', error);
      res.status(503).json({
        success: false,
        error: '登出记录暂未能保存，请稍后重试',
        code: 'SERVICE_UNAVAILABLE',
        timestamp: new Date().toISOString(),
      });
      return;
    }
  }

  res.json({
    success: true,
    message: '已登出',
    timestamp: new Date().toISOString(),
  });
}

// ==================== 清理导出 ====================

export function cleanup(): void {
  revokedTokens.clear();
  refreshTokenStore.clear();
}
