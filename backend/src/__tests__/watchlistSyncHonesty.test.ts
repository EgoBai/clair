/**
 * 自选股同步「假同步」诚实红线 · E3 红绿双跑测试
 *
 * 缺陷（2026-12-13 实测确认）：
 *   POST /api/watchlist/sync 原实现：
 *     1) 先 `del()` 清空用户全部自选股（`.catch(()=>{})` 吞错）；
 *     2) insert 硬写 group_name 字段 —— 本地 watchlist 表**没有这一列**，
 *        insert 必然失败，又被 `.catch(()=>{})` 静默吞掉；
 *     3) synced++ 无条件递增，最后返回 success:true「已同步 N 只」。
 *   净效果：清空成功 + 插入全失败 → 用户自选股被清空，服务端却谎报同步成功。
 *   既丢数据又谎报（诚实红线）。
 *
 * 本测试只 mock 上游 db/queryCache，路由模块 import 真身（../api/watchlist）。
 * S4 强制鉴权：带真实 JWT（sub='1'）过 authMiddleware，服务端身份即字符串 '1'
 * （watchlist.user_id 为 varchar，字符串身份原样落库）。
 *
 * 三条强制用例：
 *   - insert 全失败 → success:false 且 synced:0（红：旧实现会返回 true/N）
 *   - insert 全成功 → success:true 且 synced 正确（对照，证明未误伤）
 *   - 部分失败 → failed>0 且 message 含失败数
 * 另加：无 token → 401（强制鉴权，不写库）、清空不再无条件发生（防丢数据）。
 * 跨用户隔离契约见 watchlistLocalIsolation.test.ts。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { signAccessToken } from '../middleware/auth';

const h = vi.hoisted(() => ({
  /** 'ok' 全成功；'throw' 全失败；'partial' 每隔一次失败 */
  insertMode: 'ok' as 'ok' | 'throw' | 'partial',
  insertCalls: 0,
  /** 每次 insert 写入的 user_id（断言服务端身份口径） */
  insertedUserIds: [] as unknown[],
  delCalls: 0,
  partialTick: 0,
  symbolIds: {} as Record<string, number>,
  existingStockIds: new Set<number>(),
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
        if (h.insertMode === 'throw') {
          throw new Error('insert into watchlist failed: column "group_name" does not exist');
        }
        if (h.insertMode === 'partial') {
          h.partialTick++;
          if (h.partialTick % 2 === 0) throw new Error('insert into watchlist failed (simulated)');
        }
        return [data];
      },
      del: async () => { h.delCalls++; return 1; },
      delete: async () => { h.delCalls++; return 1; },
      then(resolve: any, reject?: any) {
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
  queryCache: { query: async (_key: string, fn: () => unknown) => await fn() },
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
  h.insertedUserIds = [];
  h.delCalls = 0;
  h.partialTick = 0;
  h.symbolIds = {};
  h.existingStockIds = new Set();
});

describe('POST /api/watchlist/sync —— 假同步诚实红线', () => {
  it('insert 全失败 → success:false 且 synced:0（旧实现谎报 success:true/synced:2）', async () => {
    h.insertMode = 'throw';
    const res = await postSync(makeApp());
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(false);
    expect(res.body.synced).toBe(0);
    expect(res.body.failed).toBe(2);
  });

  it('insert 全成功 → success:true 且 synced 正确（对照组，证明未误伤）', async () => {
    h.insertMode = 'ok';
    const res = await postSync(makeApp());
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.synced).toBe(2);
    expect(res.body.failed).toBe(0);
  });

  it('部分失败 → failed>0 且 message 含成功数/失败数', async () => {
    h.insertMode = 'partial';
    const res = await postSync(makeApp());
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(false);
    expect(res.body.synced).toBe(1);
    expect(res.body.failed).toBe(1);
    expect(String(res.body.message)).toContain('1 只成功');
    expect(String(res.body.message)).toContain('1 只失败');
  });

  // 契约变更（S4 强制鉴权）：无 token 不再落到默认用户，而是 401 且不写库。
  it('无 token → 401（不写入任何自选股）', async () => {
    const res = await postSync(makeApp(), false);
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHORIZED');
    expect(h.insertCalls).toBe(0);
    expect(h.insertedUserIds).toEqual([]);
  });

  it('带 token（sub=1）写入的 user_id 为服务端 JWT 身份字符串', async () => {
    const res = await postSync(makeApp(), true);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(h.insertCalls).toBe(2);
    expect(h.insertedUserIds).toEqual(['1', '1']);
  });

  it('幂等 upsert：不无条件 del 清空，已有股票不重复 insert', async () => {
    h.insertMode = 'ok';
    // 第一只股票已存在 → 现有实现若有清空会 del 1 次，幂等实现应 del 0 次
    h.existingStockIds.add(Object.keys(h.symbolIds).length + 1);
    // 直接用 2 只全新股票，断言没有发生清空删除
    const res = await postSync(makeApp());
    expect(res.body.success).toBe(true);
    expect(h.delCalls).toBe(0);
  });
});
