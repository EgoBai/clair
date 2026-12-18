/**
 * 归属校验回归（alerts 按 id 端点 / 批量删除 / 触发历史）
 *
 * S4 强制鉴权后：
 *   - 无 token 访问 /api/alerts 一律 401（authMiddleware）；
 *   - 对 JWT sub 原始字符串做归属校验。
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { localTestServer, shape } from './helpers/localTestServer';
import alertRouter, { getAlertRules, getAlertHistory } from '../api/alerts';
import { signAccessToken } from '../middleware/auth';

// db 是懒加载 Proxy，无法 vi.spyOn；mock 掉 POST /api/alerts 校验股票用的查股方法
vi.mock('../db/dbFactory', () => ({
  db: {
    getStockBySymbol: vi.fn(async (symbol: string) => ({ id: 1, symbol, name: '贵州茅台' })),
  },
}));

/** 当前用户（JWT sub='7'）的数字身份 */
const SELF_USER_ID = '7';
/** 另一用户（JWT sub='8'）的数字身份 */
const OTHER_USER_ID = '8';
/** 第三用户（JWT sub='9'，用于无归属数据的对照） */
const THIRD_USER_ID = '9';

const alertRules = getAlertRules();
const alertHistory = getAlertHistory();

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

function seedHistory(id: number, userId: string, symbol = '600519.SH') {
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

function tokenFor(userId: string): string {
  return signAccessToken({ sub: String(userId), email: `u${userId}@example.com`, roles: ['user'] });
}

const selfToken = () => tokenFor(SELF_USER_ID);
const otherToken = () => tokenFor(OTHER_USER_ID);
const thirdToken = () => tokenFor(THIRD_USER_ID);

describe('归属校验 · /api/alerts 按 id 端点 / 批量删除 / history', () => {
  const app = localTestServer(buildApp(), 'alert-owner');

  beforeEach(() => {
    alertRules.clear();
    alertHistory.length = 0;
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('无 token 访问任何 /api/alerts 端点均 401', async () => {
    const res = await request(app).get('/api/alerts/history');
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHORIZED');
  });

  it('JWT 创建预警后可读；另一用户（JWT sub=8）GET/PUT/DELETE 同 id 一律 404 且不泄露存在性', async () => {
    const created = await request(app)
      .post('/api/alerts')
      .set('Authorization', `Bearer ${selfToken()}`)
      .send({ symbol: '600519.SH', alertType: 'price_above', threshold: 1800 });
    expect(created.status).toBe(201);
    expect(created.body.data.userId).toBe(SELF_USER_ID);
    const id = created.body.data.id;

    // 自己可读
    const selfGet = await request(app)
      .get(`/api/alerts/${id}`)
      .set('Authorization', `Bearer ${selfToken()}`);
    expect(selfGet.status).toBe(200);
    expect(selfGet.body.data.id).toBe(id);

    // 另一用户读 / 改 / 删 → 404，且与「不存在」的响应同构（不泄露存在性）
    const missing = await request(app)
      .get('/api/alerts/999999')
      .set('Authorization', `Bearer ${otherToken()}`);
    expect(missing.headers['x-clair-fixture'], shape(missing)).toBe('alert-owner');
    expect(missing.status, shape(missing)).toBe(404);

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

    expect(otherGet.headers['x-clair-fixture'], shape(otherGet)).toBe('alert-owner');
    expect(otherGet.status, shape(otherGet)).toBe(404);
    expect(otherPut.headers['x-clair-fixture'], shape(otherPut)).toBe('alert-owner');
    expect(otherPut.status, shape(otherPut)).toBe(404);
    expect(otherDelete.headers['x-clair-fixture'], shape(otherDelete)).toBe('alert-owner');
    expect(otherDelete.status, shape(otherDelete)).toBe(404);
    for (const res of [otherGet, otherPut, otherDelete]) {
      expect(res.body.success).toBe(false);
      expect(res.body.error).toBe(missing.body.error);
      expect(res.body.dataSource).toBe(missing.body.dataSource);
      expect(res.body).not.toHaveProperty('data');
    }

    // 规则未被他人修改或删除
    const after = await request(app)
      .get(`/api/alerts/${id}`)
      .set('Authorization', `Bearer ${selfToken()}`);
    expect(after.status).toBe(200);
    expect(after.body.data.threshold).toBe(1800);
    expect(after.body.data.userId).toBe(SELF_USER_ID);

    // 归属者自己可改可删
    const selfPut = await request(app)
      .put(`/api/alerts/${id}`)
      .set('If-Match', '"' + after.body.data.revision + '"')
      .set('Authorization', `Bearer ${selfToken()}`)
      .send({ threshold: 1900 });
    expect(selfPut.status).toBe(200);
    expect(selfPut.body.data.threshold).toBe(1900);
    const stale = await request(app).delete(`/api/alerts/${id}`)
      .set('Authorization', `Bearer ${selfToken()}`).set('If-Match', '"' + after.body.data.revision + '"');
    expect(stale.status).toBe(412);
    const selfDelete = await request(app)
      .delete(`/api/alerts/${id}`)
      .set('If-Match', '"' + selfPut.body.data.revision + '"')
      .set('Authorization', `Bearer ${selfToken()}`);
    expect(selfDelete.status).toBe(200);
    const afterDelete = await request(app)
      .get(`/api/alerts/${id}`)
      .set('Authorization', `Bearer ${selfToken()}`);
    expect(afterDelete.status).toBe(404);
  });

  it('他人预警（userId=8）对第三用户（sub=9）不可读/改/删；JWT 8 自己可读', async () => {
    seedAlert(9301, OTHER_USER_ID);

    const thirdGet = await request(app)
      .get('/api/alerts/9301')
      .set('Authorization', `Bearer ${thirdToken()}`);
    const thirdPut = await request(app)
      .put('/api/alerts/9301')
      .set('Authorization', `Bearer ${thirdToken()}`)
      .send({ threshold: 1 });
    const thirdDelete = await request(app)
      .delete('/api/alerts/9301')
      .set('Authorization', `Bearer ${thirdToken()}`);

    expect(thirdGet.status).toBe(404);
    expect(thirdPut.status).toBe(404);
    expect(thirdDelete.status).toBe(404);
    expect(alertRules.get(9301)?.threshold).toBe(1800);

    const ownerGet = await request(app)
      .get('/api/alerts/9301')
      .set('Authorization', `Bearer ${otherToken()}`);
    expect(ownerGet.status).toBe(200);
    expect(ownerGet.body.data.userId).toBe(OTHER_USER_ID);
  });

  it('POST /api/alerts/batch-delete 混合清单整批拒绝，同一版本可删本人规则', async () => {
    seedAlert(9401, SELF_USER_ID);
    seedAlert(9402, OTHER_USER_ID);
    seedAlert(9403, SELF_USER_ID);

    const previous = await request(app).get('/api/alerts').set('Authorization', `Bearer ${selfToken()}`);
    const res = await request(app)
      .post('/api/alerts/batch-delete')
      .set('If-Match', '"' + previous.body.data.revision + '"')
      .set('Authorization', `Bearer ${selfToken()}`)
      .send({ ids: [9401, 9402, 9403, 999999] });

    expect(res.status).toBe(422);
    expect(alertRules.has(9401)).toBe(true);
    expect(alertRules.has(9403)).toBe(true);
    const own = await request(app).post('/api/alerts/batch-delete')
      .set('If-Match', JSON.stringify(previous.body.data.revision))
      .set('Authorization', `Bearer ${selfToken()}`).send({ids:[9401,9403]});
    expect(own.status).toBe(200);
    expect(own.body.data.deleted).toBe(2);
    expect(own.body.data.total).toBe(2);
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

    const self = await request(app)
      .get('/api/alerts/history')
      .set('Authorization', `Bearer ${selfToken()}`);
    expect(self.status).toBe(200);
    expect(self.body.data.history.map((h: { id: number }) => h.id).sort()).toEqual([9501, 9503]);
    expect(self.body.data.pagination.totalCount).toBe(2);
    for (const h of self.body.data.history) {
      expect(h.userId).toBe(SELF_USER_ID);
    }

    const selfFiltered = await request(app)
      .get('/api/alerts/history?symbol=000001.SZ')
      .set('Authorization', `Bearer ${selfToken()}`);
    expect(selfFiltered.status).toBe(200);
    expect(selfFiltered.body.data.history.map((h: { id: number }) => h.id)).toEqual([9503]);
    expect(selfFiltered.body.data.pagination.totalCount).toBe(1);

    const other = await request(app)
      .get('/api/alerts/history')
      .set('Authorization', `Bearer ${otherToken()}`);
    expect(other.status).toBe(200);
    expect(other.body.data.history.map((h: { id: number }) => h.id).sort()).toEqual([9502, 9504]);
    expect(other.body.data.pagination.totalCount).toBe(2);
  });

  it('GET /api/alerts/stats 的 historyCount 只统计服务端身份的触发历史（不含他人的条数）', async () => {
    seedAlert(9601, SELF_USER_ID);
    seedAlert(9602, OTHER_USER_ID);
    seedHistory(9601, SELF_USER_ID);
    seedHistory(9602, OTHER_USER_ID);
    seedHistory(9603, OTHER_USER_ID);
    seedHistory(9604, SELF_USER_ID);

    const self = await request(app)
      .get('/api/alerts/stats')
      .set('Authorization', `Bearer ${selfToken()}`);
    expect(self.status).toBe(200);
    expect(self.body.data.total).toBe(1);
    expect(self.body.data.historyCount).toBe(2);

    const other = await request(app)
      .get('/api/alerts/stats')
      .set('Authorization', `Bearer ${otherToken()}`);
    expect(other.status).toBe(200);
    expect(other.body.data.total).toBe(1);
    expect(other.body.data.historyCount).toBe(2);
  });
});
