/**
 * 增强自选股 API（完整版：分组 + 组内排序 + 完整快照同步）
 *
 * 数据模型（migrations/007_watchlist_groups.sql）：
 *   - watchlist(user_id, stock_id, notes, added_at, group_id, sort_index)
 *   - watchlist_groups(user_id, id, name, sort_index, created_at)，主键 (user_id, id)
 *     分组 id 是「用户内唯一」的客户端 id（每个用户都有 id='default' 的默认组）。
 *   - 'default' 是虚拟默认分组：即使 watchlist_groups 里没有该行，也始终视为可用。
 *
 * 诚实口径：
 *   - GET /watchlist 的分组查询失败如实标 groupsUnavailable / dataSource:'unavailable'，
 *     绝不把「表不可用」伪装成「你只有一个默认分组」；
 *   - 写操作失败一律如实返回失败（不再出现「（本地缓存）」式的假成功）；
 *   - POST /watchlist/sync 是「完整快照替换」：请求里的 groups 即该用户在云端的全部自选。
 *     事务可用时原子替换（失败整体回滚）；不支持事务的环境走 diff 式写入（先写后删，
 *     不提前清空旧数据），中途失败如实报告「可能不完整」并给出已写入/失败计数。
 */

import { Request, Response, Router } from 'express';
import { randomBytes } from 'crypto';
import { db } from '../db/dbFactory';
import { validateQuery, validateBody, validateParams, schemas } from '../middleware/validation';
import { queryCache } from '../utils/queryCache';
import { authMiddleware, AuthenticatedRequest } from '../middleware/auth';

const router = Router();

// 鉴权口径（S4 强制鉴权）：
// 本路由所有端点先过 authMiddleware，无/无效 Bearer token 一律 401；
// 身份只从服务端取（见 getAuthUserId：JWT sub 字符串，watchlist.user_id 列为 varchar），
// 绝不信任 req.query.userId / req.body.userId。
// 注意：本路由挂在 '/api' 前缀下，若写成 router.use(middleware)（无路径），
// Express 会让所有落入本路由的 /api/* 请求先过中间件，误伤挂载在其后的其它
// /api 子路由——因此必须保留 '/watchlist' 路径收敛写法。
router.use('/watchlist', authMiddleware);

// 自选股同步（完整快照）的硬上限：防止异常 payload 拖垮单次请求
const MAX_SYNC_GROUPS = 50;
const MAX_SYNC_STOCKS = 2000;
/** 分组 id 允许字符（与 watchlist_groups.id / watchlist.group_id VARCHAR(64) 对齐） */
const GROUP_ID_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;
/** 股票代码允许字符（与 stocks.symbol / Joi stockSymbol 对齐） */
const SYMBOL_PATTERN = /^[A-Za-z0-9.]{1,20}$/;
/** 分组名上限（与 Joi watchlistGroupCreate 的 max(20) 对齐） */
const GROUP_NAME_MAX = 20;

/**
 * 从服务端确定数据库用户ID（F05 + S4 强制鉴权）
 * 绝不信任 req.query.userId / req.body.userId，避免越权（IDOR）
 *
 * 真实用户 sub 形如 `user_${ts}_${rand}` 的字符串，watchlist.user_id 为 varchar，
 * 直接用 JWT sub 作为服务端身份字符串；取不到（正常流程到不了，authMiddleware 已拦截）
 * 返回 null（fail-closed：403）。
 */
function getAuthUserId(req: Request): string | null {
  const aReq = req as AuthenticatedRequest;
  const sub = aReq.userId;
  return typeof sub === 'string' && sub.length > 0 ? sub : null;
}

/**
 * 身份无法映射到数据库用户时的统一响应（403，fail-closed）
 */
function sendUnauthorized(res: Response): Response {
  return res.status(403).json({
    success: false,
    error: '当前账号无法访问自选股数据',
    code: 'IDENTITY_UNMAPPED',
  });
}

/**
 * 写操作成功后清理该用户的自选股 GET 缓存（GET /watchlist 走 10s queryCache）。
 * 缓存清理失败不影响已落库数据（最迟 10 秒后 GET 也会读到新数据），仅告警。
 */
function invalidateUserWatchlistCache(userId: string): void {
  try {
    const cache = queryCache as unknown as { invalidate?: (pattern?: string) => void };
    cache.invalidate?.(`watchlist:${userId}:`);
  } catch (e) {
    console.warn('[Watchlist] 清理自选股查询缓存失败（不影响已落库数据，GET 最迟 10 秒后可见新数据）:', e);
  }
}

