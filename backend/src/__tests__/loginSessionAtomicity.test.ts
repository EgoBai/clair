/**
 * 登录原子性契约测试：
 * 刷新令牌签发失败时，登录不能留下"返回 500 但 last_login_at 已写、失败计数已清零"的半成功状态。
 * - PG + 会话存储已装配：用户状态写回与刷新令牌落库同事务，落库失败整体回滚；
 * - PG + 会话存储未装配（启动降级态）：令牌只进进程内存，先签发；用户表写回失败则撤回令牌；
 * - 内存用户降级态：令牌生成失败时不改内存用户状态。
 * 假 knex 模拟 dbFactory 与事务快照回滚；authTokenStore 只替换配置开关与刷新令牌写入。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import bcrypt from 'bcryptjs';
import request from './helpers/localRequest';

interface Row {
  [key: string]: any;
}

const h = vi.hoisted(() => ({
  rows: [] as Row[],
  configured: false,
  refreshFail: false,
  tokenFail: false,
  failUpdate: false,
  memoryMode: false,
  issuedTokens: [] as string[],
}));

vi.mock('../db/dbFactory', () => {
  const makeQuery = (table: string) => {
    const conds: Array<[string, unknown]> = [];
    const matching = () =>
      h.rows.filter((r) => r.__table === table && conds.every(([c, v]) => r[c] === v));
    const q: any = {
      where(col: string, val: unknown) {
        conds.push([col, val]);
        return q;
      },
      first: async () => matching()[0] ?? null,
      insert(data: Row) {
        h.rows.push({ __table: table, ...data });
        return Promise.resolve([1]);
      },
      update(patch: Row) {
        if (h.failUpdate) return Promise.reject(new Error('injected user update failure'));
        const targets = matching();
        for (const r of targets) Object.assign(r, patch);
        return Promise.resolve(targets.length);
      },
    };
    return q;
  };

  const connection: any = (table: string) => makeQuery(table);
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
    isMemoryMode: () => h.memoryMode,
  };
});

vi.mock('../db/authTokenStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db/authTokenStore')>();
  return {
    ...actual,
    authTokenStoreConfigured: () => h.configured,
    persistRefreshToken: async (token: string, record: any, executor?: any) => {
      if (h.refreshFail) throw new Error('injected refresh persistence failure');
      if (!executor) throw new Error('configured persistence expected transactional executor');
      await executor('clair_auth_refresh_tokens').insert({
        token_hash: token,
        user_id: record.userId,
        email: record.email,
        expires_at: new Date(record.expiresAt),
      });
    },
  };
});

vi.mock('../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../middleware/auth')>();
  return {
    ...actual,
    generateRefreshToken: async (...args: Parameters<typeof actual.generateRefreshToken>) => {
      if (h.tokenFail) throw new Error('injected refresh signing failure');
      const token = await actual.generateRefreshToken(...args);
      h.issuedTokens.push(token);
      return token;
    },
  };
});

import userRouter from '../api/user';
import { consumeRefreshToken } from '../middleware/auth';

const PASSWORD = ['T3st', 'Pass', '2026'].join('-');
const EMAIL = 'login-atomic@example.com';

function makeApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api', userRouter);
  return app;
}

let ipSeq = 0;
function login() {
  ipSeq += 1;
  return request(makeApp())
    .post('/api/user/login')
    .set('X-Forwarded-For', `198.51.100.${120 + ipSeq}`)
    .send({ email: EMAIL, password: PASSWORD });
}

function seedUser(overrides: Row = {}) {
  h.rows.push({
    __table: 'users',
    id: 'user_login_atomic',
    email: EMAIL,
    phone: null,
    nickname: 'Atomic',
    avatar: null,
    roles: ['user'],
    status: 'active',
    password_hash: bcrypt.hashSync(PASSWORD, 4),
    failed_login_attempts: 2,
    locked_until: null,
    mfa_enabled: false,
    mfa_secret: null,
    settings: {},
    created_at: '2026-01-01T00:00:00.000Z',
    last_login_at: null,
    ...overrides,
  });
}

const userRow = () => h.rows.find((r) => r.__table === 'users')!;
const refreshRows = () => h.rows.filter((r) => r.__table === 'clair_auth_refresh_tokens');

beforeEach(() => {
  h.rows = [];
  h.configured = false;
  h.refreshFail = false;
  h.tokenFail = false;
  h.failUpdate = false;
  h.memoryMode = false;
  h.issuedTokens = [];
  ipSeq = 0;
});

describe('登录原子性：刷新令牌签发失败不留下半成功登录状态', () => {
  it('PG + 会话存储已装配：刷新令牌落库失败→用户状态与令牌整体回滚且 500，恢复后重试 200', async () => {
    h.configured = true;
    seedUser();
    h.refreshFail = true;

    const failed = await login();
    expect(failed.status).toBe(500);
    expect(failed.body.success).toBe(false);
    expect(userRow().last_login_at).toBeNull();
    expect(userRow().failed_login_attempts).toBe(2);
    expect(refreshRows()).toHaveLength(0);
    expect(h.issuedTokens).toHaveLength(0);

    h.refreshFail = false;
    const retried = await login();
    expect(retried.status).toBe(200);
    expect(retried.body.success).toBe(true);
    expect(typeof userRow().last_login_at).toBe('string');
    expect(userRow().failed_login_attempts).toBe(0);
    expect(userRow().locked_until).toBeNull();
    expect(refreshRows()).toHaveLength(1);
    expect(refreshRows()[0].token_hash).toBe(retried.body.data.refreshToken);
    expect(h.issuedTokens).toHaveLength(1);
  });

  it('PG + 会话存储未装配（启动降级态）：令牌生成失败不改 last_login_at，恢复后登录 200 且内存令牌可兑换', async () => {
    h.configured = false;
    seedUser();
    h.tokenFail = true;

    const failed = await login();
    expect(failed.status).toBe(500);
    expect(userRow().last_login_at).toBeNull();
    expect(userRow().failed_login_attempts).toBe(2);
    expect(h.issuedTokens).toHaveLength(0);

    h.tokenFail = false;
    const retried = await login();
    expect(retried.status).toBe(200);
    expect(typeof userRow().last_login_at).toBe('string');
    expect(userRow().failed_login_attempts).toBe(0);
    expect(refreshRows()).toHaveLength(0);
    const rotated = await consumeRefreshToken(retried.body.data.refreshToken);
    expect(rotated).not.toBeNull();
    expect(rotated?.email).toBe(EMAIL);
  });

  it('PG + 会话存储未装配（启动降级态）：用户表写回失败→撤回已签发内存令牌，重试成功', async () => {
    h.configured = false;
    seedUser();
    h.failUpdate = true;

    const failed = await login();
    expect(failed.status).toBe(500);
    expect(userRow().last_login_at).toBeNull();
    expect(userRow().failed_login_attempts).toBe(2);
    expect(h.issuedTokens).toHaveLength(1);
    // 已签发但未交付给客户端的令牌必须被撤回，不能留下可用孤儿
    expect(await consumeRefreshToken(h.issuedTokens[0])).toBeNull();

    h.failUpdate = false;
    const retried = await login();
    expect(retried.status).toBe(200);
    expect(typeof userRow().last_login_at).toBe('string');
    expect(await consumeRefreshToken(retried.body.data.refreshToken)).not.toBeNull();
  });
});
