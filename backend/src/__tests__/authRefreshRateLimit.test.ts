/**
 * Token 刷新限流接线测试
 * ============================================================================
 * 守护的契约：
 *   1. POST /api/auth/refresh 挂载 tokenRefreshRateLimit（同一 IP 第 6 次/分钟 → 429）；
 *   2. 前 5 次放行到业务 handler（无效 refreshToken → 401 REFRESH_TOKEN_INVALID）；
 *   3. 429 响应结构沿用 rateLimit 中间件既有格式
 *      （{ success:false, error, retryAfter } + Retry-After / X-RateLimit-* 头）；
 *   4. 限流按「每 IP 每限流器」独立计数：全局 apiRateLimit（120/分）不消耗刷新配额。
 *
 * 实现注记：直接打真 app（../app），测的是生产接线而非测试自己挂的中间件。
 * 不同用例使用不同 X-Forwarded-For IP（TEST-NET 文档地址段），互不污染计数；
 * 与 loginRateLimit.test.ts 取不同 IP 段，避免与登录/注册用例共用桶。
 */

import { describe, it, expect } from 'vitest';
import request from './helpers/localRequest';
import { app } from '../app';

const INVALID_REFRESH_BODY = { refreshToken: 'invalid-refresh-token-for-test' };

describe('Token 刷新限流：POST /api/auth/refresh', () => {
  it('同一 IP 第 6 次请求返回 429（前 5 次放行到业务 handler）', async () => {
    const ip = '203.0.113.31';
    const statuses: number[] = [];

    for (let i = 0; i < 5; i++) {
      const res = await request(app)
        .post('/api/auth/refresh')
        .set('X-Forwarded-For', ip)
        .send(INVALID_REFRESH_BODY);
      statuses.push(res.status);
    }

    // 前 5 次：限流放行，由 handler 返回 401（refreshToken 无效）
    expect(statuses.every((s) => s !== 429)).toBe(true);
    expect(statuses.every((s) => s === 401)).toBe(true);

    const sixth = await request(app)
      .post('/api/auth/refresh')
      .set('X-Forwarded-For', ip)
      .send(INVALID_REFRESH_BODY);

    expect(sixth.status).toBe(429);
    expect(sixth.body).toMatchObject({
      success: false,
      error: 'Token刷新请求过于频繁',
    });
    expect(typeof sixth.body.retryAfter).toBe('number');
    expect(sixth.body.retryAfter).toBeGreaterThan(0);
    expect(sixth.headers['retry-after']).toBeDefined();
    expect(sixth.headers['x-ratelimit-limit']).toBe('5');

    // 另一个 IP 不受影响
    const otherIp = await request(app)
      .post('/api/auth/refresh')
      .set('X-Forwarded-For', '203.0.113.32')
      .send(INVALID_REFRESH_BODY);
    expect(otherIp.status).toBe(401);
  });
});