/** DB 缺表/缺函数类错误（用于诚实标 unavailable / 503，而不是吞掉或伪造成功） */
function isStorageUnavailableError(error: unknown): boolean {
  const msg = (error as Error)?.message || '';
  return msg.includes('does not exist') || msg.includes('not a function');
}

/**
 * 分组归属校验：'default' 是虚拟默认分组（无需落库，始终可用）；
 * 其它分组必须真实存在且属于当前用户。
 * 注意：不 catch——数据库异常向上抛由调用方按 500/503 如实返回，绝不当作「分组不存在」。
 */
async function groupExistsForUser(userId: string, groupId: string): Promise<boolean> {
  if (groupId === 'default') return true;
  const row = await db.connection('watchlist_groups')
    .where('user_id', userId)
    .where('id', groupId)
    .first();
  return !!row;
}

/** 从分组行数组里取最大 sort_index（空数组返回 -1） */
function maxSortIndexOf(rows: unknown): number {
  if (!Array.isArray(rows)) return -1;
  return rows.reduce((max: number, r: any) => {
    const v = Number(r?.sort_index ?? r?.sortIndex);
    return Number.isFinite(v) && v > max ? v : max;
  }, -1);
}

/**
 * 获取自选股列表（含分组）
 * GET /api/watchlist
 *
 * 返回：
 *   data.watchlist: 每行含 groupId / sortIndex（旧行缺省为 'default' / 0）
 *   data.groups: [{id, name, sortIndex}]（按 sortIndex 升序；表为空时给虚拟默认组）；
 *                分组查询失败时为 null + groupsUnavailable:true + dataSource:'unavailable'
 */
router.get('/watchlist', validateQuery(schemas.watchlistQuery), async (req: Request, res: Response) => {
  try {
    const userId = getAuthUserId(req);
    if (userId === null) return sendUnauthorized(res);
    // groupId 为可选过滤：缺省/空串时返回该用户全部自选；传了则按 watchlist.group_id 精确过滤
    const groupId = typeof req.query.groupId === 'string' && req.query.groupId ? req.query.groupId : undefined;
    const cacheKey = `watchlist:${userId}:${groupId || 'all'}`;

    const result = await queryCache.query(cacheKey, async () => {
      // 先获取自选股列表（带分组与组内排序），再逐个获取最新行情
      const watchlistQuery = db.connection('watchlist as w')
        .join('stocks as s', 'w.stock_id', 's.id')
        .where('w.user_id', userId);
      if (groupId) {
        watchlistQuery.where('w.group_id', groupId);
      }
      const watchlistRows = await watchlistQuery
        .select(
          's.id',
          's.symbol',
          's.name',
          's.market',
          's.industry',
          'w.added_at as addedAt',
          'w.notes',
          'w.group_id as groupId',
          'w.sort_index as sortIndex'
        )
        .orderBy('w.group_id', 'asc')
        .orderBy('w.sort_index', 'asc')
        .orderBy('w.id', 'asc');

      // 逐个获取最新行情（并在响应层归一化 groupId/sortIndex，兼容旧行/旧 mock）
      const enriched = await Promise.all((watchlistRows || []).map(async (raw: any) => {
        const row = {
          ...raw,
          groupId: typeof raw?.groupId === 'string' && raw.groupId ? raw.groupId : 'default',
          sortIndex: Number.isFinite(Number(raw?.sortIndex)) ? Number(raw.sortIndex) : 0,
        };
        const quote = await db.connection('daily_quotes')
          .where('stock_id', row.id)
          .orderBy('trade_date', 'desc')
          .first()
          .catch(() => null);
        return {
          ...row,
          closePrice: quote?.close_price,
          changePercent: quote?.change_percent,
          volume: quote?.volume,
          turnover: quote?.turnover,
          marketCap: quote?.market_cap,
        };
      }));

      // 获取分组信息
      //
      // 诚实红线（P0-HONESTY2）：旧实现 `.catch(() => [])` 把「分组查询失败」
      // 与「该用户确实没有分组」压成同一个空数组，再由下方兜底补一个
      // 「默认分组」——于是**数据库故障被伪装成「你只有一个默认分组」**，
      // 前端完全看不出来，后续任何分组操作都会写向一个不存在的分组。
      // 现在把失败如实暴露为 groupsUnavailable，让上层标 unavailable。
      let groups: Array<{ id: string; name: string; sortIndex: number }> | null = null;
      let groupsUnavailable = false;
      try {
        groups = await db.connection('watchlist_groups')
          .where('user_id', userId)
          .select('id', 'name', 'sort_index as sortIndex')
          .orderBy('sort_index', 'asc');
      } catch (e) {
        groupsUnavailable = true;
        console.error('[Watchlist] 分组查询失败，如实标记 unavailable:', e);
      }

      return {
        watchlist: enriched,
        // 分组不可用时给 null（不是伪造的「默认分组」）；前端据此提示而非假装有分组
        groups: groupsUnavailable
          ? null
          : (groups && groups.length > 0 ? groups : [{ id: 'default', name: '默认分组', sortIndex: 0 }]),
        groupsUnavailable,
      };
    }, 10000); // 10秒缓存

    res.json({
      success: true,
      data: {
        ...result,
        // 分组查询失败时整体标 unavailable（watchlist 行本身仍可用，故一并说明）
        ...(result.groupsUnavailable
          ? { dataSource: 'unavailable', message: '自选股分组查询失败，分组信息不可用' }
          : { dataSource: 'real' }),
      },
    });
  } catch (error) {
    console.error('获取自选股列表失败:', error);
    // InMemoryDatabase doesn't support watchlist joins — return empty gracefully
    const msg = (error as Error).message || '';
    if (msg.includes('does not exist') || msg.includes('not a function') || process.env.DATABASE_URL === undefined) {
      // 诚实红线（P0-HONESTY2）：这是「后端不提供自选股能力」，
      // 不是「你确实没有自选股」。必须标unavailable，
      // 且 groups 给 null 而非伪造一个「默认分组」。
      return res.json({
        success: true,
        data: {
          watchlist: null,
          groups: null,
          dataSource: 'unavailable',
          message: '当前部署未提供自选股存储能力（数据库不可用），自选股数据不可用',
        },
      });
    }
    res.status(500).json({ success: false, error: '获取自选股列表失败' });
  }
});

