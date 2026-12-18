import { LOCAL_PG_QUERY, requireLocalPostgres } from '../db/localPostgres';
import 'dotenv/config';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { initDatabase } from '../db/dbFactory';
import { closeDates, reconcile } from '../data-sync/reconcile';

async function main() {
  const { values } = parseArgs({
    options: {
      cache: { type: 'string' },
      fetch: { type: 'boolean' },
      apply: { type: 'boolean' },
      window: { type: 'string', default: '12' },
      to: { type: 'string' },
      sha: { type: 'string' },
      database: { type: 'string' },
    },
  });
  if (values.apply && process.env.CLAIR_SYNC_MODE === 'off') throw Error('行情写入已关闭');
  if (!values.cache) throw Error('请指定 --cache <本机回执目录>，新抓取另加 --fetch');
  if (values.apply && !values.database) throw Error('写库须用 --database 指明目标本地库名');
  if (values.apply && !values.fetch && !/^[a-f0-9]{64}$/.test(values.sha ?? ''))
    throw Error('回放写入需要预演返回的 --sha');
  const days = closeDates(Number(values.window), values.to);
  const { db, type } = await initDatabase();
  try {
    if (type !== 'postgres') throw Error('未接通 PostgreSQL，不允许降级采集');
    const pg = db.connection;
    const { rows } = await pg.raw(LOCAL_PG_QUERY);
    const database = requireLocalPostgres(rows[0]);
    if (values.database && values.database !== database) throw Error('实际连接库与指定目标不符');
    const r = await reconcile(pg, {
      days,
      directory: resolve(values.cache),
      fetch: !!values.fetch,
      apply: !!values.apply,
      sha: values.sha,
    });
    console.log(
      JSON.stringify(
        { ...r, database, days: r.days.map(({ exceptions, ...d }) => d) },
        null,
        2,
      ),
    );
  } finally {
    await db.close();
  }
}
main().catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : '采集失败';
  console.error(
    '[close]',
    msg.replace(/(?:postgres(?:ql)?|https?):\/\/\S+/gi, '[地址已隐藏]').slice(-450),
  );
  process.exitCode = 1;
});
