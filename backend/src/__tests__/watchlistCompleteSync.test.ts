/**
 * 自选云同步「完整版」契约测试（分组 + 组内排序 + 完整快照同步）
 *
 * 背景：旧实现 watchlist 表没有 group_id/sort_index、watchlist_groups 表从未建过，
 * 分组/排序/同步端点要么假成功要么静默吞错（详见 watchlistSyncHonesty.test.ts /
 * watchlistLocalIsolation.test.ts）。本文件用带状态的内存假 DB（含复合主键/唯一约束/
 * 事务回滚语义）锁定完整版行为：
 *   - GET /watchlist：行带 groupId/sortIndex，groups 按 sortIndex 排序；分组查询失败
 *     仍诚实降级为 groups:null / groupsUnavailable:true / dataSource:unavailable；
 *   - POST /watchlist：写 group_id，sort_index = 组内 max+1；非 default 分组必须存在（400）；
 *   - POST /watchlist/groups：sort_index = 现有 max+1（不是 999），同用户重名 409；
 *   - PUT /watchlist/reorder：真正写 sort_index/group_id，且不清空 notes；
 *   - PATCH /watchlist/:symbol：支持 notes/groupId/sortIndex；
 *   - DELETE /watchlist/groups/:id：把组内股票移到 default（接在 default 之后），
 *     不访问不存在的 user_watchlist 表；default 不可删 / 他人分组 404；
 *   - POST /watchlist/sync 需要本人完整版本，只有事务中可替换。空快照可清空。
 *     无事务、旧版本或未知股票均不写入。
 *
 * 只 mock 上游 db / queryCache，路由模块 import 真身（../api/watchlist）。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import { localTestServer, shape } from './helpers/localTestServer';
import { signAccessToken } from '../middleware/auth';

interface StockRow { id: number; symbol: string; name: string; market: string; industry: string }
interface WatchRow { id: number; user_id: string; stock_id: number; notes: string | null; added_at: Date; group_id: string; sort_index: number }
interface GroupRow { id: string; user_id: string; name: string; sort_index: number; created_at: Date }

const h = vi.hoisted(() => ({
  stocks: [] as StockRow[],
  watchlist: [] as WatchRow[],
  groups: [] as GroupRow[],
  nextWatchlistId: 100,
  transactionMode: 'enabled' as 'enabled' | 'disabled',
  failGroupsRead: false,
  failInsert: null as null | { table: string; call: number },
  insertCalls: {} as Record<string, number>,
  touchedTables: [] as string[],
}));

vi.mock('../db/dbFactory', () => {
  const cloneRows = (rows: any[]) => rows.map((r) => ({ ...r }));
  const snapshot = () => ({
    watchlist: cloneRows(h.watchlist),
    groups: cloneRows(h.groups),
    nextWatchlistId: h.nextWatchlistId,
  });
  const restore = (s: { watchlist: any[]; groups: any[]; nextWatchlistId: number }) => {
    h.watchlist = cloneRows(s.watchlist);
    h.groups = cloneRows(s.groups);
    h.nextWatchlistId = s.nextWatchlistId;
  };

  function makeQuery(table: string) {
    if (!h.touchedTables.includes(table)) h.touchedTables.push(table);
    const conds: Array<[string, unknown]> = [];
    let selectedCols: string[] | null = null;
    const orders: Array<[string, string]> = [];
    let limitN: number | null = null;

    const strip = (col: string) => col.replace(/^(?:w|s|g)\./, '');

    const tableRows = (): any[] => {
      if (table === 'stocks' || table === 'stocks as s') return h.stocks;
      if (table === 'watchlist_groups') {
        if (h.failGroupsRead) throw new Error('relation "watchlist_groups" does not exist');
        return h.groups;
      }
      if (table === 'watchlist') return h.watchlist;
      if (table === 'watchlist as w') {
        const joined: any[] = [];
        for (const w of h.watchlist) {
          const s = h.stocks.find((x) => x.id === w.stock_id);
          if (s) joined.push({ ...w, ...s });
        }
        return joined;
      }
      if (table === 'user_watchlist') {
        // 真实 DB 中该表不存在：若实现还在查它，必须当场暴露
        throw new Error('relation "user_watchlist" does not exist');
      }
      return [];
    };

    const matches = (row: any) => conds.every(([c, v]) => row[strip(c)] === v);

    const evaluate = (): any[] => {
      let rows = tableRows().filter(matches);
      if (orders.length > 0) {
        rows = [...rows].sort((a, b) => {
          for (const [col, dir] of orders) {
            const k = strip(col);
            const av = a[k];
            const bv = b[k];
            if (av === bv) continue;
            const cmp = av > bv ? 1 : -1;
            return dir === 'desc' ? -cmp : cmp;
          }
          return 0;
        });
      }
      if (selectedCols) {
        rows = rows.map((row) => {
          const out: Record<string, unknown> = {};
          for (const raw of selectedCols as string[]) {
            const m = raw.match(/^(?:([\w$]+)\.)?([\w$]+)(?:\s+as\s+([\w$]+))?$/i);
            if (!m) continue;
            const col = m[2];
            const alias = m[3] || col;
            out[alias] = row[col];
          }
          return out;
        });
      }
      if (limitN !== null) rows = rows.slice(0, limitN);
      return rows;
    };

    const remove = (): number => {
      if (table === 'watchlist') {
        const before = h.watchlist.length;
        h.watchlist = h.watchlist.filter((r) => !matches(r));
        return before - h.watchlist.length;
      }
      if (table === 'watchlist_groups') {
        const before = h.groups.length;
        h.groups = h.groups.filter((r) => !matches(r));
        return before - h.groups.length;
      }
      throw new Error(`delete not supported on table ${table}`);
    };

    const q: any = {
      join() { return q; },
      where(col: string, val: unknown) { conds.push([col, val]); return q; },
      andWhere(col: string, val: unknown) { conds.push([col, val]); return q; },
      select(...cols: any[]) {
        const flat = cols.flat();
        selectedCols = [...(selectedCols || []), ...flat.map(String)];
        return q;
      },
      orderBy(col: string, dir: string = 'asc') { orders.push([col, dir]); return q; },
      limit(n: number) { limitN = n; return q; },
      first: async () => evaluate()[0] ?? null,
      insert: async (data: any) => {
        const n = (h.insertCalls[table] || 0) + 1;
        h.insertCalls[table] = n;
        if (h.failInsert && h.failInsert.table === table && h.failInsert.call === n) {
          throw new Error(`simulated insert failure on ${table}#${n}`);
        }
        if (table === 'watchlist') {
          if (h.watchlist.some((r) => r.user_id === data.user_id && r.stock_id === data.stock_id)) {
            throw new Error('duplicate key value violates unique constraint "watchlist_user_id_stock_id_key"');
          }
          h.watchlist.push({
            id: h.nextWatchlistId++,
            user_id: data.user_id,
            stock_id: data.stock_id,
            notes: data.notes ?? null,
            added_at: data.added_at ?? new Date(),
            group_id: data.group_id ?? 'default',
            sort_index: data.sort_index ?? 0,
          });
        } else if (table === 'watchlist_groups') {
          if (h.groups.some((g) => g.user_id === data.user_id && g.id === data.id)) {
            throw new Error('duplicate key value violates unique constraint "watchlist_groups_pkey"');
          }
          h.groups.push({
            id: data.id,
            user_id: data.user_id,
            name: data.name,
            sort_index: data.sort_index ?? 0,
            created_at: data.created_at ?? new Date(),
          });
        }
        return [data];
      },
      update: async (patch: Record<string, unknown>) => {
        if (table !== 'watchlist' && table !== 'watchlist_groups') {
          throw new Error(`update not supported on table ${table}`);
        }
        const target = evaluate();
        for (const row of target) Object.assign(row, patch);
        return target.length;
      },
      delete: async () => remove(),
      del: async () => remove(),
      then: (resolve: any, reject?: any) => Promise.resolve().then(() => evaluate()).then(resolve, reject),
    };
    return q;
  }

  const connection: any = (table: string) => makeQuery(table);
  Object.assign(connection, { raw: async () => undefined });
  Object.defineProperty(connection, 'transaction', {
    configurable: true,
    get() {
      if (h.transactionMode === 'disabled') return undefined;
      return async (fn: (trx: any) => Promise<unknown>) => {
        const snap = snapshot();
        try {
          return await fn(connection);
        } catch (e) {
          restore(snap);
          throw e;
        }
      };
    },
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
  queryCache: {
    query: async (_key: string, fn: () => unknown) => await fn(),
    invalidate: () => { /* no-op：GET 缓存单测不涉及 */ },
  },
}));

