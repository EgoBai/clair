/**
 * 社交功能 API
 * 股票讨论区、评论点赞、大V关注、用户主页
 * 参考雪球社区设计
 */

import { Router, Request, Response } from 'express';
import { validateBody, validateQuery, validateParams, schemas } from '../middleware/validation';
import { asyncHandler, sendSuccess, sendNotFound, sendInternalError, sendHonestEnvelope } from '../utils/apiResponse';

import { authMiddleware } from '../middleware/auth';
import { getServerUserId } from '../utils/serverIdentity';
const router = Router();
function publicComment({likedBy: _likes, userId: _owner, ...comment}: Comment) { return comment; }

/**
 * 诚实数据契约发送器（本文件统一出口）：顶层 dataSource 与 data 内同源。
 *
 * 关键：**保持 `data` 的原有形状**（对象仍是对象、数组仍是数组），
 * 只在顶层补 dataSource、在对象型载荷内部补同名行级字段 —— 不破坏既有前端契约。
 */
// 本地实现保留理由：social 端点需保持 data 原形状（对象/数组）并支持
// 非 200 statusCode 与 extra 顶层字段，共享 sendHonest 只处理对象型 200 响应。
// 此处不强行收敛，但 dataSource 顶层/行级双写语义与共享真源保持一致。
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

/**
 * 本模块的诚实口径：**固定 unavailable**。
 *
 * 2026-10-29（工单 R4 顺手项）：此前 users（4 个）与 mockComments（3 条）是
 * 代码内硬编码的模拟数据 —— 关注数 1280/5600/3200/890、点赞 45/28/12、带具体
 * 目标价与止损位的「股评」全是写死的常量，却随 success:true 一起返回，构成
 * 「success=true 但内容是假」的误用面。现**彻底移除全部内置模拟数据**：
 *   - users / comments 初始为空，接口如实返回空列表；
 *   - 社区后端（真实用户体系/评论存储）未接入，前端零消费点（孤儿模块）；
 *   - 本会话内用户经 POST 创建的评论仅存内存（不持久化），仍标 unavailable。
 */
const MOCK_MODULE_NOTE =
  '社区功能未接入真实用户与评论数据源，暂无真实数据；列表为空不是故障，是诚实空态';

// ==================== 内存存储（生产环境应用数据库） ====================

interface Comment {
  id: number;
  stockSymbol: string;
  userId: string;
  username: string;
  avatarUrl: string;
  content: string;
  parentId: number | null;  // 回复的评论ID
  likes: number;
  likedBy: string[];
  replies: number;
  createdAt: string;
  updatedAt: string;
  isEdited: boolean;
  isPinned: boolean;
}

interface UserProfile {
  id: number;
  username: string;
  displayName: string;
  avatarUrl: string;
  bio: string;
  role: 'user' | 'analyst' | 'vip' | 'admin';
  followers: number;
  following: number;
  totalPosts: number;
  totalLikes: number;
  joinedAt: string;
  badges: string[];
  isVerified: boolean;
}

interface FollowRelation {
  followerId: string;
  followeeId: number;
  createdAt: string;
}

let commentIdCounter = 1;
const comments: Comment[] = [];
const followRelations: FollowRelation[] = [];

// 用户体系未接入：无内置用户，接口如实返回空列表（诚实红线：不内置模拟用户冒充真实社区）
const users: UserProfile[] = [];

// ==================== 路由引用使用 validation.ts 中的 schemas ====================

// ==================== 评论 API ====================

/**
 * GET /api/social/comments
 * 获取评论列表
 */
