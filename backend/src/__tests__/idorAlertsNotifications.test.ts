/**
 * E3 越权取数回归（IDOR）· alerts / notifications
 *
 * D80 补充裁决（DECISION_LOG.md:678-692）：
 *   本阶段不强制 401，但必须**从服务端身份取数**，不接受客户端传入的
 *   userId（body/query/params）越权读取或写入他人数据。
 *   口径与 portfolio.ts 对齐：
 *     - 有 JWT（optionalAuthMiddleware 解析出的 req.userId）→ 用其 sub
 *     - 无 JWT → 服务端默认本地匿名池
 *         · 字符串域（notifications）→ 'local-anonymous'
 *         · 数字域（alerts，AlertRule.userId 为 number）→ 1（历史默认用户）
 *
 * 说明：本文件刻意不 import 尚未落地的新 helper，使用字面量常量，
 * 保证「先红」那一次运行是行为断言失败，而不是模块缺失的编译错误。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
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

/** 与 portfolio.ts 的 local-anonymous 对齐（字符串域身份） */
const LOCAL_ANONYMOUS = 'local-anonymous';
/** alerts 的 AlertRule.userId 是数字字段：本地匿名池对应历史默认用户 1 */
const LOCAL_ANONYMOUS_NUMERIC = 1;

const alertRules = getAlertRules();

function seedAlert(id: number, userId: number) {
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
  const app = buildAlertsApp();

  beforeEach(() => {
    alertRules.clear();
    getAlertHistory().length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('GET /api/alerts?userId=2 不包含 userId=2 的数据，且查询参数被忽略', async () => {
    seedAlert(9001, 2); // 他人数据
    seedAlert(9002, LOCAL_ANONYMOUS_NUMERIC); // 服务端默认用户数据

    const withParam = await request(app).get('/api/alerts?userId=2');
    const withoutParam = await request(app).get('/api/alerts');

    expect(withParam.status).toBe(200);
    const ids = withParam.body.data.alerts.map((a: { id: number }) => a.id);
    expect(ids).not.toContain(9001);
    expect(ids).toContain(9002);
    for (const a of withParam.body.data.alerts) {
      expect(a.userId).toBe(LOCAL_ANONYMOUS_NUMERIC);
    }
    // 查询参数被完全忽略：带不带 userId=2 结果一致
    expect(ids).toEqual(withoutParam.body.data.alerts.map((a: { id: number }) => a.id));
  });

  it('GET /api/alerts/stats?userId=2 与不带参数结果一致', async () => {
    seedAlert(9101, 2);
    seedAlert(9102, 2);
    seedAlert(9103, LOCAL_ANONYMOUS_NUMERIC);

    const withParam = await request(app).get('/api/alerts/stats?userId=2');
    const withoutParam = await request(app).get('/api/alerts/stats');

    expect(withParam.status).toBe(200);
    expect(withParam.body.data).toEqual(withoutParam.body.data);
    expect(withParam.body.data.total).toBe(1);
  });

  it('POST /api/alerts 传 userId:2 创建的预警归属服务端默认用户而非 2', async () => {
    const created = await request(app)
      .post('/api/alerts')
      .send({ symbol: '600519.SH', alertType: 'price_above', threshold: 1800, userId: 2 });

    expect(created.status).toBe(201);
    expect(created.body.data.userId).toBe(LOCAL_ANONYMOUS_NUMERIC);

    const list = await request(app).get('/api/alerts?userId=2');
    const ids = list.body.data.alerts.map((a: { id: number }) => a.id);
    expect(ids).toContain(created.body.data.id);
    for (const a of list.body.data.alerts) {
      expect(a.userId).toBe(LOCAL_ANONYMOUS_NUMERIC);
    }
  });

  it('有 JWT 时用 JWT sub（数字）作为身份，仍忽略 query.userId', async () => {
    seedAlert(9201, 2);
    seedAlert(9202, 7);
    const token = signAccessToken({ sub: '7', email: 'u7@example.com' });

    const res = await request(app)
      .get('/api/alerts?userId=2')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.data.alerts.map((a: { id: number }) => a.id)).toEqual([9202]);
  });
});

// ==================== notifications ====================

