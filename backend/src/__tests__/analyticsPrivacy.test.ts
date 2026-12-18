/**
 * Analytics 读接口隐私字段收口测试
 * ============================================================================
 * 守护的契约：
 *   1. POST /api/analytics 接收埋点时，服务端仍会从请求注入 ip / userAgent
 *      并随事件存储（内部留存，供内部统计/风控使用）——接收逻辑不变；
 *   2. GET /api/analytics/events 返回的事件对象**不得原样回传 ip 与 userAgent**
 *       （此前 recent 是完整事件对象，任何无鉴权调用者都能拿到客户端 IP/UA）；
 *   3. 收口只剔除这两个隐私字段：name / properties / timestamp / userId /
 *      sessionId 等埋点字段原样保留，dataSource / message 语义不变。
 */

import { describe, it, expect } from 'vitest';
import { signAccessToken } from '../middleware/auth';
const identity = (sub: string) => 'Bearer '+ signAccessToken({sub,email:'fixture@local.test',roles:['user']});
import request from './helpers/localRequest';
import express from 'express';
import analyticsRouter from '../api/analytics';

function makeApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api', analyticsRouter);
  return app;
}

const CLIENT_IP = '198.51.100.7';
const CLIENT_UA = 'PrivateDeviceUA/9.9 (device-id=secret-ua-token)';

describe('analytics 读接口不泄露 ip / userAgent', () => {
  it('GET /api/analytics/events 返回的事件不含 ip / userAgent，但保留其余埋点字段', async () => {
    const app = makeApp();
    const now = Date.now();

    const post = await request(app)
      .post('/api/analytics')
      .set('Authorization',identity('anon-user-1'))
      .set('X-Forwarded-For', CLIENT_IP)
      .set('User-Agent', CLIENT_UA)
      .send({
        sessionId: 'sess-privacy-1',
        userId: 'other',
        events: [
          { name: 'page_view', timestamp: now, properties: { path: '/?secret=hide-me', userAgent: CLIENT_UA, query: 'hide-me' } },
          { name: 'ai_chat', timestamp: now, properties: { symbol: '600519' } },
        ],
      });

    expect(post.status).toBe(200);
    expect(post.body).toMatchObject({ success: true, dataSource: 'real', data: { received: 2 } });

    const get = await request(app)
      .get('/api/analytics/events')
      .set('Authorization',identity('anon-user-1'))
      .query({ limit: 10, user_id: 'anon-user-1' });

    expect(get.status).toBe(200);
    expect(get.body.success).toBe(true);
    expect(get.body.dataSource).toBe('real');

    const returned = get.body.data.events as Array<Record<string, unknown>>;
    expect(Array.isArray(returned)).toBe(true);
    expect(returned.length).toBeGreaterThanOrEqual(2);

    for (const event of returned) {
      expect(event).not.toHaveProperty('ip');
      expect(event).not.toHaveProperty('userAgent');
      expect(event.userId).toBe('anon-user-1');
      expect(event.sessionId).toBe('sess-privacy-1');
      expect(typeof event.name).toBe('string');
      expect(typeof event.timestamp).toBe('number');
    }

    // 响应体（任意层级/任意字段）都不应出现客户端 IP 或 UA 原文
    const raw = JSON.stringify(get.body);
    expect(raw).not.toContain(CLIENT_IP);
    expect(raw).not.toContain('hide-me');
    await request(app).get('/api/analytics/events').expect(401);
    const other = await request(app).get('/api/analytics/events')
      .set('Authorization',identity('other')).query({user_id:'anon-user-1'});
    expect(other.body.data.events).toEqual([]);
    expect(raw).not.toContain('secret-ua-token');

    // 具体埋点内容未被破坏
    const names = returned.map((e) => e.name).sort();
    expect(names).toEqual(['ai_chat', 'page_view']);
    const pageView = returned.find((e) => e.name === 'page_view');
    expect(pageView?.properties).toMatchObject({ path: '/' });
  });

  it('空匹配时仍保持诚实空态（dataSource=unavailable + message）', async () => {
    const app = makeApp();

    const res = await request(app)
      .get('/api/analytics/events')
      .set('Authorization',identity('anon-user-1'))
      .query({ event_name: '__no_such_event_name__' });

    expect(res.status).toBe(200);
    expect(res.body.dataSource).toBe('unavailable');
    expect(res.body.data.events).toEqual([]);
    expect(typeof res.body.data.message).toBe('string');
    expect(res.body.data.message).toContain('空');
  });
});