router.get('/social/comments', validateQuery(schemas.commentQuery), (req: Request, res: Response) => {
  const { stockSymbol, sortBy } = req.query as Record<string, string | undefined>;
  const page = parseInt((req.query.page as string) || '1', 10);
  const pageSize = parseInt((req.query.pageSize as string) || '20', 10);

  let filtered = [...comments];

  if (stockSymbol) {
    filtered = filtered.filter(c => c.stockSymbol === stockSymbol);
  }
  // 排序
  switch (sortBy) {
    case 'oldest':
      filtered.sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());
      break;
    case 'popular':
      filtered.sort((a, b) => b.likes - a.likes);
      break;
    default: // newest
      filtered.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }

  // 置顶评论优先
  const pinned = filtered.filter(c => c.isPinned);
  const unpinned = filtered.filter(c => !c.isPinned);
  const sorted = [...pinned, ...unpinned];

  // 只返回顶级评论（不含回复）
  const topLevel = sorted.filter(c => c.parentId === null);

  const start = (page - 1) * pageSize;
  const paged = topLevel.slice(start, start + pageSize);

  // 添加回复数统计
  const enriched = paged.map(c => ({
    ...publicComment(c),
    replyCount: comments.filter(r => r.parentId === c.id).length,
  }));

  sendHonest(
    res,
    'unavailable',
    {
      comments: enriched,
      pagination: {
        page: Number(page),
        pageSize: Number(pageSize),
        totalCount: topLevel.length,
        totalPages: Math.ceil(topLevel.length / pageSize),
      },
    },
    200,
    { message: MOCK_MODULE_NOTE },
  );
});

/**
 * GET /api/social/comments/:id/replies
 * 获取评论的回复
 */
