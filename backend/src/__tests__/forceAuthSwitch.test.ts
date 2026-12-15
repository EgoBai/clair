/**
 * S4 强制鉴权回归（E3 红绿证据）
 *
 * 覆盖：
 *   1. 6 个原 optionalAuthMiddleware 私有数据路由：无 token → 401 UNAUTHORIZED；
 *      无效/伪造 token → 401 TOKEN_EXPIRED；有效 token → 放行到业务层（200）。
 *   2. POST /api/notifications/batch：admin → 201；普通 user → 403 FORBIDDEN；无 token → 401。
 *   3. alerts 数字域身份：非数字字符串 sub 稳定哈希到 ≥1e9 的高位正整数，
 *      同 sub 稳定、不同 sub 互相隔离（不会碰撞回落到本地匿名池 1）。
 */

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { app } from '../app';
import { signAccessToken } from '../middleware/auth';
import { getAlertRules } from '../api/alerts';
import { notificationService } from '../services/notification/service';
import { getDb, initDatabase } from '../db/dbFactory';

beforeAll(async () => {
  await initDatabase();
});

function tokenFor(sub: string, roles: string[] = ['user']): string {
  return signAccessToken({ sub, email: `${sub}@example.com`, roles });
}

const USER_TOKEN = tokenFor('user_test_1');
const ADMIN_TOKEN = tokenFor('admin_test_1', ['admin']);

const PRIVATE_ENDPOINTS: Array<{ name: string; method: 'get' | 'post'; path: string }> = [
  { name: 'alerts', method: 'get', path: '/api/alerts' },
  { name: 'notifications', method: 'get', path: '/api/notifications/user/user_test_1' },
  { name: 'portfolio', method: 'get', path: '/api/portfolio' },
  { name: 'risk-center', method: 'get', path: '/api/risk-center/portfolio' },
  { name: 'strategy-templates', method: 'get', path: '/api/strategy-templates' },
  { name: 'watchlist', method: 'get', path: '/api/watchlist' },
];

describe('S4 强制鉴权 · 6 个私有数据路由无 token 一律 401', () => {
  it.each(PRIVATE_ENDPOINTS)('$name：无 token → 401 UNAUTHORIZED', async ({ method, path }) => {
    const res = await (request(app) as any)[method](path);
    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe('UNAUTHORIZED');
  });

  it.each(PRIVATE_ENDPOINTS)('$name：无效 token → 401 TOKEN_EXPIRED', async ({ method, path }) => {
    const res = await (request(app) as any)[method](path).set('Authorization', 'Bearer not.a.validtoken');
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('TOKEN_EXPIRED');
  });

  it.each([
    { name: 'alerts', path: '/api/alerts' },
    { name: 'notifications', path: '/api/notifications/user/user_test_1' },
    { name: 'portfolio', path: '/api/portfolio' },
    { name: 'risk-center', path: '/api/risk-center/portfolio' },
  ])('$name：有效 token → 200（放行到业务层）', async ({ path }) => {
    const res = await request(app).get(path).set('Authorization', `Bearer ${USER_TOKEN}`);
    expect(res.status).toBe(200);
  });

  it('portfolio：无 token → 401，有 token → 200（显式红绿对照）', async () => {
    const noToken = await request(app).get('/api/portfolio');
    expect(noToken.status).toBe(401);
    const withToken = await request(app)
      .get('/api/portfolio')
      .set('Authorization', `Bearer ${USER_TOKEN}`);
    expect(withToken.status).toBe(200);
    expect(withToken.body.success).toBe(true);
  });
});

describe('S4 强制鉴权 · POST /api/notifications/batch 管理员角色门', () => {
  beforeEach(() => {
    notificationService.clear();
  });

  it('admin token → 201 且批量创建成功', async () => {
    const res = await request(app)
      .post('/api/notifications/batch')
      .set('Authorization', `Bearer ${ADMIN_TOKEN}`)
      .send({
        userIds: ['broadcast_u1', 'broadcast_u2'],
        type: 'system',
        title: '广播测试',
        body: '内容',
      });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toHaveLength(2);
  });

  it('普通 user token → 403 FORBIDDEN 且不创建通知', async () => {
    const res = await request(app)
      .post('/api/notifications/batch')
      .set('Authorization', `Bearer ${USER_TOKEN}`)
      .send({
        userIds: ['broadcast_u1'],
        type: 'system',
        title: '越权广播',
        body: '内容',
      });

    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe('FORBIDDEN');
    expect(notificationService.getUserNotifications('broadcast_u1')).toHaveLength(0);
  });

  it('无 token → 401 UNAUTHORIZED（未认证优先于角色门）', async () => {
    const res = await request(app)
      .post('/api/notifications/batch')
      .send({
        userIds: ['broadcast_u1'],
        type: 'system',
        title: '未认证广播',
        body: '内容',
      });

    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHORIZED');
  });
});

describe('S4 强制鉴权 · alerts 字符串 sub 稳定哈希身份', () => {
  const subA = 'user_test_1';
  const subB = `user_test_${Date.now()}_other`;

  beforeEach(() => {
    getAlertRules().clear();
    // 同 other alerts 测试：mock 掉 POST /api/alerts 校验股票用的查股方法
    getDb().getStockBySymbol = vi.fn(async (symbol: string) => ({ id: 1, symbol, name: '贵州茅台' }));
  });

  it('非数字 sub 创建预警 → userId ≥ 1e9；同 sub 可读；不同 sub 互相隔离', async () => {
    const created = await request(app)
      .post('/api/alerts')
      .set('Authorization', `Bearer ${tokenFor(subA)}`)
      .send({ symbol: '600519.SH', alertType: 'price_above', threshold: 1800 });
    expect(created.status).toBe(201);
    expect(created.body.data.userId).toBeGreaterThanOrEqual(1_000_000_000);

    const listA = await request(app)
      .get('/api/alerts')
      .set('Authorization', `Bearer ${tokenFor(subA)}`);
    expect(listA.status).toBe(200);
    expect(listA.body.data.alerts.map((a: { id: number }) => a.id)).toContain(created.body.data.id);
    for (const a of listA.body.data.alerts) {
      expect(a.userId).toBe(created.body.data.userId);
    }

    const listB = await request(app)
      .get('/api/alerts')
      .set('Authorization', `Bearer ${tokenFor(subB)}`);
    expect(listB.status).toBe(200);
    expect(listB.body.data.alerts.map((a: { id: number }) => a.id)).not.toContain(created.body.data.id);
  });
});
