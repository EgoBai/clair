/** 仅核验和追补已收盘日，复用启动时的窗口、锁、差量提交与复核。 */
import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { initDatabase } from '../db/dbFactory';
import { LOCAL_PG_QUERY, requireLocalPostgres } from '../db/localPostgres';
import { ensureClose } from '../data-sync/ensureClose';
import { collectionError } from '../data-sync/collectionError';

// 从实际连接读登录用户、端口和实例标识，避免把本机另一个同名库当作目标。
// 子脚本会在读取标的前和发布事务内都比对相同标识（包括数据库 OID 和实例启动时刻）。
const LOCAL_FUNDAMENTALS_QUERY = `SELECT target.*, session_user AS login,
  current_setting('port')::int AS port,
  md5(jsonb_build_array(current_database(), session_user::text, host(inet_server_addr()),
    current_setting('port'), extract(epoch FROM pg_postmaster_start_time()),
    (SELECT oid::text FROM pg_database WHERE datname=current_database()))::text) AS pin
  FROM (${LOCAL_PG_QUERY}) target`;

type LocalTarget = { name:string; address:string|null; port:number; login:string; pin:string };
type PgSettings = { host?:string; port?:number|string; user?:string; database?:string; password?:unknown; ssl?:unknown };

function localChildEnv(target:LocalTarget, settings:PgSettings | undefined): NodeJS.ProcessEnv {
  const env = process.env;
  const reject = () => { throw Error('无法确认基本面与收盘所用的本地库一致'); };
  if (!settings || !settings.host || !target.login || !/^[a-f0-9]{32}$/.test(target.pin) ||
      !Number.isInteger(target.port) || target.port < 1 || target.port > 65535 ||
      !/^[\w.-]+$/.test(target.name) || settings.database !== target.name) return reject();
  const host = settings.host.replace(/^\[|\]$/g,'');
  if (target.address === null ? !host.startsWith('/') || host.includes(',')
      : host !== target.address && host !== 'localhost') return reject();
  const endpoint = target.address ?? host;
  const port = String(target.port);
  if ((settings.port && String(settings.port)!==port) || (settings.user && settings.user!==target.login) ||
      (env.PGHOST && ![host,endpoint].includes(env.PGHOST)) || (env.PGPORT && env.PGPORT!==port) ||
      (env.PGUSER && env.PGUSER!==target.login) || (env.DB_NAME && env.DB_NAME!==target.name) ||
      (env.PGDATABASE && env.PGDATABASE!==target.name) || env.PGHOSTADDR || env.PGSERVICE ||
      env.PGSERVICEFILE || env.PGOPTIONS || (settings.password && typeof settings.password!=='string') ||
      (settings.password && env.PGPASSWORD && env.PGPASSWORD!==settings.password)) return reject();
  // 有额外主机或安全选项时不能悄悄改连另一端点、降级 TLS 或切换认证方式。
  const uri = env.DATABASE_URL || '';
  const [base,query=''] = uri.split('?',2);
  const params = new URLSearchParams(query);
  if (!/^postgres(ql)?:\/\//i.test(base) || uri.includes('#') ||
      [...params.keys()].some(k=>!['host','port','sslmode'].includes(k) || params.getAll(k).length!==1) ||
      (params.has('host') && (!/^postgres(ql)?:\/\/(?:[^/]*@)?\//i.test(base) || params.get('host')!==host)) ||
      (params.has('port') && params.get('port')!==port)) return reject();
  const sslMode = params.get('sslmode') || env.PGSSLMODE;
  if ((settings.ssl && !sslMode) || (sslMode && !['disable','require','verify-ca','verify-full'].includes(sslMode)) ||
      (env.PGSSLMODE && env.PGSSLMODE!==sslMode)) return reject();
  const child:NodeJS.ProcessEnv = {
    PATH:env.PATH, HOME:env.HOME, PGHOST:endpoint, PGPORT:port, PGUSER:target.login,
    DB_NAME:target.name, PGDATABASE:target.name, CLAIR_LOCAL_PG_PIN:target.pin,
  };
  if (sslMode) child.PGSSLMODE=sslMode;
  const password = settings.password || env.PGPASSWORD;
  if (typeof password==='string' && password) child.PGPASSWORD=password;
  for (const key of ['PSQL_BIN','PGCONNECT_TIMEOUT','PGPASSFILE','CLAIR_FUNDAMENTALS_FETCH_RETRIES','CLAIR_FUNDAMENTALS_FETCH_TIMEOUT_MS']) {
    if (env[key]) child[key]=env[key];
  }
  return child;
}

async function main() {
  if (process.env.CLAIR_SYNC_MODE === 'off') throw Error('行情写入已关闭');
  const { values } = parseArgs({
    options: {
      database: { type: 'string', multiple: true },
      'with-fundamentals': { type: 'boolean', default: false },
      'checkpoint-dir': { type: 'string' },
    },
  });
  if (values.database?.length !== 1 || !values.database[0].trim()) {
    throw Error('请用 --database 指明唯一目标本地库名');
  }
  const withFundamentals =
    values['with-fundamentals'] || ['1', 'true'].includes(String(process.env.CLAIR_CATCHUP_FUNDAMENTALS || '').trim().toLowerCase());

  const { db, type } = await initDatabase();
  try {
    if (type !== 'postgres') throw Error('未接通 PostgreSQL，不允许降级采集');
    const { rows } = await db.connection.raw(withFundamentals ? LOCAL_FUNDAMENTALS_QUERY : LOCAL_PG_QUERY);
    const database = requireLocalPostgres(rows[0]);
    if (values.database[0] !== database) throw Error('实际连接库与指定目标不符');
    const result = await ensureClose(db.connection);
    if (!result.verified) throw Error('收盘复核失败');
    let fundamentals: {
      attempted:boolean; ok:boolean; error?:string; saved?:number; retained?:number; quarantined?:number;
    } | undefined;
    if (withFundamentals) {
      const scriptPath = resolve(__dirname, '../../../scripts/data/backfill-fundamentals.cjs');
      const args = [scriptPath, '--apply', '--quarantine-future', '--limit', '0'];
      if (values['checkpoint-dir']) args.push(`--checkpoint-dir=${values['checkpoint-dir']}`);
      let attempted=false;
      try {
        const env=localChildEnv(rows[0],db.connection.client?.connectionSettings);
        attempted=true;
        const stdout=execFileSync(process.execPath, args, {
          env,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          maxBuffer: 64 * 1024 * 1024,
        });
        const receipt=/^\[m2-publish\] saved=(\d+) retained=(\d+) quarantined=(\d+)$/m.exec(stdout);
        if (!receipt) throw Error('基本面提交回执缺失');
        const [,saved,retained,quarantined]=receipt.map(Number);
        fundamentals = { attempted, ok:true, saved, retained, quarantined };
      } catch {
        // 不向调用方透传子进程命令、stdout、stderr 或连接错误。收盘核验独立保留。
        fundamentals = { attempted, ok:false, error:attempted
          ? '基本面子进程失败或未收到提交回执，请核对隔离审计'
          : '无法确认基本面与收盘所用的本地库一致，未启动基本面' };
      }
    }
    return { database, ...result, ...(fundamentals ? { fundamentals } : {}) };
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
