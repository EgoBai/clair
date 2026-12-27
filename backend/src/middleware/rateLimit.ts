/**
 * 限流中间件
 * 使用 PostgreSQL 共享计数，未配置数据库时使用进程内计数
 * 支持通用限流、认证限流、严格限流等多级策略
 */

import { Request, Response, NextFunction } from 'express';
import { createLogger } from '../utils/logger';
import {
  consumeSharedRateLimit,
  purgeExpiredRateLimits,
  rateLimitStoreConfigured,
  rateLimitStoreMode,
} from '../db/rateLimitStore';

const log = createLogger('RateLimit');

interface RateLimitEntry {
  count: number;
  resetTime: number;
}

class RateLimiter {
  private store = new Map<string, RateLimitEntry>();
  private cleanupTimer: ReturnType<typeof setInterval>;

  constructor() {
    // 每分钟清理过期条目
    this.cleanupTimer = setInterval(() => {
      const now = Date.now();
      for (const [key, entry] of this.store) {
        if (now > entry.resetTime) {
          this.store.delete(key);
        }
      }
      if (rateLimitStoreConfigured()) {
        purgeExpiredRateLimits(now).catch((error) => {
          log.warn(`清理过期共享限流记录失败: ${String(error)}`);
        });
      }
    }, 60000);
  }

  /**
   * 检查是否超过限流
   */
  check(key: string, maxRequests: number, windowMs: number): { allowed: boolean; remaining: number; resetTime: number } {
    const now = Date.now();
    const entry = this.store.get(key);

    if (!entry || now > entry.resetTime) {
      // 新窗口
      this.store.set(key, { count: 1, resetTime: now + windowMs });
      return { allowed: true, remaining: maxRequests - 1, resetTime: now + windowMs };
    }

    entry.count++;
    const remaining = Math.max(0, maxRequests - entry.count);

    if (entry.count > maxRequests) {
      return { allowed: false, remaining: 0, resetTime: entry.resetTime };
    }

    return { allowed: true, remaining, resetTime: entry.resetTime };
  }

  /**
   * 获取客户端标识
   *
   * ⚠️ 这里取 `req.ip` 的正确性**完全依赖** `app.set('trust proxy', N)`（见 app.ts）：
   *   - 不设 trust proxy 时，Express 的 `req.ip` 是**直连对端**地址。生产部署在
   *     Render / nginx / 云负载均衡之后时，直连对端就是代理自身（内网 10.x / 172.x），
   *     于是全体用户共用同一个 req.ip，也就共用同一个「120 次/分」计数器 ——
   *     任何一个用户把配额打满，全站用户同时收到 429 白屏。这是「一个人拖垮全站」的根因。
   *   - 设置 trust proxy（只信第一层代理）后，Express 才会按 `X-Forwarded-For`
   *     的最左可信值解出真实客户端 IP，`req.ip` 才是「每个用户一个桶」。
   *
   * 因此本文件与 app.ts 的 trust proxy 设置是**成对契约**，不可单独回退任何一方。
   */
  getClientKey(req: Request): string {
    return req.ip || req.socket.remoteAddress || 'unknown';
  }

  destroy() {
    clearInterval(this.cleanupTimer);
  }
}

const limiter = new RateLimiter();

interface RateLimitOptions {
  windowMs?: number;     // 时间窗口（毫秒）
  max?: number;          // 最大请求数
  message?: string;      // 超限消息
  skipPaths?: string[];  // 跳过的路径
  scope?: string;        // 共享存储命名空间（多实例须使用确定性名称）
  keyGenerator?: (req: Request) => string; // 自定义分桶键（如按 userId 或 IP）
}

let limiterInstanceSeq = 0;

function rateLimitUnavailable(res: Response) {
  res.status(503).json({
    success: false,
    code: 'SERVICE_UNAVAILABLE',
    dataSource: 'unavailable',
    error: '暂时无法核验请求额度，请稍后重试',
  });
}

