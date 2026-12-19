/** 采集错误会进入本机审计、命令行和同步状态。去掉 Knex 拼入的语句和连接信息。 */
export function collectionError(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  // 口令可能自带 Knex 的分隔符。先截去敏感字段及其后文，再提取 SQL 后的错误原因。
  const redacted = message
    .replace(/(?:postgres(?:ql)?|https?):\/\/\S+/gi, '[地址已隐藏]')
    .replace(/\b(?:Bearer|Basic)\s+\S+/gi, '[已隐藏]')
    .replace(/\b(?:sk|rk|dk|fk)-[A-Za-z0-9_-]{4,}/gi, '[已隐藏]')
    .replace(/\b\w*(?:password|passwd|token|secret|api[_-]?key|authorization)["']?\s*[:=][\s\S]*/i, '[凭据已隐藏]');
  const reason = redacted.split(' - ').at(-1)!;
  if (/^\s*(?:insert|update|select|delete|with|alter|create|drop)\s/i.test(reason)) return '采集数据库操作失败';
  return reason.replace(/[\r\n]+/g, ' ').slice(0, 450) || '采集异常';
}
