import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';

// 版本包含账号与资源种类，价格等派生展示值由调用方排除。
export function revision(kind: string, owner: string, value: unknown): string {
  return createHash('sha256').update(JSON.stringify([kind, owner, value], (_key, v) =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]]))
      : v)).digest('hex');
}

export function requireRevision(req: Request, res: Response, current: string): boolean {
  const expected = req.get('If-Match');
  if (expected === '"' + current + '"') return true;
  res.status(expected ? 412 : 428).json({
    success: false, dataSource: 'unavailable',
    code: expected ? 'REVISION_CONFLICT' : 'REVISION_REQUIRED',
    message: expected ? '资料已更新，请重新读取并核对，当前修改未保存' : '请先读取资料并携带版本',
  });
  return false;
}
