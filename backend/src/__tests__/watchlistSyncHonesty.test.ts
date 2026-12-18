/** 快照写入失败时不得把事务中先前的 insert 计作已同步。 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { localTestServer, shape } from './helpers/localTestServer';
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
      join() { return q; },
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

  const connection = Object.assign((table: string) => makeQuery(table), {
    raw: async () => undefined,
    transaction: async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => fn(connection),
  });
  return {
    db: { connection },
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

const app = localTestServer(makeApp(), 'watchlist-sync');
async function postSync(withToken = true) {
  const preview = await request(app).get('/api/watchlist').set('Authorization', `Bearer ${TOKEN}`);
  expect(preview.status, shape(preview)).toBe(200);
  expect(preview.headers['x-clair-fixture'], shape(preview)).toBe('watchlist-sync');
  const rev = preview.body.data.revision;
  const req = request(app).post('/api/watchlist/sync').send({ groups: GROUPS });
  const result = await (withToken ? req.set('Authorization', `Bearer ${TOKEN}`).set('If-Match','"' + rev + '"') : req);
  expect(result.headers['x-clair-fixture'], shape(result)).toBe('watchlist-sync');
  return result;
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
    const res = await postSync();
    errSpy.mockRestore();
    expect(res.status, shape(res)).toBe(200);
    expect(res.body.success).toBe(false);
    expect(res.body.synced).toBe(0);
    expect(res.body.failed).toBe(2);
    expect(String(res.body.message)).toContain('2 只失败');
  });

  it('insert 全成功 → success:true 且 synced 正确（对照组，证明未误伤）', async () => {
    h.insertMode = 'ok';
    const res = await postSync();
    expect(res.status, shape(res)).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.synced).toBe(2);
    expect(res.body.failed).toBe(0);
  });

  it('第二行写失败时整批回滚，第一行也不能记作成功', async () => {
    h.insertMode='partial';
    const res=await postSync();
    expect(h.watchlistInsertCalls).toBe(2);
    expect(res.body).toMatchObject({success:false,synced:0,failed:2});
    expect(res.body.message).toContain('回滚');
  });

  // 契约变更（S4 强制鉴权）：无 token 不再落到默认用户，而是 401 且不写库。
  it('无 token → 401（不写入任何自选股）', async () => {
    const res = await postSync(false);
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHORIZED');
    expect(h.insertCalls).toBe(0);
    expect(h.insertedUserIds).toEqual([]);
  });

  it('带 token（sub=1）写入的 user_id 为服务端 JWT 身份字符串（分组行 + 股票行）', async () => {
    const res = await postSync(true);
    expect(res.status, shape(res)).toBe(200);
    expect(res.body.success).toBe(true);
    // 2 只股票 + 1 个分组（快照里的 default 组按快照完整写入）
    expect(h.watchlistInsertCalls).toBe(2);
    expect(h.watchlistInsertUserIds).toEqual(['1', '1']);
    expect(h.insertedUserIds.length).toBeGreaterThanOrEqual(2);
    expect(h.insertedUserIds.every((id) => id === '1')).toBe(true);
  });

  it('写入字段只含真实存在的列（group_id / sort_index；绝不写 group_name）', async () => {
    const res = await postSync(true);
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
    const res = await postSync();
    expect(res.body.success).toBe(true);
    expect(h.delCalls).toBe(0);
  });
});
