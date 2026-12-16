/**
 * 自选股同步「假同步」诚实红线 · E3 红绿双跑测试
 *
 * 缺陷（2026-12-13 实测确认，2026-12-16 完整快照版继续守住红线）：
 *   POST /api/watchlist/sync 旧实现：
 *     1) 先 `del()` 清空用户全部自选股（`.catch(()=>{})` 吞错）；
 *     2) insert 硬写 group_name 字段 —— 本地 watchlist 表没有这一列，
 *        insert 必然失败，又被 `.catch(()=>{})` 静默吞掉；
 *     3) synced++ 无条件递增，最后返回 success:true「已同步 N 只」。
 *   净效果：清空成功 + 插入全失败 → 用户自选股被清空，服务端却谎报同步成功。
 *   既丢数据又谎报（诚实红线）。
 *
 * 现实现（2026-12-16 完整快照版）：
 *   - 事务可用时原子替换；本测试桩没有 transaction → 走「diff 式顺序写入」降级路径
 *     （已存在则 update，不存在才 insert；旧行删除放在全部写入之后）；
 *   - 不写任何不存在的列（group_id / sort_index 已由 007 迁移落库，mock 记录真实字段）；
 *   - 写入失败不吞错：按实际写入数回报 synced / failed，success = (failed === 0)；
 *     无事务环境中途失败时 message 明示「当前环境不支持事务，云端快照可能不完整」。
 *
 * 本测试只 mock 上游 db/queryCache，路由模块 import 真身（../api/watchlist）。
 * S4 强制鉴权：带真实 JWT（sub='1'）过 authMiddleware，服务端身份即字符串 '1'
 * （watchlist.user_id 为 varchar，字符串身份原样落库）。
 *
 * 强制用例：
 *   - watchlist insert 全失败 → success:false 且 synced:0（红：旧实现会返回 true/N）
 *   - 全成功 → success:true 且 synced 正确（对照，证明未误伤）
 *   - 部分失败 → synced/failed 如实、message 含成功数/失败数、明示不支持事务可能不完整
 *   - 无 token → 401（强制鉴权，不写库）
 *   - 写入的 user_id 为服务端 JWT 身份字符串（分组与股票行都是）
 *   - 不无条件 del 清空（无旧行时不发生任何删除）
 * 完整快照语义 / 分组 / 排序 / 事务回滚等见 watchlistCompleteSync.test.ts。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { signAccessToken } from '../middleware/auth';

const h = vi.hoisted(() => ({
  /** 'ok' 全成功；'throw' watchlist insert 全失败；'partial' 每第 2 次 watchlist insert 失败 */
  insertMode: 'ok' as 'ok' | 'throw' | 'partial',
  /** 全表 insert 次数 */
  insertCalls: 0,
  /** watchlist 表 insert 次数 */
  watchlistInsertCalls: 0,
  /** 每次 insert 写入的 user_id（断言服务端身份口径） */
  insertedUserIds: [] as unknown[],
  /** watchlist 表 insert 的 user_id */
  watchlistInsertUserIds: [] as unknown[],
  /** 每次 insert 写入的字段（断言不再写 group_name 等不存在的列） */
  insertedPayloads: [] as Array<Record<string, unknown>>,
  delCalls: 0,
  partialTick: 0,
  symbolIds: {} as Record<string, number>,
  existingStockIds: new Set<number>(),
  existingRowIds: new Set<number>(),
}));

vi.mock('../db/dbFactory', () => {
  const symbolId = (sym: string) => {
    if (!(sym in h.symbolIds)) h.symbolIds[sym] = Object.keys(h.symbolIds).length + 1;
    return h.symbolIds[sym];
  };

  function makeQuery(table: string) {
    const q: any = {
      _symbol: undefined as string | undefined,
      _stockId: undefined as number | undefined,
      where(col: string, val: unknown) {
        if (col === 'symbol') q._symbol = String(val);
        if (col === 'stock_id') q._stockId = Number(val);
        return q;
      },
      andWhere() { return q; },
      whereIn() { return q; },
      select() { return q; },
      orderBy() { return q; },
      limit() { return q; },
      first: async () => {
        if (table === 'stocks') return { id: symbolId(q._symbol ?? '?') };
        if (table === 'watchlist') {
          if (q._stockId !== undefined && h.existingStockIds.has(q._stockId)) {
            return { id: 9000 + q._stockId, stock_id: q._stockId };
          }
          return null;
        }
        return null;
      },
      insert: async (data: any) => {
        h.insertCalls++;
        h.insertedUserIds.push(data?.user_id);
        h.insertedPayloads.push({ ...data });
        if (table === 'watchlist') {
          h.watchlistInsertCalls++;
          h.watchlistInsertUserIds.push(data?.user_id);
          if (h.insertMode === 'throw') {
            throw new Error('insert into watchlist failed: simulated DB write failure');
          }
          if (h.insertMode === 'partial') {
            h.partialTick++;
            if (h.partialTick % 2 === 0) throw new Error('insert into watchlist failed (simulated)');
          }
        }
        return [data];
      },
      del: async () => { h.delCalls++; return 1; },
      delete: async () => { h.delCalls++; return 1; },
      then(resolve: any, reject?: any) {
        // 读旧状态（watchlist / watchlist_groups 行）统一返回空数组：
        // 本文件只关心写路径诚实性；旧行存在时的 diff 替换见 watchlistCompleteSync.test.ts
        return Promise.resolve([]).then(resolve, reject);
      },
    };
    return q;
  }

  return {
    db: { connection: (table: string) => makeQuery(table) },
    isMemoryMode: () => false,
  };
});

