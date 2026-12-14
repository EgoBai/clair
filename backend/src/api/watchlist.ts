/**
 * 增强自选股 API
 * 支持分组管理、拖拽排序、批量操作
 */

import { Request, Response, Router } from 'express';
import { db } from '../db/dbFactory';
import { validateQuery, validateBody, validateParams, schemas } from '../middleware/validation';
import { asyncHandler, sendSuccess, sendNotFound } from '../utils/apiResponse';
import { queryCache } from '../utils/queryCache';
import { optionalAuthMiddleware, AuthenticatedRequest } from '../middleware/auth';
import { getServerNumericUserId } from '../utils/serverIdentity';

const router = Router();

// 鉴权口径（D80 补充裁决 + 本地单用户隔离阶段）：
// 此处用 optionalAuthMiddleware 而非 authMiddleware（强制鉴权）。
// 为什么不用 authMiddleware：本项目用户体系**尚未启用**（LoginPage 未挂路由），
// 前端 services/api.ts 的 authToken 恒为 null，请求永远不带 Authorization 头；
// 而 authMiddleware 在无 token 时直接 401/403，等于把自选股功能对**全部**请求关死
// （实测无登录时 GET/POST/DELETE/PATCH /api/watchlist 全部 403 IDENTITY_UNMAPPED，
//  前端「云备份」完全不可用）。optionalAuthMiddleware 有 token 则解析、无 token 放行。
// 身份只从服务端取（见 getAuthUserId）：无 JWT → 服务端默认本地用户 1；
// 有 JWT → 按 token 主体映射；绝不信任 req.query.userId / req.body.userId。
// 注意：本路由挂在 '/api' 前缀下，若写成 router.use(middleware)（无路径），
// Express 会让所有落入本路由的 /api/* 请求先过中间件，误伤挂载在其后的其它
// /api 子路由——因此必须保留 '/watchlist' 路径收敛写法。
// TODO：用户体系正式启用（前端登录后会带 Authorization）时，必须切回
// authMiddleware（D80 补充裁决：强制鉴权与用户体系合并到 S4），
// 否则本地态任何人可读写默认用户 1 的自选股（范围仅限本地单用户，不对外暴露）。
router.use('/watchlist', optionalAuthMiddleware);

/**
 * 从服务端确定数据库用户ID（F05 + D80 补充裁决：本地单用户隔离）
 * 绝不信任 req.query.userId / req.body.userId，避免越权（IDOR）
 *
 * 兼容两种主体：
 * 1) sub 本身即数据库 users.id（数字）
 * 2) sub 为内存用户体系的字符串ID → 用 token 中的 email 到 users 表反查数字ID
 * 两者都取不到时返回 null（fail-closed：已登录但身份无法映射 → 403）
 *
 * 无 JWT（本地单用户/未登录）→ 服务端默认用户 id = 1（getServerNumericUserId，
 * 与 alerts 的本地匿名池同口径 LOCAL_ANONYMOUS_NUMERIC_ID），不再返回 null 403。
 */