import watchlistRouter from '../api/watchlist';

const server = localTestServer(buildApp(), 'watchlist-snapshot');
function buildApp() {
  const app = express();
  app.use(express.json());
  app.use('/api', watchlistRouter);
  return app;
}

function tokenFor(sub: string): string {
  return signAccessToken({ sub, email: `${sub}@local.test`, roles: ['user'] });
}
const TOKEN_U1 = tokenFor('u1');
const TOKEN_U2 = tokenFor('u2');

async function revision(token: string) {
  const response = await request(server).get('/api/watchlist').set('Authorization', `Bearer ${token}`);
  expect(response.headers['x-clair-fixture'], shape(response)).toBe('watchlist-snapshot');
  expect(response.status, shape(response)).toBe(200);
  expect(response.body.data.revision).toMatch(/^[a-f0-9]{64}$/);
  return '"' + response.body.data.revision + '"';
}

function seedBase() {
  h.stocks = [
    { id: 1, symbol: '600519', name: '贵州茅台', market: 'SH', industry: '白酒' },
    { id: 2, symbol: '000858', name: '五粮液', market: 'SZ', industry: '白酒' },
    { id: 3, symbol: '300750', name: '宁德时代', market: 'SZ', industry: '电池' },
    { id: 4, symbol: '601318', name: '中国平安', market: 'SH', industry: '保险' },
  ];
  h.watchlist = [
    { id: 1, user_id: 'u1', stock_id: 1, notes: '长期持有', added_at: new Date('2026-12-01'), group_id: 'g1', sort_index: 1 },
    { id: 2, user_id: 'u1', stock_id: 2, notes: null, added_at: new Date('2026-12-02'), group_id: 'g1', sort_index: 0 },
    { id: 3, user_id: 'u1', stock_id: 3, notes: null, added_at: new Date('2026-12-03'), group_id: 'default', sort_index: 0 },
    { id: 4, user_id: 'u2', stock_id: 4, notes: '他人', added_at: new Date('2026-12-04'), group_id: 'default', sort_index: 0 },
  ];
  h.groups = [
    { id: 'default', user_id: 'u1', name: '默认分组', sort_index: 0, created_at: new Date() },
    { id: 'g1', user_id: 'u1', name: '核心持仓', sort_index: 1, created_at: new Date() },
    { id: 'g-other', user_id: 'u2', name: '他人分组', sort_index: 0, created_at: new Date() },
  ];
  h.nextWatchlistId = 100;
}