router.get('/social/comments/:id/replies', (req: Request, res: Response) => {
  const commentId = parseInt(req.params.id);
  const replies = comments
    .filter(c => c.parentId === commentId)
    .sort((a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime());

  sendHonest(res, 'unavailable', { replies: replies.map(publicComment) }, 200, { message: MOCK_MODULE_NOTE });
});

/**
 * POST /api/social/comments
 * 发表评论
 */
router.post('/social/comments', authMiddleware, validateBody(schemas.commentCreate), (req: Request, res: Response) => {
  const { stockSymbol, content, parentId } = req.body;
  const owner = getServerUserId(req);
  if (parentId && !comments.some(c=>c.id === parentId && c.stockSymbol === stockSymbol))
    return sendUnavailable(res,404,'评论不存在');

  const safeContent = content
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

  const comment: Comment = {
    id: commentIdCounter++,
    stockSymbol,
    userId: owner,
    username: '已登录用户',
    avatarUrl: '',
    content: safeContent,
    parentId: parentId || null,
    likes: 0,
    likedBy: [],
    replies: 0,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    isEdited: false,
    isPinned: false,
  };

  comments.push(comment);

  // 更新父评论回复数
  if (parentId) {
    const parent = comments.find(c => c.id === parentId);
    if (parent) parent.replies++;
  }

  sendHonest(res, 'unavailable', publicComment(comment), 201, { message: MOCK_MODULE_NOTE });
});

/**
 * POST /api/social/comments/:id/like
 * 点赞/取消点赞评论
 */
router.post('/social/comments/:id/like', authMiddleware, (req: Request, res: Response) => {
  const commentId = parseInt(req.params.id);
  const userId = getServerUserId(req);

  const comment = comments.find(c => c.id === commentId);
  if (!comment) {
    return sendUnavailable(res, 404, '评论不存在');
  }

  const likedIdx = comment.likedBy.indexOf(userId);
  if (likedIdx >= 0) {
    // 取消点赞
    comment.likedBy.splice(likedIdx, 1);
    comment.likes--;
  } else {
    // 点赞
    comment.likedBy.push(userId);
    comment.likes++;
  }

  sendHonest(
    res,
    'unavailable',
    {
      likes: comment.likes,
      isLiked: comment.likedBy.includes(userId),
    },
    200,
    { message: MOCK_MODULE_NOTE },
  );
});

/**
 * DELETE /api/social/comments/:id
 * 删除评论
 */
router.delete('/social/comments/:id', authMiddleware, (req: Request, res: Response) => {
  const commentId = parseInt(req.params.id);
  const userId = getServerUserId(req);

  const idx = comments.findIndex(c => c.id === commentId);
  if (idx === -1) {
    return sendUnavailable(res, 404, '评论不存在');
  }

  const comment = comments[idx];
  if (comment.userId !== userId) {
    return sendUnavailable(res, 403, '无权删除此评论');
  }

  // 同时删除所有子回复
  if (comments.some(c => c.parentId === commentId)) {
    return sendUnavailable(res,409,'已有回复，未删除他人的内容');
  }
  comments.splice(idx,1);
  const parent = comments.find(c=>c.id === comment.parentId);
  if (parent) parent.replies = Math.max(0,parent.replies - 1);

  sendHonest(res, 'unavailable', { message: '评论已删除' }, 200, {
    message: '评论已删除',
    note: MOCK_MODULE_NOTE,
  });
});

// ==================== 用户/分析师 API ====================

/**
 * GET /api/social/users
 * 获取用户列表（分析师排行）
 */
router.get('/social/users', (req: Request, res: Response) => {
  const role = req.query.role as string;
  const sortBy = (req.query.sortBy as string) || 'followers';

  let filtered = [...users];
  if (role) {
    filtered = filtered.filter(u => u.role === role);
  }

  switch (sortBy) {
    case 'totalPosts':
      filtered.sort((a, b) => b.totalPosts - a.totalPosts);
      break;
    case 'totalLikes':
      filtered.sort((a, b) => b.totalLikes - a.totalLikes);
      break;
    default:
      filtered.sort((a, b) => b.followers - a.followers);
  }

  sendHonest(res, 'unavailable', { users: filtered }, 200, { message: MOCK_MODULE_NOTE });
});

/**
 * GET /api/social/users/:username
 * 获取用户主页
 */
router.get('/social/users/:username', validateParams(schemas.userProfile), (req: Request, res: Response) => {
  const { username } = req.params;
  const user = users.find(u => u.username === username);

  if (!user) {
    return sendUnavailable(res, 404, '用户不存在');
  }

  // 获取用户最近评论
  const recentComments = comments
    .filter(c => c.userId === String(user.id))
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
    .slice(0, 10).map(publicComment);

  // 获取关注状态
  sendHonest(
    res,
    'unavailable',
    {
      profile: user,
      recentComments,

    },
    200,
    { message: MOCK_MODULE_NOTE },
  );
});

// ==================== 关注 API ====================

/**
 * POST /api/social/follow
 * 关注/取消关注用户
 */
router.post('/social/follow', authMiddleware, validateBody(schemas.follow), (req: Request, res: Response) => {
  const { followeeId } = req.body;
  const followerId = getServerUserId(req);

  if (followerId === String(followeeId)) {
    return sendUnavailable(res, 400, '不能关注自己');
  }

  const followee = users.find(u => u.id === followeeId);
  if (!followee) {
    return sendUnavailable(res, 404, '用户不存在');
  }

  const existingIdx = followRelations.findIndex(
    f => f.followerId === followerId && f.followeeId === followeeId
  );

  if (existingIdx >= 0) {
    // 取消关注
    followRelations.splice(existingIdx, 1);
    followee.followers = Math.max(0, followee.followers - 1);

    const follower = users.find(u => String(u.id) === followerId);
    if (follower) follower.following = Math.max(0, follower.following - 1);

    sendHonest(
      res,
      'unavailable',
      { isFollowing: false, followers: followee.followers },
      200,
      { message: MOCK_MODULE_NOTE },
    );
  } else {
    // 关注
    followRelations.push({
      followerId,
      followeeId,
      createdAt: new Date().toISOString(),
    });
    followee.followers++;

    const follower = users.find(u => String(u.id) === followerId);
    if (follower) follower.following++;

    sendHonest(
      res,
      'unavailable',
      { isFollowing: true, followers: followee.followers },
      200,
      { message: MOCK_MODULE_NOTE },
    );
  }
});

/**
 * GET /api/social/follow/status
 * 检查关注状态
 */
router.get('/social/follow/status', authMiddleware, validateQuery(schemas.followStatusQuery), (req: Request, res: Response) => {
  const followerId = getServerUserId(req);
  const followeeId = parseInt(req.query.followeeId as string);

  if (!followeeId) {
    return sendUnavailable(res, 400, '缺少 followeeId 参数');
  }

  const isFollowing = followRelations.some(
    f => f.followerId === followerId && f.followeeId === followeeId
  );

  sendHonest(res, 'unavailable', { isFollowing }, 200, { message: MOCK_MODULE_NOTE });
});

/**
 * GET /api/social/stats
 * 社区统计
 */
router.get('/social/stats', (_req: Request, res: Response) => {
  const analystCount = users.filter(u => u.role === 'analyst' || u.role === 'vip').length;

  sendHonest(
    res,
    'unavailable',
    {
      totalUsers: users.length,
      analystCount,
      totalComments: comments.length,
      totalFollows: followRelations.length,
      todayComments: comments.filter(c => {
        const today = new Date().toISOString().split('T')[0];
        return c.createdAt.startsWith(today);
      }).length,
    },
    200,
    { message: MOCK_MODULE_NOTE },
  );
});

export default router;
