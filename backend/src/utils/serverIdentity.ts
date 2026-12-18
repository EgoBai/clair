import type { Request } from 'express';
import type { AuthenticatedRequest } from '../middleware/auth';

// 私有路由只接受鉴权中间件写入的完整身份，保留前导零和非数字字符。
export function getServerUserId(req: Request): string {
  const owner = (req as AuthenticatedRequest).userId;
  if (typeof owner !== 'string' || !owner.trim()) throw Error('缺少已验证的账号');
  return owner;
}