beforeEach(() => {
  h.transactionMode = 'enabled';
  h.failGroupsRead = false;
  h.failInsert = null;
  h.insertCalls = {};
  h.touchedTables = [];
  seedBase();
});

describe('GET /api/watchlist —— 行带 groupId/sortIndex + 分组列表', () => {
  it('返回每行 groupId/sortIndex，groups 按 sortIndex 排序，且不泄露他人数据', async () => {
    const res = await request(server).get('/api/watchlist').set('Authorization', `Bearer ${TOKEN_U1}`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.dataSource).toBe('real');
    expect(res.body.data.groupsUnavailable).toBe(false);
    expect(res.body.data.groups).toEqual([
      { id: 'default', name: '默认分组', sortIndex: 0 },
      { id: 'g1', name: '核心持仓', sortIndex: 1 },
    ]);
    const rows = res.body.data.watchlist as any[];
    expect(rows.map((r) => ({ s: r.symbol, g: r.groupId, i: r.sortIndex }))).toEqual([
      { s: '300750', g: 'default', i: 0 },
      { s: '000858', g: 'g1', i: 0 },
      { s: '600519', g: 'g1', i: 1 },
    ]);
    expect(rows.some((r) => r.symbol === '601318')).toBe(false);
  });

  it('分组表查询失败 → groups:null / groupsUnavailable:true / dataSource:unavailable，行仍如实返回', async () => {
    h.failGroupsRead = true;
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(server).get('/api/watchlist').set('Authorization', `Bearer ${TOKEN_U1}`);
    errSpy.mockRestore();
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.groups).toBeNull();
    expect(res.body.data.groupsUnavailable).toBe(true);
    expect(res.body.data.dataSource).toBe('unavailable');
    expect(String(res.body.data.message)).toContain('分组');
    expect((res.body.data.watchlist as any[]).map((r) => r.symbol)).toEqual(['300750', '000858', '600519']);
  });

  it('带 groupId → 行只返回该分组（组内按 sortIndex 升序），groups 仍返回用户全部组；无 groupId 行为不变', async () => {
    const g1 = await request(server).get('/api/watchlist?groupId=g1').set('Authorization', `Bearer ${TOKEN_U1}`);
    expect(g1.status).toBe(200);
    expect(g1.body.success).toBe(true);
    expect(g1.body.data.dataSource).toBe('real');
    const g1Rows = g1.body.data.watchlist as any[];
    expect(g1Rows.map((r) => ({ s: r.symbol, g: r.groupId, i: r.sortIndex }))).toEqual([
      { s: '000858', g: 'g1', i: 0 },
      { s: '600519', g: 'g1', i: 1 },
    ]);
    expect(g1.body.data.groups).toEqual([
      { id: 'default', name: '默认分组', sortIndex: 0 },
      { id: 'g1', name: '核心持仓', sortIndex: 1 },
    ]);

    const def = await request(server).get('/api/watchlist?groupId=default').set('Authorization', `Bearer ${TOKEN_U1}`);
    expect(def.status).toBe(200);
    expect((def.body.data.watchlist as any[]).map((r) => r.symbol)).toEqual(['300750']);

    // 不存在的分组 → 空行（不回落为全部）
    const ghost = await request(server).get('/api/watchlist?groupId=ghost').set('Authorization', `Bearer ${TOKEN_U1}`);
    expect(ghost.status).toBe(200);
    expect(ghost.body.data.watchlist).toEqual([]);

    // 无 groupId → 仍返回该用户全部自选
    const all = await request(server).get('/api/watchlist').set('Authorization', `Bearer ${TOKEN_U1}`);
    expect(all.status).toBe(200);
    expect((all.body.data.watchlist as any[]).map((r) => r.symbol)).toEqual(['300750', '000858', '600519']);
  });
});

