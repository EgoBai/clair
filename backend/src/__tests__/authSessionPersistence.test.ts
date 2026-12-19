/**
 * 登录会话持久化（N1-4）— 契约测试
 * ============================================================================
 * 守护的行为：
 *   1. 接入持久化后，刷新令牌落库（只存摘要）；模拟进程重启（vi.resetModules + 重新
 *      configure）后，旧 refreshToken 仍可续期，且旧令牌单次使用后立即失效；
 *   2. 登出撤销的 jti 落库；重启后旧 accessToken 仍被 verifyAccessToken 拒绝，
 *      未被撤销的令牌照常有效；
 *   3. revokeAllUserTokens 删除某用户的全部刷新令牌，重启后依然生效；
 *   4. /api/auth/refresh、/api/auth/logout 处理器保持原有状态码与错误码语义；
 *   5. 未配置连接时退回进程内存（测试/降级态既有行为不变，重启即丢）；
 *   6. 真实启动装配点 configureAccountAssets 会把同一连接接入登录会话存储。
 *
 * 持久化层用内存假 knex 验证（无外部依赖，可重复运行）；真实 PostgreSQL +
 * 真实进程重启的验收见交付说明中的一次性复验记录。
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { createHash } from 'node:crypto';

process.env.JWT_SECRET = ['clair', 'auth', 'session', 'test', '0123456789abcdef0123456789abcdef'].join('-');

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

interface FakeRefreshRow {
  token_hash: string;
  user_id: string;
  email: string;
  expires_at: Date;
}
interface FakeRevokedRow {
  jti: string;
  revoked_at: Date;
  expires_at: Date;
}

interface FakeFaults {
  failRefreshInsert?: boolean;
  failRevokedInsert?: boolean;
  failRevokedSelect?: boolean;
}

/** 最小 knex 假实现：只覆盖 authTokenStore 与 configureAccountAssets 用到的语句。 */
function createFakeKnex(faults: FakeFaults = {}) {
  const refresh = new Map<string, FakeRefreshRow>();
  const revoked = new Map<string, FakeRevokedRow>();
  const rawCalls: string[] = [];

  const compare = (actual: unknown, op: string, target: unknown): boolean => {
    const a = actual instanceof Date ? actual.getTime() : (actual as number);
    const b = target instanceof Date ? target.getTime() : (target as number);
    if (op === '=') return a === b;
    if (op === '>') return a > b;
    if (op === '<') return a < b;
    throw new Error(`fake knex: unsupported operator ${op}`);
  };

  const pick = (row: Record<string, unknown>, cols: string[] | null) => {
    if (!cols) return { ...row };
    const out: Record<string, unknown> = {};
    for (const col of cols) out[col] = row[col];
    return out;
  };

  const table = (name: 'clair_auth_refresh_tokens' | 'clair_auth_revoked_tokens') => {
    const store: Map<string, Record<string, unknown>> =
      name === 'clair_auth_refresh_tokens' ? refresh : revoked;
    const wheres: Array<[string, string, unknown]> = [];
    let action: 'select' | 'delete' = 'select';
    let selected: string[] | null = null;
    let returning: string[] | null = null;

    const matches = (row: Record<string, unknown>) =>
      wheres.every(([col, op, value]) => compare(row[col], op, value));

    const execute = () => {
      if (action === 'delete') {
        const removed: Record<string, unknown>[] = [];
        for (const [key, row] of [...store]) {
          if (matches(row)) {
            store.delete(key);
            removed.push(row);
          }
        }
        return returning ? removed.map((row) => pick(row, returning)) : removed.length;
      }
      if (name === 'clair_auth_revoked_tokens' && faults.failRevokedSelect) {
        throw new Error('injected revoked select failure');
      }
      const found = [...store.values()].filter(matches);
      return found.map((row) => pick(row, selected));
    };

    const query: Record<string, unknown> = {
      where(a: unknown, b?: unknown, c?: unknown) {
        if (a && typeof a === 'object') {
          for (const key of Object.keys(a as Record<string, unknown>)) {
            wheres.push([key, '=', (a as Record<string, unknown>)[key]]);
          }
        } else {
          wheres.push([String(a), String(b), c]);
        }
        return query;
      },
      select(...cols: string[]) {
        selected = cols.flat();
        return query;
      },
      del() {
        action = 'delete';
        return query;
      },
      returning(...cols: string[]) {
        returning = cols.flat();
        return query;
      },
      then(resolve: (value: unknown) => unknown, reject: (reason: unknown) => unknown) {
        Promise.resolve().then(execute).then(resolve, reject);
      },
    };
    return query;
  };

  const knex = ((name: string) => {
    if (name !== 'clair_auth_refresh_tokens' && name !== 'clair_auth_revoked_tokens') {
      throw new Error(`fake knex: unexpected table ${name}`);
    }
    const store: Map<string, Record<string, unknown>> =
      name === 'clair_auth_refresh_tokens' ? refresh : revoked;
    return {
      ...(table as (n: typeof name) => Record<string, unknown>)(name),
      insert(row: Record<string, unknown>) {
        const key = String(name === 'clair_auth_refresh_tokens' ? row.token_hash : row.jti);
        const insertion: Promise<void> & { onConflict?: (...args: unknown[]) => unknown } = Promise.resolve().then(() => {
          if (name === 'clair_auth_refresh_tokens' && faults.failRefreshInsert) {
            throw new Error('injected refresh insert failure');
          }
          if (name === 'clair_auth_revoked_tokens' && faults.failRevokedInsert) {
            throw new Error('injected revoked insert failure');
          }
          // on conflict do nothing：已存在同主键记录时保持第一条
          if (!store.has(key)) {
            const normalized: Record<string, unknown> = { ...row };
            if (typeof normalized.expires_at === 'number') normalized.expires_at = new Date(normalized.expires_at);
            if (typeof normalized.revoked_at === 'number') normalized.revoked_at = new Date(normalized.revoked_at);
            store.set(key, normalized);
          }
        });
        insertion.onConflict = () => ({ ignore: () => insertion });
        return insertion;
      },
    };
  }) as unknown as {
    (name: string): Record<string, unknown>;
    raw: (sql: string) => Promise<{ rows: unknown[] }>;
    transaction: (fn: (trx: unknown) => Promise<unknown>) => Promise<unknown>;
  };
  knex.transaction = async (fn) => {
    const refreshSnapshot = new Map([...refresh].map(([k, v]) => [k, { ...v }] as const));
    const revokedSnapshot = new Map([...revoked].map(([k, v]) => [k, { ...v }] as const));
    try {
      return await fn(knex);
    } catch (error) {
      refresh.clear();
      for (const [k, v] of refreshSnapshot) refresh.set(k, v);
      revoked.clear();
      for (const [k, v] of revokedSnapshot) revoked.set(k, v);
      throw error;
    }
  };
  knex.raw = async (sql: string) => {
    rawCalls.push(sql);
    if (sql.includes('current_database()')) {
      return { rows: [{ name: 'clair_auth_test', address: null }] };
    }
    return { rows: [] };
  };

  return { knex, refresh, revoked, rawCalls };
}

