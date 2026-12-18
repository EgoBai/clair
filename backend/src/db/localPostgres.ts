// inet 转 text 会保留 /32 或 /128。host() 只返回地址。Unix 域套接字返回 SQL NULL。
export const LOCAL_PG_QUERY =
  'SELECT current_database() AS name, host(inet_server_addr()) AS address';

export function requireLocalPostgres(row?: { name: string; address: string | null }): string {
  if (
    !row?.name ||
    (row.address !== null && !['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(row.address))
  ) {
    throw Error('本机行情采集只接受 Unix 套接字或回环 PostgreSQL');
  }
  return row.name;
}
