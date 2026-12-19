/**
 * 注册原子性契约测试（独立复验 m3）：
 * 签发刷新令牌失败时，注册不能留下"账号已创建但返回失败"的半成功状态。
 * - PG 模式：账号写入与刷新令牌写入同一事务，任一失败整体回滚，重试注册应 201；
 * - 内存降级模式：先生成刷新令牌再写入内存用户，失败时不留用户，重试注册应 201；
 * - 会话存储未装配（启动降级态）：即使调用方给了事务，也不得把刷新令牌落库而让消费侧只读内存。
 * 本文件只 mock '../db/dbFactory'（内存桩，事务按快照回滚）与 auth 的
 * generateRefreshToken（可注入失败，其余函数走真身）。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from './helpers/localRequest';
import { consumeRefreshToken } from '../middleware/auth';

interface Row {
  [key: string]: any;
}

const h = vi.hoisted(() => ({
  rows: [] as Row[],
  refreshFail: false,
  memoryMode: false,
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
      select() {
        return q;
      },
      first: async () => matching()[0] ?? null,
      insert(data: Row) {
        const row: Row = { __table: table, ...data };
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
        h.rows.push(row);
        return Promise.resolve([1]);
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

vi.mock('../middleware/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../middleware/auth')>();
  return {
    ...actual,
    generateRefreshToken: async (...args: Parameters<typeof actual.generateRefreshToken>) => {
      if (h.refreshFail) throw new Error('injected refresh persistence failure');
      return actual.generateRefreshToken(...args);
    },
  };
});

import userRouter from '../api/user';

const PASSWORD = ['T3st', 'Pass', '2026'].join('-');

function makeApp() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json());
  app.use('/api', userRouter);
  return app;
}

let ipSeq = 0;
function register(email: string) {
  ipSeq += 1;
  return request(makeApp())
    .post('/api/user/register')
    .set('X-Forwarded-For', `198.51.100.${70 + ipSeq}`)
    .send({ email, password: PASSWORD, nickname: '原子性' });
}

beforeEach(() => {
  h.rows = [];
  h.refreshFail = false;
  h.memoryMode = false;
});

describe('注册原子性：会话签发失败不留下半成功账号', () => {
  it('PG 模式：刷新令牌写入失败→整体回滚且返回 500，恢复后同一邮箱重试 201', async () => {
    h.refreshFail = true;
    const failed = await register('atomic-pg@example.com');
    expect(failed.status).toBe(500);
    expect(failed.body.success).toBe(false);
    expect(failed.body.dataSource).toBe('unavailable');
    expect(h.rows.filter((r) => r.__table === 'users')).toHaveLength(0);

    h.refreshFail = false;
    const retried = await register('atomic-pg@example.com');
    expect(retried.status).toBe(201);
    expect(retried.body.success).toBe(true);
    expect(typeof retried.body.data.refreshToken).toBe('string');
    expect(h.rows.filter((r) => r.__table === 'users')).toHaveLength(1);
    // 本用例未装配会话存储（authTokenStoreConfigured()=false），消费侧只读内存：
    // 刚签发的 refreshToken 必须当下可兑换，不能是只写进假事务的孤儿。
    const rotated = await consumeRefreshToken(retried.body.data.refreshToken);
    expect(rotated).not.toBeNull();
    expect(rotated?.email).toBe('atomic-pg@example.com');
  });

  it('内存降级模式：刷新令牌生成失败→不写入用户，恢复后同一邮箱重试 201', async () => {
    h.memoryMode = true;
    h.refreshFail = true;
    const failed = await register('atomic-mem@example.com');
    expect(failed.status).toBe(500);
    expect(failed.body.success).toBe(false);

    h.refreshFail = false;
    const retried = await register('atomic-mem@example.com');
    expect(retried.status).toBe(201);
    expect(retried.body.success).toBe(true);
  });
});