vi.mock('../utils/queryCache', () => ({
  queryCache: {
    query: async (_key: string, fn: () => unknown) => await fn(),
    invalidate: () => { /* no-op */ },
  },
}));

import watchlistRouter from '../api/watchlist';

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api', watchlistRouter);
  return app;
}

const TOKEN = signAccessToken({
  sub: '1',
  email: 'sync-honesty@local.test',
  roles: ['user'],
});
const GROUPS = [
  {
    id: 'default',
    name: '默认分组',
    stocks: [
      { symbol: '600519', name: '贵州茅台', market: 'SH' },
      { symbol: '000858', name: '五粮液', market: 'SZ' },
    ],
  },
];

function postSync(app: express.Express, withToken = true) {
  const req = request(app).post('/api/watchlist/sync').send({ groups: GROUPS });
  return withToken ? req.set('Authorization', `Bearer ${TOKEN}`) : req;
}

beforeEach(() => {
  h.insertMode = 'ok';
  h.insertCalls = 0;
  h.watchlistInsertCalls = 0;
  h.insertedUserIds = [];
  h.watchlistInsertUserIds = [];
  h.insertedPayloads = [];
  h.delCalls = 0;
  h.partialTick = 0;
  h.symbolIds = {};
  h.existingStockIds = new Set();
  h.existingRowIds = new Set();
});

describe('POST /api/watchlist/sync —— 假同步诚实红线（完整快照版）', () => {
  it('watchlist insert 全失败 → success:false 且 synced:0（旧实现谎报 success:true/synced:2）', async () => {
    h.insertMode = 'throw';
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await postSync(makeApp());
    errSpy.mockRestore();
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(false);
    expect(res.body.synced).toBe(0);
    expect(res.body.failed).toBe(2);
    expect(String(res.body.message)).toContain('2 只失败');
  });

  it('insert 全成功 → success:true 且 synced 正确（对照组，证明未误伤）', async () => {
    h.insertMode = 'ok';
    const res = await postSync(makeApp());
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.synced).toBe(2);
    expect(res.body.failed).toBe(0);
  });

  it('部分失败 → synced/failed 如实、message 含成功数/失败数，并明示无事务下可能不完整', async () => {
    h.insertMode = 'partial';
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await postSync(makeApp());
    errSpy.mockRestore();
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(false);
    expect(res.body.synced).toBe(1);
    expect(res.body.failed).toBe(1);
    expect(String(res.body.message)).toContain('1 只成功');
    expect(String(res.body.message)).toContain('1 只失败');
    expect(String(res.body.message)).toContain('不支持事务');
    expect(String(res.body.message)).toContain('可能不完整');
  });

  // 契约变更（S4 强制鉴权）：无 token 不再落到默认用户，而是 401 且不写库。
  it('无 token → 401（不写入任何自选股）', async () => {
    const res = await postSync(makeApp(), false);
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHORIZED');
    expect(h.insertCalls).toBe(0);
    expect(h.insertedUserIds).toEqual([]);
  });

  it('带 token（sub=1）写入的 user_id 为服务端 JWT 身份字符串（分组行 + 股票行）', async () => {
    const res = await postSync(makeApp(), true);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    // 2 只股票 + 1 个分组（快照里的 default 组按快照完整写入）
    expect(h.watchlistInsertCalls).toBe(2);
    expect(h.watchlistInsertUserIds).toEqual(['1', '1']);
    expect(h.insertedUserIds.length).toBeGreaterThanOrEqual(2);
    expect(h.insertedUserIds.every((id) => id === '1')).toBe(true);
  });

  it('写入字段只含真实存在的列（group_id / sort_index；绝不写 group_name）', async () => {
    const res = await postSync(makeApp(), true);
    expect(res.body.success).toBe(true);
    const stockPayloads = h.insertedPayloads.filter((p) => 'stock_id' in p);
    expect(stockPayloads).toHaveLength(2);
    for (const p of stockPayloads) {
      expect(p).not.toHaveProperty('group_name');
      expect(p.group_id).toBe('default');
      expect(typeof p.sort_index).toBe('number');
    }
    expect(h.insertedPayloads.some((p) => 'id' in p && 'sort_index' in p && p.name === '默认分组')).toBe(true);
  });

  it('不无条件 del 清空：读取旧行为空时不发生任何删除（旧实现无条件 del 1 次以上）', async () => {
    h.insertMode = 'ok';
    const res = await postSync(makeApp());
    expect(res.body.success).toBe(true);
    expect(h.delCalls).toBe(0);
  });
});