/**
 * 添加自选股
 * POST /api/watchlist
 *
 * body: { symbol, notes?, groupId?='default' }
 * 行为：写 group_id 与 sort_index（该用户该组现有最大 sort_index + 1，空组从 0 起）；
 *      groupId 非 default 且该用户没有该分组 → 400（不静默落到 default）。
 */
router.post('/watchlist', validateBody(schemas.watchlistAdd), async (req: Request, res: Response) => {
  try {
    const { symbol, notes } = req.body;
    const groupId = typeof req.body.groupId === 'string' && req.body.groupId.trim()
      ? req.body.groupId.trim()
      : 'default';
    const userId = getAuthUserId(req);
    if (userId === null) return sendUnauthorized(res);

    if (!symbol) {
      return res.status(400).json({ success: false, error: '需要提供股票代码' });
    }

    // 分组归属校验：非 default 分组必须真实属于当前用户
    if (!GROUP_ID_PATTERN.test(groupId)) {
      return res.status(400).json({ success: false, error: '分组 ID 非法', code: 'INVALID_GROUP_ID' });
    }
    if (!(await groupExistsForUser(userId, groupId))) {
      return res.status(400).json({ success: false, error: '分组不存在', code: 'GROUP_NOT_FOUND' });
    }

    const stock = await db.getStockBySymbol(symbol);
    if (!stock) {
      return res.status(404).json({ success: false, error: '股票不存在' });
    }

    // 检查是否已添加
    const existing = await db.connection('watchlist')
      .where('user_id', userId)
      .where('stock_id', stock.id)
      .first();

    if (existing) {
      return res.status(409).json({ success: false, error: '该股票已在自选列表中' });
    }

    // 该用户该分组现有最大 sort_index + 1（空组从 0 起）
    const siblings = await db.connection('watchlist')
      .where('user_id', userId)
      .where('group_id', groupId)
      .select('sort_index');
    const sortIndex = maxSortIndexOf(siblings) + 1;

    await db.connection('watchlist').insert({
      user_id: userId,
      stock_id: stock.id,
      notes: notes || null,
      added_at: new Date(),
      group_id: groupId,
      sort_index: sortIndex,
    });

    invalidateUserWatchlistCache(userId);

    res.status(201).json({
      success: true,
      data: { stockId: stock.id, symbol: stock.symbol, name: stock.name, groupId, sortIndex },
      message: '已添加到自选股',
    });
  } catch (error) {
    console.error('添加自选股失败:', error);
    if (isStorageUnavailableError(error)) {
      return res.status(503).json({ success: false, error: '自选股存储不可用，未添加', code: 'WATCHLIST_UNAVAILABLE' });
    }
    res.status(500).json({ success: false, error: '添加自选股失败' });
  }
});

/**
 * 删除自选股
 * DELETE /api/watchlist/:symbol
 */
