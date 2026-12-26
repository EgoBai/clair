/**
 * M1 真实 PostgreSQL 契约。只在回环管理库新建随机库，两个 Node 进程分别从
 * index.ts 启动，使用独立连接池。显式指定测试库却连接失败时必须报错。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { devNull } from 'node:os';
import { resolve } from 'node:path';
import bcrypt from 'bcryptjs';
import { Client } from 'pg';
import knexModule, { type Knex } from 'knex';
import request from 'supertest';

// 与 db/Database.ts 使用相同的 knex 3.x 工厂签名。
const knexFactory = knexModule as unknown as (config: Knex.Config) => Knex;
const explicitUrl = process.env.CLAIR_AUTH_PG_TEST_URL;
const adminUrl = new URL(explicitUrl ??
  `postgresql://${encodeURIComponent(process.env.USER ?? 'ego_bai')}@127.0.0.1:5432/postgres`);
if (!['postgres:', 'postgresql:'].includes(adminUrl.protocol) || adminUrl.hostname !== '127.0.0.1'
  || !adminUrl.port || adminUrl.pathname !== '/postgres' || adminUrl.search || adminUrl.hash) {
  throw Error('M1 只接受显式回环地址、端口和 postgres 管理库，不允许连接参数覆盖');
}

const pgAvailable = await (async () => {
  const client = new Client({ connectionString: adminUrl.href, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    await client.query('SELECT 1');
    return true;
  } catch (error) {
    if (explicitUrl) throw error;
    return false;
  } finally {
    await client.end();
  }
})();

// 只附加进程标识和启动回执。实际路由、登录、限流与数据库装配均经过生产入口。
const boot = `
  process.once('disconnect', () => process.exit(1));
  require('./src/index.ts');
  const { httpServer } = require('./src/app.ts');
  httpServer.prependListener('request', (_, res) => res.setHeader('X-M1-Pid', process.pid));
  httpServer.once('listening', async () => {
    const db = require('./src/db/dbFactory.ts').getDb();
    const { rows } = await db.connection.raw('SELECT current_database() AS name, pg_backend_pid() AS session');
    process.send({ ...httpServer.address(), pid: process.pid, ...rows[0],
      auth: require('./src/db/authTokenStore.ts').authTokenStoreConfigured(),
      rate: require('./src/db/rateLimitStore.ts').rateLimitStoreConfigured() });
  });
`;

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const closed = once(child, 'exit');
  child.kill('SIGTERM');
  await closed;
}

describe.skipIf(!pgAvailable)('M1 · 真实 PostgreSQL 多实例撤销与共享限流契约', () => {
  const dbName = `clair_m1_contract_${randomBytes(10).toString('hex')}`;
  const dbUrl = new URL('/' + dbName, adminUrl);
  const secret = randomBytes(48).toString('hex');
  const password = randomBytes(16).toString('hex');
  const children: ChildProcess[] = [];
  const admin = new Client({ connectionString: adminUrl.href });
  let created = false;
  let knex: Knex;
  let a: request.Agent;
  let b: request.Agent;

  async function start() {
    const child = spawn(process.execPath, ['--import', 'tsx', '--eval', boot], {
      cwd: resolve(__dirname, '../..'),
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      env: {
        NODE_ENV: 'test', HOST: '127.0.0.1', PORT: '0', CLAIR_SYNC_MODE: 'off',
        DOTENV_CONFIG_PATH: devNull, DATABASE_URL: dbUrl.href, JWT_SECRET: secret,
      },
    });
    children.push(child);
    let errors = '';
    child.stderr?.on('data', chunk => { errors = (errors + chunk).slice(-1000); });
    const [ready] = await Promise.race([
      once(child, 'message', { signal: AbortSignal.timeout(15_000) }),
      once(child, 'exit').then(([code]) => { throw Error(`M1 进程提前退出 (${code}) ${errors}`); }),
    ]);
    expect(ready).toMatchObject({ pid: child.pid, name: dbName, address: '127.0.0.1' });
    expect(ready.port).toBeGreaterThan(0);
    expect(ready.session).toBeGreaterThan(0);
    const api = request.agent(`http://127.0.0.1:${ready.port}`).use((req: request.Test) => {
      req.expect('x-m1-pid', String(child.pid));
    });
    return { api, ready, child };
  }

  beforeAll(async () => {
    await admin.connect();
    await admin.query(`CREATE DATABASE "${dbName}"`);
    created = true;
    knex = knexFactory({ client: 'pg', connection: dbUrl.href, pool: { min: 1, max: 4 } });
    const target = await knex.raw('SELECT current_database() AS name, host(inet_server_addr()) AS address');
    expect(target.rows[0]).toEqual({ name: dbName, address: '127.0.0.1' });
    await knex.raw(await readFile(resolve(__dirname, '../db/migrations/006_users.sql'), 'utf8'));
    await knex('users').insert(['alice', 'bob'].map(id => ({
      id, email: `${id}@example.test`, nickname: id, password_hash: bcrypt.hashSync(password, 4),
    })));

    const first = await start();
    const second = await start();
    for (const server of [first, second]) {
      expect(server.ready).toMatchObject({ auth: true, rate: true });
    }
    for (const field of ['pid', 'port', 'session']) {
      expect(first.ready[field]).not.toBe(second.ready[field]);
    }
    process.stdout.write(`M1 双进程 ${JSON.stringify([first.ready, second.ready])}\n`);
    a = first.api;
    b = second.api;
  }, 40_000);

  afterAll(async () => {
    try {
      await Promise.all(children.map(stop));
      if (knex) await knex.destroy();
      if (created) await admin.query(`DROP DATABASE "${dbName}"`);
    } finally {
      await admin.end();
    }
  }, 20_000);

  beforeEach(async () => {
    await knex('clair_rate_limits').del();
    await knex('clair_account_assets').del();
  });

  async function login(api: request.Agent, id = 'alice'): Promise<string> {
    const res = await api.post('/api/user/login').send({ email: `${id}@example.test`, password }).expect(200);
    expect(res.body.data.user.id).toBe(id);
    expect(typeof res.body.data.accessToken).toBe('string');
    return res.body.data.accessToken;
  }

  const write = (api: request.Agent, token: string, target: string) =>
    api.post('/api/user/history').auth(token, { type: 'bearer' }).send({ type: 'stock_view', target });
  const activity = () => knex('clair_account_assets').where({ collection: 'activity' })
    .select('owner_id', 'version', 'payload').orderBy('owner_id');

  it.each(['/api/user/logout', '/api/auth/logout'])('A 在 %s 登出后 B 立即拒绝旧令牌，其他会话与另一账号仍正常', async path => {
    const token = await login(a);
    const other = await login(b);
    const bob = await login(a, 'bob');
    await write(b, token, 'before').expect(200);
    const original = await activity();
    expect(original).toMatchObject([{ owner_id: 'alice', payload: [{ userId: 'alice', target: 'before' }] }]);

    await a.post(path).auth(token, { type: 'bearer' }).expect(200);
    if (path === '/api/auth/logout') {
      // 先走通用鉴权，避免用户路由先查库后写入 B 的本机撤销缓存。
      const blocked = await b.get('/api/search/history').auth(token, { type: 'bearer' }).expect(401);
      expect(blocked.body.code).toBe('TOKEN_EXPIRED');
    }
    await write(b, token, 'revoked').expect(401);
    expect(await activity()).toEqual(original);
    await write(a, other, 'still-active').expect(200);
    await write(b, bob, 'bob-only').expect(200);
    expect(await activity()).toMatchObject([
      { owner_id: 'alice', payload: [{ target: 'still-active' }, { target: 'before' }] },
      { owner_id: 'bob', payload: [{ userId: 'bob', target: 'bob-only' }] },
    ]);
  });

  it('撤销表只读时注销不能假成功，恢复后同一令牌可重试并立即在 B 失效', async () => {
    const token = await login(a);
    const logout = () => a.post('/api/auth/logout').auth(token, { type: 'bearer' });
    const revoked = () => knex('clair_auth_revoked_tokens').orderBy('jti').pluck('jti');
    const before = await revoked();
    // 只阻止新增撤销行，保留两端的正常读取。
    await knex.raw('ALTER TABLE clair_auth_revoked_tokens ADD CONSTRAINT m1_no_insert CHECK (false) NOT VALID');
    try {
      const failure = await logout().expect(503);
      expect(failure.body.code).toBe('SERVICE_UNAVAILABLE');
      expect(await revoked()).toEqual(before);
      await b.get('/api/user/profile').auth(token, { type: 'bearer' }).expect(200);
    } finally {
      await knex.raw('ALTER TABLE clair_auth_revoked_tokens DROP CONSTRAINT m1_no_insert');
    }
    await logout().expect(200);
    await write(b, token, 'revoked').expect(401);
    expect(await revoked()).toHaveLength(before.length + 1);
    expect(await activity()).toEqual([]);
  });

  it('同账号不同令牌跨进程抢最后一份额度仅一次成功，同 IP 另一账号仍有独立额度', async () => {
    const first = await login(a);
    const second = await login(b);
    const bob = await login(b, 'bob');
    // 无 symbol 的本地知识库检索只读本地语料，不触发行情采集或模型调用。
    const search = (api: request.Agent, token: string) => api.get('/api/ai/knowledge-search?q=m1')
      .auth(token, { type: 'bearer' }).expect('X-RateLimit-Limit', '30');
    for (let i = 1; i < 30; i++) {
      const hit = i % 2 ? search(a, first) : search(b, second);
      const res = await hit.expect(200).expect('X-RateLimit-Remaining', String(30 - i));
      expect(res.body.data.marketData).toBe('not_requested');
    }
    const last = await Promise.all([search(a, first), search(b, second)]);
    expect(last.map(res => res.status).sort()).toEqual([200, 429]);
    await search(a, second).expect(429).expect('Retry-After', /^\d+$/);
    await search(b, first).expect(429);
    await search(a, bob).expect(200).expect('X-RateLimit-Remaining', '29');
    expect(await knex('clair_rate_limits').whereLike('bucket_key', 'ai:%')
      .select('bucket_key', 'count').orderBy('bucket_key')).toEqual([
      { bucket_key: 'ai:u:alice', count: 33 }, { bucket_key: 'ai:u:bob', count: 1 },
    ]);
  }, 20_000);

  it('全局 IP 额度用尽后换进程仍拒绝写入，原历史和版本不变', async () => {
    const token = await login(a);
    const bucket = knex('clair_rate_limits').where({ bucket_key: 'api:127.0.0.1' });
    expect(await bucket.update({ count: 119 })).toBe(1);
    await write(a, token, 'last').expect(200).expect('X-RateLimit-Remaining', '0');
    const original = await activity();
    expect(original).toMatchObject([{ owner_id: 'alice', payload: [{ target: 'last' }] }]);
    await write(b, token, 'over').expect(429).expect('X-RateLimit-Limit', '120');
    expect(await activity()).toEqual(original);
  });

  it.each(['clair_auth_revoked_tokens', 'clair_rate_limits'])(
    '%s 不可用时两端均拒写，恢复后同一令牌可继续写入',
    async table => {
      const token = await login(a);
      await write(b, token, 'before').expect(200);
      const original = await activity();
      expect(original).toHaveLength(1);
      await knex.schema.renameTable(table, 'm1_unavailable');
      try {
        for (const api of [a, b]) {
          const res = await write(api, token, 'outage');
          expect.soft(res.status).toBe(503);
          expect.soft(res.body).toMatchObject({ success: false, code: 'SERVICE_UNAVAILABLE' });
          expect.soft(JSON.stringify(res.body)).not.toContain(table);
          expect.soft(await activity()).toEqual(original);
        }
      } finally {
        await knex.schema.renameTable('m1_unavailable', table);
      }
      await write(b, token, 'recovered').expect(200);
      expect(await activity()).toMatchObject([
        { owner_id: 'alice', payload: [{ target: 'recovered' }, { target: 'before' }] },
      ]);
    },
  );

  it.each([
    ['clair_auth_revoked_tokens', 'jti'],
    ['clair_rate_limits', 'reset_at'],
  ])('已配置 PG 但 %s 启动装配失败，不能切回内存放行设置写入', async (table, column) => {
    const token = await login(a);
    const profile = await a.get('/api/user/profile').auth(token, { type: 'bearer' }).expect(200);
    const theme = profile.body.data.settings.theme === 'dark' ? 'light' : 'dark';
    const change = (api: request.Agent) => api.put('/api/user/settings').auth(token, { type: 'bearer' })
      .set('If-Match', profile.headers.etag).send({ theme });
    const settings = () => knex('users').where({ id: 'alice' }).first('settings');
    const original = await settings();
    // 分别让撤销回载和限流索引创建失败。保留可写的 users 表，核对真实副作用。
    const rate = table === 'clair_rate_limits';
    await knex.raw('ALTER TABLE ?? RENAME COLUMN ?? TO m1_unavailable', [table, column]);
    try {
      if (rate) await knex.raw('ALTER INDEX idx_clair_rate_limits_reset RENAME TO m1_old_index');
      const failed = await start();
      expect(failed.ready).toMatchObject({ auth: false, rate: false });
      const res = await change(failed.api);
      expect.soft(res.status).toBe(503);
      expect.soft(res.body.code).toBe('SERVICE_UNAVAILABLE');
      expect.soft(await settings()).toEqual(original);
      await stop(failed.child);
    } finally {
      await knex.raw('ALTER TABLE ?? RENAME COLUMN m1_unavailable TO ??', [table, column]);
      if (rate) await knex.raw('ALTER INDEX m1_old_index RENAME TO idx_clair_rate_limits_reset');
    }
    const restored = await start();
    expect(restored.ready).toMatchObject({ auth: true, rate: true });
    await change(restored.api).expect(200);
    expect(await settings()).toMatchObject({ settings: { theme } });
    await stop(restored.child);
  }, 40_000);

  it('共享限流表在窗口到期后重置', async () => {
    const { configureRateLimitStore, consumeSharedRateLimit } = await import('../db/rateLimitStore');
    await configureRateLimitStore(knex);
    try {
      const now = Date.now();
      expect((await consumeSharedRateLimit('pg-window:1', 50, now)).count).toBe(1);
      expect((await consumeSharedRateLimit('pg-window:1', 50, now + 10)).count).toBe(2);
      expect((await consumeSharedRateLimit('pg-window:1', 50, now + 50)).count).toBe(1);
    } finally {
      await configureRateLimitStore(undefined);
    }
  });

  it('configureAccountAssets 一并装配会话与限流表', async () => {
    const { configureAccountAssets } = await import('../db/accountAssets');
    const { authTokenStoreConfigured } = await import('../db/authTokenStore');
    const { rateLimitStoreConfigured } = await import('../db/rateLimitStore');
    await configureAccountAssets(knex);
    try {
      expect(authTokenStoreConfigured()).toBe(true);
      expect(rateLimitStoreConfigured()).toBe(true);
    } finally {
      await configureAccountAssets(undefined);
    }
  });
});
