/**
 * M1 真实 PostgreSQL 契约测试（跨实例 jti 撤销 / 共享限流表 / 远端 PG 显式开关装配）。
 *
 * 与 authSessionPersistence.pg.test.ts 同口径：使用随机临时库，结束后立即删除；
 * 绝不触碰正式 clair 库。连不上本机 PostgreSQL 时诚实跳过。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import express from 'express';
import { Client } from 'pg';
import knexFactory, { type Knex } from 'knex';
import request from './helpers/localRequest';

const ADMIN_URL =
  process.env.CLAIR_AUTH_PG_TEST_URL ??
  `postgresql://${encodeURIComponent(process.env.USER ?? 'ego_bai')}@127.0.0.1:5432/postgres`;

const pgAvailable = await (async () => {
  const client = new Client({ connectionString: ADMIN_URL, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    await client.query('SELECT 1');
    await client.end();
    return true;
  } catch {
    await client.end().catch(() => undefined);
    return false;
  }
})();

describe.skipIf(!pgAvailable)('M1 · 真实 PostgreSQL 多实例撤销与共享限流契约', () => {
  const dbName = `clair_m1_contract_${process.pid}_${Date.now()}`;
  let admin: Client;
  let knex: Knex;

  beforeAll(async () => {
    if (!/^clair_m1_contract_[0-9]+_[0-9]+$/.test(dbName)) throw new Error('临时库名不合法');
    admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${dbName}"`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${dbName}`;
    knex = knexFactory({ client: 'pg', connection: url.toString(), pool: { min: 1, max: 4 } });
    await knex.raw('SELECT 1');
  }, 20000);

  afterAll(async () => {
    if (knex) await knex.destroy();
    if (admin) {
      await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [dbName]);
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`);
      await admin.end();
    }
  });

  beforeEach(async () => {
    process.env.JWT_SECRET = 'clair-m1-pg-contract-secret-0123456789abcdef0123456789';
    await knex.raw('DROP TABLE IF EXISTS clair_account_assets, clair_auth_refresh_tokens, clair_auth_revoked_tokens, clair_rate_limits CASCADE');
  });

  it('实例 1 撤销 jti 后，实例 2 在内存表为空时实时拦截返回 401', async () => {
    vi.resetModules();
    const instA = await import('../middleware/auth');
    await instA.configureAuthSessionStore(knex);
    const token = instA.signAccessToken({ sub: 'u-pg', email: 'pg@example.com', roles: ['user'] });
    const payload = instA.verifyAccessToken(token)!;

    // 模拟实例 B 先启动（此时 revokedTokens 内存表为空）
    vi.resetModules();
    const instB = await import('../middleware/auth');
    await instB.configureAuthSessionStore(knex);

    const appB = express();
    appB.get('/me', instB.authMiddleware, (_req, res) => res.json({ ok: true }));
    await request(appB).get('/me').set('Authorization', `Bearer ${token}`).expect(200);

    // 实例 A 执行登出撤销，实例 B 不重启即须拦截
    await instA.revokeToken(payload.jti!, payload.exp! * 1000);
    const blocked = await request(appB).get('/me').set('Authorization', `Bearer ${token}`).expect(401);
    expect(blocked.body.code).toBe('TOKEN_EXPIRED');

    await instA.configureAuthSessionStore(undefined);
    await instB.configureAuthSessionStore(undefined);
  }, 20000);

  it('共享限流表在两个独立中间件实例间原子累加并在窗口到期后重置', async () => {
    const { configureRateLimitStore, consumeSharedRateLimit } = await import('../db/rateLimitStore');
    const { rateLimit } = await import('../middleware/rateLimit');
    await configureRateLimitStore(knex);

    const appA = express();
    appA.get('/rl', rateLimit({ scope: 'pg-test', max: 2, windowMs: 60_000, skipPaths: [] }), (_req, res) => res.json({ ok: true }));
    const appB = express();
    appB.get('/rl', rateLimit({ scope: 'pg-test', max: 2, windowMs: 60_000, skipPaths: [] }), (_req, res) => res.json({ ok: true }));

    await request(appA).get('/rl').expect(200);
    await request(appB).get('/rl').expect(200);
    await request(appA).get('/rl').expect(429);

    const future = await consumeSharedRateLimit('pg-window:1', 50, Date.now());
    expect(future.count).toBe(1);
    const second = await consumeSharedRateLimit('pg-window:1', 50, Date.now() + 10);
    expect(second.count).toBe(2);
    const reset = await consumeSharedRateLimit('pg-window:1', 50, Date.now() + 200);
    expect(reset.count).toBe(1);

    await configureRateLimitStore(undefined);
  }, 20000);

  it('configureAccountAssets 一并装配会话与限流表', async () => {
    const { configureAccountAssets } = await import('../db/accountAssets');
    const { authTokenStoreConfigured } = await import('../db/authTokenStore');
    const { rateLimitStoreConfigured } = await import('../db/rateLimitStore');
    await configureAccountAssets(knex);
    expect(authTokenStoreConfigured()).toBe(true);
    expect(rateLimitStoreConfigured()).toBe(true);
    await configureAccountAssets(undefined);
  }, 20000);
});
