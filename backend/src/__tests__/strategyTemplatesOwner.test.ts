/**
 * E3 越权回归（IDOR）· /api/strategy-templates 身份来源与归属校验
 *
 * S4 强制鉴权后：无/无效 token 一律 401；身份只来自服务端 JWT sub
 * （getServerUserId(req) = sub），绝不接受客户端 query/body 的 user_id；
 * 写操作（PUT/DELETE）必须校验 owner。
 *
 * 口径（与 notifications 单条资源一致）：
 *   - 可见范围 = is_system=true 或 user_id === serverUserId
 *   - 单条资源「不存在」与「存在但无权」返回**同一个** 404（success:false），不泄露存在性
 *   - is_system 的 PUT/DELETE 仍 400（保留原 sendValidationError 行为）
 *
 * 本文件只 mock dbFactory（内存桩），路由 import 真身。
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import express from 'express';
import request from './helpers/localRequest';
import { signAccessToken } from '../middleware/auth';

interface Row {
  [key: string]: any;
}

type Pred = (r: Row) => boolean;

const h = vi.hoisted(() => ({
  rows: [] as Row[],
  nextId: 1000,
}));

vi.mock('../db/dbFactory', () => {
  function makeQuery(_table: string) {
    const terms: Array<{ pred: Pred; or: boolean }> = [];
    const orders: Array<{ column: string; order: 'asc' | 'desc' }> = [];
    let groupCols: string[] = [];
    let countAlias: string | null = null;
    let selectCols: string[] | null = null;
    let incrementSpec: { col: string; n: number } | null = null;

    const evalTerms = (list: Array<{ pred: Pred; or: boolean }>, r: Row): boolean => {
      if (list.length === 0) return true;
      let res = list[0].pred(r);
      for (let i = 1; i < list.length; i++) {
        const t = list[i];
        res = t.or ? res || t.pred(r) : res && t.pred(r);
      }
      return res;
    };
    const matching = () => h.rows.filter((r) => evalTerms(terms, r));

    const q: any = {
      where(colOrFn: any, val?: any) {
        if (typeof colOrFn === 'function') {
          const sub: Array<{ pred: Pred; or: boolean }> = [];
          const group = {
            where(col: string, v: any) {
              sub.push({ pred: (r: Row) => r[col] === v, or: false });
              return group;
            },
            orWhere(col: string, v: any) {
              sub.push({ pred: (r: Row) => r[col] === v, or: true });
              return group;
            },
          };
          colOrFn.call(group);
          terms.push({ pred: (r: Row) => evalTerms(sub, r), or: false });
        } else {
          terms.push({ pred: (r: Row) => r[colOrFn] === val, or: false });
        }
        return q;
      },
      orWhere(col: string, val?: any) {
        terms.push({ pred: (r: Row) => r[col] === val, or: true });
        return q;
      },
      andWhere(col: string, val: any) {
        return q.where(col, val);
      },
      whereIn(col: string, vals: any[]) {
        terms.push({ pred: (r: Row) => vals.includes(r[col]), or: false });
        return q;
      },
      orderBy(a: any, b?: any) {
        if (Array.isArray(a)) {
          for (const o of a) orders.push({ column: o.column, order: o.order || 'asc' });
        } else if (typeof a === 'string') {
          orders.push({ column: a, order: b || 'asc' });
        }
        return q;
      },
      select(...cols: any[]) {
        if (typeof cols[0] === 'string') selectCols = cols;
        return q;
      },
      count(expr: string) {
        const m = /as\s+(\w+)/i.exec(expr);
        countAlias = m ? m[1] : 'count';
        return q;
      },
      groupBy(...cols: string[]) {
        groupCols = cols;
        return q;
      },
      join() {
        return q;
      },
      limit() {
        return q;
      },
      returning() {
        return q;
      },
      increment(col: string, n = 1) {
        incrementSpec = { col, n };
        return q;
      },
      forUpdate() { return q; },
      first: async () => matching()[0] ?? null,
      insert(data: Row | Row[]) {
        const arr = Array.isArray(data) ? data : [data];
        const inserted: Row[] = [];
        for (const d of arr) {
          const row: Row = {
            id: h.nextId++,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
            ...d,
          };
          h.rows.push(row);
          inserted.push({ ...row });
        }
        // 兼容 await insert(...)（返回 id 数组）与 await insert(...).returning('*')（返回行）
        return {
          returning: async () => inserted.map((r) => ({ ...r })),
          then: (resolve: any, reject?: any) =>
            Promise.resolve(inserted.map((r) => r.id)).then(resolve, reject),
        };
      },
      update(patch: Row) {
        const apply = () => {
          const rows = matching();
          for (const r of rows) {
            Object.assign(r, patch);
            if (incrementSpec) {
              r[incrementSpec.col] = (r[incrementSpec.col] ?? 0) + incrementSpec.n;
            }
          }
          return rows.map((r) => ({ ...r }));
        };
        return {
          returning: async () => apply(),
          then: (resolve: any, reject?: any) => Promise.resolve(apply().length).then(resolve, reject),
        };
      },
      delete: async () => {
        const targets = new Set(matching());
        const before = h.rows.length;
        h.rows = h.rows.filter((r) => !targets.has(r));
        return before - h.rows.length;
      },
      then(resolve: any, reject?: any) {
        try {
          let result: Row[];
          if (groupCols.length > 0) {
            const groups = new Map<string, Row>();
            for (const r of matching()) {
              const key = groupCols.map((c) => String(r[c])).join('\u0000');
              if (!groups.has(key)) {
                const base: Row = {};
                if (selectCols) for (const c of selectCols) base[c] = r[c];
                for (const c of groupCols) base[c] = r[c];
                if (countAlias) base[countAlias] = 0;
                groups.set(key, base);
              }
              if (countAlias) groups.get(key)![countAlias] += 1;
            }
            result = [...groups.values()];
          } else {
            result = matching()
              .sort((x, y) => {
                for (const o of orders) {
                  const a = x[o.column];
                  const b = y[o.column];
                  if (a === b) continue;
                  const cmp = a > b ? 1 : -1;
                  return o.order === 'desc' ? -cmp : cmp;
                }
                return 0;
              })
              .map((r) => ({ ...r }));
          }
          return Promise.resolve(result).then(resolve, reject);
        } catch (e) {
          return Promise.reject(e).then(resolve, reject);
        }
      },
    };
    return q;
  }

  const connection: any = (table: string) => makeQuery(table);
  connection.transaction = (run: (tx: unknown) => unknown) => run(connection);
  connection.fn = { now: () => new Date().toISOString() };

  return {
    db: { connection },
    isMemoryMode: () => false,
  };
});

import strategyTemplatesRouter from '../api/strategy-templates';

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api', strategyTemplatesRouter);
  return app;
}

function tokenFor(sub: string): string {
  return signAccessToken({ sub, email: `${sub}@local.test`, roles: ['user'] });
}

function seedTemplate(id: number, overrides: Row = {}): Row {
  const row: Row = {
    id,
    name: `模板-${id}`,
    name_en: `Template-${id}`,
    description: '',
    icon: '📊',
    category: 'custom',
    conditions: '[]',
    logic: 'and',
    sort_by: 'change_percent',
    sort_order: 'desc',
    secondary_sort: null,
    is_system: false,
    user_id: null,
    usage_count: 0,
    last_used_at: null,
    created_at: new Date(2000 + id).toISOString(),
    updated_at: new Date(2000 + id).toISOString(),
    ...overrides,
  };
  h.rows.push(row);
  return row;
}

function seedSystem(id: number, category = 'value') {
  return seedTemplate(id, { is_system: true, user_id: null, category, name: `系统-${id}` });
}

function seedCustom(id: number, userId: string, category = 'custom') {
  return seedTemplate(id, { is_system: false, user_id: userId, category, name: `自定义-${id}` });
}

const validBody = {
  name: '我的策略',
  conditions: [{ field: 'pe', operator: 'lt', value: 20 }],
};

/** 去掉时间戳后比较响应体（判断「与不存在同响应」） */
function stripTimestamp(body: Row) {
  const { timestamp: _ts, ...rest } = body;
  return rest;
}