router.delete('/watchlist/:symbol', validateParams(schemas.stockSymbol), async (req: Request, res: Response) => {
  try {
    const { symbol } = req.params;
    const userId = getAuthUserId(req);
    if (userId === null) return sendUnauthorized(res);

    const stock = await db.getStockBySymbol(symbol);
    if (!stock) {
      return res.status(404).json({ success: false, error: '股票不存在' });
    }

    const deleted = await db.connection('watchlist')
      .where('user_id', userId)
      .where('stock_id', stock.id)
      .delete();

    if (deleted === 0) {
      return res.status(404).json({ success: false, error: '该股票不在自选列表中' });
    }

    invalidateUserWatchlistCache(userId);
    res.json({ success: true, message: '已从自选股移除' });
  } catch (error) {
    console.error('删除自选股失败:', error);
    if (isStorageUnavailableError(error)) {
      return res.status(503).json({ success: false, error: '自选股存储不可用，未删除', code: 'WATCHLIST_UNAVAILABLE' });
    }
    res.status(500).json({ success: false, error: '删除自选股失败' });
  }
});

/**
 * 更新自选股（分组/排序/备注）
 * PATCH /api/watchlist/:symbol
 * body: { notes?, groupId?, sortIndex? }
 */
router.patch('/watchlist/:symbol', validateParams(schemas.stockSymbol), validateBody(schemas.watchlistUpdate), async (req: Request, res: Response) => {
  try {
    const { symbol } = req.params;
    const { notes, groupId, sortIndex } = req.body;
    const userId = getAuthUserId(req);
    if (userId === null) return sendUnauthorized(res);

    const updateData: Record<string, string | number | null> = {};
    if (notes !== undefined) updateData.notes = notes;
    if (groupId !== undefined) {
      const gid = typeof groupId === 'string' ? groupId.trim() : '';
      if (!gid || !GROUP_ID_PATTERN.test(gid)) {
        return res.status(400).json({ success: false, error: '分组 ID 非法', code: 'INVALID_GROUP_ID' });
      }
      if (!(await groupExistsForUser(userId, gid))) {
        return res.status(400).json({ success: false, error: '分组不存在', code: 'GROUP_NOT_FOUND' });
      }
      updateData.group_id = gid;
    }
    if (sortIndex !== undefined) updateData.sort_index = sortIndex;

    if (Object.keys(updateData).length === 0) {
      return res.status(400).json({ success: false, error: '没有需要更新的字段' });
    }

    const stock = await db.getStockBySymbol(symbol);
    if (!stock) {
      return res.status(404).json({ success: false, error: '股票不存在' });
    }

    const updated = await db.connection('watchlist')
      .where('user_id', userId)
      .where('stock_id', stock.id)
      .update(updateData);

    if (updated === 0) {
      return res.status(404).json({ success: false, error: '该股票不在自选列表中' });
    }

    invalidateUserWatchlistCache(userId);
    res.json({ success: true, message: '已更新' });
  } catch (error) {
    console.error('更新自选股失败:', error);
    res.status(500).json({ success: false, error: '更新自选股失败' });
  }
});

/**
 * 批量排序 / 移动分组
 * PUT /api/watchlist/reorder
 * body: { items: [{ symbol, sortIndex, groupId? }] }
 *
 * 行为：真正写 sort_index；给了 groupId 则同时写 group_id（非 default 必须属于当前用户）；
 *      不再覆盖 notes（旧实现把 notes 写成 item.notes||null，拖拽一次就把备注清空）。
 */
router.put('/watchlist/reorder', validateBody(schemas.watchlistReorder), async (req: Request, res: Response) => {
  try {
    const { items } = req.body; // [{ symbol, sortIndex, groupId }]
    const userId = getAuthUserId(req);
    if (userId === null) return sendUnauthorized(res);

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, error: '需要提供排序数据' });
    }

    // 先校验涉及的非默认分组均存在（避免部分更新后才发现分组非法）
    const groupChecked = new Map<string, boolean>();
    for (const item of items) {
      const gid = item.groupId;
      if (!gid || gid === 'default') continue;
      if (!GROUP_ID_PATTERN.test(gid)) {
        return res.status(400).json({ success: false, error: '分组 ID 非法', code: 'INVALID_GROUP_ID' });
      }
      if (!groupChecked.has(gid)) {
        groupChecked.set(gid, await groupExistsForUser(userId, gid));
      }
      if (!groupChecked.get(gid)) {
        return res.status(400).json({ success: false, error: `分组不存在: ${gid}`, code: 'GROUP_NOT_FOUND' });
      }
    }

    let updated = 0;
    let skipped = 0;
    for (const item of items) {
      const stock = await db.getStockBySymbol(item.symbol);
      if (!stock) {
        skipped++;
        continue;
      }
      const patch: Record<string, number | string> = { sort_index: item.sortIndex };
      if (item.groupId) patch.group_id = item.groupId;
      const n = await db.connection('watchlist')
        .where('user_id', userId)
        .where('stock_id', stock.id)
        .update(patch);
      if (typeof n === 'number' && n > 0) updated++;
      else skipped++;
    }

    if (updated > 0) invalidateUserWatchlistCache(userId);

    if (updated === 0 && skipped > 0) {
      return res.json({
        success: false,
        updated,
        skipped,
        message: `未更新任何自选股：${skipped} 只未找到或不在自选列表中`,
      });
    }
    const message = skipped > 0
      ? `排序已更新 ${updated} 只，另有 ${skipped} 只未找到或不在自选列表中已跳过`
      : '排序已更新';
    res.json({ success: true, updated, skipped, message });
  } catch (error) {
    console.error('批量排序失败:', error);
    res.status(500).json({ success: false, error: '批量排序失败' });
  }
});