interface AuthModule {
  configureAuthSessionStore: (connection?: unknown) => Promise<void>;
  generateRefreshToken: (userId: string, email: string) => Promise<string>;
  consumeRefreshToken: (token: string) => Promise<{ accessToken: string; refreshToken: string; userId: string; email: string } | null>;
  revokeToken: (jti: string, expiresAt?: number) => Promise<void>;
  revokeAllUserTokens: (userId: string) => Promise<number>;
  signAccessToken: (payload: { sub: string; email: string }) => string;
  verifyAccessToken: (token: string) => { sub: string; email: string; jti?: string; exp?: number } | null;
  handleTokenRefresh: (req: unknown, res: unknown) => Promise<void>;
  handleLogout: (req: unknown, res: unknown) => Promise<void>;
}

/** 模拟一次进程启动：全新模块实例（旧内存表清空），用同一个底层数据库重新装配。 */
async function boot(connection: unknown): Promise<AuthModule> {
  vi.resetModules();
  const auth = (await import('../middleware/auth')) as unknown as AuthModule;
  await auth.configureAuthSessionStore(connection);
  return auth;
}

function makeRes() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(payload: unknown) {
      res.body = payload;
      return res;
    },
  };
  return res;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('登录会话持久化（N1-4）', () => {
  it('重启后刷新令牌仍可续期，只存摘要，且旧刷新令牌单次使用后立即失效', async () => {
    const fake = createFakeKnex();
    const first = await boot(fake.knex);
    const r1 = await first.generateRefreshToken('user_1', 'a@example.com');

    // 落库的是摘要，不是明文；重启前库里已有记录
    expect(fake.refresh.size).toBe(1);
    expect(fake.refresh.has(sha256(r1))).toBe(true);
    expect(fake.refresh.has(r1)).toBe(false);

    // 重启：新模块实例从同一数据库读取
    const second = await boot(fake.knex);
    const renewed = await second.consumeRefreshToken(r1);
    expect(renewed).not.toBeNull();
    expect(renewed!.userId).toBe('user_1');
    expect(renewed!.email).toBe('a@example.com');
    expect(renewed!.refreshToken).not.toBe(r1);
    expect(second.verifyAccessToken(renewed!.accessToken)?.sub).toBe('user_1');

    // 再重启：旧刷新令牌已被消费，必须拒绝；续期得到的新令牌仍可用
    const third = await boot(fake.knex);
    expect(await third.consumeRefreshToken(r1)).toBeNull();
    const chained = await third.consumeRefreshToken(renewed!.refreshToken);
    expect(chained?.userId).toBe('user_1');
  });

  it('重启后旧 jti 仍被拒绝，未撤销的访问令牌照常有效', async () => {
    const fake = createFakeKnex();
    const first = await boot(fake.knex);
    const revokedAccess = first.signAccessToken({ sub: 'user_2', email: 'b@example.com' });
    const payload = first.verifyAccessToken(revokedAccess)!;
    expect(payload.jti).toBeTruthy();
    await first.revokeToken(payload.jti!, payload.exp! * 1000);
    expect(first.verifyAccessToken(revokedAccess)).toBeNull();
    expect(fake.revoked.has(payload.jti!)).toBe(true);

    // 重启后，内存撤销表从数据库重新载入
    const second = await boot(fake.knex);
    expect(second.verifyAccessToken(revokedAccess)).toBeNull();

    const fresh = second.signAccessToken({ sub: 'user_2', email: 'b@example.com' });
    expect(second.verifyAccessToken(fresh)?.sub).toBe('user_2');
  });

  it('revokeAllUserTokens 删除该用户全部刷新令牌，且重启后仍生效', async () => {
    const fake = createFakeKnex();
    const first = await boot(fake.knex);
    const a1 = await first.generateRefreshToken('user_a', 'a@example.com');
    const a2 = await first.generateRefreshToken('user_a', 'a@example.com');
    const b1 = await first.generateRefreshToken('user_b', 'b@example.com');

    expect(await first.revokeAllUserTokens('user_a')).toBe(2);

    const second = await boot(fake.knex);
    expect(await second.consumeRefreshToken(a1)).toBeNull();
    expect(await second.consumeRefreshToken(a2)).toBeNull();
    expect((await second.consumeRefreshToken(b1))?.userId).toBe('user_b');
  });

  it('过期的刷新令牌被拒绝并移除记录', async () => {
    const fake = createFakeKnex();
    const first = await boot(fake.knex);
    const r1 = await first.generateRefreshToken('user_t', 't@example.com');
    const later = Date.now() + 8 * 24 * 60 * 60 * 1000;
    vi.spyOn(Date, 'now').mockReturnValue(later);

    const second = await boot(fake.knex);
    expect(await second.consumeRefreshToken(r1)).toBeNull();
    expect(fake.refresh.size).toBe(0);
  });

  it('HTTP 处理器：refresh 保持状态码/错误码语义，logout 撤销在重启后仍有效', async () => {
    const fake = createFakeKnex();
    const first = await boot(fake.knex);
    const r1 = await first.generateRefreshToken('user_h', 'h@example.com');

    const missingRes = makeRes();
    await first.handleTokenRefresh({ body: {} }, missingRes);
    expect(missingRes.statusCode).toBe(400);
    expect((missingRes.body as { code: string }).code).toBe('VALIDATION_ERROR');

    const invalidRes = makeRes();
    await first.handleTokenRefresh({ body: { refreshToken: 'not-a-real-token' } }, invalidRes);
    expect(invalidRes.statusCode).toBe(401);
    expect((invalidRes.body as { code: string }).code).toBe('REFRESH_TOKEN_INVALID');

    // 重启后用落库的刷新令牌走 /api/auth/refresh
    const second = await boot(fake.knex);
    const okRes = makeRes();
    await second.handleTokenRefresh({ body: { refreshToken: r1 } }, okRes);
    expect(okRes.statusCode).toBe(200);
    const data = (okRes.body as { success: boolean; data: { accessToken: string; refreshToken: string; expiresIn: number } }).data;
    expect((okRes.body as { success: boolean }).success).toBe(true);
    expect(data.expiresIn).toBe(900);
    expect(second.verifyAccessToken(data.accessToken)?.sub).toBe('user_h');

    // 登出：走 /api/auth/logout 处理器撤销 jti；重启后同一 accessToken 仍被拒
    const logoutRes = makeRes();
    await second.handleLogout(
      { tokenPayload: second.verifyAccessToken(data.accessToken) },
      logoutRes,
    );
    expect(logoutRes.statusCode).toBe(200);
    expect(second.verifyAccessToken(data.accessToken)).toBeNull();

    const third = await boot(fake.knex);
    expect(third.verifyAccessToken(data.accessToken)).toBeNull();
    // 登出只撤销当前访问令牌，刷新令牌语义不变
    expect((await third.consumeRefreshToken(data.refreshToken))?.userId).toBe('user_h');
  });

  it('未配置持久化时退回进程内存（既有降级语义不变）', async () => {
    vi.resetModules();
    const auth = (await import('../middleware/auth')) as unknown as AuthModule;
    const token = await auth.generateRefreshToken('user_mem', 'm@example.com');
    const accessToken = auth.signAccessToken({ sub: 'user_mem', email: 'm@example.com' });
    const payload = auth.verifyAccessToken(accessToken)!;
    await auth.revokeToken(payload.jti!, payload.exp! * 1000);

    // 同一进程内有效
    const consumed = await auth.consumeRefreshToken(token);
    expect(consumed?.userId).toBe('user_mem');
    expect(auth.verifyAccessToken(accessToken)).toBeNull();

    // 模拟重启（未配置任何持久化连接）：内存状态清空，刷新令牌丢失
    vi.resetModules();
    const restarted = (await import('../middleware/auth')) as unknown as AuthModule;
    expect(await restarted.consumeRefreshToken(token)).toBeNull();
  });

  it('登出撤销先落库后写内存：落库失败时如实报错、令牌不被假撤销，恢复后可重试并跨重启生效', async () => {
    const faults: FakeFaults = { failRevokedInsert: true };
    const fake = createFakeKnex(faults);
    const first = await boot(fake.knex);
    const accessToken = first.signAccessToken({ sub: 'user_f', email: 'f@example.com' });
    const payload = first.verifyAccessToken(accessToken)!;

    await expect(first.revokeToken(payload.jti!, payload.exp! * 1000 + 1000)).rejects.toThrow('injected revoked insert failure');
    // 内存未被污染：令牌仍有效，且库里没有撤销记录
    expect(first.verifyAccessToken(accessToken)?.sub).toBe('user_f');
    expect(fake.revoked.size).toBe(0);

    // 存储恢复后重试成功：撤销立即生效并落库
    faults.failRevokedInsert = false;
    await first.revokeToken(payload.jti!, payload.exp! * 1000 + 1000);
    expect(first.verifyAccessToken(accessToken)).toBeNull();
    expect(fake.revoked.has(payload.jti!)).toBe(true);

    // 重启后仍拒绝
    const second = await boot(fake.knex);
    expect(second.verifyAccessToken(accessToken)).toBeNull();
  });

  it('HTTP 处理器在存储故障时返回 503（不泄露 SQL），而非 404/401 误导', async () => {
    const faults: FakeFaults = { failRevokedInsert: true, failRefreshInsert: false };
    const fake = createFakeKnex(faults);
    const first = await boot(fake.knex);
    const accessToken = first.signAccessToken({ sub: 'user_e', email: 'e@example.com' });
    const payload = first.verifyAccessToken(accessToken)!;
    const refreshToken = await first.generateRefreshToken('user_e', 'e@example.com');
    faults.failRefreshInsert = true;

    // 登出写库失败 → 503，令牌仍有效，可重试
    const logoutRes = makeRes();
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    await first.handleLogout({ tokenPayload: payload }, logoutRes);
    expect(logoutRes.statusCode).toBe(503);
    expect((logoutRes.body as { code: string }).code).toBe('SERVICE_UNAVAILABLE');
    expect(JSON.stringify(logoutRes.body)).not.toContain('injected');
    expect(first.verifyAccessToken(accessToken)?.sub).toBe('user_e');

    // refresh 轮换写入新行失败 → 503，事务回滚保住了旧令牌
    const refreshRes = makeRes();
    await first.handleTokenRefresh({ body: { refreshToken } }, refreshRes);
    expect(refreshRes.statusCode).toBe(503);
    expect((refreshRes.body as { code: string }).code).toBe('SERVICE_UNAVAILABLE');
    expect(JSON.stringify(refreshRes.body)).not.toContain('injected');
    expect(fake.refresh.has(sha256(refreshToken))).toBe(true);

    // 存储恢复后：同一刷新令牌可重试成功，登出也可重试成功
    faults.failRevokedInsert = false;
    faults.failRefreshInsert = false;
    const retryRes = makeRes();
    await first.handleTokenRefresh({ body: { refreshToken } }, retryRes);
    expect(retryRes.statusCode).toBe(200);
    const retryLogout = makeRes();
    await first.handleLogout({ tokenPayload: payload }, retryLogout);
    expect(retryLogout.statusCode).toBe(200);
    expect(first.verifyAccessToken(accessToken)).toBeNull();
    errorSpy.mockRestore();
  });

  it('重启回载撤销记录失败时不留下半装配：会话存储保持未配置', async () => {
    const faults: FakeFaults = { failRevokedSelect: true };
    const fake = createFakeKnex(faults);
    vi.resetModules();
    const auth = (await import('../middleware/auth')) as unknown as AuthModule;
    await expect(auth.configureAuthSessionStore(fake.knex)).rejects.toThrow('injected revoked select failure');
    // 半装配的话这里会写进 fake.refresh；未配置则应退回进程内存
    await auth.generateRefreshToken('user_h', 'h@example.com');
    expect(fake.refresh.size).toBe(0);

    // 故障恢复后重新装配即可正常持久化
    faults.failRevokedSelect = false;
    await auth.configureAuthSessionStore(fake.knex);
    const token = await auth.generateRefreshToken('user_h', 'h@example.com');
    expect(fake.refresh.has(sha256(token))).toBe(true);
  });

  it('configureAccountAssets 会把同一连接接入登录会话存储', async () => {
    const fake = createFakeKnex();
    vi.resetModules();
    const accountAssets = await import('../db/accountAssets');
    await accountAssets.configureAccountAssets(fake.knex as never);
    const auth = (await import('../middleware/auth')) as unknown as AuthModule;

    // 账号资产存储已就绪，登录会话也写入同一底层数据
    expect(accountAssets.assetStorage('仅内存')).not.toBe('仅内存');
    const token = await auth.generateRefreshToken('user_w', 'w@example.com');
    expect(fake.refresh.get(sha256(token))?.user_id).toBe('user_w');
    expect(fake.rawCalls.some((sql) => sql.includes('clair_auth_refresh_tokens'))).toBe(true);
    expect(fake.rawCalls.some((sql) => sql.includes('clair_auth_revoked_tokens'))).toBe(true);
  });
});
