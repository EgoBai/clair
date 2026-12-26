/**
 * 登录会话持久化存储（N1-4）
 * ============================================================================
 * 把两类此前只存在进程内存里的登录状态落到本机 PostgreSQL：
 *   1. 刷新令牌（存 SHA-256 摘要，不存明文；单次使用：旧去新来在同一事务内原子轮换）；
 *   2. 已登出访问令牌的 jti 撤销记录（带过期时间，过期即可清理）。
 *
 * 接线：只由 `configureAuthTokenStore(knex)` 显式开启（真实入口是
 * `db/accountAssets.ts#configureAccountAssets` 的启动装配）。未配置时不访问数据库，
 * 调用方（middleware/auth.ts）退回进程内存实现——既保持测试环境行为不变，
 * 也让降级态如实退回内存而不是假装持久化。
 *
 * 表结构在配置时用 `CREATE TABLE IF NOT EXISTS` 幂等创建，独立于业务迁移文件，
 * 避免改动与他方共享的迁移序列。
 */

import type { Knex } from 'knex';
import { createHash } from 'node:crypto';

export interface RefreshTokenRecord {
  userId: string;
  email: string;
  /** 过期时刻（毫秒时间戳） */
  expiresAt: number;
}

let connection: Knex | undefined;

/** 是否已接入持久化存储（false = 进程内存模式）。 */
export function authTokenStoreConfigured(): boolean {
  return !!connection;
}

/** 刷新令牌只存摘要：数据库泄漏不等于令牌泄漏。 */
export function hashRefreshToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

const CREATE_REFRESH_TABLE = `CREATE TABLE IF NOT EXISTS clair_auth_refresh_tokens (
  token_hash text PRIMARY KEY,
  user_id text NOT NULL,
  email text NOT NULL DEFAULT '',
  expires_at timestamptz NOT NULL
)`;
const CREATE_REFRESH_INDEX =
  'CREATE INDEX IF NOT EXISTS idx_clair_auth_refresh_tokens_user ON clair_auth_refresh_tokens (user_id)';
const CREATE_REVOKED_TABLE = `CREATE TABLE IF NOT EXISTS clair_auth_revoked_tokens (
  jti text PRIMARY KEY,
  revoked_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL
)`;
const CREATE_REVOKED_INDEX =
  'CREATE INDEX IF NOT EXISTS idx_clair_auth_revoked_tokens_expires ON clair_auth_revoked_tokens (expires_at)';

/**
 * 配置登录会话存储。传连接 = 开启持久化并建表；不传 = 关闭（退回内存）。
 * 建表失败时不保留连接，调用方按降级处理。
 */
export async function configureAuthTokenStore(knex?: Knex): Promise<void> {
  connection = undefined;
  if (!knex) return;
  await knex.raw(CREATE_REFRESH_TABLE);
  await knex.raw(CREATE_REFRESH_INDEX);
  await knex.raw(CREATE_REVOKED_TABLE);
  await knex.raw(CREATE_REVOKED_INDEX);
  connection = knex;
}

/** 写入一条刷新令牌记录（明文 token 只在调用方内存里，落库的是摘要）。 */
export async function persistRefreshToken(
  token: string,
  record: RefreshTokenRecord,
  executor?: Knex | Knex.Transaction,
): Promise<void> {
  const db = executor ?? connection;
  if (!db) return;
  await db('clair_auth_refresh_tokens').insert({
    token_hash: hashRefreshToken(token),
    user_id: record.userId,
    email: record.email,
    expires_at: new Date(record.expiresAt),
  });
}

/**
 * 原子轮换刷新令牌（单次使用 + 旧去新来在同一事务内）。
 * - `DELETE ... RETURNING` 由数据库保证并发下只有一个请求拿到这一行；
 * - 拿到旧行后在**同一事务**里写入新令牌摘要：新令牌插入失败时整体回滚，
 *   旧令牌仍在库里，客户端可用同一刷新令牌重试（不会丢会话）；
 * - 旧记录已过期：删除旧行、不写新行，返回 null；
 * - 未找到旧行（已被消费/伪造）：返回 null。
 */
export async function rotateRefreshToken(
  oldToken: string,
  newToken: string,
  nextExpiresAt: number,
): Promise<RefreshTokenRecord | null> {
  if (!connection) return null;
  const oldHash = hashRefreshToken(oldToken);
  const newHash = hashRefreshToken(newToken);
  const knex = connection;
  return knex.transaction(async (trx: Knex.Transaction) => {
    const rows = await trx('clair_auth_refresh_tokens')
      .where({ token_hash: oldHash })
      .del()
      .returning(['user_id', 'email', 'expires_at']);
    const row = Array.isArray(rows) ? rows[0] : rows;
    if (!row) return null;
    const record: RefreshTokenRecord = {
      userId: row.user_id,
      email: row.email,
      expiresAt: new Date(row.expires_at).getTime(),
    };
    if (Date.now() > record.expiresAt) return null;
    await trx('clair_auth_refresh_tokens').insert({
      token_hash: newHash,
      user_id: record.userId,
      email: record.email,
      expires_at: new Date(nextExpiresAt),
    });
    return record;
  });
}

/** 删除某用户的全部刷新令牌，返回删除条数。 */
export async function revokeAllUserRefreshTokens(userId: string): Promise<number> {
  if (!connection) return 0;
  const count = await connection('clair_auth_refresh_tokens').where({ user_id: userId }).del();
  return Number(count) || 0;
}

/** 写入一条 jti 撤销记录（重复撤销同一条 jti 保持幂等）。 */
export async function persistRevokedJti(jti: string, revokedAt: number, expiresAt: number): Promise<void> {
  if (!connection) return;
  await connection('clair_auth_revoked_tokens')
    .insert({ jti, revoked_at: new Date(revokedAt), expires_at: new Date(expiresAt) })
    .onConflict('jti')
    .ignore();
}

/** 读取当前仍未过期的全部撤销 jti（启动时载回内存，供同步验签使用）。 */
export async function loadActiveRevokedJtis(now: number): Promise<Array<{ jti: string; expiresAt: number }>> {
  if (!connection) return [];
  const rows = await connection('clair_auth_revoked_tokens')
    .select('jti', 'expires_at')
    .where('expires_at', '>', new Date(now));
  return (rows as Array<{ jti: string; expires_at: Date | string }>).map((row) => ({
    jti: row.jti,
    expiresAt: new Date(row.expires_at).getTime(),
  }));
}

/** 查询单条 jti 是否已在共享撤销表中生效（多实例登出即时生效，M1-2）。 */
export async function isJtiRevokedInStore(jti: string, now = Date.now()): Promise<boolean> {
  if (!connection) return false;
  const row = await connection('clair_auth_revoked_tokens')
    .where({ jti })
    .where('expires_at', '>', new Date(now))
    .first('jti');
  return !!row;
}

/** 清理两类表中已过期的记录（刷新令牌过期、撤销记录的访问令牌本身已过期）。 */
export async function purgeExpiredAuthRecords(now: number): Promise<void> {
  if (!connection) return;
  await connection('clair_auth_refresh_tokens').where('expires_at', '<', new Date(now)).del();
  await connection('clair_auth_revoked_tokens').where('expires_at', '<', new Date(now)).del();
}