describe('POST /api/watchlist —— 写 group_id 与组内 sort_index', () => {
  it('带 groupId=g1 → 落 group_id=g1 且 sort_index = 该组 max+1（现有 0/1 → 2）', async () => {
    const res = await request(server)
      .post('/api/watchlist')
      .set('Authorization', `Bearer ${TOKEN_U1}`)
      .send({ symbol: '601318', notes: '险资', groupId: 'g1' });
    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data).toMatchObject({ symbol: '601318', groupId: 'g1', sortIndex: 2 });
    expect(h.watchlist.find((r) => r.user_id === 'u1' && r.stock_id === 4)).toMatchObject({
      group_id: 'g1',
      sort_index: 2,
      notes: '险资',
    });
  });

  it('不传 groupId → default 组从 0 起递增；default 为虚拟组无需已落库', async () => {
    const app = server;
    const token3 = tokenFor('u3');
    const r1 = await request(app).post('/api/watchlist').set('Authorization', `Bearer ${token3}`).send({ symbol: '600519' });
    expect(r1.status).toBe(201);
    expect(r1.body.data).toMatchObject({ groupId: 'default', sortIndex: 0 });
    const r2 = await request(app).post('/api/watchlist').set('Authorization', `Bearer ${token3}`).send({ symbol: '000858' });
    expect(r2.status).toBe(201);
    expect(r2.body.data).toMatchObject({ groupId: 'default', sortIndex: 1 });
    expect(h.watchlist.filter((r) => r.user_id === 'u3').map((r) => ({ sid: r.stock_id, g: r.group_id, i: r.sort_index }))).toEqual([
      { sid: 1, g: 'default', i: 0 },
      { sid: 2, g: 'default', i: 1 },
    ]);
  });

  it('groupId 指向不存在的分组 → 400 且不写库；重复自选仍 409', async () => {
    const app = server;
    const bad = await request(app).post('/api/watchlist').set('Authorization', `Bearer ${TOKEN_U1}`).send({ symbol: '601318', groupId: 'ghost' });
    expect(bad.status).toBe(400);
    expect(String(bad.body.error)).toContain('分组不存在');
    expect(h.watchlist.some((r) => r.user_id === 'u1' && r.stock_id === 4)).toBe(false);

    const dup = await request(app).post('/api/watchlist').set('Authorization', `Bearer ${TOKEN_U1}`).send({ symbol: '600519' });
    expect(dup.status).toBe(409);
  });
});

