/**
 * 通知系统 API 测试
 * Round 124
 *
 * S4 强制鉴权更新：所有 /api/notifications 端点默认需 Bearer token（无 token → 401）；
 * 广播端点 POST /batch 额外要求 admin 角色（普通用户 → 403，admin → 201）。
 */

import { describe, it, expect, beforeEach } from 'vitest';
import express from 'express';
import request from './helpers/localRequest';
import notificationRouter from '../api/notifications';
import { notificationService } from '../services/notification/service';
import { signAccessToken } from '../middleware/auth';

const app = express();
app.use(express.json());
app.use('/api/notifications', notificationRouter);

const USER_TOKEN = signAccessToken({ sub: 'user_test_1', email: 't@example.com', roles: ['user'] });
const ADMIN_TOKEN = signAccessToken({ sub: 'admin_test_1', email: 'admin@example.com', roles: ['admin'] });
const USER_AUTH = `Bearer ${USER_TOKEN}`;
const ADMIN_AUTH = `Bearer ${ADMIN_TOKEN}`;

describe('通知系统 API', () => {
  beforeEach(() => {
    notificationService.clear();
  });

  it('GET /user/:userId 应返回空列表', async () => {
    const res = await request(app)
      .get('/api/notifications/user/testuser')
      .set('Authorization', USER_AUTH);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toEqual([]);
  });

  it('POST / 应创建通知', async () => {
    const res = await request(app)
      .post('/api/notifications')
      .set('Authorization', USER_AUTH)
      .send({
        userId: 'user1',
        type: 'system',
        title: '测试通知',
        body: '测试内容',
      });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data.id).toMatch(/^notif_/);
    expect(res.body.data.title).toBe('测试通知');
  });

  it('POST / 缺少必填字段应返回400', async () => {
    const res = await request(app)
      .post('/api/notifications')
      .set('Authorization', USER_AUTH)
      .send({ userId: 'user1' });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('GET /:notificationId 应获取单个通知', async () => {
    const createRes = await request(app)
      .post('/api/notifications')
      .set('Authorization', USER_AUTH)
      .send({
        userId: 'user1',
        type: 'system',
        title: 'Test',
        body: 'Body',
      });

    const id = createRes.body.data.id;
    const res = await request(app)
      .get(`/api/notifications/${id}`)
      .set('Authorization', USER_AUTH);

    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe(id);
  });

  it('GET /:notificationId 不存在应返回404', async () => {
    const res = await request(app)
      .get('/api/notifications/nonexistent')
      .set('Authorization', USER_AUTH);
    expect(res.status).toBe(404);
  });

  it('PATCH /:id/read 应标记已读', async () => {
    const createRes = await request(app)
      .post('/api/notifications')
      .set('Authorization', USER_AUTH)
      .send({
        userId: 'user1',
        type: 'system',
        title: 'Test',
        body: 'Body',
      });

    const id = createRes.body.data.id;
    const res = await request(app)
      .patch(`/api/notifications/${id}/read`)
      .set('If-Match', (await request(app).get(`/api/notifications/${id}`).set('Authorization', USER_AUTH)).headers.etag)
      .set('Authorization', USER_AUTH);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    // 验证已读
    const getRes = await request(app)
      .get(`/api/notifications/${id}`)
      .set('Authorization', USER_AUTH);
    expect(getRes.body.data.read).toBe(true);
  });

  it('PATCH /user/:userId/read-all 应批量标记已读', async () => {
    await request(app)
      .post('/api/notifications')
      .set('Authorization', USER_AUTH)
      .send({ userId: 'user1', type: 'system', title: 'N1', body: 'B1' });
    await request(app)
      .post('/api/notifications')
      .set('Authorization', USER_AUTH)
      .send({ userId: 'user1', type: 'system', title: 'N2', body: 'B2' });

    const res = await request(app)
      .patch('/api/notifications/user/user1/read-all')
      .set('If-Match', (await request(app).get('/api/notifications/user/user1').set('Authorization', USER_AUTH)).headers.etag)
      .set('Authorization', USER_AUTH);
    expect(res.status).toBe(200);
    expect(res.body.message).toContain('2');
  });

  it('DELETE /:notificationId 应删除通知', async () => {
    const createRes = await request(app)
      .post('/api/notifications')
      .set('Authorization', USER_AUTH)
      .send({
        userId: 'user1',
        type: 'system',
        title: 'Test',
        body: 'Body',
      });

    const id = createRes.body.data.id;
    const res = await request(app)
      .delete(`/api/notifications/${id}`)
      .set('If-Match', (await request(app).get(`/api/notifications/${id}`).set('Authorization', USER_AUTH)).headers.etag)
      .set('Authorization', USER_AUTH);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    // 验证已删除
    const getRes = await request(app)
      .get(`/api/notifications/${id}`)
      .set('Authorization', USER_AUTH);
    expect(getRes.status).toBe(404);
  });

  it('DELETE /user/:userId/clear 应清空通知', async () => {
    await request(app)
      .post('/api/notifications')
      .set('Authorization', USER_AUTH)
      .send({ userId: 'user1', type: 'system', title: 'N1', body: 'B1' });
    await request(app)
      .post('/api/notifications')
      .set('Authorization', USER_AUTH)
      .send({ userId: 'user1', type: 'system', title: 'N2', body: 'B2' });

    const res = await request(app)
      .delete('/api/notifications/user/user1/clear')
      .set('If-Match', (await request(app).get('/api/notifications/user/user1').set('Authorization', USER_AUTH)).headers.etag)
      .set('Authorization', USER_AUTH);
    expect(res.status).toBe(200);
    expect(res.body.message).toContain('2');

    const listRes = await request(app)
      .get('/api/notifications/user/user1')
      .set('Authorization', USER_AUTH);
    expect(listRes.body.data.length).toBe(0);
  });

  it('GET /user/:userId/stats 应返回统计', async () => {
    await request(app)
      .post('/api/notifications')
      .set('Authorization', USER_AUTH)
      .send({ userId: 'user1', type: 'system', title: 'N1', body: 'B1' });
    await request(app)
      .post('/api/notifications')
      .set('Authorization', USER_AUTH)
      .send({ userId: 'user1', type: 'price_alert', title: 'N2', body: 'B2' });

    const res = await request(app)
      .get('/api/notifications/user/user1/stats')
      .set('Authorization', USER_AUTH);
    expect(res.status).toBe(200);
    expect(res.body.data.total).toBe(2);
    expect(res.body.data.unread).toBe(2);
  });

  it('GET /user/:userId/unread-count 应返回未读数', async () => {
    await request(app)
      .post('/api/notifications')
      .set('Authorization', USER_AUTH)
      .send({ userId: 'user1', type: 'system', title: 'N1', body: 'B1' });

    const res = await request(app)
      .get('/api/notifications/user/user1/unread-count')
      .set('Authorization', USER_AUTH);
    expect(res.body.data.count).toBe(1);
  });

  it('GET /user/:userId/preferences 应返回偏好', async () => {
    const res = await request(app)
      .get('/api/notifications/user/user1/preferences')
      .set('Authorization', USER_AUTH);
    expect(res.status).toBe(200);
    expect(res.body.data.globalEnabled).toBe(true);
  });

  it('PUT /user/:userId/preferences 应更新偏好', async () => {
    const res = await request(app)
      .put('/api/notifications/user/user1/preferences')
      .set('If-Match', (await request(app).get('/api/notifications/user/user1/preferences').set('Authorization', USER_AUTH)).headers.etag)
      .set('Authorization', USER_AUTH)
      .send({
        globalEnabled: true,
        pushEnabled: false,
        emailEnabled: true,
        smsEnabled: false,
        subscriptions: [],
        quietHoursEnabled: true,
        quietHoursStart: '22:00',
        quietHoursEnd: '08:00',
        dailyDigest: false,
        maxDailyNotifications: 50,
        createdAt: Date.now(),
      });

    expect(res.status).toBe(200);
    expect(res.body.data.pushEnabled).toBe(false);
    expect(res.body.data.emailEnabled).toBe(true);
  });

  it('GET /templates/list 应返回模板列表', async () => {
    const res = await request(app)
      .get('/api/notifications/templates/list')
      .set('Authorization', USER_AUTH);
    expect(res.status).toBe(200);
    expect(res.body.data.length).toBeGreaterThan(0);
  });

  it('POST /batch 应批量创建通知（admin 角色）', async () => {
    const res = await request(app)
      .post('/api/notifications/batch')
      .set('Authorization', ADMIN_AUTH)
      .send({
        userIds: ['u1', 'u2', 'u3'],
        type: 'system',
        title: '批量通知',
        body: '内容',
      });

    expect(res.status).toBe(201);
    expect(res.body.data.length).toBe(3);
  });

  it('POST /batch 普通 user 角色应返回 403 且不创建任何通知', async () => {
    const res = await request(app)
      .post('/api/notifications/batch')
      .set('Authorization', USER_AUTH)
      .send({
        userIds: ['u1', 'u2'],
        type: 'system',
        title: '越权广播',
        body: '内容',
      });

    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe('FORBIDDEN');
    expect(notificationService.getUserNotifications('u1')).toHaveLength(0);
  });

  it('POST /batch 无 token 应返回 401（未认证优先于角色门）', async () => {
    const res = await request(app)
      .post('/api/notifications/batch')
      .send({
        userIds: ['u1'],
        type: 'system',
        title: '未认证广播',
        body: '内容',
      });

    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHORIZED');
    expect(notificationService.getUserNotifications('u1')).toHaveLength(0);
  });

  it('POST /batch 缺少必填字段应返回400（admin 角色）', async () => {
    const res = await request(app)
      .post('/api/notifications/batch')
      .set('Authorization', ADMIN_AUTH)
      .send({ userIds: ['u1'] });

    expect(res.status).toBe(400);
  });

  it('GET /user/:userId 应支持查询参数过滤', async () => {
    await request(app)
      .post('/api/notifications')
      .set('Authorization', USER_AUTH)
      .send({ userId: 'user1', type: 'system', title: 'Sys', body: 'B', priority: 'low' });
    await request(app)
      .post('/api/notifications')
      .set('Authorization', USER_AUTH)
      .send({ userId: 'user1', type: 'price_alert', title: 'Alert', body: 'B', priority: 'high' });

    const res = await request(app)
      .get('/api/notifications/user/user1?type=price_alert&priority=high')
      .set('Authorization', USER_AUTH);

    expect(res.body.data.length).toBe(1);
    expect(res.body.data[0].type).toBe('price_alert');
  });

  it('完整工作流 - 创建->阅读->标记已读->删除', async () => {
    // 创建
    const createRes = await request(app)
      .post('/api/notifications')
      .set('Authorization', USER_AUTH)
      .send({
        userId: 'user1',
        type: 'price_alert',
        title: '价格突破',
        body: '茅台突破1800',
        priority: 'high',
        channels: ['in_app'],
      });
    expect(createRes.status).toBe(201);
    const id = createRes.body.data.id;

    // 查看
    const getRes = await request(app)
      .get(`/api/notifications/${id}`)
      .set('Authorization', USER_AUTH);
    expect(getRes.body.data.read).toBe(false);

    // 标记已读
    await request(app)
      .patch(`/api/notifications/${id}/read`)
      .set('If-Match', (await request(app).get(`/api/notifications/${id}`).set('Authorization', USER_AUTH)).headers.etag)
      .set('Authorization', USER_AUTH);
    const readRes = await request(app)
      .get(`/api/notifications/${id}`)
      .set('Authorization', USER_AUTH);
    expect(readRes.body.data.read).toBe(true);

    // 删除
    await request(app)
      .delete(`/api/notifications/${id}`)
      .set('If-Match', (await request(app).get(`/api/notifications/${id}`).set('Authorization', USER_AUTH)).headers.etag)
      .set('Authorization', USER_AUTH);
    const deletedRes = await request(app)
      .get(`/api/notifications/${id}`)
      .set('Authorization', USER_AUTH);
    expect(deletedRes.status).toBe(404);
  });
});
