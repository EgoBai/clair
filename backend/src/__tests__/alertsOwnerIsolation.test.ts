/**
 * 归属校验回归（alerts 按 id 端点 / 批量删除 / 触发历史）
 *
 * D80 补充裁决（本地单用户隔离阶段）：
 *   不强制 401，但所有用户私有数据必须按**服务端身份**做归属校验。
 *   alerts 的数字域服务端身份 = getServerNumericUserId(req)：
 *     - 无 JWT → 1（本地匿名池）
 *     - 有 JWT → JWT sub（数字 sub 直接用；非数字 sub 哈希到高位）
 *
 * 本文件只 import 既有导出（alertRouter / getAlertRules / getAlertHistory），
 * 不引入尚未落地的 helper，保证「先红」是行为断言失败而非编译错误。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import alertRouter, { getAlertRules, getAlertHistory } from '../api/alerts';
import { signAccessToken } from '../middleware/auth';

// db 是懒加载 Proxy，无法 vi.spyOn；mock 掉 POST /api/alerts 校验股票用的查股方法
vi.mock('../db/dbFactory', () => ({
  db: {
    getStockBySymbol: vi.fn(async (symbol: string) => ({ id: 1, symbol, name: '贵州茅台' })),
  },
}));

/** 无 JWT 时的服务端数字身份（本地匿名池，历史默认用户 1） */
const SELF_USER_ID = 1;
/** 另一个用户（JWT sub='7'）的数字身份 */
const OTHER_USER_ID = 7;

const alertRules = getAlertRules();
const alertHistory = getAlertHistory();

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

function seedHistory(id: number, userId: number, symbol = '600519.SH') {
  alertHistory.push({
    id,
    alertId: id,
    userId,
    symbol,
    alertType: 'price_above',
    threshold: 1800,
    actualValue: 1810,
    triggeredAt: new Date(5000 + id).toISOString(),
    message: `history-${id}`,
    channels: ['websocket'],
  });
}

function buildApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use('/api', alertRouter);
  return app;
}

const otherToken = () => signAccessToken({ sub: String(OTHER_USER_ID), email: 'u7@example.com' });