describe('POST /api/watchlist/groups —— 排序接续与重名校验', () => {
  it('sort_index = 现有 max+1（不是 999）；同用户重名 409 不重复插入；空用户首个组为 1', async () => {
    const app = server;
    const r1 = await request(app).post('/api/watchlist/groups').set('Authorization', `Bearer ${TOKEN_U1}`).send({ name: '  观察仓  ' });
    expect(r1.status).toBe(201);
    expect(r1.body.success).toBe(true);
    expect(r1.body.data.name).toBe('观察仓');
    expect(r1.body.data.sortIndex).toBe(2);
    expect(h.groups.find((g) => g.id === r1.body.data.id)).toMatchObject({ user_id: 'u1', name: '观察仓', sort_index: 2 });

    const dup = await request(app).post('/api/watchlist/groups').set('Authorization', `Bearer ${TOKEN_U1}`).send({ name: '观察仓' });
    expect(dup.status).toBe(409);
    expect(h.groups.filter((g) => g.user_id === 'u1' && g.name === '观察仓')).toHaveLength(1);

    // 另一用户有同名组不冲突（用户内唯一）
    const other = await request(app).post('/api/watchlist/groups').set('Authorization', `Bearer ${TOKEN_U2}`).send({ name: '观察仓' });
    expect(other.status).toBe(201);

    // 无任何分组行的新用户：首个自定义组占位 1（0 留给虚拟默认组）
    const fresh = await request(app).post('/api/watchlist/groups').set('Authorization', `Bearer ${tokenFor('u-new')}`).send({ name: '首个分组' });
    expect(fresh.status).toBe(201);
    expect(fresh.body.data.sortIndex).toBe(1);
  });
});

async function currentVersion() {
  const response = await request(server).get('/api/watchlist').set('Authorization', `Bearer ${TOKEN_U1}`);
  expect(response.status).toBe(200);
  return '"' + response.body.data.revision + '"';
}

it('分组修改后旧的单股写入必须重新核对', async () => {
  const stale = await currentVersion();
  const auth = `Bearer ${TOKEN_U1}`;
  await request(server).post('/api/watchlist/groups').set('Authorization', auth).send({name:'版本测试'}).expect(201);
  await request(server).patch('/api/watchlist/600519').set('Authorization', auth)
    .set('If-Match', stale).send({notes:'旧页提交'}).expect(412);
  await request(server).delete('/api/watchlist/600519').set('Authorization', auth).expect(428);
  expect(h.watchlist.find(r => r.user_id==='u1' && r.stock_id===1)?.notes).toBe('长期持有');
});

