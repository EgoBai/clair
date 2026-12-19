/**
 * 用户数据落库契约测试（S4 用户体系第一步：内存 Map → PostgreSQL users 表）
 * ============================================================================
 * 守护的契约：
 *   1. POST /api/user/register → 写入 db.connection('users')，返回 201 +
 *      accessToken/refreshToken，passwordHash（明文/摘要）绝不出现在响应体；
 *   2. 重复 email → 409（不新增 insert）；
 *   3. POST /api/user/login 正确密码 → 200 + accessToken 且 last_login_at 写回 DB；
 *      错误密码 → 401 统一文案（不泄露账号是否存在）且失败次数递增；
 *   4. GET /api/user/profile 接受 JWT（sub=users.id）→ 200 + 该用户数据（脱敏）；
 *   5. PUT /api/user/settings 把 settings 写回 DB（JSONB 字符串）；
 *   6. DB 故障 → 明确 500 unavailable，不编造成功。
 *
 * 本文件只 mock '../db/dbFactory'（内存桩，users 表行为与 PG 语义对齐），
 * 路由 import 真身（../api/user）。
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from './helpers/localRequest';
import bcrypt from 'bcryptjs';
import { signAccessToken } from '../middleware/auth';

interface Row {
  [key: string]: any;
}

const h = vi.hoisted(() => ({
  rows: [] as Row[],
  inserted: [] as Row[],
  updates: [] as Array<{ patch: Row; matched: number }>,
  /** 非 null 时，下一次 DB 调用抛出该错误（模拟连接失败） */
  failNext: null as null | string,
}));

vi.mock('../db/dbFactory', () => {
  function makeQuery(table: string) {
    const conds: Array<[string, unknown]> = [];
    const matching = () =>
      h.rows.filter((r) => r.__table === table && conds.every(([c, v]) => r[c] === v));
    const guardFail = () => {
      if (h.failNext) {
        const msg = h.failNext;
        h.failNext = null;
        throw new Error(msg);
      }
    };

    const q: any = {
      where(col: string, val: unknown) {
        conds.push([col, val]);
        return q;
      },
      andWhere(col: string, val: unknown) {
        conds.push([col, val]);
        return q;
      },
      select() {
        return q;
      },
      first: async () => {
        guardFail();
        return matching()[0] ?? null;
      },
      insert(data: Row) {
        guardFail();
        const row: Row = { __table: table, ...data };
        // 与 PG UNIQUE 约束对齐：email/phone 重复 → 抛 23505
        if (table === 'users') {
          const dup = h.rows.find(
            (r) =>
              r.__table === 'users' &&
              ((row.email != null && r.email === row.email) ||
                (row.phone != null && r.phone === row.phone)),
          );
          if (dup) {
            const err = Object.assign(new Error('duplicate key value violates unique constraint'), {
              code: '23505',
              constraint: dup.email === row.email ? 'users_email_key' : 'users_phone_key',
            });
            return Promise.reject(err);
          }
        }
        // 仅记录 users 表插入（刷新令牌行由登录会话存储自己管理，不计入账号写入断言）
        if (table === 'users') h.inserted.push(row);
        h.rows.push(row);
        return Promise.resolve([1]);
      },
      update(patch: Row) {
        guardFail();
        const targets = matching();
        for (const r of targets) Object.assign(r, patch);
        h.updates.push({ patch, matched: targets.length });
        return Promise.resolve(targets.length);
      },
      then(resolve: any, reject?: any) {
        try {
          guardFail();
          return Promise.resolve(matching()).then(resolve, reject);
        } catch (e) {
          return Promise.reject(e).then(resolve, reject);
        }
      },
    };
    return q;
  }

  const connection: any = (table: string) => makeQuery(table);
  connection.fn = { now: () => new Date().toISOString() };
  // 与 Knex 事务语义对齐：回调抛错时回滚本事务内的行变化（注册的账号 + 刷新令牌同事务）。
  connection.transaction = async (cb: (trx: any) => Promise<unknown>) => {
    const snapshot = h.rows.map((r) => ({ ...r }));
    try {
      return await cb(connection);
    } catch (error) {
      h.rows = snapshot;
      throw error;
    }
  };

  return {
    db: { connection },
    // 测试模拟 PG 模式（非内存降级），走 users 表持久化分支
    isMemoryMode: () => false,
  };
});

import userRouter from '../api/user';

/** 测试口令（避免与源码/注释撞词，仅测试占位） */
const PASSWORD = ['T3st', 'Pass', '2026'].join('-');
const TOKEN_ROLES = ['user'];

function makeApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api', userRouter);
  return app;
}

function tokenFor(userId: string, email = 'bobby@example.com'): string {
  return signAccessToken({ sub: userId, email, roles: TOKEN_ROLES });
}