/**
 * 创建分组
 * POST /api/watchlist/groups
 * body: { name }
 *
 * 行为：同用户重名 → 409；sort_index = 该用户现有分组的 max+1
 *      （尚无任何分组行时为 1——0 让给排序最前的虚拟默认分组；不是旧实现的固定 999）。
 */
router.post('/watchlist/groups', validateBody(schemas.watchlistGroupCreate), async (req: Request, res: Response) => {
  try {
    const { name } = req.body;
    const userId = getAuthUserId(req);
    if (userId === null) return sendUnauthorized(res);

    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!trimmed) {
      return res.status(400).json({ success: false, error: '分组名称不能为空' });
    }
    if (trimmed.length > GROUP_NAME_MAX) {
      return res.status(400).json({ success: false, error: `分组名称不能超过 ${GROUP_NAME_MAX} 个字符` });
    }

    // 同用户重名校验（分组名是展示用，不跨用户冲突）
    const dup = await db.connection('watchlist_groups')
      .where('user_id', userId)
      .where('name', trimmed)
      .first();
    if (dup) {
      return res.status(409).json({ success: false, error: '同名分组已存在', code: 'GROUP_NAME_DUPLICATE' });
    }

    const existing = await db.connection('watchlist_groups')
      .where('user_id', userId)
      .select('sort_index');
    const maxSort = maxSortIndexOf(existing);
    const sortIndex = maxSort >= 0 ? maxSort + 1 : 1;

    // 随机后缀用 crypto（不用 Math.random：供数路径禁 Math.random，见 honesty-scan 规则 A），避免同毫秒创建撞主键
    const id = `group_${Date.now()}_${randomBytes(3).toString('hex')}`;

    await db.connection('watchlist_groups').insert({
      id,
      user_id: userId,
      name: trimmed,
      sort_index: sortIndex,
      created_at: new Date(),
    });

    invalidateUserWatchlistCache(userId);

    res.status(201).json({
      success: true,
      data: { id, name: trimmed, sortIndex },
      message: '分组已创建',
    });
  } catch (error) {
    console.error('创建分组失败:', error);
    if (isStorageUnavailableError(error)) {
      return res.status(503).json({
        success: false,
        error: '分组存储不可用（watchlist_groups 表不存在或未迁移），未创建分组',
        code: 'GROUPS_UNAVAILABLE',
      });
    }
    res.status(500).json({ success: false, error: '创建分组失败' });
  }
});

/**
 * 删除分组
 * DELETE /api/watchlist/groups/:id
 *
 * 行为：归属校验（不存在或不属于当前用户 → 404，不泄露资源是否存在）；
 *      default 不可删（400）；组内股票按原 sort_index 顺序追加到 default 分组末尾；
 *      修掉旧代码把表名误写成 user_watchlist（该表不存在，移动从未发生）的问题。
 */