describe('PUT /api/watchlist/reorder —— 真正写 sort_index/group_id 且不动 notes', () => {
  it.each(['601318', '999999', '600519.SH'])('排序含其他清单、未知或重复代码 %s 时整批不动', async symbol => {
    const before = await currentVersion();
    await request(server).put('/api/watchlist/reorder')
      .set('Authorization', `Bearer ${TOKEN_U1}`).set('If-Match', before)
      .send({items:[{symbol:'600519',sortIndex:77},{symbol,sortIndex:42}]}).expect(422);
    expect(await currentVersion()).toBe(before);
  });

  it('写入排序与分组归属；不覆盖 notes；分组不存在 400 且不落库', async () => {
    const app = server;
    const bad = await request(app)
      .put('/api/watchlist/reorder')
      .set('Authorization', `Bearer ${TOKEN_U1}`).set('If-Match', await currentVersion())
      .send({ items: [{ symbol: '300750', sortIndex: 0, groupId: 'ghost' }] });
    expect(bad.status).toBe(400);
    expect(h.watchlist.find((r) => r.user_id === 'u1' && r.stock_id === 3)?.group_id).toBe('default');

    const res = await request(app)
      .put('/api/watchlist/reorder')
      .set('Authorization', `Bearer ${TOKEN_U1}`).set('If-Match', await currentVersion())
      .send({
        items: [
          { symbol: '600519', sortIndex: 0, groupId: 'default' },
          { symbol: '300750', sortIndex: 1, groupId: 'default' },
          { symbol: '000858', sortIndex: 0 },
        ],
      });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.updated).toBe(3);
    const r600519 = h.watchlist.find((r) => r.user_id === 'u1' && r.stock_id === 1)!;
    expect(r600519).toMatchObject({ group_id: 'default', sort_index: 0, notes: '长期持有' });
    expect(h.watchlist.find((r) => r.user_id === 'u1' && r.stock_id === 3)).toMatchObject({ group_id: 'default', sort_index: 1 });
    expect(h.watchlist.find((r) => r.user_id === 'u1' && r.stock_id === 2)).toMatchObject({ group_id: 'g1', sort_index: 0 });
  });
});

describe('PATCH /api/watchlist/:symbol —— notes/groupId/sortIndex 落库', () => {
  it('改 notes/groupId/sortIndex 全部生效；分组不存在 400', async () => {
    const app = server;
    const bad = await request(app).patch('/api/watchlist/600519').set('Authorization', `Bearer ${TOKEN_U1}`).set('If-Match', await currentVersion()).send({ groupId: 'nope' });
    expect(bad.status).toBe(400);

    const res = await request(app)
      .patch('/api/watchlist/600519')
      .set('Authorization', `Bearer ${TOKEN_U1}`).set('If-Match', await currentVersion())
      .send({ groupId: 'default', sortIndex: 3, notes: '调仓' });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(h.watchlist.find((r) => r.user_id === 'u1' && r.stock_id === 1)).toMatchObject({
      group_id: 'default',
      sort_index: 3,
      notes: '调仓',
    });
  });
});

describe('DELETE /api/watchlist/groups/:id —— 组内股票移到 default（不再查 user_watchlist）', () => {
  it('删除 g1：组内股票按序接到 default 之后并删组；他人分组 404；default 不可删', async () => {
    const app = server;
    const res = await request(app).delete('/api/watchlist/groups/g1').set('Authorization', `Bearer ${TOKEN_U1}`).set('If-Match', await currentVersion());
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(h.groups.some((g) => g.user_id === 'u1' && g.id === 'g1')).toBe(false);
    // g1 内 sortIndex 0(000858) 先于 1(600519)；default 现有 max=0 → 移入后 1、2
    expect(h.watchlist.find((r) => r.user_id === 'u1' && r.stock_id === 2)).toMatchObject({ group_id: 'default', sort_index: 1 });
    expect(h.watchlist.find((r) => r.user_id === 'u1' && r.stock_id === 1)).toMatchObject({ group_id: 'default', sort_index: 2 });
    expect(h.touchedTables).not.toContain('user_watchlist');
    // 他人数据不受影响
    expect(h.groups.some((g) => g.user_id === 'u2' && g.id === 'g-other')).toBe(true);
    expect(h.watchlist.find((r) => r.user_id === 'u2')).toMatchObject({ group_id: 'default', sort_index: 0 });

    const forbidden = await request(app).delete('/api/watchlist/groups/g-other').set('Authorization', `Bearer ${TOKEN_U1}`).set('If-Match', await currentVersion());
    expect(forbidden.status).toBe(404);
    expect(h.groups.some((g) => g.user_id === 'u2' && g.id === 'g-other')).toBe(true);
    expect(h.watchlist.find((r) => r.user_id === 'u2')).toMatchObject({ group_id: 'default', sort_index: 0 });

    const def = await request(app).delete('/api/watchlist/groups/default').set('Authorization', `Bearer ${TOKEN_U1}`).set('If-Match', await currentVersion());
    expect(def.status).toBe(400);
  });
});