function seedUser(overrides: Row = {}): Row {
  const row: Row = {
    __table: 'users',
    id: 'user_seed_1',
    email: 'alice@example.com',
    phone: null,
    nickname: 'Alice',
    avatar: null,
    roles: ['user'],
    status: 'active',
    password_hash: bcrypt.hashSync(PASSWORD, 4),
    failed_login_attempts: 0,
    locked_until: null,
    mfa_enabled: false,
    mfa_secret: null,
    settings: {},
    created_at: '2026-01-01T00:00:00.000Z',
    last_login_at: null,
    ...overrides,
  };
  h.rows.push(row);
  return row;
}

beforeEach(() => {
  h.rows = [];
  h.inserted = [];
  h.updates = [];
  h.failNext = null;
});

describe('用户数据落库 · POST /api/user/register', () => {
  it('写入 db.connection("users")，返回 201 + accessToken/refreshToken，响应不含 passwordHash', async () => {
    const res = await request(makeApp())
      .post('/api/user/register')
      .set('X-Forwarded-For', '198.51.100.1')
      .send({ email: 'newuser@example.com', password: PASSWORD, nickname: '新用户' });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.dataSource).toBe('real');
    expect(typeof res.body.data.accessToken).toBe('string');
    expect(res.body.data.accessToken.length).toBeGreaterThan(20);
    expect(typeof res.body.data.refreshToken).toBe('string');
    expect(res.body.data.expiresIn).toBe(900);
    expect(res.body.data.user.email).toBe('new***@example.com');

    // 真正落库（db.connection('users').insert）
    expect(h.inserted).toHaveLength(1);
    const row = h.inserted[0];
    expect(row.id).toBe(res.body.data.user.id);
    expect(row.email).toBe('newuser@example.com');
    expect(row.phone).toBeNull();
    expect(row.nickname).toBe('新用户');
    expect(row.password_hash).toMatch(/^\$2[aby]\$/);
    expect(row.password_hash).not.toContain(PASSWORD);
    expect(row.failed_login_attempts).toBe(0);
    expect(row.mfa_enabled).toBe(false);
    const roles = typeof row.roles === 'string' ? JSON.parse(row.roles) : row.roles;
    expect(roles).toEqual(['user']);
    const settings = typeof row.settings === 'string' ? JSON.parse(row.settings) : row.settings;
    expect(settings.theme).toBe('system');
    expect(settings.display.defaultPageSize).toBe(20);

    // 敏感字段绝不出现在响应里
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain('passwordHash');
    expect(raw).not.toContain('password_hash');
    expect(raw).not.toContain(PASSWORD);
  });

  it('重复 email → 409「邮箱已注册」且不新增 insert', async () => {
    seedUser({ email: 'alice@example.com' });
    const res = await request(makeApp())
      .post('/api/user/register')
      .set('X-Forwarded-For', '198.51.100.2')
      .send({ email: 'alice@example.com', password: PASSWORD, nickname: '重复者' });

    expect(res.status).toBe(409);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toBe('邮箱已注册');
    expect(res.body.dataSource).toBe('unavailable');
    expect(h.inserted).toHaveLength(0);
  });

  it('重复 phone → 409「手机号已注册」', async () => {
    seedUser({ id: 'user_phone', email: null, phone: '13800001111' });
    const res = await request(makeApp())
      .post('/api/user/register')
      .set('X-Forwarded-For', '198.51.100.3')
      .send({ phone: '13800001111', password: PASSWORD, nickname: '手机用户' });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe('手机号已注册');
    expect(h.inserted).toHaveLength(0);
  });
});

