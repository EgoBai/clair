/**
 * 统一API响应格式工具
 * 提供标准化的成功/失败响应和异步路由包装器
 */

import { Request, Response, NextFunction } from 'express';

// ==================== 响应接口 ====================

export interface ApiResponse<T = unknown> {
  success: boolean;
  data?: T;
  error?: string;
  details?: string;
  code?: string;
  timestamp: string;
}

export interface PaginatedData<T> {
  items: T[];
  pagination: {
    page: number;
    pageSize: number;
    totalCount: number;
    totalPages: number;
  };
}

export interface ApiError extends Error {
  statusCode?: number;
  code?: string;
}

// ==================== 错误码常量 ====================

export const ErrorCodes = {
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  NOT_FOUND: 'NOT_FOUND',
  UNAUTHORIZED: 'UNAUTHORIZED',
  FORBIDDEN: 'FORBIDDEN',
  CONFLICT: 'CONFLICT',
  RATE_LIMITED: 'RATE_LIMITED',
  INTERNAL: 'INTERNAL_ERROR',
  SERVICE_UNAVAILABLE: 'SERVICE_UNAVAILABLE',
} as const;

// ==================== 成功响应 ====================

export function sendSuccess<T>(res: Response, data: T, statusCode = 200): void {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.status(statusCode).json({
    success: true,
    data,
    timestamp: new Date().toISOString(),
  } as ApiResponse<T>);
}

export function sendCreated<T>(res: Response, data: T): void {
  sendSuccess(res, data, 201);
}

// ==================== 诚实响应（单一真源） ====================

/**
 * dataSource 的唯一合法词表。
 *
 * 2026-12-09 收敛前，30 个 api 文件各自定义 sendHonest，至少 5 种词表
 * （'real'|'unavailable' / 加 'partial' / 加 'stale' / 无界 string / 从 meta 推导）。
 * 「诚实」这个最核心的红线，其实现本身没有单一真源。
 *
 * - real：数据来自真实源，无缺失
 * - partial：部分字段缺失（如广度不可用但板块可用）
 * - stale：上游暂时不可达，返回有明确 asOf 的旧快照（见 sectors.ts 概念板块回退）
 * - demo：确定性演示数据（ai-chat.ts 的股票兜底），前端必须显示「演示」角标，
 *         不得冒充真实——这是诚实红线允许的三种非真实态之一
 * - unavailable：全无数据，不得用 0 / 空数组顶替
 *
 * 注意：收敛时保留 'stale' 与 'demo' 而非强行归一——
 * sectors.ts 用 stale 表达「数据是真的但过期」，与 partial「字段缺失」是不同语义；
 * ai-chat.ts 用 demo 表达「明确标注的演示数据」，归一到 unavailable 会改变响应语义。
 */
export type HonestDataSource = 'real' | 'partial' | 'stale' | 'demo' | 'unavailable';

/**
 * 诚实响应发送器 —— 全项目唯一实现。
 *
 * 不变式（D50/D65/D68 沉淀）：
 * 1. 顶层与 data 内的 dataSource **双写同值**，结构上不可能漂移；
 * 2. HTTP 恒 200（业务性降级不是协议错误），用 success + dataSource 表达；
 * 3. unavailableReason 只在给出时出现在两处，避免「顶层有原因/data 内没有」的口径分裂。
 *
 * 各 api 文件本地的 sendHonest 应改为从此处 re-export，
 * 这样 226 处调用点无需改动，但实现收敛为一份。
 */
export function sendHonest(
  res: Response,
  dataSource: HonestDataSource,
  data: Record<string, unknown>,
  unavailableReason?: string,
  statusCode = 200,
): void {
  sendHonestEnvelope(res, {
    dataSource,
    unavailableReason,
    data,
    statusCode,
  });
}

/**
 * 底层信封发送器 —— 供特殊签名端点（alerts / notifications / user / social /
 * industries / divergence）的本地包装委托使用。
 *
 * 这些端点因历史契约保留了不同签名（statusCode / extra / 数组载荷 / 从 meta 推导），
 * 无法直接换成 sendHonest，但**响应信封必须一致**。委托本函数即可保证：
 * 顶层与行级 dataSource 双写同值、timestamp 统一、unavailableReason 不漂移。
 */
