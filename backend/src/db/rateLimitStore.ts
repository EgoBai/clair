/**
 * 多实例共享限流存储（M1-2）
 *
 * 将滑动/固定窗口计数落到 PostgreSQL `clair_rate_limits` 表，
 * 使用单条原子 `INSERT ... ON CONFLICT (bucket_key) DO UPDATE ... RETURNING` 保证
 * 多副本实例下同一 scope + 客户端/用户键协同计数。
 * 未配置连接时调用方（middleware/rateLimit.ts）保持同步进程内存路径。
 */

import type { Knex } from 'knex';

export interface SharedRateLimitResult {
  count: number;
  resetTime: number;
}

let connection: Knex | undefined;
let sharedRequested = false;

const CREATE_RATE_LIMITS_TABLE = `CREATE TABLE IF NOT EXISTS clair_rate_limits (
  bucket_key text PRIMARY KEY,
  count integer NOT NULL,
  reset_at timestamptz NOT NULL
)`;
const CREATE_RATE_LIMITS_INDEX =
  'CREATE INDEX IF NOT EXISTS idx_clair_rate_limits_reset ON clair_rate_limits (reset_at)';

export function rateLimitStoreConfigured(): boolean {
  return !!connection;
}

export function rateLimitStoreMode(): 'local' | 'shared' | 'unavailable' {
  if (connection) return 'shared';
  // 账号存储可能在装配限流前就失败。直接传入连接时也要记住共享要求，直到显式关闭。
  return sharedRequested || process.env.DATABASE_URL ? 'unavailable' : 'local';
}

export async function configureRateLimitStore(knex?: Knex): Promise<void> {
  sharedRequested = !!knex;
  connection = undefined;
  if (!knex) return;
  await knex.raw(CREATE_RATE_LIMITS_TABLE);
  await knex.raw(CREATE_RATE_LIMITS_INDEX);
  connection = knex;
}

export async function consumeSharedRateLimit(
  key: string,
  windowMs: number,
  now = Date.now(),
): Promise<SharedRateLimitResult> {
  if (!connection) {
    throw new Error('共享限流存储未配置');
  }
  const nowDate = new Date(now);
  const nextReset = new Date(now + windowMs);
  const res = await connection.raw(
    `INSERT INTO clair_rate_limits (bucket_key, count, reset_at)
     VALUES (:key, 1, :nextReset)
     ON CONFLICT (bucket_key) DO UPDATE SET
       count = CASE WHEN clair_rate_limits.reset_at <= :now THEN 1 ELSE clair_rate_limits.count + 1 END,
       reset_at = CASE WHEN clair_rate_limits.reset_at <= :now THEN :nextReset ELSE clair_rate_limits.reset_at END
     RETURNING count, reset_at`,
    { key, now: nowDate, nextReset },
  );
  const row = res?.rows?.[0];
  if (!row) {
    throw new Error('共享限流计数返回为空');
  }
  return {
    count: Number(row.count),
    resetTime: new Date(row.reset_at).getTime(),
  };
}

export async function purgeExpiredRateLimits(now = Date.now()): Promise<void> {
  if (!connection) return;
  await connection('clair_rate_limits').where('reset_at', '<', new Date(now)).del();
}