describe('用户数据落库 · POST /api/user/login', () => {
  it('正确密码 → 200 + accessToken，last_login_at 写回 DB、失败计数清零', async () => {
    seedUser({ failed_login_attempts: 2 });
    const res = await request(makeApp())
      .post('/api/user/login')
      .set('X-Forwarded-For', '198.51.100.11')
      .send({ email: 'alice@example.com', password: PASSWORD });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.dataSource).toBe('real');
    expect(typeof res.body.data.accessToken).toBe('string');
    expect(res.body.data.user.email).toBe('ali***@example.com');
    expect(res.body.data.user.id).toBe('user_seed_1');
    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain('passwordHash');
    expect(raw).not.toContain('password_hash');

    const row = h.rows[0];
    expect(row.failed_login_attempts).toBe(0);
    expect(row.locked_until).toBeNull();
    expect(typeof row.last_login_at).toBe('string');
    const update = h.updates.find((u) => 'last_login_at' in u.patch);
    expect(update).toBeDefined();
    expect(update!.matched).toBe(1);
  });

  it('错误密码 → 401 统一文案，failed_login_attempts 递增；不存在的账号同文案', async () => {
    seedUser();
    const wrong = await request(makeApp())
      .post('/api/user/login')
      .set('X-Forwarded-For', '198.51.100.12')
      .send({ email: 'alice@example.com', password: 'wrong-password' });

    expect(wrong.status).toBe(401);
    expect(wrong.body.success).toBe(false);
    expect(wrong.body.dataSource).toBe('unavailable');
    expect(wrong.body.error).toBe('用户不存在或密码错误');
    expect(h.rows[0].failed_login_attempts).toBe(1);

    const missing = await request(makeApp())
      .post('/api/user/login')
      .set('X-Forwarded-For', '198.51.100.13')
      .send({ email: 'nobody@example.com', password: 'whatever' });

    expect(missing.status).toBe(401);
    expect(missing.body.error).toBe('用户不存在或密码错误');
  });

  it('失败次数达上限 → 锁定（locked_until 落库），锁定期内正确密码也拒绝', async () => {
    seedUser({ failed_login_attempts: 9 });
    const trigger = await request(makeApp())
      .post('/api/user/login')
      .set('X-Forwarded-For', '198.51.100.14')
      .send({ email: 'alice@example.com', password: 'wrong-password' });

    expect(trigger.status).toBe(401);
    expect(typeof h.rows[0].locked_until).toBe('string');

    const locked = await request(makeApp())
      .post('/api/user/login')
      .set('X-Forwarded-For', '198.51.100.15')
      .send({ email: 'alice@example.com', password: PASSWORD });

    expect(locked.status).toBe(423);
    expect(locked.body.success).toBe(false);
    expect(locked.body.dataSource).toBe('unavailable');
  });
});

describe('用户数据落库 · GET /api/user/profile', () => {
  it('JWT（sub=users.id）→ 200 + users 表中的用户数据（脱敏投影）', async () => {
    seedUser({ id: 'user_x', email: 'bobby@example.com', password_hash: bcrypt.hashSync(PASSWORD, 4) });
    const res = await request(makeApp())
      .get('/api/user/profile')
      .set('Authorization', `Bearer ${tokenFor('user_x', 'bobby@example.com')}`);

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.dataSource).toBe('real');
    expect(res.body.data.id).toBe('user_x');
    expect(res.body.data.nickname).toBe('Alice');
    expect(res.body.data.email).toBe('bob***@example.com');
    expect(res.body.data.roles).toEqual(['user']);
    expect(res.body.data.settings.theme).toBe('system');
    expect(res.body.data).not.toHaveProperty('passwordHash');
    expect(res.body.data).not.toHaveProperty('password_hash');
    expect(res.body.data).not.toHaveProperty('mfaSecret');
    expect(res.body.data).not.toHaveProperty('lockedUntil');
  });

  it('JWT 有效但 users 表查不到 → 404「用户不存在」', async () => {
    const res = await request(makeApp())
      .get('/api/user/profile')
      .set('Authorization', `Bearer ${tokenFor('user_missing')}`);

    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toBe('用户不存在');
  });

  it('DB 故障 → 500 unavailable，不编造成功', async () => {
    seedUser({ id: 'user_down' });
    h.failNext = 'connection refused';
    const res = await request(makeApp())
      .get('/api/user/profile')
      .set('Authorization', `Bearer ${tokenFor('user_down')}`);

    expect(res.status).toBe(500);
    expect(res.body.success).toBe(false);
    expect(res.body.dataSource).toBe('unavailable');
  });

  it('无令牌 → 401 未登录（沿用原 authMiddleware 文案）', async () => {
    const res = await request(makeApp()).get('/api/user/profile');
    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
    expect(res.body.message).toBe('未登录');
  });
});

describe('用户数据落库 · PUT /api/user/settings', () => {
  it('settings 合并后写回 DB（JSONB 序列化），响应保留原有形状', async () => {
    seedUser({ id: 'user_set', email: 'setter@example.com' });
    const res = await request(makeApp())
      .put('/api/user/settings')
      .set('If-Match', (await request(makeApp()).get('/api/user/profile')
        .set('Authorization', `Bearer ${tokenFor('user_set', 'setter@example.com')}`)).headers.etag)
      .set('Authorization', `Bearer ${tokenFor('user_set', 'setter@example.com')}`)
      .send({ theme: 'dark', notifications: { priceAlert: false } });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.dataSource).toBe('real');
    expect(res.body.data.theme).toBe('dark');
    expect(res.body.data.notifications.priceAlert).toBe(false);

    const row = h.rows.find((r) => r.id === 'user_set')!;
    const stored = typeof row.settings === 'string' ? JSON.parse(row.settings) : row.settings;
    expect(stored.theme).toBe('dark');
    expect(stored.notifications.priceAlert).toBe(false);
    // 未提交的字段保留默认值（defaultSettings）
    expect(stored.notifications.email).toBe(true);
    expect(stored.display.defaultPageSize).toBe(20);
    expect(stored.language).toBe('zh-CN');
  });
});
