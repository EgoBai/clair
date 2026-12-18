/**
 * E3 越权取数回归（IDOR）· alerts / notifications
 *
 * S4 强制鉴权后：
 *   - 6 个私有数据路由已切 authMiddleware：无 token → 401，请求必须带有效 Bearer token；
 *   - 身份仍只从服务端取（JWT sub），绝不接受客户端传入的 userId（body/query/params）越权读/写：
 *     · alerts 使用 JWT sub 字符串
 *     · notifications（字符串域）→ getServerUserId(req) = JWT sub
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { localTestServer, shape } from './helpers/localTestServer';
import alertRouter, { getAlertRules, getAlertHistory } from '../api/alerts';
import notificationRouter from '../api/notifications';
import { notificationService } from '../services/notification/service';
import { signAccessToken } from '../middleware/auth';

// db 是懒加载 Proxy，无法 vi.spyOn；这里 mock 掉 alerts 创建预警时用到的查股方法
vi.mock('../db/dbFactory', () => ({
  db: {
    getStockBySymbol: vi.fn(async (symbol: string) => ({ id: 1, symbol, name: '贵州茅台' })),
  },
}));

/** alerts：JWT sub='7' */
const SELF_RULE_OWNER = '7';
/** 另一个数字用户（用于造「他人数据」） */
const OTHER_RULE_OWNER = '2';
/** notifications 字符串域：JWT sub 即服务端身份 */
const SELF_ID = 'user_test_1';
const OTHER_ID = 'victim';

function tokenFor(sub: string, email = `${sub}@example.com`): string {
  return signAccessToken({ sub, email, roles: ['user'] });
}

const alertRules = getAlertRules();

function seedAlert(id: number, userId: string) {
  alertRules.set(id, {
    id,
    userId,
    symbol: '600519.SH',
    alertType: 'price_above',
    threshold: 1800,
    triggerMode: 'once',
    channels: ['websocket'],
    isActive: true,
    isTriggered: false,
    triggerCount: 0,
    message: `seed-${id}`,
    createdAt: new Date(1000 + id).toISOString(),
    updatedAt: new Date(1000 + id).toISOString(),
  });
}

function buildAlertsApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use('/api', alertRouter);
  return app;
}

function buildNotificationsApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use('/api/notifications', notificationRouter);
  return app;
}

// ==================== alerts ====================

