/**
 * 自选股强制鉴权 + 服务端身份隔离契约测试（S4）
 *
 * 旧现状（已废弃）：watchlist 曾用 optionalAuthMiddleware + 无 token 回落默认用户 1。
 * S4 强制鉴权后契约：
 *   1. 无 token 的 GET /api/watchlist、POST /api/watchlist/sync 等一律 401（且不写库）；
 *   2. 带 JWT → 服务端身份 = JWT sub 字符串（watchlist.user_id 列为 varchar），
 *      读写只属于自己的行，不碰他人；
 *   3. 身份只来自服务端（JWT sub），客户端传 query/body userId 无效；
 *   4. 真实格式字符串 sub（如 user_xxx）同样按其字符串身份隔离。
 *
 * 只 mock 上游 db / queryCache，路由模块 import 真身（../api/watchlist）。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { localTestServer, shape } from './helpers/localTestServer';
import { signAccessToken } from '../middleware/auth';

interface StockRow { id: number; symbol: string; name: string; market: string; industry: string }
interface WatchlistRow { id: number; user_id: string; stock_id: number; added_at: Date; notes: string | null }

const h = vi.hoisted(() => ({
  stocks: [] as StockRow[],
  watchlist: [] as WatchlistRow[],
  nextId: 100,
}));

vi.mock('../db/dbFactory', () => {
  function makeQuery(table: string) {
    const conds: Array<[string, unknown]> = [];
    const strip = (col: string) => col.replace(/^w\./, '');
    const apply = (rows: any[]) => rows.filter((r) => conds.every(([c, v]) => r[strip(c)] === v));

    const q: any = {
      join() { return q; },
      where(col: string, val: unknown) { conds.push([col, val]); return q; },
      andWhere(col: string, val: unknown) { conds.push([col, val]); return q; },
      whereIn() { return q; },
      max() { return q; },
      select() { return q; },
      orderBy() { return q; },
      limit() { return q; },
      first: async () => {
        if (table === 'stocks') return apply(h.stocks)[0] ?? null;
        if (table === 'watchlist') return apply(h.watchlist)[0] ?? null;
        // users / daily_quotes 等：测试里无数据
        return null;
      },
      insert: async (data: any) => {
        if (table === 'watchlist') {
          h.watchlist.push({
            id: h.nextId++,
            user_id: data.user_id,
            stock_id: data.stock_id,
            added_at: data.added_at ?? new Date(),
            notes: data.notes ?? null,
          });
        }
        return [data];
      },
      del: async () => {
        if (table !== 'watchlist') return 0;
        const before = h.watchlist.length;
        h.watchlist = h.watchlist.filter((r) => !apply([r]).length);
        return before - h.watchlist.length;
      },
      delete: async () => {
        if (table !== 'watchlist') return 0;
        const before = h.watchlist.length;
        h.watchlist = h.watchlist.filter((r) => !apply([r]).length);
        return before - h.watchlist.length;
      },
      update: async () => 0,
      then(resolve: any, reject?: any) {
        let rows: any[] = table === 'watchlist' ? apply(h.watchlist) : [];
        if (table === 'watchlist as w') {
          rows = apply(h.watchlist)
            .map((w) => {
              const s = h.stocks.find((x) => x.id === w.stock_id);
              if (!s) return null;
              return {
                id: s.id,
                symbol: s.symbol,
                name: s.name,
                market: s.market,
                industry: s.industry,
                addedAt: w.added_at,
                notes: w.notes,
              };
            })
            .filter(Boolean);
        }
        return Promise.resolve(rows).then(resolve, reject);
      },
    };
    return q;
  }

  const connection = Object.assign((table: string) => makeQuery(table), {
    raw: async () => undefined,
    transaction: async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => fn(connection),
  });
  return {
    db: {
      connection,
      getStockBySymbol: async (symbol: string) => h.stocks.find((s) => s.symbol === symbol) ?? null,
    },
    isMemoryMode: () => false,
  };
});

vi.mock('../utils/queryCache', () => ({
  queryCache: { query: async (_key: string, fn: () => unknown) => await fn() },
}));

import watchlistRouter from '../api/watchlist';

const server = localTestServer(buildApp(), 'watchlist-local');
function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api', watchlistRouter);
  return app;
}

function tokenFor(sub: string, email = `${sub}@local.test`): string {
  return signAccessToken({ sub, email, roles: ['user'] });
}

beforeEach(() => {
  h.nextId = 100;
  h.stocks = [
    { id: 1, symbol: '600519', name: '贵州茅台', market: 'SH', industry: '白酒' },
    { id: 2, symbol: '000858', name: '五粮液', market: 'SZ', industry: '白酒' },
  ];
  // 种子（user_id 为 varchar 字符串）：user '1' 持有 600519；user '7' 持有 000858
  h.watchlist = [
    { id: 1, user_id: '1', stock_id: 1, added_at: new Date('2026-12-01'), notes: null },
    { id: 2, user_id: '7', stock_id: 2, added_at: new Date('2026-12-02'), notes: null },
  ];
});

describe('watchlist 强制鉴权 + 服务端字符串身份隔离（S4）', () => {
  it('无 token GET /api/watchlist → 401', async () => {
    const res = await request(server).get('/api/watchlist');
    expect(res.headers['x-clair-fixture'], shape(res)).toBe('watchlist-local');
    expect(res.status, shape(res)).toBe(401);
    expect(res.body.code).toBe('UNAUTHORIZED');
  });

  it('无 token POST /api/watchlist → 401 且不写库', async () => {
    const before = h.watchlist.length;
    const res = await request(server)
      .post('/api/watchlist')
      .send({ symbol: '600519' });
    expect(res.headers['x-clair-fixture'], shape(res)).toBe('watchlist-local');
    expect(res.status, shape(res)).toBe(401);
    expect(h.watchlist).toHaveLength(before);
  });

  it('无 token POST /api/watchlist/sync → 401 且不写库', async () => {
    const before = h.watchlist.length;
    const res = await request(server)
      .post('/api/watchlist/sync')
      .send({
        groups: [
          {
            id: 'default',
            name: '默认分组',
            stocks: [
              { symbol: '600519', name: '贵州茅台' },
              { symbol: '000858', name: '五粮液' },
            ],
          },
        ],
      });
    expect(res.headers['x-clair-fixture'], shape(res)).toBe('watchlist-local');
    expect(res.status, shape(res)).toBe(401);
    expect(h.watchlist).toHaveLength(before);
  });

  it('带 JWT（sub=7）GET → 只返回 user 7 的自选，不泄露 user 1 的数据', async () => {
    const res = await request(server)
      .get('/api/watchlist')
      .set('Authorization', `Bearer ${tokenFor('7')}`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const symbols = (res.body.data.watchlist || []).map((r: any) => r.symbol);
    expect(symbols).toEqual(['000858']);
    expect(symbols).not.toContain('600519');
  });

  it('带 JWT（sub=7）POST /sync → 写入 user_id=7，不碰 user 1（即使 body 里传 userId=1）', async () => {
    const view = await request(server).get('/api/watchlist').set('Authorization', `Bearer ${tokenFor('7')}`);
    const res = await request(server)
      .post('/api/watchlist/sync')
      .set('Authorization', `Bearer ${tokenFor('7')}`)
      .set('If-Match', '"' + view.body.data.revision + '"')
      .send({
        userId: 1,
        groups: [{ id: 'default', name: '默认分组', stocks: [{ symbol: '600519', name: '贵州茅台' }] }],
      });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.synced).toBe(1);

    // user 7 的完整快照只保留 stock 1，user 1 自选不受影响
    expect(h.watchlist.filter((r) => r.user_id === '7').map((r) => r.stock_id).sort()).toEqual([1]);
    expect(h.watchlist.filter((r) => r.user_id === '1').map((r) => r.stock_id)).toEqual([1]);
  });

  it('带 JWT（sub=7）+ query 传 userId=1 → 仍只读 user 7（客户端传参不能越权）', async () => {
    const res = await request(server)
      .get('/api/watchlist?userId=1')
      .set('Authorization', `Bearer ${tokenFor('7')}`);
    expect(res.status).toBe(200);
    const symbols = (res.body.data.watchlist || []).map((r: any) => r.symbol);
    expect(symbols).toEqual(['000858']);
    expect(symbols).not.toContain('600519');
  });

  it('真实格式字符串 sub（user_xxx）按其字符串身份隔离：只看到自己名下的行', async () => {
    const realSub = 'user_1734000000000_abc123';
    // 先以该身份写入一条自选，再读取
    const add = await request(server)
      .post('/api/watchlist')
      .set('Authorization', `Bearer ${tokenFor(realSub)}`)
      .send({ symbol: '600519', name: '贵州茅台' });
    expect(add.status).toBe(201);
    expect(h.watchlist.some((r) => r.user_id === realSub && r.stock_id === 1)).toBe(true);
    // 原 user '1' / '7' 的数据不受影响
    expect(h.watchlist.filter((r) => r.user_id === '1').map((r) => r.stock_id)).toEqual([1]);
    expect(h.watchlist.filter((r) => r.user_id === '7').map((r) => r.stock_id)).toEqual([2]);

    const list = await request(server)
      .get('/api/watchlist')
      .set('Authorization', `Bearer ${tokenFor(realSub)}`);
    expect(list.status).toBe(200);
    expect((list.body.data.watchlist || []).map((r: any) => r.symbol)).toEqual(['600519']);

    // 没有任何数据的字符串用户：200 空列表，看不到他人数据
    const empty = await request(server)
      .get('/api/watchlist')
      .set('Authorization', `Bearer ${tokenFor('ghost-user')}`);
    expect(empty.status).toBe(200);
    expect(empty.body.data.watchlist || []).toEqual([]);
  });
});
