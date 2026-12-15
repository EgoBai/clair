/**
 * 限流中间件
 * 基于内存的滑动窗口限流，防止API滥用
 * 支持通用限流、认证限流、严格限流等多级策略
 */

import { Request, Response, NextFunction } from 'express';
import { createLogger } from '../utils/logger';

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
}

let limiterInstanceSeq = 0;

/**
 * 创建限流中间件
 */
export function rateLimit(options: RateLimitOptions = {}) {
  const {
    windowMs = 60000,  // 默认1分钟
    max = 120,         // 默认120次/分钟
    message = '请求过于频繁，请稍后再试',
    skipPaths = ['/health'],
  } = options;

  // 每个限流器实例独立命名空间：bucket key = `${scope}:${客户端IP}`。
  // 此前所有实例共用同一个 limiter 存储、key 仅取 IP —— 而 app.ts:195 的全局
  // apiRateLimit（120/分）在每个请求上都会给同一 IP 的计数 +1，于是同一分钟累计
  // 请求超过 10 后，loginRateLimit（max 10）/ registerRateLimit（max 3）会把正常
  // 登录、注册误判为超限直接 429（syncRateLimit max 5 同样被全局计数拖垮）。
  // 命名空间让「每 IP 每限流器」各算各的桶；过期清理仍走共享的 limiter。
  const scope = `rl#${++limiterInstanceSeq}`;

  return (req: Request, res: Response, next: NextFunction) => {
    // 跳过指定路径
    if (skipPaths.some((p) => req.path.startsWith(p))) {
      return next();
    }

    const key = `${scope}:${limiter.getClientKey(req)}`;
    const result = limiter.check(key, max, windowMs);

    // 设置响应头
    res.set('X-RateLimit-Limit', String(max));
    res.set('X-RateLimit-Remaining', String(result.remaining));
    res.set('X-RateLimit-Reset', String(Math.ceil(result.resetTime / 1000)));

    if (!result.allowed) {
      const retryAfter = Math.ceil((result.resetTime - Date.now()) / 1000);
      res.set('Retry-After', String(retryAfter));
      return res.status(429).json({
        success: false,
        error: message,
        retryAfter,
      });
    }

    next();
  };
}

/**
 * API 限流（较宽松）
 */
export const apiRateLimit = rateLimit({
  windowMs: 60000,
  max: 120,
  message: 'API请求过于频繁，请稍后再试',
});

/**
 * 数据同步限流（较严格）
 */
export const syncRateLimit = rateLimit({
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
  windowMs: 60000,
  max: 5,
  message: 'Token刷新请求过于频繁',
  skipPaths: [],
});