describe('IDOR · /api/alerts 只认服务端身份，忽略客户端 userId', () => {
  const app = localTestServer(buildAlertsApp(), 'alert-list');
  const selfToken = tokenFor(String(SELF_RULE_OWNER));

  beforeEach(() => {
    alertRules.clear();
    getAlertHistory().length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('无 token 访问 /api/alerts 一律 401', async () => {
    const res = await request(app).get('/api/alerts');
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHORIZED');
  });

  it('GET /api/alerts?userId=2 不包含 userId=2 的数据，且查询参数被忽略', async () => {
    seedAlert(9001, OTHER_RULE_OWNER); // 他人数据
    seedAlert(9002, SELF_RULE_OWNER); // 当前 JWT 用户数据

    const withParam = await request(app)
      .get('/api/alerts?userId=2')
      .set('Authorization', `Bearer ${selfToken}`);
    const withoutParam = await request(app)
      .get('/api/alerts')
      .set('Authorization', `Bearer ${selfToken}`);

    expect(withParam.status).toBe(200);
    for (const response of [withParam, withoutParam]) {
      expect(response.headers['x-clair-fixture'], shape(response)).toBe('alert-list');
      expect(response.status, shape(response)).toBe(200);
      expect(Array.isArray(response.body.data?.alerts), shape(response)).toBe(true);
    }
    const ids = withParam.body.data.alerts.map((a: { id: number }) => a.id);
    expect(ids).not.toContain(9001);
    expect(ids).toContain(9002);
    for (const a of withParam.body.data.alerts) {
      expect(a.userId).toBe(SELF_RULE_OWNER);
    }
    // 查询参数被完全忽略：带不带 userId=2 结果一致
    expect(ids).toEqual(withoutParam.body.data.alerts.map((a: { id: number }) => a.id));
  });

  it('GET /api/alerts/stats?userId=2 与不带参数结果一致', async () => {
    seedAlert(9101, OTHER_RULE_OWNER);
    seedAlert(9102, OTHER_RULE_OWNER);
    seedAlert(9103, SELF_RULE_OWNER);

    const withParam = await request(app)
      .get('/api/alerts/stats?userId=2')
      .set('Authorization', `Bearer ${selfToken}`);
    const withoutParam = await request(app)
      .get('/api/alerts/stats')
      .set('Authorization', `Bearer ${selfToken}`);

    expect(withParam.status).toBe(200);
    expect(withParam.body.data).toEqual(withoutParam.body.data);
    expect(withParam.body.data.total).toBe(1);
  });

  it('POST /api/alerts 传 userId:2 创建的预警归属服务端 JWT 身份而非 2', async () => {
    const created = await request(app)
      .post('/api/alerts')
      .set('Authorization', `Bearer ${selfToken}`)
      .send({ symbol: '600519.SH', alertType: 'price_above', threshold: 1800, userId: 2 });

    expect(created.status).toBe(201);
    expect(created.body.data.userId).toBe(SELF_RULE_OWNER);

    const list = await request(app)
      .get('/api/alerts?userId=2')
      .set('Authorization', `Bearer ${selfToken}`);
    const ids = list.body.data.alerts.map((a: { id: number }) => a.id);
    expect(ids).toContain(created.body.data.id);
    for (const a of list.body.data.alerts) {
      expect(a.userId).toBe(SELF_RULE_OWNER);
    }
  });

  it('有 JWT 时用 JWT sub（数字）作为身份，仍忽略 query.userId', async () => {
    seedAlert(9201, OTHER_RULE_OWNER);
    seedAlert(9202, SELF_RULE_OWNER);

    const res = await request(app)
      .get('/api/alerts?userId=2')
      .set('Authorization', `Bearer ${selfToken}`);

    expect(res.status).toBe(200);
    expect(res.body.data.alerts.map((a: { id: number }) => a.id)).toEqual([9202]);
  });
});

// ==================== notifications ====================

describe('IDOR · /api/notifications 只认服务端身份，忽略路径/请求体 userId', () => {
  const app = localTestServer(buildNotificationsApp(), 'notification-list');
  const selfToken = tokenFor(SELF_ID);
  const auth = `Bearer ${selfToken}`;

  beforeEach(() => {
    notificationService.clear();
  });

  it('无 token 访问 /api/notifications 一律 401', async () => {
    const res = await request(app).get('/api/notifications/user/victim');
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHORIZED');
  });

  it('GET /user/:userId 忽略路径参数，读的是服务端身份数据', async () => {
    notificationService.createNotification(OTHER_ID, 'system', 'victim-title', 'B');
    notificationService.createNotification(SELF_ID, 'system', 'self-title', 'B');

    const asVictim = await request(app)
      .get('/api/notifications/user/victim')
      .set('Authorization', auth);
    const asOther = await request(app)
      .get('/api/notifications/user/someone-else')
      .set('Authorization', auth);

    expect(asVictim.status).toBe(200);
    expect(asVictim.body.data.map((n: { title: string }) => n.title)).toEqual(['self-title']);
    expect(asOther.body.data.map((n: { title: string }) => n.title)).toEqual(['self-title']);
  });

  it('PATCH /user/:userId/read-all 只作用于服务端身份', async () => {
    notificationService.createNotification(OTHER_ID, 'system', 'victim-title', 'B');

    const res = await request(app)
      .patch('/api/notifications/user/victim/read-all')
      .set('If-Match', (await request(app).get('/api/notifications/user/victim').set('Authorization', auth)).headers.etag)
      .set('Authorization', auth);

    expect(res.status).toBe(200);
    expect(res.body.message).toContain('0');
    const victimNotifs = notificationService.getUserNotifications(OTHER_ID);
    expect(victimNotifs).toHaveLength(1);
    expect(victimNotifs[0].read).toBe(false);
  });

  it('DELETE /user/:userId/clear 只清空服务端身份', async () => {
    notificationService.createNotification(OTHER_ID, 'system', 'victim-title', 'B');

    const res = await request(app)
      .delete('/api/notifications/user/victim/clear')
      .set('If-Match', (await request(app).get('/api/notifications/user/victim').set('Authorization', auth)).headers.etag)
      .set('Authorization', auth);

    expect(res.status).toBe(200);
    expect(res.body.message).toContain('0');
    expect(notificationService.getUserNotifications(OTHER_ID)).toHaveLength(1);
  });

  it('GET /user/:userId/stats 与 unread-count 只读服务端身份', async () => {
    notificationService.createNotification(OTHER_ID, 'system', 'victim-title', 'B');

    const stats = await request(app)
      .get('/api/notifications/user/victim/stats')
      .set('Authorization', auth);
    const unread = await request(app)
      .get('/api/notifications/user/victim/unread-count')
      .set('Authorization', auth);

    expect(stats.status).toBe(200);
    expect(stats.body.data.total).toBe(0);
    expect(unread.body.data.count).toBe(0);
  });

  it('GET/PUT /user/:userId/preferences 忽略路径参数', async () => {
    notificationService.getUserPreferences(OTHER_ID); // 默认 pushEnabled: true

    const getRes = await request(app)
      .get('/api/notifications/user/victim/preferences')
      .set('Authorization', auth);
    expect(getRes.body.data.pushEnabled).toBe(true);

    const putRes = await request(app)
      .put('/api/notifications/user/victim/preferences')
      .set('If-Match', (await request(app).get('/api/notifications/user/victim/preferences').set('Authorization', auth)).headers.etag)
      .set('Authorization', auth)
      .send({ ...getRes.body.data, pushEnabled: false, emailEnabled: true });

    expect(putRes.status).toBe(200);
    expect(putRes.body.data.userId).toBe(SELF_ID);
    // 被改的是服务端身份，不是路径里的 victim
    expect(notificationService.getUserPreferences(OTHER_ID).pushEnabled).toBe(true);
    expect(notificationService.getUserPreferences(SELF_ID).pushEnabled).toBe(false);
  });

  it('POST / 忽略请求体 userId，通知归属服务端身份', async () => {
    const res = await request(app)
      .post('/api/notifications')
      .set('Authorization', auth)
      .send({ userId: OTHER_ID, type: 'system', title: 'T', body: 'B' });

    expect(res.status).toBe(201);
    expect(res.body.data.userId).toBe(SELF_ID);
    expect(notificationService.getUserNotifications(OTHER_ID)).toHaveLength(0);
  });

  it('有 JWT 时用 JWT sub 作为身份，忽略路径 userId', async () => {
    notificationService.createNotification(OTHER_ID, 'system', 'victim-title', 'B');
    notificationService.createNotification('alice', 'system', 'alice-title', 'B');
    const token = signAccessToken({ sub: 'alice', email: 'alice@example.com' });

    const res = await request(app)
      .get('/api/notifications/user/victim')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.data.map((n: { title: string }) => n.title)).toEqual(['alice-title']);
  });

  it('单条通知接口：他人通知（按 id）不可读/不可改/不可删', async () => {
    const victimNotif = notificationService.createNotification(OTHER_ID, 'system', 'victim-title', 'B');
    expect(victimNotif).not.toBeNull();
    const id = victimNotif!.id;

    const getRes = await request(app)
      .get(`/api/notifications/${id}`)
      .set('Authorization', auth);
    const readRes = await request(app)
      .patch(`/api/notifications/${id}/read`)
      .set('Authorization', auth);
    const delRes = await request(app)
      .delete(`/api/notifications/${id}`)
      .set('Authorization', auth);

    expect(getRes.status).toBe(404);
    expect(readRes.status).toBe(404);
    expect(delRes.status).toBe(404);
    expect(notificationService.getNotification(id)?.read).toBe(false);
  });
});
