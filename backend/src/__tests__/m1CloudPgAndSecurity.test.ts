import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from './helpers/localRequest';
import * as localPg from '../db/localPostgres';
import * as authTokenStore from '../db/authTokenStore';
import {
  authMiddleware,
  cleanup as resetAuthState,
  configureAuthSessionStore,
  signAccessToken,
  verifyAccessToken,
} from '../middleware/auth';
import { addSearchHistory, clearSearchHistory } from '../utils/search';
import { initDatabase } from '../db/dbFactory';
import { dataSyncService } from '../data-sync/DataSyncService';

function createMockRevocationKnex(revokedSet: Set<string>, shouldThrow = false) {
  const queryBuilder = (table: string) => {
    const state: Record<string, unknown> = { table };
    const chain = {
      where(cond: Record<string, unknown> | string, _op?: string, _val?: unknown) {
        if (typeof cond === 'object' && cond) Object.assign(state, cond);
        return chain;
      },
      select() {
        return chain;
      },
      then(resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) {
        if (shouldThrow && state.fromLoad) return Promise.reject(new Error('injected revoked lookup failure')).then(resolve, reject);
        return Promise.resolve([]).then(resolve, reject);
      },
      first() {
        if (shouldThrow) return Promise.reject(new Error('injected revoked lookup failure'));
        if (state.table === 'clair_auth_revoked_tokens' && typeof state.jti === 'string' && revokedSet.has(state.jti)) {
          return Promise.resolve({ jti: state.jti, expires_at: new Date(Date.now() + 60_000) });
        }
        return Promise.resolve(undefined);
      },
    };
    return chain;
  };
  return Object.assign(queryBuilder, {
    raw: vi.fn(async () => ({ rows: [] })),
  }) as any;
}

function createMockRateLimitKnex() {
  const rows = new Map<string, { count: number; reset_at: Date }>();
  const knex: any = Object.assign(
    (table: string) => ({
      where: () => ({
        del: async () => {
          if (table === 'clair_rate_limits') {
            const now = Date.now();
            let removed = 0;
            for (const [k, v] of rows) {
              if (v.reset_at.getTime() < now) {
                rows.delete(k);
                removed++;
              }
            }
            return removed;
          }
          return 0;
        },
      }),
    }),
    {
      raw: vi.fn(async (sql: string, bindings?: { key?: string; now?: Date; nextReset?: Date }) => {
        if (sql.includes('CREATE TABLE') || sql.includes('CREATE INDEX')) {
          return { rows: [] };
        }
        if (sql.includes('INSERT INTO clair_rate_limits') && bindings?.key && bindings.now && bindings.nextReset) {
          const existing = rows.get(bindings.key);
          if (!existing || existing.reset_at.getTime() <= bindings.now.getTime()) {
            const entry = { count: 1, reset_at: bindings.nextReset };
            rows.set(bindings.key, entry);
            return { rows: [entry] };
          }
          const updated = { count: existing.count + 1, reset_at: existing.reset_at };
          rows.set(bindings.key, updated);
          return { rows: [updated] };
        }
        return { rows: [] };
      }),
    },
  );
  return knex;
}

describe('M1-1 · localPostgres 显式远端开关与本机采集红线', () => {
  const origAllow = process.env.CLAIR_ALLOW_REMOTE_PG;
  afterEach(() => {
    if (origAllow === undefined) delete process.env.CLAIR_ALLOW_REMOTE_PG;
    else process.env.CLAIR_ALLOW_REMOTE_PG = origAllow;
  });

  it('默认拒绝远端 PG；CLAIR_ALLOW_REMOTE_PG=1 仅放行 requireConfiguredPostgres，不放行 requireLocalPostgres', () => {
    const requireConfiguredPostgres = (localPg as any).requireConfiguredPostgres;
    expect(typeof requireConfiguredPostgres).toBe('function');

    expect(() => requireConfiguredPostgres({ name: 'clair', address: '10.0.1.5' }, {})).toThrow('回环');
    expect(requireConfiguredPostgres({ name: 'clair_prod', address: '10.0.1.5' }, { CLAIR_ALLOW_REMOTE_PG: '1' })).toBe('clair_prod');
    expect(() => requireConfiguredPostgres({ name: '', address: '10.0.1.5' }, { CLAIR_ALLOW_REMOTE_PG: '1' })).toThrow();

    process.env.CLAIR_ALLOW_REMOTE_PG = '1';
    expect(() => localPg.requireLocalPostgres({ name: 'clair', address: '10.0.1.5' })).toThrow('回环');
  });
});

