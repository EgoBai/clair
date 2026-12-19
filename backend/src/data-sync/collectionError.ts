/** 采集错误会进入本机审计、命令行和同步状态。去掉 Knex 拼入的语句和连接信息。 */
export function collectionError(error: unknown): string {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
  return message.split(' - ').at(-1)!
    .replace(/(?:postgres(?:ql)?|https?):\/\/\S+/gi, '[地址已隐藏]')
    .replace(/\b(?:Bearer|Basic)\s+\S+/gi, '[已隐藏]')
    .replace(/\b(?:sk|rk|dk|fk)-[A-Za-z0-9_-]{4,}/gi, '[已隐藏]')
    .replace(/\b(password|token|secret|api[_-]?key|authorization)["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|\S+)/gi, '$1=[已隐藏]')
    .replace(/[\r\n]+/g, ' ')
    .slice(0, 450) || '采集异常';
}
