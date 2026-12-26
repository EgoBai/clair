import type { Knex } from 'knex';
import type { Response } from 'express';
import { randomUUID } from 'node:crypto';
import { isRemotePostgresAllowed, LOCAL_PG_QUERY, requireConfiguredPostgres } from './localPostgres';
import { configureAuthSessionStore } from '../middleware/auth';
import { configureRateLimitStore } from './rateLimitStore';

type Collection = 'alerts' | 'portfolio' | 'inbox' | 'activity' | 'filters' | 'advanced-filters';
let database: Knex | undefined;
let unavailable = false;

export async function configureAccountAssets(connection?: Knex) {
  database = undefined;
  unavailable = !!process.env.DATABASE_URL;
  if (!connection) {
    await configureAuthSessionStore(undefined);
    await configureRateLimitStore(undefined);
    return;
  }
  unavailable = true;
  requireConfiguredPostgres((await connection.raw(LOCAL_PG_QUERY)).rows[0]);
  // 不复用旧 alerts 表。该表的数字属主无法可靠映射到登录账号。
  await connection.raw(`CREATE TABLE IF NOT EXISTS clair_account_assets (
    owner_id text NOT NULL, collection text NOT NULL, version uuid NOT NULL,
    payload jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (owner_id, collection)
  )`);
  // 同一次 PG 启动装配里一并接通登录会话持久化（N1-4）与多实例共享限流存储（M1-2）。
  // 建表或载入失败会抛出，由 index.ts 的启动 try/catch 记为「存储未就绪」。
  await configureAuthSessionStore(connection);
  try {
    await configureRateLimitStore(connection);
  } catch (error) {
    await configureAuthSessionStore(undefined);
    throw error;
  }
  database = connection;
  unavailable = false;
}
export function assetStorage(
  memoryNote: string,
  durableNote = isRemotePostgresAllowed() ? 'PostgreSQL，按登录账号保存' : '本机 PostgreSQL，按登录账号保存',
) {
  return database ? durableNote : memoryNote;
}
export interface Asset {
  owner: string;
  collection: Collection;
  version: string | null;
  payload: unknown;
  persistent: boolean;
}
export async function readAsset(owner: string, collection: Collection): Promise<Asset> {
  if (!owner || unavailable) throw Error('账号存储未就绪');
  const row = database && await database('clair_account_assets')
    .where({owner_id: owner, collection}).first('version', 'payload');
  if (row && (!row.payload || typeof row.payload !== 'object')) throw Error('资产格式无效');
  return { owner, collection, version: row?.version ?? null, payload: row?.payload, persistent: !!database };
}

// 每个请求持有自己的副本。条件写不持锁等待行情，冲突时禁止回退内存或自动覆盖。
// 管理员批量通知按固定顺序提交，任一接收者冲突时整批回滚。
class Changed extends Error {}
export async function saveAssets(res: Response, changes: Asset[]): Promise<boolean> {
  if (!database && !unavailable && changes.every(c => !c.persistent)) return true;
  try {
    if (!database || changes.some(c => !c.persistent)) throw Error('存储不可用');
    await database.transaction(async (tx: Knex.Transaction) => {
      for (const {owner, collection, version, payload} of changes.sort((a,b) => a.owner.localeCompare(b.owner))) {
        const id = {owner_id:owner, collection};
        const content = {payload: JSON.stringify(payload), version: randomUUID(), updated_at: tx.fn.now()};
        const target = tx('clair_account_assets');
        const written = version
          ? await target.where({...id, version}).update(content).returning('version')
          : await target.insert({...id,...content}).onConflict(['owner_id','collection']).ignore().returning('version');
        if (written.length !== 1) throw new Changed();
      }
    });
    return true;
  } catch (error) {
    const conflict = error instanceof Changed;
    res.status(conflict ? 412 : 503).json({success:false, dataSource:'unavailable',
      code:conflict ? 'REVISION_CONFLICT' : 'STORAGE_UNAVAILABLE',
      message: conflict ? '其他页面已修改，请重新读取并核对' : '存储不可用，请核对后再试'});
    return false;
  }
}