describe('POST /api/watchlist/sync —— 完整快照语义（按本地快照替换）', () => {
  it('完整快照替换：旧行/旧组被快照覆盖，组顺序与组内 sortIndex 落库，已有 notes 保留', async () => {
    h.groups.push({ id: 'oldg', user_id: 'u1', name: '旧组', sort_index: 2, created_at: new Date() });
    h.watchlist.push({ id: 50, user_id: 'u1', stock_id: 4, notes: '将被移除', added_at: new Date(), group_id: 'oldg', sort_index: 0 });

    const res = await request(server)
      .post('/api/watchlist/sync')
      .set('Authorization', `Bearer ${TOKEN_U1}`)
      .set('If-Match', await revision(TOKEN_U1))
      .send({
        groups: [
          { id: 'default', name: '默认分组', isDefault: true, stocks: [{ symbol: '000858', name: '五粮液' }] },
          { id: 'g2', name: '科技成长', stocks: [{ symbol: '300750' }, { symbol: '600519' }] },
        ],
      });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, synced: 3, failed: 0 });
    expect(res.body.groups).toEqual([
      { id: 'default', name: '默认分组', sortIndex: 0 },
      { id: 'g2', name: '科技成长', sortIndex: 1 },
    ]);

    const u1Groups = h.groups.filter((g) => g.user_id === 'u1').sort((a, b) => a.sort_index - b.sort_index);
    expect(u1Groups.map((g) => ({ id: g.id, name: g.name, sort: g.sort_index }))).toEqual([
      { id: 'default', name: '默认分组', sort: 0 },
      { id: 'g2', name: '科技成长', sort: 1 },
    ]);
    expect(h.groups.some((g) => g.user_id === 'u2' && g.id === 'g-other')).toBe(true);

    const u1Rows = h.watchlist.filter((r) => r.user_id === 'u1');
    expect(u1Rows).toHaveLength(3);
    const view = (sid: number) => {
      const r = u1Rows.find((x) => x.stock_id === sid)!;
      return { g: r.group_id, i: r.sort_index, notes: r.notes };
    };
    expect(view(2)).toEqual({ g: 'default', i: 0, notes: null });
    expect(view(3)).toEqual({ g: 'g2', i: 0, notes: null });
    expect(view(1)).toEqual({ g: 'g2', i: 1, notes: '长期持有' });
    expect(u1Rows.some((r) => r.stock_id === 4)).toBe(false);
    expect(h.watchlist.filter((r) => r.user_id === 'u2')).toHaveLength(1);
  });

  it('任何一只证券无法解析均不得触发删除', async () => {
    const before = JSON.stringify([h.watchlist,h.groups]);
    const res = await request(server).post('/api/watchlist/sync')
      .set('Authorization', `Bearer ${TOKEN_U1}`).set('If-Match',await revision(TOKEN_U1))
      .send({ groups: [{ id:'default', stocks:[{symbol:'600519'},{symbol:'999999'}] }] });
    expect(res.status).toBe(422);
    expect(res.body).toMatchObject({ success:false, synced:0, failed:1 });
    expect(JSON.stringify([h.watchlist,h.groups])).toBe(before);
  });

  it('没有版本、他人的版本、旧版本均无法清空当前自选', async () => {
    const post = () => request(server).post('/api/watchlist/sync').set('Authorization', `Bearer ${TOKEN_U1}`);
    const old = await revision(TOKEN_U1);
    expect((await post().send({groups:[]})).status).toBe(428);
    expect((await post().set('If-Match',await revision(TOKEN_U2)).send({groups:[]})).status).toBe(412);
    h.groups[0].name = '另一个标签页更新了分组';
    expect((await post().set('If-Match',old).send({groups:[]})).status).toBe(412);
    expect(h.watchlist).toHaveLength(4);
    expect(h.groups[0].name).toBe('另一个标签页更新了分组');
  });

  it('空快照 groups:[] → 清空该用户全部自选与分组（success:true, synced:0, failed:0），不碰他人', async () => {
    const res = await request(server)
      .post('/api/watchlist/sync')
      .set('Authorization', `Bearer ${TOKEN_U1}`)
      .set('If-Match', await revision(TOKEN_U1))
      .send({ groups: [] });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, synced: 0, failed: 0 });
    expect(h.watchlist.filter((r) => r.user_id === 'u1')).toHaveLength(0);
    expect(h.groups.filter((g) => g.user_id === 'u1')).toHaveLength(0);
    expect(h.watchlist.filter((r) => r.user_id === 'u2')).toHaveLength(1);
    expect(h.groups.filter((g) => g.user_id === 'u2')).toHaveLength(1);
  });

  it('事务写入失败 → 整体回滚，云端旧数据保持原样，success:false/synced:0 不谎报', async () => {
    const beforeU2W = h.watchlist.filter((r) => r.user_id === 'u2').map((r) => ({ ...r }));
    const beforeU2G = h.groups.filter((g) => g.user_id === 'u2').map((g) => ({ ...g }));
    h.failInsert = { table: 'watchlist', call: 2 };
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const res = await request(server)
      .post('/api/watchlist/sync')
      .set('Authorization', `Bearer ${TOKEN_U2}`)
      .set('If-Match', await revision(TOKEN_U2))
      .send({ groups: [{ id: 'default', name: '默认分组', stocks: [{ symbol: '600519' }, { symbol: '000858' }] }] });
    errSpy.mockRestore();
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(false);
    expect(res.body.synced).toBe(0);
    expect(res.body.failed).toBe(2);
    expect(String(res.body.message)).toContain('回滚');
    expect(h.watchlist.filter((r) => r.user_id === 'u2').map((r) => ({ ...r }))).toEqual(beforeU2W);
    expect(h.groups.filter((g) => g.user_id === 'u2').map((g) => ({ ...g }))).toEqual(beforeU2G);
  });

  it('无事务能力时拒绝整份替换，旧自选与分组不动', async () => {
    h.transactionMode = 'disabled';
    const before = JSON.stringify([h.watchlist,h.groups]);
    const res = await request(server).post('/api/watchlist/sync')
      .set('Authorization', `Bearer ${TOKEN_U2}`).set('If-Match',await revision(TOKEN_U2))
      .send({groups:[]});
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ success:false,synced:0,code:'TRANSACTION_REQUIRED' });
    expect(JSON.stringify([h.watchlist,h.groups])).toBe(before);
  });

  it('缺少/非法 groups → 400（绝不当作「无需同步」，也不清空数据）', async () => {
    const res = await request(server)
      .post('/api/watchlist/sync')
      .set('Authorization', `Bearer ${TOKEN_U1}`)
      .set('If-Match', await revision(TOKEN_U1))
      .send({});
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(h.watchlist.filter((r) => r.user_id === 'u1')).toHaveLength(3);
    expect(h.groups.filter((g) => g.user_id === 'u1')).toHaveLength(2);
  });

  it('快照内重复/非法分组 id 归一化为用户内唯一 id；与他组同 id 不冲突（用户内唯一主键）', async () => {
    const res = await request(server)
      .post('/api/watchlist/sync')
      .set('Authorization', `Bearer ${TOKEN_U2}`)
      .set('If-Match', await revision(TOKEN_U2))
      .send({
        groups: [
          { id: 'g1', name: '甲', stocks: [{ symbol: '600519' }] },
          { id: 'g1', name: '乙', stocks: [{ symbol: '000858' }] },
          { id: '', name: '', stocks: [] },
        ],
      });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.synced).toBe(2);
    const u2Groups = h.groups.filter((g) => g.user_id === 'u2').sort((a, b) => a.sort_index - b.sort_index);
    expect(u2Groups.map((g) => g.id)).toEqual(['g1', 'g1_2', 'group_3']);
    expect(u2Groups.map((g) => g.name)).toEqual(['甲', '乙', '分组3']);
    expect(h.groups.some((g) => g.user_id === 'u1' && g.id === 'g1')).toBe(true);
  });
});