describe('IDOR · /api/notifications 只认服务端身份，忽略路径/请求体 userId', () => {
  const app = buildNotificationsApp();

  beforeEach(() => {
    notificationService.clear();
  });

  it('GET /user/:userId 忽略路径参数，读的是服务端身份数据', async () => {
    notificationService.createNotification('victim', 'system', 'victim-title', 'B');
    notificationService.createNotification(LOCAL_ANONYMOUS, 'system', 'self-title', 'B');

    const asVictim = await request(app).get('/api/notifications/user/victim');
    const asOther = await request(app).get('/api/notifications/user/someone-else');

    expect(asVictim.status).toBe(200);
    expect(asVictim.body.data.map((n: { title: string }) => n.title)).toEqual(['self-title']);
    expect(asOther.body.data.map((n: { title: string }) => n.title)).toEqual(['self-title']);
  });

  it('PATCH /user/:userId/read-all 只作用于服务端身份', async () => {
    notificationService.createNotification('victim', 'system', 'victim-title', 'B');

    const res = await request(app).patch('/api/notifications/user/victim/read-all');

    expect(res.status).toBe(200);
    expect(res.body.message).toContain('0');
    const victimNotifs = notificationService.getUserNotifications('victim');
    expect(victimNotifs).toHaveLength(1);
    expect(victimNotifs[0].read).toBe(false);
  });

  it('DELETE /user/:userId/clear 只清空服务端身份', async () => {
    notificationService.createNotification('victim', 'system', 'victim-title', 'B');

    const res = await request(app).delete('/api/notifications/user/victim/clear');

    expect(res.status).toBe(200);
    expect(res.body.message).toContain('0');
    expect(notificationService.getUserNotifications('victim')).toHaveLength(1);
  });

  it('GET /user/:userId/stats 与 unread-count 只读服务端身份', async () => {
    notificationService.createNotification('victim', 'system', 'victim-title', 'B');

    const stats = await request(app).get('/api/notifications/user/victim/stats');
    const unread = await request(app).get('/api/notifications/user/victim/unread-count');

    expect(stats.status).toBe(200);
    expect(stats.body.data.total).toBe(0);
    expect(unread.body.data.count).toBe(0);
  });

  it('GET/PUT /user/:userId/preferences 忽略路径参数', async () => {
    notificationService.getUserPreferences('victim'); // 默认 pushEnabled: true

    const getRes = await request(app).get('/api/notifications/user/victim/preferences');
    expect(getRes.body.data.pushEnabled).toBe(true);

    const putRes = await request(app)
      .put('/api/notifications/user/victim/preferences')
      .send({ ...getRes.body.data, pushEnabled: false, emailEnabled: true });

    expect(putRes.status).toBe(200);
    expect(putRes.body.data.userId).toBe(LOCAL_ANONYMOUS);
    // 被改的是服务端身份，不是路径里的 victim
    expect(notificationService.getUserPreferences('victim').pushEnabled).toBe(true);
    expect(notificationService.getUserPreferences(LOCAL_ANONYMOUS).pushEnabled).toBe(false);
  });

  it('POST / 忽略请求体 userId，通知归属服务端身份', async () => {
    const res = await request(app)
      .post('/api/notifications')
      .send({ userId: 'victim', type: 'system', title: 'T', body: 'B' });

    expect(res.status).toBe(201);
    expect(res.body.data.userId).toBe(LOCAL_ANONYMOUS);
    expect(notificationService.getUserNotifications('victim')).toHaveLength(0);
  });

  it('有 JWT 时用 JWT sub 作为身份，忽略路径 userId', async () => {
    notificationService.createNotification('victim', 'system', 'victim-title', 'B');
    notificationService.createNotification('alice', 'system', 'alice-title', 'B');
    const token = signAccessToken({ sub: 'alice', email: 'alice@example.com' });

    const res = await request(app)
      .get('/api/notifications/user/victim')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.data.map((n: { title: string }) => n.title)).toEqual(['alice-title']);
  });

  it('单条通知接口：他人通知（按 id）不可读/不可改/不可删', async () => {
    const victimNotif = notificationService.createNotification('victim', 'system', 'victim-title', 'B');
    expect(victimNotif).not.toBeNull();
    const id = victimNotif!.id;

    const getRes = await request(app).get(`/api/notifications/${id}`);
    const readRes = await request(app).patch(`/api/notifications/${id}/read`);
    const delRes = await request(app).delete(`/api/notifications/${id}`);

    expect(getRes.status).toBe(404);
    expect(readRes.status).toBe(404);
    expect(delRes.status).toBe(404);
    expect(notificationService.getNotification(id)?.read).toBe(false);
  });
});