describe('归属校验 · /api/alerts 按 id 端点 / 批量删除 / history', () => {
  const app = buildApp();

  beforeEach(() => {
    alertRules.clear();
    alertHistory.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('无 JWT 创建预警后可读；另一用户（JWT sub=7）GET/PUT/DELETE 同 id 一律 404 且不泄露存在性', async () => {
    const created = await request(app)
      .post('/api/alerts')
      .send({ symbol: '600519.SH', alertType: 'price_above', threshold: 1800 });
    expect(created.status).toBe(201);
    expect(created.body.data.userId).toBe(SELF_USER_ID);
    const id = created.body.data.id;

    // 自己可读
    const selfGet = await request(app).get(`/api/alerts/${id}`);
    expect(selfGet.status).toBe(200);
    expect(selfGet.body.data.id).toBe(id);

    // 另一用户读 / 改 / 删 → 404，且与「不存在」的响应同构（不泄露存在性）
    const missing = await request(app)
      .get('/api/alerts/999999')
      .set('Authorization', `Bearer ${otherToken()}`);
    expect(missing.status).toBe(404);

    const otherGet = await request(app)
      .get(`/api/alerts/${id}`)
      .set('Authorization', `Bearer ${otherToken()}`);
    const otherPut = await request(app)
      .put(`/api/alerts/${id}`)
      .set('Authorization', `Bearer ${otherToken()}`)
      .send({ threshold: 9999 });
    const otherDelete = await request(app)
      .delete(`/api/alerts/${id}`)
      .set('Authorization', `Bearer ${otherToken()}`);

    expect(otherGet.status).toBe(404);
    expect(otherPut.status).toBe(404);
    expect(otherDelete.status).toBe(404);
    for (const res of [otherGet, otherPut, otherDelete]) {
      expect(res.body.success).toBe(false);
      expect(res.body.error).toBe(missing.body.error);
      expect(res.body.dataSource).toBe(missing.body.dataSource);
      expect(res.body).not.toHaveProperty('data');
    }

    // 规则未被他人修改或删除
    const after = await request(app).get(`/api/alerts/${id}`);
    expect(after.status).toBe(200);
    expect(after.body.data.threshold).toBe(1800);
    expect(after.body.data.userId).toBe(SELF_USER_ID);

    // 归属者自己可改可删
    const selfPut = await request(app).put(`/api/alerts/${id}`).send({ threshold: 1900 });
    expect(selfPut.status).toBe(200);
    expect(selfPut.body.data.threshold).toBe(1900);
    const selfDelete = await request(app).delete(`/api/alerts/${id}`);
    expect(selfDelete.status).toBe(200);
    expect((await request(app).get(`/api/alerts/${id}`)).status).toBe(404);
  });

  it('他人预警（userId=7）对无 JWT 用户同样不可读/改/删；JWT 7 自己可读', async () => {
    seedAlert(9301, OTHER_USER_ID);

    const anonGet = await request(app).get('/api/alerts/9301');
    const anonPut = await request(app).put('/api/alerts/9301').send({ threshold: 1 });
    const anonDelete = await request(app).delete('/api/alerts/9301');

    expect(anonGet.status).toBe(404);
    expect(anonPut.status).toBe(404);
    expect(anonDelete.status).toBe(404);
    expect(alertRules.get(9301)?.threshold).toBe(1800);

    const ownerGet = await request(app)
      .get('/api/alerts/9301')
      .set('Authorization', `Bearer ${otherToken()}`);
    expect(ownerGet.status).toBe(200);
    expect(ownerGet.body.data.userId).toBe(OTHER_USER_ID);
  });

  it('POST /api/alerts/batch-delete 只删属于服务端身份的 id，他人 id 不计数也不删除', async () => {
    seedAlert(9401, SELF_USER_ID);
    seedAlert(9402, OTHER_USER_ID);
    seedAlert(9403, SELF_USER_ID);

    const res = await request(app)
      .post('/api/alerts/batch-delete')
      .send({ ids: [9401, 9402, 9403, 999999] });

    expect(res.status).toBe(200);
    expect(res.body.data.deleted).toBe(2);
    expect(res.body.data.total).toBe(4);
    expect(alertRules.has(9401)).toBe(false);
    expect(alertRules.has(9403)).toBe(false);
    // 他人的规则仍在
    expect(alertRules.has(9402)).toBe(true);
    expect(alertRules.get(9402)?.userId).toBe(OTHER_USER_ID);
  });

  it('GET /api/alerts/history 只返回服务端身份的触发历史，totalCount 随之为该用户条数', async () => {
    seedHistory(9501, SELF_USER_ID, '600519.SH');
    seedHistory(9502, OTHER_USER_ID, '000001.SZ');
    seedHistory(9503, SELF_USER_ID, '000001.SZ');
    seedHistory(9504, OTHER_USER_ID, '600519.SH');

    const anon = await request(app).get('/api/alerts/history');
    expect(anon.status).toBe(200);
    expect(anon.body.data.history.map((h: { id: number }) => h.id).sort()).toEqual([9501, 9503]);
    expect(anon.body.data.pagination.totalCount).toBe(2);
    for (const h of anon.body.data.history) {
      expect(h.userId).toBe(SELF_USER_ID);
    }

    const anonFiltered = await request(app).get('/api/alerts/history?symbol=000001.SZ');
    expect(anonFiltered.status).toBe(200);
    expect(anonFiltered.body.data.history.map((h: { id: number }) => h.id)).toEqual([9503]);
    expect(anonFiltered.body.data.pagination.totalCount).toBe(1);

    const other = await request(app)
      .get('/api/alerts/history')
      .set('Authorization', `Bearer ${otherToken()}`);
    expect(other.status).toBe(200);
    expect(other.body.data.history.map((h: { id: number }) => h.id).sort()).toEqual([9502, 9504]);
    expect(other.body.data.pagination.totalCount).toBe(2);
  });
});
