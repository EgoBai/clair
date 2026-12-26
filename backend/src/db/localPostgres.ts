// inet 转 text 会保留 /32 或 /128。host() 只返回地址。Unix 域套接字返回 SQL NULL。
export const LOCAL_PG_QUERY =
  'SELECT current_database() AS name, host(inet_server_addr()) AS address';

export function isRemotePostgresAllowed(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.CLAIR_ALLOW_REMOTE_PG?.trim().toLowerCase();
  return value === '1' || value === 'true';
}

export function requireLocalPostgres(row?: { name: string; address: string | null }): string {
  if (
    !row?.name ||
    (row.address !== null && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(row.address))
  ) {
    throw Error('本机行情采集只接受 Unix 套接字或回环 PostgreSQL');
  }
  return row.name;
}

/**
 * 在线服务库连接校验：默认仍只接受本机/回环 PostgreSQL；
 * 仅当显式设置 CLAIR_ALLOW_REMOTE_PG=1|true 时放行托管/远端 PostgreSQL。
 * 本地 CLI 采集脚本继续使用 requireLocalPostgres，不受此开关影响。
 */
export function requireConfiguredPostgres(
  row?: { name: string; address: string | null },
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (isRemotePostgresAllowed(env)) {
    if (!row?.name) {
      throw Error('PostgreSQL 数据库名称不可用');
    }
    return row.name;
  }
  return requireLocalPostgres(row);
}