export function sendHonestEnvelope(
  res: Response,
  opts: {
    dataSource: HonestDataSource;
    data: unknown;
    unavailableReason?: string;
    statusCode?: number;
    extra?: Record<string, unknown>;
    /** 数组载荷保持数组形状（social/notifications 的前端契约要求） */
    preserveArrayShape?: boolean;
  },
): void {
  const { dataSource, data, unavailableReason, statusCode = 200, extra } = opts;
  const honestFields = {
    dataSource,
    ...(unavailableReason ? { unavailableReason } : {}),
  };
  const payload =
    opts.preserveArrayShape && Array.isArray(data)
      ? data
      : data && typeof data === 'object' && !Array.isArray(data)
        ? { ...(data as Record<string, unknown>), ...honestFields }
        : data;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.status(statusCode).json({
    success: true,
    ...honestFields,
    data: payload,
    timestamp: new Date().toISOString(),
    ...(extra ?? {}),
  });
}

/**
 * 分页成功响应。
 *
 * @param extra 附加字段（会展开进 `data`）。用于让调用方补 `dataSource`
 *              等诚实契约字段——分页端点同样可能供数，缺 dataSource 会让
 *              前端无法判定「这是真实数据还是空态」（qa 蜂群 P2-⑨）。
 *              不传时行为与改前完全一致（不破坏既有调用方）。
 *
 *   extra.dataSource 若存在，会**同时提升到响应顶层**：此前它只落在 data 内，
 *   而前端的诚实契约是读顶层 dataSource，顶层缺失会让该字段形同虚设。
 *   顶层与 data 内取自同一入参，结构上不可能矛盾（同 sendHonest 思路）。
 */
export function sendPaginated<T>(
  res: Response,
  items: T[],
  page: number,
  pageSize: number,
  totalCount: number,
  extra?: Record<string, unknown>
): void {
  const ds = extra?.dataSource;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.status(200).json({
    success: true,
    ...(ds !== undefined ? { dataSource: ds } : {}),
    data: {
      items,
      pagination: {
        page,
        pageSize,
        totalCount,
        totalPages: Math.ceil(totalCount / pageSize),
      },
      ...extra,
    } as PaginatedData<T>,
    timestamp: new Date().toISOString(),
  } as ApiResponse<PaginatedData<T>>);
}

// ==================== 错误响应 ====================

export function sendError(
  res: Response,
  statusCode: number,
  error: string,
  code?: string,
  details?: string
): void {
  const body: ApiResponse = {
    success: false,
    error,
    timestamp: new Date().toISOString(),
  };
  if (code) body.code = code;
  if (details && process.env.NODE_ENV === 'development') {
    body.details = details;
  }
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.status(statusCode).json(body);
}

export function sendValidationError(res: Response, details: string): void {
  sendError(res, 400, '参数验证失败', ErrorCodes.VALIDATION_ERROR, details);
}

export function sendNotFound(res: Response, resource = '资源'): void {
  sendError(res, 404, `${resource}未找到`, ErrorCodes.NOT_FOUND);
}

export function sendConflict(res: Response, message: string): void {
  sendError(res, 409, message, ErrorCodes.CONFLICT);
}

export function sendUnauthorized(res: Response, message = '未授权访问'): void {
  sendError(res, 401, message, ErrorCodes.UNAUTHORIZED);
}

export function sendForbidden(res: Response, message = '禁止访问'): void {
  sendError(res, 403, message, ErrorCodes.FORBIDDEN);
}

export function sendInternalError(res: Response, details?: string): void {
  sendError(res, 500, '服务器内部错误', ErrorCodes.INTERNAL, details);
}

export function sendServiceUnavailable(res: Response, message = '服务暂不可用'): void {
  sendError(res, 503, message, ErrorCodes.SERVICE_UNAVAILABLE);
}

// ==================== 异步路由包装器 ====================

/**
 * 包装异步路由处理器，自动捕获异常
 * 用法: router.get('/path', asyncHandler(async (req, res) => { ... }))
 * 支持返回 Promise<void> 和普通返回值（兼容 queryCache 回调）
 */
export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => void | Promise<void>
) {
  return (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = fn(req, res, next);
      if (result instanceof Promise) {
        result.catch(next);
      }
    } catch (error) {
      next(error);
    }
  };
}
