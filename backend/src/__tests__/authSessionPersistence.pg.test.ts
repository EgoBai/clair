/**
 * 真实 PostgreSQL 登录会话持久化契约测试。
 *
 * 假 knex 测试（authSessionPersistence.test.ts）覆盖组合逻辑；本文件验证真实 SQL 语义：
 * 建表、摘要落库、刷新轮换事务的原子性、撤销跨重启、并发单次使用、过期行处理。
 *
 * 只在能连到本机 PostgreSQL 时运行；连不上时整套诚实跳过（不冒充通过）。
 * 管理员连接默认 postgresql://$USER@127.0.0.1:5432/postgres，
 * 可用 CLAIR_AUTH_PG_TEST_URL 覆盖。每个用例使用随机临时库，结束后删除。
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { createHash, randomBytes } from 'crypto';
import { Client } from 'pg';
import knexFactory, { type Knex } from 'knex';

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

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

describe.skipIf(!pgAvailable)('登录会话持久化（真实 PostgreSQL 契约）', () => {
  const dbName = `clair_auth_contract_${process.pid}_${Date.now()}`;
  let admin: Client;
  let knex: Knex;
  let dbUrl: string;

  async function boot() {
    vi.resetModules();
    process.env.JWT_SECRET = ['clair', 'auth', 'session', 'test', '0123456789abcdef0123456789abcdef'].join('-');
    const auth = await import('../middleware/auth');
    await auth.configureAuthSessionStore(knex);
    return auth;
  }

  beforeAll(async () => {
    if (!/^clair_auth_contract_[0-9]+_[0-9]+$/.test(dbName)) throw new Error('临时库名不合法');
    admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${dbName}"`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${dbName}`;
    dbUrl = url.toString();
    knex = knexFactory({ client: 'pg', connection: dbUrl, pool: { min: 1, max: 4 } });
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
    await knex.raw('DROP TABLE IF EXISTS clair_auth_refresh_tokens, clair_auth_revoked_tokens CASCADE');
    await knex.raw('DROP FUNCTION IF EXISTS clair_fail_refresh_insert() CASCADE');
  });

  it('真实建表、摘要落库、重启后旧 access token 仍被拒、refresh 单次轮换', async () => {
    const first = await boot();
    const refresh1 = await first.generateRefreshToken('user-1', 'a@example.com');
    const rows1 = await knex('clair_auth_refresh_tokens').select('token_hash', 'user_id', 'email');
    expect(rows1).toHaveLength(1);
    expect(rows1[0]).toMatchObject({ token_hash: sha256(refresh1), user_id: 'user-1', email: 'a@example.com' });
    expect(JSON.stringify(rows1)).not.toContain(refresh1);

    const accessToken = first.signAccessToken({ userId: 'user-1', email: 'a@example.com', role: 'user' });
    await first.revokeToken(first.verifyAccessToken(accessToken)!.jti, first.verifyAccessToken(accessToken)!.exp * 1000);

    const second = await boot();
    expect(second.verifyAccessToken(accessToken)).toBeNull();
    const session = await second.consumeRefreshToken(refresh1);
    expect(session).not.toBeNull();
    expect(session!.refreshToken).not.toBe(refresh1);

    const rows2 = await knex('clair_auth_refresh_tokens').select('token_hash');
    expect(rows2).toHaveLength(1);
    expect(rows2[0].token_hash).toBe(sha256(session!.refreshToken));
    expect(rows2.some((r: any) => r.token_hash === sha256(refresh1))).toBe(false);

    const third = await boot();
    expect(await third.consumeRefreshToken(refresh1)).toBeNull();
    expect(await third.consumeRefreshToken(session!.refreshToken)).not.toBeNull();
  }, 20000);

  it('撤销记录的过期时刻 = exp + 1 秒，跨重启生效', async () => {
    const first = await boot();
    const token = first.signAccessToken({ userId: 'user-2', email: 'b@example.com', role: 'user' });
    const payload = first.verifyAccessToken(token)!;
    await first.revokeToken(payload.jti, payload.exp * 1000);

    const row: any = await knex('clair_auth_revoked_tokens')
      .where({ jti: payload.jti })
      .select(knex.raw('(extract(epoch from expires_at) - ?) AS diff', [payload.exp]))
      .first();
    expect(Number(row.diff)).toBe(1);

    const second = await boot();
    expect(second.verifyAccessToken(token)).toBeNull();
    const fresh = second.signAccessToken({ userId: 'user-2', email: 'b@example.com', role: 'user' });
    expect(second.verifyAccessToken(fresh)?.userId).toBe('user-2');
  }, 20000);

  it('并发消费同一 refresh token 只有一方成功，库中只剩胜者的新摘要', async () => {
    const first = await boot();
    const refresh = await first.generateRefreshToken('user-3', 'c@example.com');
    const results = await Promise.all([
      first.consumeRefreshToken(refresh),
      first.consumeRefreshToken(refresh),
    ]);
    const winners = results.filter(Boolean) as NonNullable<(typeof results)[number]>[];
    expect(winners).toHaveLength(1);

    const rows = await knex('clair_auth_refresh_tokens').select('token_hash');
    expect(rows).toHaveLength(1);
    expect(rows[0].token_hash).toBe(sha256(winners[0].refreshToken));
    expect(rows[0].token_hash).not.toBe(sha256(refresh));
  }, 20000);

  it('新 token 插入失败时旧 refresh 行保留，故障恢复后可重试', async () => {
    const first = await boot();
    const refresh = await first.generateRefreshToken('user-4', 'd@example.com');
    await knex.raw(`
      CREATE FUNCTION clair_fail_refresh_insert() RETURNS trigger AS $$
      BEGIN
        RAISE EXCEPTION 'injected refresh insert failure';
      END;
      $$ LANGUAGE plpgsql
    `);
    await knex.raw(`
      CREATE TRIGGER clair_fail_refresh_insert_trg BEFORE INSERT ON clair_auth_refresh_tokens
      FOR EACH ROW EXECUTE FUNCTION clair_fail_refresh_insert()
    `);
    try {
      await expect(first.consumeRefreshToken(refresh)).rejects.toThrow(/injected refresh insert failure/);
      const rows = await knex('clair_auth_refresh_tokens').select('token_hash');
      expect(rows).toHaveLength(1);
      expect(rows[0].token_hash).toBe(sha256(refresh));
    } finally {
      await knex.raw('DROP TRIGGER IF EXISTS clair_fail_refresh_insert_trg ON clair_auth_refresh_tokens');
    }

    const retry = await first.consumeRefreshToken(refresh);
    expect(retry).not.toBeNull();
    const rowsAfter = await knex('clair_auth_refresh_tokens').select('token_hash');
    expect(rowsAfter).toHaveLength(1);
    expect(rowsAfter[0].token_hash).toBe(sha256(retry!.refreshToken));
  }, 20000);

  it('过期 refresh 行被拒并删除，不产生新行', async () => {
    const first = await boot();
    const refresh = await first.generateRefreshToken('user-5', 'e@example.com');
    await knex('clair_auth_refresh_tokens').update({ expires_at: new Date(Date.now() - 1000) });
    expect(await first.consumeRefreshToken(refresh)).toBeNull();
    expect(await knex('clair_auth_refresh_tokens').count({ n: '*' }).first()).toMatchObject({ n: '0' });
  }, 20000);
});
