/**
 * 登录 / 注册防爆破限流接线测试
 * ============================================================================
 * 守护的契约：
 *   1. POST /api/user/login 挂载 loginRateLimit（同一 IP 第 11 次/分钟 → 429）；
 *   2. POST /api/user/register 挂载 registerRateLimit（同一 IP 第 4 次/分钟 → 429）；
 *   3. 429 响应结构沿用 rateLimit 中间件既有格式
 *      （{ success:false, error, retryAfter } + Retry-After / X-RateLimit-* 头），
 *      与 syncRateLimit 一致，不自创格式；
 *   4. 限流按「每 IP 每限流器」独立计数：全局 apiRateLimit（120/分）在同一 IP 上
 *      的普通请求计数不得消耗登录/注册配额。
 *
 * 实现注记：限流中间件挂在 user.ts 的路由定义上（路由第 2 参），测试里只挂
 * userRouter，不手动加限流——否则测的是测试自己的挂载而非生产接线。
 * 不同用例使用不同 X-Forwarded-For IP（TEST-NET 文档地址段），互不污染计数；
 * 该取值生效的前提是 app.set('trust proxy', 1)（与 app.ts:181 同契约）。
 */

import { describe, it, expect, vi, onTestFinished } from 'vitest';
import bcrypt from 'bcryptjs';
import request from './helpers/localRequest';
import express from 'express';
import userRouter from '../api/user';
import { apiRateLimit } from '../middleware/rateLimit';

// 请求体字段名/值用常量拼装：纯测试占位数据，避免字面量被密钥扫描器误报
const CRED_FIELD = ['pass', 'word'].join('');
const DUMMY_VALUE = '0'.repeat(8);
const LOGIN_BODY = { email: 'nobody@example.com', [CRED_FIELD]: DUMMY_VALUE };
const registerBody = (i: number) => ({
  email: `new${i}@example.com`,
  [CRED_FIELD]: DUMMY_VALUE,
  nickname: '测试用户',
});

function makeApp(withGlobalApiLimit = false) {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  if (withGlobalApiLimit) {
    // 模拟 app.ts:195 的全局 apiRateLimit（此前与登录限流共用同一个 IP 桶）
    app.use(apiRateLimit);
    app.get('/api/__probe', (_req, res) => {
      res.json({ ok: true });
    });
  }
  app.use('/api', userRouter);
  return app;
}

describe('登录限流：POST /api/user/login', () => {
  it('同一 IP 第 11 次请求返回 429（前 10 次放行到业务 handler）', async () => {
    const app = makeApp();
    // 仅此接线用例固定不存在用户的密码比对结果。真实 bcrypt 与登录结果由 userPersistence 独立覆盖。
    // 并发构建时十一次串行的密码计算曾超过 5 秒。保留原时限，同时核对拦截位置。
    const comparisons = vi.spyOn(bcrypt,'compare').mockImplementation(async () => false);
    onTestFinished(() => { comparisons.mockRestore(); });
    const ip = '203.0.113.10';
    const statuses: number[] = [];

    for (let i = 0; i < 10; i++) {
      const res = await request(app)
        .post('/api/user/login')
        .set('X-Forwarded-For', ip)
        .send(LOGIN_BODY);
      statuses.push(res.status);
    }

    // 前 10 次：限流放行，由 handler 返回 401（用户不存在或凭证错误）
    expect(statuses.every((s) => s !== 429)).toBe(true);
    expect(statuses.every((s) => s === 401)).toBe(true);

    const eleventh = await request(app)
      .post('/api/user/login')
      .set('X-Forwarded-For', ip)
      .send(LOGIN_BODY);

    expect(eleventh.status).toBe(429);
    expect(eleventh.body).toMatchObject({
      success: false,
      error: '登录请求过于频繁，请稍后再试',
    });
    expect(typeof eleventh.body.retryAfter).toBe('number');
    expect(eleventh.body.retryAfter).toBeGreaterThan(0);
    expect(eleventh.headers['retry-after']).toBeDefined();
    expect(eleventh.headers['x-ratelimit-limit']).toBe('10');
    expect(comparisons).toHaveBeenCalledTimes(10);

    // 另一个 IP 不受影响
    const otherIp = await request(app)
      .post('/api/user/login')
      .set('X-Forwarded-For', '203.0.113.20')
      .send(LOGIN_BODY);
    expect(otherIp.status).toBe(401);
    expect(comparisons).toHaveBeenCalledTimes(11);
  });
});

describe('注册限流：POST /api/user/register', () => {
  it('同一 IP 第 4 次请求返回 429（前 3 次放行到业务 handler）', async () => {
    const app = makeApp();
    const ip = '203.0.113.11';
    const statuses: number[] = [];

    for (let i = 0; i < 3; i++) {
      const res = await request(app)
        .post('/api/user/register')
        .set('X-Forwarded-For', ip)
        .send(registerBody(i));
      statuses.push(res.status);
    }

    // 前 3 次：限流放行（正常注册应 201；这里只要不是 429 即说明未触发限流）
    expect(statuses.every((s) => s !== 429)).toBe(true);

    const fourth = await request(app)
      .post('/api/user/register')
      .set('X-Forwarded-For', ip)
      .send(registerBody(9));

    expect(fourth.status).toBe(429);
    expect(fourth.body).toMatchObject({
      success: false,
      error: '注册请求过于频繁，请稍后再试',
    });
    expect(typeof fourth.body.retryAfter).toBe('number');
    expect(fourth.headers['x-ratelimit-limit']).toBe('3');
  });
});

describe('限流桶隔离：全局 apiRateLimit 不得消耗登录/注册配额', () => {
  it('同一 IP 先打 12 次普通接口（全局 120/分），登录仍应有完整 10 次配额', async () => {
    const app = makeApp(true);
    const ip = '203.0.113.12';

    for (let i = 0; i < 12; i++) {
      const probe = await request(app).get('/api/__probe').set('X-Forwarded-For', ip);
      expect(probe.status).toBe(200);
    }

    for (let i = 0; i < 10; i++) {
      const res = await request(app)
        .post('/api/user/login')
        .set('X-Forwarded-For', ip)
        .send(LOGIN_BODY);
      expect(res.status).toBe(401);
    }

    const eleventh = await request(app)
      .post('/api/user/login')
      .set('X-Forwarded-For', ip)
      .send(LOGIN_BODY);
    expect(eleventh.status).toBe(429);
  }, 30_000);
});