function respondRateLimit(
  res: Response,
  next: NextFunction,
  max: number,
  result: { allowed: boolean; remaining: number; resetTime: number },
  message: string,
) {
  res.set('X-RateLimit-Limit', String(max));
  res.set('X-RateLimit-Remaining', String(result.remaining));
  res.set('X-RateLimit-Reset', String(Math.ceil(result.resetTime / 1000)));

  if (!result.allowed) {
    const retryAfter = Math.max(1, Math.ceil((result.resetTime - Date.now()) / 1000));
    res.set('Retry-After', String(retryAfter));
    res.status(429).json({
      success: false,
      error: message,
      retryAfter,
    });
    return;
  }

  next();
}

/**
 * 创建限流中间件
 */
export function rateLimit(options: RateLimitOptions = {}) {
  const {
    windowMs = 60000,  // 默认1分钟
    max = 120,         // 默认120次/分钟
    message = '请求过于频繁，请稍后再试',
    skipPaths = ['/health'],
    scope: explicitScope,
    keyGenerator,
  } = options;

  // 每个限流器实例独立命名空间：bucket key = `${scope}:${客户端标识}`。
  // 内置限流器均传入确定性 scope，确保多实例共享存储下键名一致。
  const scope = explicitScope || `rl#${++limiterInstanceSeq}`;

  return (req: Request, res: Response, next: NextFunction) => {
    // 跳过指定路径
    if (skipPaths.some((p) => req.path.startsWith(p))) {
      return next();
    }

    const clientId = keyGenerator ? keyGenerator(req) : limiter.getClientKey(req);
    const key = `${scope}:${clientId}`;

    const mode = rateLimitStoreMode();
    if (mode === 'unavailable') return rateLimitUnavailable(res);
    if (mode === 'local') {
      const result = limiter.check(key, max, windowMs);
      respondRateLimit(res, next, max, result, message);
      return;
    }

    void consumeSharedRateLimit(key, windowMs)
      .then((shared) => {
        const remaining = Math.max(0, max - shared.count);
        respondRateLimit(
          res,
          next,
          max,
          { allowed: shared.count <= max, remaining, resetTime: shared.resetTime },
          message,
        );
      }, () => {
        log.warn('共享限流计数失败，已拒绝本次请求');
        rateLimitUnavailable(res);
      })
      .catch(next);
  };
}

/**
 * API 限流（较宽松）
 */
export const apiRateLimit = rateLimit({
  scope: 'api',
  windowMs: 60000,
  max: 120,
  message: 'API请求过于频繁，请稍后再试',
});

/**
 * 数据同步限流（较严格）
 */
export const syncRateLimit = rateLimit({
  scope: 'sync',
  windowMs: 60000,
  max: 5,
  message: '数据同步请求过于频繁，请稍后再试',
  skipPaths: [],
});

/**
 * 登录限流（严格 — 防止暴力破解）
 * IP级别：10次/分钟
 */
export const loginRateLimit = rateLimit({
  scope: 'login',
  windowMs: 60000,
  max: 10,
  message: '登录请求过于频繁，请稍后再试',
  skipPaths: [],
});

/**
 * 注册限流（严格 — 防止滥用注册）
 * IP级别：3次/分钟
 */
export const registerRateLimit = rateLimit({
  scope: 'register',
  windowMs: 60000,
  max: 3,
  message: '注册请求过于频繁，请稍后再试',
  skipPaths: [],
});

/**
 * Token刷新限流
 * IP级别：5次/分钟
 */
export const tokenRefreshRateLimit = rateLimit({
  scope: 'token-refresh',
  windowMs: 60000,
  max: 5,
  message: 'Token刷新请求过于频繁',
  skipPaths: [],
});

/**
 * AI 接口限流（防止成本放大；已登录按用户 ID 分桶，匿名按客户端 IP 分桶）
 */
export const aiRateLimit = rateLimit({
  scope: 'ai',
  windowMs: 60000,
  max: 30,
  message: 'AI 请求过于频繁，请稍后再试',
  skipPaths: [],
  keyGenerator: (req) => {
    const uid = (req as { userId?: string }).userId;
    return uid ? `u:${uid}` : `ip:${limiter.getClientKey(req)}`;
  },
});
