/** 仅核验和追补已收盘日，复用启动时的窗口、锁、差量提交与复核。 */
import 'dotenv/config';
import { parseArgs } from 'node:util';
import { initDatabase } from '../db/dbFactory';
import { LOCAL_PG_QUERY, requireLocalPostgres } from '../db/localPostgres';
import { ensureClose } from '../data-sync/ensureClose';
import { collectionError } from '../data-sync/collectionError';

async function main() {
  if (process.env.CLAIR_SYNC_MODE === 'off') throw Error('行情写入已关闭');
  const { values } = parseArgs({ options: { database: { type: 'string', multiple: true } } });
  if (values.database?.length !== 1 || !values.database[0].trim()) {
    throw Error('请用 --database 指明唯一目标本地库名');
  }

  const { db, type } = await initDatabase();
  try {
    if (type !== 'postgres') throw Error('未接通 PostgreSQL，不允许降级采集');
    const { rows } = await db.connection.raw(LOCAL_PG_QUERY);
    const database = requireLocalPostgres(rows[0]);
    if (values.database[0] !== database) throw Error('实际连接库与指定目标不符');
    const result = await ensureClose(db.connection);
    if (!result.verified) throw Error('收盘复核失败');
    return { database, ...result };
  } finally {
    try {
      await db.close();
    } catch (error) {
      // 清理异常另行告警，保留收盘核验的原始结果和退出码。
      console.warn('[catchup] 关闭数据库连接失败', collectionError(error));
    }
  }
}

main().then(result => {
  console.log(JSON.stringify(result));
  process.exit(0);
}).catch((error: unknown) => {
  // 核验有可能在差量已提交后失败，不能把未知写入量记成零。
  console.error(JSON.stringify({ verified: false, inserted: null, error: collectionError(error) }));
  process.exit(1);
});