router.delete('/watchlist/groups/:id', validateParams(schemas.watchlistGroupDelete), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    if (id === 'default') {
      return res.status(400).json({ success: false, error: '默认分组不能删除' });
    }

    const userId = getAuthUserId(req);
    if (userId === null) return sendUnauthorized(res);

    // F05: 归属校验 — 分组不存在或不属于当前用户，统一返回 404（不泄露资源是否存在）
    // 注意：不 catch 成 null——数据库异常如实走 500，不能伪装成「分组不存在」
    const owned = await db.connection('watchlist_groups')
      .where('id', id)
      .where('user_id', userId)
      .first();

    if (!owned) {
      return res.status(404).json({ success: false, error: '分组不存在' });
    }

    // 将该分组的股票移到默认分组（表是 watchlist，不是 user_watchlist）
    const movingRaw = await db.connection('watchlist')
      .where('user_id', userId)
      .where('group_id', id)
      .select('id', 'sort_index');
    const moving = (Array.isArray(movingRaw) ? movingRaw : []).slice().sort((a: any, b: any) => {
      const sa = Number(a?.sort_index ?? a?.sortIndex);
      const sb = Number(b?.sort_index ?? b?.sortIndex);
      if (Number.isFinite(sa) && Number.isFinite(sb) && sa !== sb) return sa - sb;
      const ia = Number(a?.id);
      const ib = Number(b?.id);
      return Number.isFinite(ia) && Number.isFinite(ib) ? ia - ib : 0;
    });

    const defaultRows = await db.connection('watchlist')
      .where('user_id', userId)
      .where('group_id', 'default')
      .select('sort_index');
    let nextSort = maxSortIndexOf(defaultRows) + 1;

    for (const row of moving) {
      await db.connection('watchlist')
        .where('user_id', userId)
        .where('id', row.id)
        .update({ group_id: 'default', sort_index: nextSort++ });
    }

    await db.connection('watchlist_groups')
      .where('id', id)
      .where('user_id', userId)
      .delete();

    invalidateUserWatchlistCache(userId);

    const moved = moving.length;
    res.json({
      success: true,
      moved,
      message: moved > 0 ? `分组已删除，${moved} 只股票已移至默认分组` : '分组已删除',
    });
  } catch (error) {
    console.error('删除分组失败:', error);
    res.status(500).json({ success: false, error: '删除分组失败' });
  }
});

/* ============================================================================
 * 完整快照同步（POST /api/watchlist/sync）
 * ==========================================================================*/

interface SyncGroup {
  id: string;
  name: string;
  sortIndex: number;
  symbols: string[];
}

interface SnapshotRow {
  stockId: number;
  groupId: string;
  sortIndex: number;
  notes: string | null;
  addedAt: Date | string | null;
}

/**
 * 归一化请求快照里的分组：id 只允许 [A-Za-z0-9_.-]{1,64}，非法/缺失时生成
 * `group_${index+1}`；同一快照内重复 id 追加 `_2`/`_3`…（前端若有重复 id 不因主键冲突整体失败）。
 * 分组名 trim 后为空则给「分组N」，截断到 20 字符（与创建分组接口上限一致）。
 * 非法股票代码在这里计数跳过（不中断其它股票）。
 */
function normalizeSyncGroups(rawGroups: unknown[]): { groups: SyncGroup[]; invalidStocks: number } {
  const usedIds = new Set<string>();
  const groups: SyncGroup[] = [];
  let invalidStocks = 0;

  rawGroups.forEach((rawGroup, index) => {
    const g = (rawGroup && typeof rawGroup === 'object' ? rawGroup : {}) as Record<string, unknown>;
    let base = typeof g.id === 'string' ? g.id.trim() : '';
    if (!base || !GROUP_ID_PATTERN.test(base)) base = `group_${index + 1}`;
    let id = base;
    let n = 2;
    while (usedIds.has(id)) {
      id = `${base.slice(0, 60)}_${n++}`;
    }
    usedIds.add(id);

    const rawName = typeof g.name === 'string' ? g.name.trim() : '';
    const name = (rawName || `分组${index + 1}`).slice(0, GROUP_NAME_MAX);

    const symbols: string[] = [];
    const rawStocks = Array.isArray(g.stocks) ? g.stocks : [];
    for (const rawStock of rawStocks) {
      const st = (rawStock && typeof rawStock === 'object' ? rawStock : {}) as Record<string, unknown>;
      const sym = typeof st.symbol === 'string' ? st.symbol.trim() : '';
      if (!sym || !SYMBOL_PATTERN.test(sym)) {
        invalidStocks++;
        console.warn('[Watchlist] 同步跳过非法股票代码:', st.symbol);
        continue;
      }
      symbols.push(sym);
    }

    groups.push({ id, name, sortIndex: index, symbols });
  });

  return { groups, invalidStocks };
}

/**
 * 把完整快照应用到 DB（runner 可为 knex 事务 trx，也可为普通连接）。
 *
 * 采用「diff 式写入」而非「先清空再插入」：
 *   1) 分组：已存在同 id 的更新 name/sort_index；新增的 insert（先不删旧组）
 *   2) 自选股：已存在（user_id+stock_id）的更新 group_id/sort_index（保留 notes/added_at）；
 *              新增的 insert（带 group_id/sort_index）
 *   3) 删除快照里已不存在的旧自选行
 *   4) 删除快照里已不存在的旧分组行
 * 这样即使在无事务环境（InMemory / 测试桩）中途失败，也不会在写入前先把用户旧数据清空；
 * progress.stocksWritten 记录已成功写入的自选股数，供失败时如实报告。
 */
