/**
 * 服务端身份解析（D80 补充裁决，本地单用户隔离阶段）
 *
 * 目标：所有涉及用户私有数据的路由都必须从**服务端**确定身份，
 * 绝不读取 req.body.userId / req.query.userId / req.params.userId 作为身份，
 * 避免任何客户端传 userId 越权读取/写入他人数据（IDOR）。
 *
 * 口径与 portfolio.ts 的 getOwnerId 对齐：
 * - 有 JWT（optionalAuthMiddleware 挂到 req.userId / req.tokenPayload.sub）→ 用其 sub
 * - 无 JWT → 服务端默认本地匿名池：
 *     · 字符串域（notifications）→ 'local-anonymous'
 *     · 数字域（alerts，AlertRule.userId 为 number）→ 1（沿用历史默认用户，
 *       与本地匿名池语义等价；不再信任客户端传入的数字 userId）
 *
 * 注意：本阶段不强制 401（用户体系未启用，见 DECISION_LOG.md D80 补充裁决），
 * 仅收敛身份来源；用户体系上线后应切回 authMiddleware。
 */

import type { Request } from 'express';
import type { AuthenticatedRequest } from '../middleware/auth';

/** 与服务端默认本地匿名池一致（与 portfolio.ts 的 LOCAL_ANONYMOUS_OWNER 同值） */
export const LOCAL_ANONYMOUS_USER_ID = 'local-anonymous';

/** alerts 的 AlertRule.userId 是数字字段：本地匿名池映射到历史默认用户 1 */
export const LOCAL_ANONYMOUS_NUMERIC_ID = 1;

/** 仅从服务端挂载的 JWT 身份取 sub；客户端可传的任何字段都不参与 */
function getAuthenticatedSub(req: Request): string | null {
  const aReq = req as AuthenticatedRequest;
  const sub = typeof aReq.userId === 'string' && aReq.userId.length > 0
    ? aReq.userId
    : typeof aReq.tokenPayload?.sub === 'string' && aReq.tokenPayload.sub.length > 0
      ? aReq.tokenPayload.sub
      : null;
  return sub;
}

/** 字符串域服务端身份（notifications） */
export function getServerUserId(req: Request): string {
  return getAuthenticatedSub(req) ?? LOCAL_ANONYMOUS_USER_ID;
}

/**
 * 数字域服务端身份（alerts）
 * - 无 JWT → 本地匿名池数字 ID = 1
 * - JWT sub 为纯正整数字符串 → 直接使用该数字
 * - JWT sub 为非数字字符串 → 稳定哈希到高位正整数（≥1e9），
 *   避免回落到 1 而与本地匿名池/真实数字用户碰撞
 */
export function getServerNumericUserId(req: Request): number {
  const sub = getAuthenticatedSub(req);
  if (!sub) return LOCAL_ANONYMOUS_NUMERIC_ID;

  if (/^[1-9]\d*$/.test(sub)) {
    const numeric = Number(sub);
    if (Number.isSafeInteger(numeric)) return numeric;
  }

  // FNV-1a 32 位哈希 → [1e9, 2e9) 区间，稳定且不占用小整数用户 ID 空间
  let hash = 2166136261;
  for (let i = 0; i < sub.length; i++) {
    hash ^= sub.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return 1_000_000_000 + ((hash >>> 0) % 1_000_000_000);
}