describe('M1-2 · 跨实例 jti 撤销与共享限流存储', () => {
  beforeEach(() => {
    vi.stubEnv('DATABASE_URL', '');
    process.env.JWT_SECRET = 'm1-test-jwt-secret-key-0123456789abcdef0123456789';
    resetAuthState();
  });

  afterEach(async () => {
    await configureAuthSessionStore(undefined);
    const rlStore = await import('../db/rateLimitStore').catch(() => null);
    if (rlStore?.configureRateLimitStore) await rlStore.configureRateLimitStore(undefined);
    resetAuthState();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('authMiddleware 拒绝其他实例写入共享撤销表的 jti，且查询故障时 fail-closed 返回 503', async () => {
    const token = signAccessToken({ sub: 'u-cross', email: 'u@example.com', roles: ['user'] });
    const payload = verifyAccessToken(token)!;
    const revokedSet = new Set([payload.jti!]);

    // 模拟实例 B：内存 revokedTokens 为空，但共享表已包含该 jti
    await configureAuthSessionStore(createMockRevocationKnex(revokedSet));
    const app = express();
    app.get('/protected', authMiddleware, (_req, res) => res.json({ success: true }));

    const revokedRes = await request(app).get('/protected').set('Authorization', `Bearer ${token}`).expect(401);
    expect(revokedRes.body.code).toBe('TOKEN_EXPIRED');

    // 撤销存储故障必须 fail-closed（503），不得静默放行
    const freshToken = signAccessToken({ sub: 'u-err', email: 'e@example.com', roles: ['user'] });
    await configureAuthSessionStore(createMockRevocationKnex(new Set(), true));
    const failRes = await request(app).get('/protected').set('Authorization', `Bearer ${freshToken}`).expect(503);
    expect(failRes.body.code).toBe('SERVICE_UNAVAILABLE');
  });

  it('两个独立 rateLimit 实例通过共享存储与确定性 scope 协同计数并返回 429', async () => {
    const rlMod = await import('../middleware/rateLimit');
    const rlStore = await import('../db/rateLimitStore');
    expect(typeof rlStore.configureRateLimitStore).toBe('function');
    expect(typeof (rlMod as any).aiRateLimit).toBe('function');

    await rlStore.configureRateLimitStore(createMockRateLimitKnex());
    const limiterA = (rlMod as any).rateLimit({ scope: 'm1-shared-login', max: 2, windowMs: 60_000, skipPaths: [] });
    const limiterB = (rlMod as any).rateLimit({ scope: 'm1-shared-login', max: 2, windowMs: 60_000, skipPaths: [] });

    const appA = express();
    appA.get('/hit', limiterA, (_req, res) => res.json({ ok: true }));
    const appB = express();
    appB.get('/hit', limiterB, (_req, res) => res.json({ ok: true }));

    await request(appA).get('/hit').expect(200);
    await request(appB).get('/hit').expect(200);
    await request(appA).get('/hit').expect(429);
  });

  it('未配置共享库仍按本机额度限流，已接入后计数故障不得执行写入或重置额度', async () => {
    const { rateLimit } = await import('../middleware/rateLimit');
    const { configureRateLimitStore } = await import('../db/rateLimitStore');
    const app = express();
    const writes: string[] = [];
    app.post('/write/:id', rateLimit({ max: 1, scope: 'm1-write' }), (req, res) => {
      writes.push(req.params.id);
      res.sendStatus(201);
    });
    const write = (id: string) => request(app).post('/write/' + id);
    await write('local').expect(201);
    await write('local-over').expect(429);

    const store = createMockRateLimitKnex();
    await configureRateLimitStore(store);
    await write('shared').expect(201);
    store.raw.mockRejectedValueOnce(new Error('private-driver-detail'));
    const failed = await write('offline').expect(503);
    expect(failed.body).toMatchObject({ success: false, code: 'SERVICE_UNAVAILABLE' });
    expect(JSON.stringify(failed.body)).not.toContain('private-driver-detail');
    expect(failed.headers).not.toHaveProperty('x-ratelimit-remaining');
    await write('shared-over').expect(429);
    expect(writes).toEqual(['local', 'shared']);
  });

  it('显式传入共享连接后重新装配失败，只在明确关闭共享存储后恢复本机模式', async () => {
    const { rateLimit } = await import('../middleware/rateLimit');
    const { configureRateLimitStore } = await import('../db/rateLimitStore');
    const app = express();
    const write = vi.fn();
    app.post('/write', rateLimit({ scope: 'm1-reconfigure' }), (_req, res) => {
      write();
      res.sendStatus(201);
    });
    const store = createMockRateLimitKnex();
    await configureRateLimitStore(store);
    await request(app).post('/write').expect(201);
    store.raw.mockRejectedValueOnce(new Error('setup failed'));
    await expect(configureRateLimitStore(store)).rejects.toThrow('setup failed');
    const failed = await request(app).post('/write');
    expect([failed.status, write.mock.calls.length]).toEqual([503, 1]);
    await configureRateLimitStore(undefined);
    await request(app).post('/write').expect(201);
    expect(write).toHaveBeenCalledTimes(2);
  });
});

describe('M1-3 · /api/search/history IDOR 封堵与管理/同步/回补 RBAC 收口', () => {
  let app: express.Express;
  let userToken: string;
  let adminToken: string;

  beforeEach(async () => {
    process.env.JWT_SECRET = 'm1-test-jwt-secret-key-0123456789abcdef0123456789';
    delete process.env.DATABASE_URL;
    await initDatabase();
    app = (await import('../app')).app;
    userToken = signAccessToken({ sub: 'user-a', email: 'a@example.com', roles: ['user'] });
    adminToken = signAccessToken({ sub: 'admin-1', email: 'admin@example.com', roles: ['admin'] });
    clearSearchHistory('user-a');
    clearSearchHistory('user-b');
    addSearchHistory('user-a', { query: 'A私有词' });
    addSearchHistory('user-b', { query: 'B私有词' });
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('search/history 拒绝匿名访问，且始终只返回 JWT 当前用户历史（忽略 ?userId）', async () => {
    await request(app).get('/api/search/history?userId=user-b').expect(401);

    const own = await request(app)
      .get('/api/search/history?userId=user-b')
      .set('Authorization', `Bearer ${userToken}`)
      .expect(200);
    expect(own.body.data.history.map((h: any) => h.query)).toEqual(['A私有词']);

    // 匿名搜索不得污染 user-b；带 user-a token 传 ?userId=user-b 只能写入 user-a
    await request(app).get('/api/search?q=匿名搜索词&userId=user-b').expect(200);
    await request(app)
      .get('/api/search?q=茅台&userId=user-b')
      .set('Authorization', `Bearer ${userToken}`)
      .expect(200);

    const checkA = await request(app)
      .get('/api/search/history')
      .set('Authorization', `Bearer ${userToken}`)
      .expect(200);
    expect(checkA.body.data.history.map((h: any) => h.query)).toContain('茅台');
    expect(checkA.body.data.history.map((h: any) => h.query)).not.toContain('B私有词');

    const tokenB = signAccessToken({ sub: 'user-b', email: 'b@example.com', roles: ['user'] });
    const checkB = await request(app)
      .get('/api/search/history')
      .set('Authorization', `Bearer ${tokenB}`)
      .expect(200);
    expect(checkB.body.data.history.map((h: any) => h.query)).toEqual(['B私有词']);
  });

  it('同步、清除降级与批量回补端点要求 admin 角色（匿名 401 / 普通用户 403 / admin 放行）', async () => {
    vi.spyOn(dataSyncService, 'syncRealtimeQuotes').mockResolvedValue({
      success: true, stocksCreated: 0, quotesSaved: 0, unchanged: 0, errors: [], duration: 1,
      dataSource: 'real', staleAsOf: null, staleSkipped: 0, auditWritten: true,
    });
    vi.spyOn(dataSyncService, 'syncKLineData').mockResolvedValue({
      success: true, stocksCreated: 0, quotesSaved: 0, unchanged: 0, errors: [], duration: 1,
      dataSource: 'real', staleAsOf: null, staleSkipped: 0,
    });
    vi.spyOn(dataSyncService, 'clearDegradation').mockImplementation(() => {});

    for (const path of [
      '/api/sync/realtime',
      '/api/sync/kline/600519.SH',
      '/api/sync/degradation/clear',
      '/api/history/backfill?limit=1',
    ]) {
      await request(app).post(path).expect(401);
      await request(app).post(path).set('Authorization', `Bearer ${userToken}`).expect(403);
      const okRes = await request(app).post(path).set('Authorization', `Bearer ${adminToken}`);
      expect([200, 503]).toContain(okRes.status);
    }
  });
});

// 保持类型导入检查使用
void authTokenStore;