async function applySnapshot(
  runner: any,
  userId: string,
  desiredGroups: SyncGroup[],
  desiredRows: SnapshotRow[],
  existingRows: any[],
  existingGroups: any[],
  progress: { stocksWritten: number },
): Promise<void> {
  const existingGroupIds = new Set(existingGroups.map((g) => String(g.id)));
  const existingByStock = new Map<number, any>();
  for (const r of existingRows) existingByStock.set(Number(r.stock_id), r);

  for (const g of desiredGroups) {
    if (existingGroupIds.has(g.id)) {
      await runner('watchlist_groups')
        .where('user_id', userId)
        .where('id', g.id)
        .update({ name: g.name, sort_index: g.sortIndex });
    } else {
      await runner('watchlist_groups').insert({
        id: g.id,
        user_id: userId,
        name: g.name,
        sort_index: g.sortIndex,
        created_at: new Date(),
      });
    }
  }

  for (const r of desiredRows) {
    if (existingByStock.has(r.stockId)) {
      await runner('watchlist')
        .where('user_id', userId)
        .where('stock_id', r.stockId)
        .update({ group_id: r.groupId, sort_index: r.sortIndex });
    } else {
      await runner('watchlist').insert({
        user_id: userId,
        stock_id: r.stockId,
        notes: r.notes,
        added_at: r.addedAt,
        group_id: r.groupId,
        sort_index: r.sortIndex,
      });
    }
    progress.stocksWritten++;
  }

  const desiredStockIds = new Set(desiredRows.map((r) => r.stockId));
  for (const prev of existingRows) {
    const sid = Number(prev.stock_id);
    if (!desiredStockIds.has(sid)) {
      await runner('watchlist')
        .where('user_id', userId)
        .where('stock_id', sid)
        .delete();
    }
  }

  const desiredGroupIds = new Set(desiredGroups.map((g) => g.id));
  for (const g of existingGroups) {
    if (!desiredGroupIds.has(String(g.id))) {
      await runner('watchlist_groups')
        .where('user_id', userId)
        .where('id', String(g.id))
        .delete();
    }
  }
}

/**
 * 批量同步自选股（前端 localStorage → 后端 DB）—— 完整快照替换
 * POST /api/watchlist/sync
 *
 * 语义（2026-12-16 完整版升级，替换此前「只增不删的幂等 upsert」）：
 *   - 请求里的 groups 是**该用户在云端的全部自选**（本地为真源）：
 *     groups 的先后顺序 = 分组 sort_index；组内 stocks 顺序 = sort_index（0 起）；
 *     快照里没有的旧自选/旧分组会被删除；
 *   - 空数组 groups:[] 是合法快照 = 清空该用户全部自选与分组（返回 success:true, synced:0）；
 *   - 缺少/非数组 groups → 400（绝不当作「无需同步」，更不会清空云端数据）；
 *   - 未知/非法/重复 symbol 计入 failed 并跳过，其余仍落库（success = failed===0）；
 *   - 事务可用时（PG knex.transaction）原子执行，写入失败整体回滚并如实
 *     返回 success:false / synced:0 / failed:N，message 标「已回滚（云端自选未改动）」；
 *   - 事务不可用的环境（内存库/测试桩）退化为顺序 diff 写入，中途失败按实际写入数
 *     返回 synced/failed，message 明示「当前环境不支持事务，云端快照可能不完整」。
 *   - 旧行同 stock 的 notes/added_at 在同步中保留（按 stock_id 继承）。
 */
