/**
 * S1 鉴权单源化回归测试（backend/src/api/user.ts）
 *
 * 锁定下线进程内冗余 tokens / sessions Map：
 *   1. register / login 返回的 data.token 必须严格等于 JWT data.accessToken；
 *   2. 同一 token 调用 /api/user/profile 成功，/api/user/logout 撤销 jti 后再访问必须 401；
 *   3. 伪造 64 位 hex 随机 Bearer token 必须被拒绝（401）；
 *   4. 模块不再导出进程内 tokens Map。
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from './helpers/localRequest';

vi.mock('../db/dbFactory', () => ({
  db: { connection: null },
  isMemoryMode: () => true,
}));

import * as userModule from '../api/user';
import { cleanup as resetAuthState } from '../middleware/auth';

function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api', userModule.default);
  return app;
}

describe('S1 · user.ts 鉴权单源化（下线冗余内存 tokens Map）', () => {
  beforeEach(() => {
    userModule.users.clear();
    resetAuthState();
  });

  it('不再导出进程内 legacy tokens Map，且拒绝伪造 64 位 hex 令牌', async () => {
    expect('tokens' in userModule).toBe(false);
    const res = await request(buildApp())
      .get('/api/user/profile')
      .set('Authorization', `Bearer ${'a'.repeat(64)}`);
    expect(res.status).toBe(401);
  });

  it('注册与登录返回的 token 严格等于 JWT accessToken，登出撤销 jti 后立即失效', async () => {
    const app = buildApp();
    const email = `s1-${Date.now()}@clair.local`;
    const reg = await request(app)
      .post('/api/user/register')
      .send({ email, password: 'password123', nickname: 'S1用户' });

    expect(reg.status).toBe(201);
    expect(reg.body.data.token).toBe(reg.body.data.accessToken);
    expect(String(reg.body.data.token).split('.')).toHaveLength(3);

    const login = await request(app)
      .post('/api/user/login')
      .send({ email, password: 'password123' });

    expect(login.status).toBe(200);
    expect(login.body.data.token).toBe(login.body.data.accessToken);

    const jwtToken = login.body.data.token as string;
    const beforeLogout = await request(app)
      .get('/api/user/profile')
      .set('Authorization', `Bearer ${jwtToken}`);
    expect(beforeLogout.status).toBe(200);

    const logout = await request(app)
      .post('/api/user/logout')
      .set('Authorization', `Bearer ${jwtToken}`);
    expect(logout.status).toBe(200);

    const afterLogout = await request(app)
      .get('/api/user/profile')
      .set('Authorization', `Bearer ${jwtToken}`);
    expect(afterLogout.status).toBe(401);
  });
});
