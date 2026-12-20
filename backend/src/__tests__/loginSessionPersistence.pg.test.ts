/**
 * 真实 PostgreSQL 登录事务契约测试。
 *
 * 这里不 mock dbFactory、authTokenStore 或 userRouter。每个文件 worker 创建临时库，
 * 初始化真实 users 表、真实账号资产/会话表，直接通过 Express 路由发起登录请求。
 * 触发器注入分别覆盖刷新令牌 INSERT 和 users UPDATE 失败，验证登录失败不会留下
 * last_login_at/失败计数已改、刷新令牌已增加的半成功状态，恢复后完整登录链路可用。
 * PostgreSQL 不可达时整套诚实跳过，与 authSessionPersistence.pg.test.ts 同口径。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { Client } from 'pg';
import { type Knex } from 'knex';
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

const PASSWORD = ['T3st', 'Pass', '2026'].join('-');
const EMAIL = `login_pg_${process.pid}_${Date.now()}@example.com`;
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

describe.skipIf(!pgAvailable)('登录事务（真实 PostgreSQL 故障注入）', () => {
  const dbName = `clair_login_contract_${process.pid}_${Date.now()}`;
  let admin: Client;
  let knex: Knex;
  let app: import('express').Express;
  let login: (ip: string) => Promise<request.Response>;
  let userId: string;

  async function queryOne<T extends Record<string, unknown>>(sql: string, bindings: unknown[] = []) {
    const result = await knex.raw<T[]>(sql, bindings);
    return result.rows[0];
  }

  async function refreshCount() {
    const row = await queryOne<{ count: string }>('SELECT count(*)::text AS count FROM clair_auth_refresh_tokens');
    return Number(row.count);
  }

  async function seedUser() {
    userId = `user_login_pg_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    await knex('users').insert({
      id: userId,
      email: EMAIL,
      phone: null,
      nickname: '真实 PG 登录验证',
      roles: JSON.stringify(['user']),
      status: 'active',
      password_hash: bcrypt.hashSync(PASSWORD, 4),
      failed_login_attempts: 2,
      locked_until: null,
      mfa_enabled: false,
      mfa_secret: null,
      settings: JSON.stringify({}),
      created_at: new Date('2026-01-01T00:00:00.000Z'),
      last_login_at: new Date('2020-01-01T00:00:00.000Z'),
    });
  }

  beforeAll(async () => {
    if (!/^clair_login_contract_[0-9]+_[0-9]+$/.test(dbName)) throw new Error('临时库名不合法');
    process.env.JWT_SECRET = ['clair', 'auth', 'pg', 'login', 'test', '0123456789abcdef'].join('-');
    process.env.DATABASE_URL = '';

    admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${dbName}"`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${dbName}`;
    const dbUrl = url.toString();
    const migration = await import('node:fs/promises').then((fs) =>
      fs.readFile(new URL('../db/migrations/006_users.sql', import.meta.url), 'utf8'),
    );
    process.env.DATABASE_URL = dbUrl;
    // 通过生产 dbFactory 初始化真实 Database，再由生产装配点接通会话存储。
    const { initDatabase, db } = await import('../db/dbFactory');
    const initialized = await initDatabase();
    if (initialized.type !== 'postgres') throw new Error('真实 PostgreSQL 测试意外降级到内存库');
    knex = db.connection;
    await knex.raw(migration);
    const { configureAccountAssets } = await import('../db/accountAssets');
    await configureAccountAssets(db.connection);
    // 使用完整生产 app，包含 /api/auth/refresh 路由与生产错误处理。
    ({ app } = await import('../app'));
    login = async (ip: string) =>
      request(app)
        .post('/api/user/login')
        .set('X-Forwarded-For', ip)
        .send({ email: EMAIL, password: PASSWORD });
  }, 20000);

  beforeEach(async () => {
    await knex.raw('DROP TRIGGER IF EXISTS clair_fail_login_refresh_trg ON clair_auth_refresh_tokens');
    await knex.raw('DROP TRIGGER IF EXISTS clair_fail_login_user_update_trg ON users');
    await knex.raw('DROP FUNCTION IF EXISTS clair_fail_login_refresh() CASCADE');
    await knex.raw('DROP FUNCTION IF EXISTS clair_fail_login_user_update() CASCADE');
    await knex('clair_auth_refresh_tokens').del();
    await knex('users').where({ email: EMAIL }).del();
  });

  afterAll(async () => {
    if (knex) await knex.destroy();
    if (admin) {
      await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [dbName]);
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`);
      await admin.end();
    }
  });

  it('刷新令牌 INSERT 失败时用户状态与令牌行一起回滚，恢复后登录和 refresh 均可用', async () => {
    await seedUser();
    const before = await queryOne<{ last_login_at: Date; failed_login_attempts: number }>(
      'SELECT last_login_at, failed_login_attempts FROM users WHERE id = ?',
      [userId],
    );
    const refreshBefore = await refreshCount();

    await knex.raw(`
      CREATE FUNCTION clair_fail_login_refresh() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'injected login refresh failure'; END;
      $$ LANGUAGE plpgsql
    `);
    await knex.raw(`
      CREATE TRIGGER clair_fail_login_refresh_trg BEFORE INSERT ON clair_auth_refresh_tokens
      FOR EACH ROW EXECUTE FUNCTION clair_fail_login_refresh()
    `);

    const failed = await login('198.51.100.201');
    expect(failed.status).toBe(500);
    expect(failed.body.success).toBe(false);
    expect(failed.body).not.toHaveProperty('data.refreshToken');

    const afterFailure = await queryOne<{ last_login_at: Date; failed_login_attempts: number }>(
      'SELECT last_login_at, failed_login_attempts FROM users WHERE id = ?',
      [userId],
    );
    expect(new Date(afterFailure.last_login_at).getTime()).toBe(new Date(before.last_login_at).getTime());
    expect(Number(afterFailure.failed_login_attempts)).toBe(Number(before.failed_login_attempts));
    expect(await refreshCount()).toBe(refreshBefore);

    await knex.raw('DROP TRIGGER clair_fail_login_refresh_trg ON clair_auth_refresh_tokens');
    const retried = await login('198.51.100.202');
    expect(retried.status).toBe(200);
    expect(retried.body.success).toBe(true);
    expect(retried.body.data.expiresIn).toBe(900);
    expect(typeof retried.body.data.refreshToken).toBe('string');

    const afterRetry = await queryOne<{ last_login_at: Date; failed_login_attempts: number; locked_until: Date | null }>(
      'SELECT last_login_at, failed_login_attempts, locked_until FROM users WHERE id = ?',
      [userId],
    );
    expect(new Date(afterRetry.last_login_at).getTime()).toBeGreaterThan(new Date(before.last_login_at).getTime());
    expect(Number(afterRetry.failed_login_attempts)).toBe(0);
    expect(afterRetry.locked_until).toBeNull();
    expect(await refreshCount()).toBe(refreshBefore + 1);

    const hashRow = await queryOne<{ count: string }>(
      'SELECT count(*)::text AS count FROM clair_auth_refresh_tokens WHERE token_hash = ?',
      [sha256(retried.body.data.refreshToken)],
    );
    expect(Number(hashRow.count)).toBe(1);

    const refreshed = await request(app)
      .post('/api/auth/refresh')
      .send({ refreshToken: retried.body.data.refreshToken });
    expect(refreshed.status).toBe(200);
    expect(refreshed.body.success).toBe(true);
  }, 20000);

  it('users UPDATE 失败时不增加刷新令牌、不改 last_login_at，恢复后重试成功', async () => {
    await seedUser();
    const before = await queryOne<{ last_login_at: Date; failed_login_attempts: number }>(
      'SELECT last_login_at, failed_login_attempts FROM users WHERE id = ?',
      [userId],
    );
    const refreshBefore = await refreshCount();

    await knex.raw(`
      CREATE FUNCTION clair_fail_login_user_update() RETURNS trigger AS $$
      BEGIN RAISE EXCEPTION 'injected login user update failure'; END;
      $$ LANGUAGE plpgsql
    `);
    await knex.raw(`
      CREATE TRIGGER clair_fail_login_user_update_trg BEFORE UPDATE ON users
      FOR EACH ROW EXECUTE FUNCTION clair_fail_login_user_update()
    `);

    const failed = await login('198.51.100.203');
    expect(failed.status).toBe(500);
    expect(failed.body.success).toBe(false);

    const afterFailure = await queryOne<{ last_login_at: Date; failed_login_attempts: number }>(
      'SELECT last_login_at, failed_login_attempts FROM users WHERE id = ?',
      [userId],
    );
    expect(new Date(afterFailure.last_login_at).getTime()).toBe(new Date(before.last_login_at).getTime());
    expect(Number(afterFailure.failed_login_attempts)).toBe(Number(before.failed_login_attempts));
    expect(await refreshCount()).toBe(refreshBefore);

    await knex.raw('DROP TRIGGER clair_fail_login_user_update_trg ON users');
    const retried = await login('198.51.100.204');
    expect(retried.status).toBe(200);
    expect(retried.body.success).toBe(true);
    expect(typeof retried.body.data.refreshToken).toBe('string');
    expect(await refreshCount()).toBe(refreshBefore + 1);
  }, 20000);
});