beforeEach(() => {
  h.rows = [];
  h.nextId = 1000;
});

describe('E3 · strategy-templates 身份来源与归属校验', () => {
  // ---------- POST 创建：身份只来自服务端 ----------

  it('POST 无 JWT → 401 且不落库（强制鉴权）', async () => {
    const res = await request(makeApp())
      .post('/api/strategy-templates')
      .send({ ...validBody, user_id: 'victim' });

    expect(res.status).toBe(401);
    expect(res.body.code).toBe('UNAUTHORIZED');
    expect(h.rows).toHaveLength(0);
  });

  it('POST JWT sub=alice + body.user_id=victim → 落库 user_id=alice', async () => {
    const res = await request(makeApp())
      .post('/api/strategy-templates')
      .set('Authorization', `Bearer ${tokenFor('alice')}`)
      .send({ ...validBody, user_id: 'victim' });

    expect(res.status).toBe(200);
    expect(res.body.data.template.user_id).toBe('alice');
    expect(h.rows).toHaveLength(1);
    expect(h.rows[0].user_id).toBe('alice');
  });

  // ---------- PUT / DELETE：owner 校验，拒绝与不存在同响应 ----------

  it('JWT alice PUT 他人（bob）自定义模板 → 404 与不存在同响应，数据未被修改', async () => {
    seedCustom(10, 'bob');
    const app = makeApp();

    const foreign = await request(app)
      .put('/api/strategy-templates/10')
      .set('Authorization', `Bearer ${tokenFor('alice')}`)
      .send({ name: 'hacked' });
    const missing = await request(app)
      .put('/api/strategy-templates/999')
      .set('Authorization', `Bearer ${tokenFor('alice')}`)
      .send({ name: 'hacked' });

    expect(foreign.status).toBe(404);
    expect(foreign.body.success).toBe(false);
    expect(stripTimestamp(foreign.body)).toEqual(stripTimestamp(missing.body));
    // 数据未被修改
    expect(h.rows.find((r) => r.id === 10)?.name).toBe('自定义-10');
  });

  it('JWT alice DELETE 他人（bob）自定义模板 → 404 与不存在同响应，记录仍在', async () => {
    seedCustom(10, 'bob');
    const app = makeApp();

    const foreign = await request(app)
      .delete('/api/strategy-templates/10')
      .set('Authorization', `Bearer ${tokenFor('alice')}`);
    const missing = await request(app)
      .delete('/api/strategy-templates/999')
      .set('Authorization', `Bearer ${tokenFor('alice')}`);

    expect(foreign.status).toBe(404);
    expect(foreign.body.success).toBe(false);
    expect(stripTimestamp(foreign.body)).toEqual(stripTimestamp(missing.body));
    expect(h.rows.some((r) => r.id === 10)).toBe(true);
  });

  it('本人可 PUT / DELETE 自己的自定义模板（不能误伤正常路径）', async () => {
    seedCustom(30, 'alice');
    const app = makeApp();

    const put = await request(app)
      .put('/api/strategy-templates/30')
      .set('If-Match', '"' + (await request(app).get('/api/strategy-templates/30')
        .set('Authorization', `Bearer ${tokenFor('alice')}`)).body.data.template.revision + '"')
      .set('Authorization', `Bearer ${tokenFor('alice')}`)
      .send({ name: '改好的名字' });
    expect(put.status).toBe(200);
    expect(put.body.data.template.name).toBe('改好的名字');

    const del = await request(app)
      .delete('/api/strategy-templates/30')
      .set('If-Match', '"' + put.body.data.template.revision + '"')
      .set('Authorization', `Bearer ${tokenFor('alice')}`);
    expect(del.status).toBe(200);
    expect(del.body.data.deleted).toBe(true);
    expect(h.rows.some((r) => r.id === 30)).toBe(false);
  });

  it('系统模板 PUT / DELETE 仍 400（保留原 sendValidationError）', async () => {
    seedSystem(1);
    const app = makeApp();

    const put = await request(app)
      .put('/api/strategy-templates/1')
      .set('Authorization', `Bearer ${tokenFor('alice')}`)
      .send({ name: 'hacked' });
    const del = await request(app)
      .delete('/api/strategy-templates/1')
      .set('Authorization', `Bearer ${tokenFor('alice')}`);

    expect(put.status).toBe(400);
    expect(put.body.success).toBe(false);
    expect(del.status).toBe(400);
    expect(del.body.success).toBe(false);
    expect(h.rows.some((r) => r.id === 1)).toBe(true);
  });

  // ---------- GET 列表：可见范围 ----------

  it('GET 列表 JWT alice 只看 is_system + 自己的，query.user_id 被忽略', async () => {
    seedSystem(1);
    seedCustom(10, 'bob');
    seedCustom(20, 'alice');
    const app = makeApp();

    const withParam = await request(app)
      .get('/api/strategy-templates?user_id=bob')
      .set('Authorization', `Bearer ${tokenFor('alice')}`);
    const withoutParam = await request(app)
      .get('/api/strategy-templates')
      .set('Authorization', `Bearer ${tokenFor('alice')}`);

    expect(withParam.status).toBe(200);
    const ids = withParam.body.data.templates.map((t: Row) => t.id).sort();
    expect(ids).toEqual([1, 20]);
    expect(ids).not.toContain(10);
    expect(withoutParam.body.data.templates.map((t: Row) => t.id).sort()).toEqual(ids);
  });

  it('GET 列表 JWT bob 只看 is_system + bob 自己的，query.user_id 被忽略', async () => {
    seedSystem(1);
    seedCustom(10, 'bob');
    seedCustom(20, 'alice');
    const app = makeApp();

    const withParam = await request(app)
      .get('/api/strategy-templates?user_id=alice')
      .set('Authorization', `Bearer ${tokenFor('bob')}`);
    const withoutParam = await request(app)
      .get('/api/strategy-templates')
      .set('Authorization', `Bearer ${tokenFor('bob')}`);

    expect(withParam.status).toBe(200);
    const ids = withParam.body.data.templates.map((t: Row) => t.id).sort();
    expect(ids).toEqual([1, 10]);
    expect(ids).not.toContain(20);
    expect(withoutParam.body.data.templates.map((t: Row) => t.id).sort()).toEqual(ids);
  });

  it('GET 列表 include_system=false 只返回当前身份的自定义模板', async () => {
    seedSystem(1);
    seedCustom(10, 'bob');
    seedCustom(20, 'alice');
    const app = makeApp();

    const alice = await request(app)
      .get('/api/strategy-templates?include_system=false')
      .set('Authorization', `Bearer ${tokenFor('alice')}`);
    const bob = await request(app)
      .get('/api/strategy-templates?include_system=false')
      .set('Authorization', `Bearer ${tokenFor('bob')}`);

    expect(alice.body.data.templates.map((t: Row) => t.id)).toEqual([20]);
    expect(bob.body.data.templates.map((t: Row) => t.id)).toEqual([10]);
  });

  // ---------- GET /:id：可见性 ----------

  it('GET /:id 他人自定义模板 → 404 与不存在同响应；系统模板与自己可读', async () => {
    seedSystem(1);
    seedCustom(10, 'bob');
    seedCustom(20, 'alice');
    const app = makeApp();
    const aliceAuth = `Bearer ${tokenFor('alice')}`;

    const foreign = await request(app).get('/api/strategy-templates/10').set('Authorization', aliceAuth);
    const missing = await request(app).get('/api/strategy-templates/999').set('Authorization', aliceAuth);
    expect(foreign.status).toBe(404);
    expect(foreign.body.success).toBe(false);
    expect(stripTimestamp(foreign.body)).toEqual(stripTimestamp(missing.body));

    const sys = await request(app).get('/api/strategy-templates/1').set('Authorization', aliceAuth);
    expect(sys.status).toBe(200);
    expect(sys.body.data.template.id).toBe(1);

    const own = await request(app).get('/api/strategy-templates/20').set('Authorization', aliceAuth);
    expect(own.status).toBe(200);
    expect(own.body.data.template.id).toBe(20);

    // bob：读不到 alice 的自定义模板，能读自己的
    const bobAuth = `Bearer ${tokenFor('bob')}`;
    const bobForeign = await request(app).get('/api/strategy-templates/20').set('Authorization', bobAuth);
    expect(bobForeign.status).toBe(404);
    const bobOwn = await request(app).get('/api/strategy-templates/10').set('Authorization', bobAuth);
    expect(bobOwn.status).toBe(200);
    expect(bobOwn.body.data.template.id).toBe(10);
  });

  // ---------- clone：归属写入服务端身份 ----------

  it('POST /:id/clone：无 JWT → 401 且不新增；JWT alice 忽略 body.user_id → 落库 alice', async () => {
    seedSystem(1);
    const app = makeApp();

    const noToken = await request(app)
      .post('/api/strategy-templates/1/clone')
      .send({ user_id: 'victim', name: '未认证副本' });
    expect(noToken.status).toBe(401);
    expect(h.rows.some((r) => r.name === '未认证副本')).toBe(false);

    const alice = await request(app)
      .post('/api/strategy-templates/1/clone')
      .set('Authorization', `Bearer ${tokenFor('alice')}`)
      .send({ user_id: 'victim', name: 'alice副本' });
    expect(alice.status).toBe(200);
    expect(alice.body.data.template.user_id).toBe('alice');

    const byName = (n: string) => h.rows.find((r) => r.name === n);
    expect(byName('alice副本')?.user_id).toBe('alice');
  });

  it('POST /:id/clone 克隆他人（bob）自定义模板 → 404，不泄露内容、不新增记录', async () => {
    seedCustom(10, 'bob', 'custom-bob');
    const before = h.rows.length;

    const res = await request(makeApp())
      .post('/api/strategy-templates/10/clone')
      .set('Authorization', `Bearer ${tokenFor('alice')}`)
      .send({});

    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
    expect(h.rows).toHaveLength(before);
  });

  // ---------- stats/categories：统计也按可见范围过滤 ----------

  it('GET /stats/categories 只统计当前身份可见的模板（不泄露他人自定义模板存在）', async () => {
    seedSystem(1, 'value');
    seedSystem(2, 'value');
    seedCustom(10, 'bob', 'custom-bob');
    seedCustom(20, 'alice', 'custom-alice');
    const app = makeApp();

    const asAlice = await request(app)
      .get('/api/strategy-templates/stats/categories')
      .set('Authorization', `Bearer ${tokenFor('alice')}`);
    const asBob = await request(app)
      .get('/api/strategy-templates/stats/categories')
      .set('Authorization', `Bearer ${tokenFor('bob')}`);

    const toMap = (stats: Array<Row>) =>
      Object.fromEntries(stats.map((s) => [s.category, Number(s.count)]));

    expect(asAlice.status).toBe(200);
    expect(toMap(asAlice.body.data.stats)).toEqual({ value: 2, 'custom-alice': 1 });
    expect(toMap(asBob.body.data.stats)).toEqual({ value: 2, 'custom-bob': 1 });
    expect(toMap(asAlice.body.data.stats)['custom-bob']).toBeUndefined();
    expect(toMap(asBob.body.data.stats)['custom-alice']).toBeUndefined();
  });
});

it('使用计数只改可见模板，旧版本不能删除他人修改后的内容', async () => {
  const app = makeApp();
  seedCustom(73, 'alice');
  const path = '/api/strategy-templates/73';
  const auth = 'Bearer ' + tokenFor('alice');
  const other = await request(app).post(path + '/use').set('Authorization', 'Bearer ' + tokenFor('bob'));
  expect(other.status).toBe(404);
  const get = await request(app).get(path).set('Authorization', auth);
  const rev = '"' + get.body.data.template.revision + '"';
  const put = await request(app).put(path).set('Authorization', auth).set('If-Match', rev).send({name:'新版'});
  expect(put.status).toBe(200);
  expect((await request(app).delete(path).set('Authorization', auth).set('If-Match', rev)).status).toBe(412);
  expect((await request(app).get(path).set('Authorization', auth)).body.data.template.name).toBe('新版');
});