router.post('/watchlist/sync', async (req: Request, res: Response) => {
  try {
    const rawGroups = req.body?.groups;
    const userId = getAuthUserId(req);
    if (userId === null) return sendUnauthorized(res);

    if (!Array.isArray(rawGroups)) {
      return res.status(400).json({
        success: false,
        error: '请求体需要提供 groups 数组（本地完整快照）',
        code: 'INVALID_SNAPSHOT',
      });
    }
    if (rawGroups.length > MAX_SYNC_GROUPS) {
      return res.status(400).json({
        success: false,
        error: `分组数量超过上限（最多 ${MAX_SYNC_GROUPS} 个）`,
        code: 'INVALID_SNAPSHOT',
      });
    }
    const inputStockCount = rawGroups.reduce(
      (sum: number, g: any) => sum + (Array.isArray(g?.stocks) ? g.stocks.length : 0),
      0,
    );
    if (inputStockCount > MAX_SYNC_STOCKS) {
      return res.status(400).json({
        success: false,
        error: `单次同步的股票数量超过上限（最多 ${MAX_SYNC_STOCKS} 只）`,
        code: 'INVALID_SNAPSHOT',
      });
    }

    const { groups: desiredGroups, invalidStocks } = normalizeSyncGroups(rawGroups);
    let failed = invalidStocks;

    // 读取旧状态（在写入前读：用于保留 notes/added_at 以及 diff 删除旧行/旧组）
    const existingRowsRaw = await db.connection('watchlist')
      .where('user_id', userId)
      .select('stock_id', 'notes', 'added_at', 'group_id', 'sort_index');
    const existingRows: any[] = Array.isArray(existingRowsRaw) ? existingRowsRaw : [];
    const existingGroupsRaw = await db.connection('watchlist_groups')
      .where('user_id', userId)
      .select('id', 'name', 'sort_index');
    const existingGroups: any[] = Array.isArray(existingGroupsRaw) ? existingGroupsRaw : [];

    const existingByStock = new Map<number, any>();
    for (const r of existingRows) existingByStock.set(Number(r.stock_id), r);

    // 解析所有 symbol → stocks.id（未知 symbol 计入 failed 并跳过，不中断其它股票）
    const seenSymbols = new Set<string>();
    const desiredRows: SnapshotRow[] = [];
    const now = new Date();
    for (const g of desiredGroups) {
      let idx = 0;
      for (const symbol of g.symbols) {
        if (seenSymbols.has(symbol)) {
          failed++;
          console.warn('[Watchlist] 同步跳过快照内重复股票代码:', symbol);
          continue;
        }
        seenSymbols.add(symbol);
        try {
          const row = await db.connection('stocks').where('symbol', symbol).first();
          if (!row || typeof row.id !== 'number') {
            failed++;
            console.warn('[Watchlist] 同步跳过：股票代码在库中不存在:', symbol);
            continue;
          }
          const prev = existingByStock.get(row.id);
          desiredRows.push({
            stockId: row.id,
            groupId: g.id,
            sortIndex: idx++,
            notes: prev?.notes ?? null,
            addedAt: prev?.added_at ?? now,
          });
        } catch (e) {
          failed++;
          console.error('[Watchlist] 同步查询股票代码失败:', symbol, e);
        }
      }
    }

    const conn = db.connection as any;
    const useTransaction = typeof conn?.transaction === 'function';
    const baseFailed = failed;
    const progress = { stocksWritten: 0 };
    let synced = 0;
    let writeError: unknown = null;

    if (useTransaction) {
      try {
        await conn.transaction(async (trx: any) => {
          await applySnapshot(trx, userId, desiredGroups, desiredRows, existingRows, existingGroups, progress);
        });
        synced = desiredRows.length;
      } catch (e) {
        // 事务回滚：云端旧数据保持原样，一条都没落库；如实报全部未同步
        writeError = e;
        synced = 0;
        failed = baseFailed + desiredRows.length;
      }
    } else {
      try {
        await applySnapshot(conn, userId, desiredGroups, desiredRows, existingRows, existingGroups, progress);
        synced = desiredRows.length;
      } catch (e) {
        // 无事务：diff 写入已写部分保留，未写部分如实计失败
        writeError = e;
        synced = progress.stocksWritten;
        failed = baseFailed + (desiredRows.length - progress.stocksWritten);
      }
    }

    if (writeError) {
      console.error('[Watchlist] 同步写入失败:', writeError);
      const message = useTransaction
        ? `同步失败并已回滚（云端自选未改动）：${synced} 只成功、${failed} 只失败`
        : `同步中断：${synced} 只成功、${failed} 只失败；当前环境不支持事务，云端快照可能不完整（已写入部分保留，重试同步可补齐）`;
      return res.json({ success: false, synced, failed, message });
    }

    invalidateUserWatchlistCache(userId);

    const message = failed > 0
      ? `同步未完成：${synced} 只成功、${failed} 只失败`
      : desiredGroups.length === 0
        ? '云端自选已按空快照清空（0 只成功、0 只失败）'
        : `已同步 ${synced} 只自选股、${desiredGroups.length} 个分组`;

    res.json({
      success: failed === 0,
      synced,
      failed,
      message,
      groups: desiredGroups.map((g) => ({ id: g.id, name: g.name, sortIndex: g.sortIndex })),
    });
  } catch (error) {
    console.error('同步自选股失败:', error);
    if (isStorageUnavailableError(error)) {
      return res.status(503).json({
        success: false,
        error: '同步失败：自选股/分组存储不可用（请先执行数据库迁移 007_watchlist_groups.sql）',
        code: 'SYNC_STORAGE_UNAVAILABLE',
      });
    }
    res.status(500).json({ success: false, error: '同步失败' });
  }
});

export default router;
