/**
 * 通知系统 API 路由
 */

import { Router, Request, Response } from 'express';
import { notificationService } from '../services/notification/service';
import { NotificationType, NotificationChannel, NotificationPriority } from '../services/notification/types';
import { templateManager } from '../services/notification/templates';

import { sendHonestEnvelope } from '../utils/apiResponse';
import { optionalAuthMiddleware } from '../middleware/auth';
import { getServerUserId } from '../utils/serverIdentity';
const router = Router();

// 鉴权口径（D80 补充裁决，本地单用户隔离阶段）：
// optionalAuthMiddleware 有 JWT 则解析 req.userId，无 token 放行（不强制 401）；
// 所有读写一律用 getServerUserId(req) 取服务端身份，忽略 req.params.userId /
// req.body.userId（路由路径 /user/:userId/... 仅为兼容前端调用而保留）。
// 用户体系上线后应切回 authMiddleware。
router.use(optionalAuthMiddleware);

/**
 * 诚实数据契约发送器（本文件统一出口）：顶层 dataSource 与 data 内同源。
 *
 * 关键：**保持 `data` 的原有形状**（对象仍是对象、数组仍是数组），
 * 只在顶层补 dataSource、在对象型载荷内部补同名行级字段 —— 不破坏既有前端契约。
 */
// 本地包装：保留 statusCode / extra / 非对象载荷透传的历史签名，
// 响应信封委托共享底层，避免 dataSource/timestamp 双写逻辑漂移。
function sendHonest(
  res: Response,
  dataSource: 'real' | 'unavailable',
  data: unknown,
  statusCode = 200,
  extra?: Record<string, unknown>,
): void {
  sendHonestEnvelope(res, { dataSource, data, statusCode, extra, preserveArrayShape: true });
}

/**
 * 失败响应统一出口：**保留原 HTTP 语义**（400/401/404/409/500 不变），
 * 只补顶层 dataSource，避免调用方在失败路径上无从判定诚实级别。
 */
function sendUnavailable(
  res: Response,
  statusCode: number,
  error: string,
  message?: string,
): void {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.status(statusCode).json({
    success: false,
    dataSource: 'unavailable',
    error,
    ...(message !== undefined ? { message } : {}),
    timestamp: new Date().toISOString(),
  });
}

/** 通知记录存于服务进程内存（未落库）——成功响应统一附带的性质说明 */
const STORAGE_NOTE = '通知记录存于服务进程内存（未落库），服务重启即丢失；返回的是当前进程内的真实通知数据';

// 获取用户通知列表
router.get('/user/:userId', (req: Request, res: Response) => {
  try {
    // 忽略路径参数 userId，只读服务端身份的通知（防越权读取他人通知）
    const userId = getServerUserId(req);
    const { limit, offset, unreadOnly, type, priority, sortBy } = req.query;

    const notifications = notificationService.getUserNotifications(userId, {
      limit: limit ? parseInt(limit as string, 10) : 50,
      offset: offset ? parseInt(offset as string, 10) : 0,
      unreadOnly: unreadOnly === 'true',
      type: type as NotificationType,
      priority: priority as NotificationPriority,
      sortBy: sortBy as 'createdAt' | 'priority',
    });

    sendHonest(res, 'real', notifications, 200, {
      total: notifications.length,
      storageNote: STORAGE_NOTE,
    });
  } catch (error) {
    sendUnavailable(res, 500, '获取通知列表失败', (error as Error).message);
  }
});

// 获取单个通知详情
router.get('/:notificationId', (req: Request, res: Response) => {
  try {
    const notification = notificationService.getNotification(req.params.notificationId);
    // 归属校验：他人的通知按不存在处理（404，不泄露存在性）
    if (!notification || notification.userId !== getServerUserId(req)) {
      return sendUnavailable(res, 404, '通知不存在');
    }
    sendHonest(res, 'real', notification);
  } catch (error) {
    sendUnavailable(res, 500, '获取通知失败', (error as Error).message);
  }
});

// 创建通知
router.post('/', (req: Request, res: Response) => {
  try {
    const { type, title, body, priority, channels, data, expiresInSeconds, icon, actionUrl } = req.body;

    if (!type || !title || !body) {
      return sendUnavailable(res, 400, '缺少必填字段: type, title, body');
    }

    // 归属只认服务端身份，忽略请求体中的 userId（防向任意用户注入通知）
    const userId = getServerUserId(req);

    const notification = notificationService.createNotification(userId, type, title, body, {
      priority,
      channels,
      data,
      expiresInSeconds,
      icon,
      actionUrl,
    });

    if (!notification) {
      return sendUnavailable(res, 400, '通知创建失败（可能被限频或用户关闭通知）');
    }

    sendHonest(res, 'real', notification, 201);
  } catch (error) {
    sendUnavailable(res, 500, '创建通知失败', (error as Error).message);
  }
});

// 标记单条已读
router.patch('/:notificationId/read', (req: Request, res: Response) => {
  try {
    const notification = notificationService.getNotification(req.params.notificationId);
    // 归属校验：不得把他人通知标记为已读
    if (!notification || notification.userId !== getServerUserId(req)) {
      return sendUnavailable(res, 404, '通知不存在');
    }
    const success = notificationService.markAsRead(req.params.notificationId);
    if (!success) {
      return sendUnavailable(res, 404, '通知不存在');
    }
    sendHonest(res, 'real', { message: '已标记为已读' }, 200, { message: '已标记为已读' });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: '标记已读失败',
      message: (error as Error).message,
    });
  }
});