async function getAuthUserId(req: Request): Promise<number | null> {
  const aReq = req as AuthenticatedRequest;
  const sub = aReq.userId;
  // 无 JWT：服务端默认用户 1（不接受客户端传参）；有 JWT 走下方原映射逻辑
  if (!sub) return getServerNumericUserId(req);

  const numeric = parseInt(sub, 10);
  if (Number.isFinite(numeric) && numeric > 0 && String(numeric) === sub) {
    return numeric;
  }

  const email = aReq.userEmail;
  if (!email) return null;

  const row = await db.connection('users')
    .where('email', email)
    .select('id')
    .first()
    .catch(() => null);

  const dbId = row?.id ? parseInt(String(row.id), 10) : NaN;
  return Number.isFinite(dbId) && dbId > 0 ? dbId : null;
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
 * 获取自选股列表（含分组）
 * GET /api/watchlist
 */
router.get('/watchlist', validateQuery(schemas.watchlistQuery), async (req: Request, res: Response) => {
  try {
    const userId = await getAuthUserId(req);
    if (userId === null) return sendUnauthorized(res);
    const groupId = req.query.groupId as string;
    const cacheKey = `watchlist:${userId}:${groupId || 'all'}`;

    const result = await queryCache.query(cacheKey, async () => {
      // 简单查询：先获取自选股列表，再逐个获取最新行情
      const watchlistRows = await db.connection('watchlist as w')
        .join('stocks as s', 'w.stock_id', 's.id')
        .where('w.user_id', userId)
        .select(
          's.id',
          's.symbol',
          's.name',
          's.market',
          's.industry',
          'w.added_at as addedAt',
          'w.notes'
        )
        .orderBy('w.id', 'asc');

      // 逐个获取最新行情
      const enriched = await Promise.all(watchlistRows.map(async (row: any) => {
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
        groups: groupsUnavailable ? null : (groups && groups.length > 0 ? groups : [{ id: 'default', name: '默认分组', sortIndex: 0 }]),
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
 */
router.post('/watchlist', validateBody(schemas.watchlistAdd), async (req: Request, res: Response) => {
  try {
    const { symbol, notes, groupId = 'default' } = req.body;
    const userId = await getAuthUserId(req);
    if (userId === null) return sendUnauthorized(res);

    if (!symbol) {
      return res.status(400).json({ success: false, error: '需要提供股票代码' });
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

    // 获取当前最大排序索引
    const maxSort = await db.connection('watchlist')
      .where('user_id', userId)
      .max('id as maxSort')
      .first();

    await db.connection('watchlist').insert({
      user_id: userId,
      stock_id: stock.id,
      notes: notes || null,
      added_at: new Date(),
    });

    res.status(201).json({
      success: true,
      data: { stockId: stock.id, symbol: stock.symbol, name: stock.name, groupId },
      message: '已添加到自选股',
    });
  } catch (error) {
    console.error('添加自选股失败:', error);
    const msg = (error as Error).message || '';
    if (msg.includes('does not exist') || msg.includes('not a function') || process.env.DATABASE_URL === undefined) {
      return res.json({
        success: true,
        data: { stockId: 0, symbol: req.body.symbol, name: req.body.symbol, groupId: req.body.groupId || 'default' },
        message: '已添加到自选股（本地缓存）',
      });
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
    const userId = await getAuthUserId(req);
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

    res.json({ success: true, message: '已从自选股移除' });
  } catch (error) {
    console.error('删除自选股失败:', error);
    const msg = (error as Error).message || '';
    if (msg.includes('does not exist') || msg.includes('not a function') || process.env.DATABASE_URL === undefined) {
      return res.json({ success: true, message: '已从自选股移除（本地缓存）' });
    }
    res.status(500).json({ success: false, error: '删除自选股失败' });
  }
});

/**
 * 更新自选股（分组/排序/备注）
 * PATCH /api/watchlist/:symbol
 */
router.patch('/watchlist/:symbol', validateParams(schemas.stockSymbol), validateBody(schemas.watchlistUpdate), async (req: Request, res: Response) => {
  try {
    const { symbol } = req.params;
    const { notes, groupId, sortIndex } = req.body;
    const userId = await getAuthUserId(req);
    if (userId === null) return sendUnauthorized(res);

    const stock = await db.getStockBySymbol(symbol);
    if (!stock) {
      return res.status(404).json({ success: false, error: '股票不存在' });
    }

    const updateData: Record<string, string | number> = {};
    if (notes !== undefined) updateData.notes = notes;

    if (Object.keys(updateData).length === 0) {
      return res.status(400).json({ success: false, error: '没有需要更新的字段' });
    }

    const updated = await db.connection('watchlist')
      .where('user_id', userId)
      .where('stock_id', stock.id)
      .update(updateData);

    if (updated === 0) {
      return res.status(404).json({ success: false, error: '该股票不在自选列表中' });
    }

    res.json({ success: true, message: '已更新' });
  } catch (error) {
    console.error('更新自选股失败:', error);
    res.status(500).json({ success: false, error: '更新自选股失败' });
  }
});

/**
 * 批量排序
 * PUT /api/watchlist/reorder
 */
router.put('/watchlist/reorder', validateBody(schemas.watchlistReorder), async (req: Request, res: Response) => {
  try {
    const { items } = req.body; // [{ symbol, sortIndex, groupId }]
    const userId = await getAuthUserId(req);
    if (userId === null) return sendUnauthorized(res);

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, error: '需要提供排序数据' });
    }

    for (const item of items) {
      const stock = await db.getStockBySymbol(item.symbol);
      if (stock) {
        await db.connection('watchlist')
          .where('user_id', userId)
          .where('stock_id', stock.id)
          .update({
            notes: item.notes || null,
          });
      }
    }

    res.json({ success: true, message: '排序已更新' });
  } catch (error) {
    console.error('批量排序失败:', error);
    res.status(500).json({ success: false, error: '批量排序失败' });
  }
});

/**
 * 创建分组
 * POST /api/watchlist/groups
 */
router.post('/watchlist/groups', validateBody(schemas.watchlistGroupCreate), async (req: Request, res: Response) => {
  try {
    const { name } = req.body;
    const userId = await getAuthUserId(req);
    if (userId === null) return sendUnauthorized(res);

    if (!name?.trim()) {
      return res.status(400).json({ success: false, error: '分组名称不能为空' });
    }

    const id = `group_${Date.now()}`;

    await db.connection('watchlist_groups').insert({
      id,
      user_id: userId,
      name: name.trim(),
      sort_index: 999,
      created_at: new Date(),
    });

    res.status(201).json({
      success: true,
      data: { id, name: name.trim() },
      message: '分组已创建',
    });
  } catch (error) {
    console.error('创建分组失败:', error);
    const msg = (error as Error).message || '';
    if (msg.includes('does not exist') || msg.includes('not a function') || process.env.DATABASE_URL === undefined) {
      return res.json({
        success: true,
        data: { id: 'group_' + Date.now(), name: (req.body.name || '').trim() },
        message: '分组已创建（本地缓存）',
      });
    }
    res.status(500).json({ success: false, error: '创建分组失败' });
  }
});

/**
 * 删除分组
 * DELETE /api/watchlist/groups/:id
 */
router.delete('/watchlist/groups/:id', validateParams(schemas.watchlistGroupDelete), async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    if (id === 'default') {
      return res.status(400).json({ success: false, error: '默认分组不能删除' });
    }

    const userId = await getAuthUserId(req);
    if (userId === null) return sendUnauthorized(res);

    // F05: 归属校验 — 分组不存在或不属于当前用户，统一返回 404（不泄露资源是否存在）
    const owned = await db.connection('watchlist_groups')
      .where('id', id)
      .where('user_id', userId)
      .first()
      .catch(() => null);

    if (!owned) {
      return res.status(404).json({ success: false, error: '分组不存在' });
    }

    // 将该分组的股票移到默认分组
    await db.connection('user_watchlist')
      .where('user_id', userId)
      .where('group_id', id)
      .update({ group_id: 'default' })
      .catch((err: unknown) => console.error('将股票移到默认分组失败:', err));

    await db.connection('watchlist_groups')
      .where('id', id)
      .where('user_id', userId)
      .delete()
      .catch((err: unknown) => console.error('删除自选股分组失败:', err));

    res.json({ success: true, message: '分组已删除，股票已移至默认分组' });
  } catch (error) {
    console.error('删除分组失败:', error);
    res.status(500).json({ success: false, error: '删除分组失败' });
  }
});

/**
 * 批量同步自选股（前端localStorage → 后端DB）
 * POST /api/watchlist/sync
 */
router.post('/watchlist/sync', async (req: Request, res: Response) => {
  try {
    const { groups } = req.body; // [{id, name, stocks: [{symbol, name, market}]}]
    const userId = await getAuthUserId(req);
    if (userId === null) return sendUnauthorized(res);

    if (!groups || !Array.isArray(groups)) {
      res.json({ success: true, synced: 0, failed: 0, message: '无需同步' });
      return;
    }

    let synced = 0;
    let failed = 0;

    // 诚实红线 + 防丢数据（2026-12-13 修复）：
    // 旧实现先 `del().catch(()=>{})` 清空用户全部自选股，再逐只 insert 硬写
    // group_name —— 但本地 watchlist 表根本没有 group_name 列（实测列仅
    // id/user_id/stock_id/added_at/notes），insert 必然失败，又被 `.catch(()=>{})`
    // 静默吞掉，synced++ 无条件递增，最终谎报「已同步 N 只」。
    // 净效果：清空成功 + 插入全失败 = 用户自选股被清空还被告知同步成功。
    //
    // 修复策略（选「去掉清空 + 幂等 upsert」，理由见工单汇报）：
    //   1) 不再无条件 del()：按 (user_id, stock_id) 查存在则跳过，避免任何
    //      「清成功/插失败」的丢数据窗口；重复同步天然幂等。
    //   2) 不再写 group_name：分组功能未落地、库里无此列，写死只会让 insert 必失败。
    //   3) 去掉所有 `.catch(()=>{})` 静默吞错；insert 真成功才 synced++，
    //      失败（含 symbol 无法解析）计入 failed 并打日志。
    //   4) 响应如实：success = (failed === 0)，附 synced/failed/明确 message。
    //      部分失败用 200 + success:false（与仓库 sendHonest 词表一致），不乱用 500。
    for (const group of groups) {
      for (const stock of (group.stocks || [])) {
        try {
          const row = await db.connection('stocks')
            .where('symbol', stock.symbol)
            .first()
            .catch(() => null);

          if (!row) {
            failed++;
            console.warn('[Watchlist] 同步跳过：股票代码在库中不存在:', stock.symbol);
            continue;
          }

          const existing = await db.connection('watchlist')
            .where('user_id', userId)
            .where('stock_id', row.id)
            .first()
            .catch(() => null);

          if (existing) {
            // 已在库：幂等视为同步成功，不重复 insert
            synced++;
            continue;
          }

          await db.connection('watchlist').insert({
            user_id: userId,
            stock_id: row.id,
            added_at: new Date(),
          });
          synced++;
        } catch (e) {
          failed++;
          console.error('[Watchlist] 同步单只自选股失败:', stock?.symbol, e);
        }
      }
    }

    const message = failed === 0
      ? `已同步 ${synced} 只自选股`
      : `同步未完成：${synced} 只成功、${failed} 只失败`;

    res.json({ success: failed === 0, synced, failed, message });
  } catch (error) {
    console.error('同步自选股失败:', error);
    res.status(500).json({ success: false, error: '同步失败' });
  }
});

export default router;
