/**
 * 采集 CLI —— `npm run data:collect` 的真实入口（D5 修复）。
 *
 * 接线顺序与 `backend/src/index.ts` 保持一致：
 *   initDatabase() → syncRealtimeQuotes() → 本地收盘核验 → exit(code)
 *
 * 支持 `--dry-run`：只做数据库初始化并打印说明，**不调腾讯上游、不写库**
 * （含 collection_logs），用于冒烟验证脚本链与防误写。
 */

import { LOCAL_PG_QUERY, requireLocalPostgres } from '../db/localPostgres';
import 'dotenv/config';
import { initDatabase } from '../db/dbFactory';
import { dataSyncService } from '../data-sync/DataSyncService';

const DRY_RUN = process.argv.includes('--dry-run');

async function main(): Promise<number> {
  console.log(
    `[collect] 启动采集${DRY_RUN ? '（dry-run 模式）' : ''}，入口 backend/src/cli/collect.ts`,
  );

  const { db, type } = await initDatabase();
  console.log(`[collect] 数据库类型: ${type}`);

  try {
    if (type !== 'postgres') throw Error('采集要求连接 PostgreSQL，禁止内存降级');
    const { rows } = await db.connection.raw(LOCAL_PG_QUERY);
    const name = requireLocalPostgres(rows[0]);
    console.log('[collect] 本机目标库', name);
    if (DRY_RUN) {
      console.log(
        '[collect] dry-run：仅验证脚本接线与数据库初始化；不会调用腾讯上游、不会写入任何数据（含 collection_logs）。',
      );
      console.log('[collect] dry-run 完成（未采集、未写库），退出码 0');
      return 0;
    }

    if (dataSyncService.isSyncing()) {
      console.error('[collect] 同步任务正在运行中，本次跳过');
      return 1;
    }

    const result = await dataSyncService.syncRealtimeQuotes();
    console.log('[collect] 采集完成，摘要：');
    console.log(
      JSON.stringify(
        {
          success: result.success && result.auditWritten === true,
          auditWritten: result.auditWritten,
          dataSource: result.dataSource,
          staleAsOf: result.staleAsOf,
          stocksCreated: result.stocksCreated,
          quotesSaved: result.quotesSaved,
          unchanged: result.unchanged,
          staleSkipped: result.staleSkipped,
          errors: result.errors,
          durationMs: result.duration,
        },
        null,
        2,
      ),
    );
    if (process.env.CLAIR_SYNC_MODE !== 'realtime') {
      const {ensureClose} = await import('../data-sync/ensureClose');
      console.log('[collect] 收盘核验',await ensureClose(db.connection));
    }
    return result.success && result.auditWritten === true ? 0 : 1;
  } finally {
    try {
      await db.close();
    } catch (error) {
      console.warn('[collect] 关闭数据库连接失败:', (error as Error).message);
    }
  }
}

main()
  .then((code) => {
    process.exit(code);
  })
  .catch((error) => {
    console.error('[collect] 采集失败:', error instanceof Error ? error.message : error);
    process.exit(1);
  });