// 批量标记已读
router.patch('/user/:userId/read-all', (req: Request, res: Response) => {
  try {
    // 忽略路径参数 userId，只操作服务端身份的通知
    const count = notificationService.markAllAsRead(getServerUserId(req));
    sendHonest(res, 'real', { message: `已标记 ${count} 条通知为已读` }, 200, {
      message: `已标记 ${count} 条通知为已读`,
    });
  } catch (error) {
    sendUnavailable(res, 500, '批量标记已读失败', (error as Error).message);
  }
});

// 删除通知
router.delete('/:notificationId', (req: Request, res: Response) => {
  try {
    const notification = notificationService.getNotification(req.params.notificationId);
    // 归属校验：不得删除他人通知
    if (!notification || notification.userId !== getServerUserId(req)) {
      return sendUnavailable(res, 404, '通知不存在');
    }
    const success = notificationService.deleteNotification(req.params.notificationId);
    if (!success) {
      return sendUnavailable(res, 404, '通知不存在');
    }
    sendHonest(res, 'real', { message: '通知已删除' }, 200, { message: '通知已删除' });
  } catch (error) {
    sendUnavailable(res, 500, '删除通知失败', (error as Error).message);
  }
});

// 清空用户通知
router.delete('/user/:userId/clear', (req: Request, res: Response) => {
  try {
    // 忽略路径参数 userId，只清空服务端身份的通知
    const count = notificationService.clearUserNotifications(getServerUserId(req));
    sendHonest(res, 'real', { message: `已清空 ${count} 条通知` }, 200, {
      message: `已清空 ${count} 条通知`,
    });
  } catch (error) {
    sendUnavailable(res, 500, '清空通知失败', (error as Error).message);
  }
});

// 获取通知统计
router.get('/user/:userId/stats', (req: Request, res: Response) => {
  try {
    // 忽略路径参数 userId，只统计服务端身份的通知
    const stats = notificationService.getStats(getServerUserId(req));
    sendHonest(res, 'real', stats as unknown as Record<string, unknown>);
  } catch (error) {
    sendUnavailable(res, 500, '获取统计失败', (error as Error).message);
  }
});

// 获取未读数量
router.get('/user/:userId/unread-count', (req: Request, res: Response) => {
  try {
    // 忽略路径参数 userId，只读服务端身份的未读数
    const count = notificationService.getUnreadCount(getServerUserId(req));
    sendHonest(res, 'real', { count });
  } catch (error) {
    sendUnavailable(res, 500, '获取未读数失败', (error as Error).message);
  }
});

// 获取用户偏好
router.get('/user/:userId/preferences', (req: Request, res: Response) => {
  try {
    // 忽略路径参数 userId，只读服务端身份的偏好
    const prefs = notificationService.getUserPreferences(getServerUserId(req));
    sendHonest(res, 'real', prefs as unknown as Record<string, unknown>);
  } catch (error) {
    sendUnavailable(res, 500, '获取偏好设置失败', (error as Error).message);
  }
});

// 更新用户偏好
router.put('/user/:userId/preferences', (req: Request, res: Response) => {
  try {
    // 忽略路径参数与请求体中的 userId，只更新服务端身份的偏好
    const userId = getServerUserId(req);
    notificationService.setUserPreferences({
      ...req.body,
      userId,
      updatedAt: Date.now(),
    });
    const prefs = notificationService.getUserPreferences(userId);
    sendHonest(res, 'real', prefs as unknown as Record<string, unknown>);
  } catch (error) {
    sendUnavailable(res, 500, '更新偏好设置失败', (error as Error).message);
  }
});

// 获取通知模板列表
router.get('/templates/list', (_req: Request, res: Response) => {
  try {
    const templates = templateManager.getAllTemplates();
    // 静态模板目录：代码内置的模板定义，**不是**实时数据源 → 诚实标 unavailable
    sendHonest(res, 'unavailable', templates, 200, {
      message: '通知模板目录为代码内置的静态定义（templateManager），不是实时数据源',
    });
  } catch (error) {
    sendUnavailable(res, 500, '获取模板列表失败', (error as Error).message);
  }
});

// 批量创建通知
// 注意：本端点语义是「向多个 userId 广播」，userIds 由请求体显式给出，
// 既有契约测试 notificationAPI.test.ts 断言返回长度等于 userIds.length。
// 本阶段不改其契约；用户体系上线后（S4）应改用 authMiddleware + 管理员角色校验。
router.post('/batch', (req: Request, res: Response) => {
  try {
    const { userIds, type, title, body, channels, priority, data } = req.body;

    if (!userIds || !Array.isArray(userIds) || !type || !title || !body) {
      return sendUnavailable(res, 400, '缺少必填字段: userIds[], type, title, body');
    }

    const notifications = notificationService.batchCreate({
      userIds,
      type,
      title,
      body,
      channels,
      priority,
      data,
    });

    sendHonest(res, 'real', notifications, 201, {
      total: notifications.length,
      storageNote: STORAGE_NOTE,
    });
  } catch (error) {
    sendUnavailable(res, 500, '批量创建通知失败', (error as Error).message);
  }
});

export default router;
