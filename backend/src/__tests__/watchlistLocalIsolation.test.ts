/**
 * 自选股本地单用户隔离契约测试（D80 补充裁决 + 本地单用户版云同步）
 *
 * 旧现状（红）：watchlist 路由用 getAuthUserId，无 JWT 直接返回 null → 403
 * IDENTITY_UNMAPPED；前端从不带 Authorization，于是 GET/POST/DELETE/PATCH
 * /api/watchlist 全部 403，「本地自选连云备份」完全不可用。
 *
 * 目标契约（绿）：
 *   1. 无 token 的本地单用户 → 服务端默认 user_id = 1（GET 200 / POST sync 200
 *      且落库 user_id=1）；
 *   2. 带 JWT（sub=7）→ 读写只属于 user 7，不碰 user 1；
 *   3. 身份只来自服务端（JWT 或无 JWT 默认池），客户端传 query/body userId 无效；
 *   4. 带 JWT 但身份无法映射到 users 表 → 仍 fail-closed 403（该保留的行为不变）。
 *
 * 只 mock 上游 db / queryCache，路由模块 import 真身（../api/watchlist）。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { signAccessToken } from '../middleware/auth';

interface StockRow { id: number; symbol: string; name: string; market: string; industry: string }
interface WatchlistRow { id: number; user_id: number; stock_id: number; added_at: Date; notes: string | null }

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
        let rows: any[] = [];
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

  return {
    db: {
      connection: (table: string) => makeQuery(table),
      getStockBySymbol: async (symbol: string) => h.stocks.find((s) => s.symbol === symbol) ?? null,
    },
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

function tokenFor(sub: string, email = `${sub}@local.test`): string {
  return signAccessToken({ sub, email, roles: ['user'] });
}

beforeEach(() => {
  h.nextId = 100;
  h.stocks = [
    { id: 1, symbol: '600519', name: '贵州茅台', market: 'SH', industry: '白酒' },
    { id: 2, symbol: '000858', name: '五粮液', market: 'SZ', industry: '白酒' },
  ];
  // 种子：user 1 持有 600519；user 7 持有 000858
  h.watchlist = [
    { id: 1, user_id: 1, stock_id: 1, added_at: new Date('2026-12-01'), notes: null },
    { id: 2, user_id: 7, stock_id: 2, added_at: new Date('2026-12-02'), notes: null },
  ];
});

describe('watchlist 本地单用户隔离（无 token → 服务端默认 user_id=1）', () => {
  it('无 token GET /api/watchlist → 200 且只返回 user 1 的自选', async () => {
    const res = await request(makeApp()).get('/api/watchlist');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const symbols = (res.body.data.watchlist || []).map((r: any) => r.symbol);
    expect(symbols).toEqual(['600519']);
    expect(symbols).not.toContain('000858');
  });

  it('无 token POST /api/watchlist/sync → 200 且写入 user_id=1', async () => {
    const res = await request(makeApp())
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
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.synced).toBe(2);
    expect(res.body.failed).toBe(0);

    const user1StockIds = h.watchlist.filter((r) => r.user_id === 1).map((r) => r.stock_id).sort();
    expect(user1StockIds).toEqual([1, 2]);
    // user 7 的数据不受影响
    const user7StockIds = h.watchlist.filter((r) => r.user_id === 7).map((r) => r.stock_id);
    expect(user7StockIds).toEqual([2]);
  });

  it('带 JWT（sub=7）GET → 只返回 user 7 的自选，不泄露 user 1 的数据', async () => {
    const res = await request(makeApp())
      .get('/api/watchlist')
      .set('Authorization', `Bearer ${tokenFor('7')}`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    const symbols = (res.body.data.watchlist || []).map((r: any) => r.symbol);
    expect(symbols).toEqual(['000858']);
    expect(symbols).not.toContain('600519');
  });

  it('带 JWT（sub=7）POST /sync → 写入 user_id=7，不碰 user 1（即使 body 里传 userId=1）', async () => {
    const res = await request(makeApp())
      .post('/api/watchlist/sync')
      .set('Authorization', `Bearer ${tokenFor('7')}`)
      .send({
        userId: 1,
        groups: [{ id: 'default', name: '默认分组', stocks: [{ symbol: '600519', name: '贵州茅台' }] }],
      });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.synced).toBe(1);

    // user 7 新增了 stock 1；user 1 仍只有 stock 1（未被重复写/未被冒名）
    expect(h.watchlist.filter((r) => r.user_id === 7).map((r) => r.stock_id).sort()).toEqual([1, 2]);
    expect(h.watchlist.filter((r) => r.user_id === 1).map((r) => r.stock_id)).toEqual([1]);
  });

  it('无 token + query 传 userId=7 → 仍只读 user 1（客户端传参不能越权）', async () => {
    const res = await request(makeApp()).get('/api/watchlist?userId=7');
    expect(res.status).toBe(200);
    const symbols = (res.body.data.watchlist || []).map((r: any) => r.symbol);
    expect(symbols).toEqual(['600519']);
    expect(symbols).not.toContain('000858');
  });

  it('带 JWT 但身份无法映射到 users 表 → 仍 fail-closed 403 IDENTITY_UNMAPPED', async () => {
    const res = await request(makeApp())
      .get('/api/watchlist')
      .set('Authorization', `Bearer ${tokenFor('ghost-user', 'ghost@local.test')}`);
    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);
    expect(res.body.code).toBe('IDENTITY_UNMAPPED');
  });
});
