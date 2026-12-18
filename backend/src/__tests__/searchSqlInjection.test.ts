/**
 * 搜索逐字模糊匹配的 SQL 注入回归测试（2026-12-13 安全修复）
 *
 * 【本文件为何重写】
 * 旧版本在测试里自抄了一份 knex 查询构造（buildSafeQuery / buildUnsafeQuery），
 * 断言只作用于这份副本——app.ts 的查询改坏它也不会红，是典型「影子测试」
 * （shadow-test-census 判为 no-source，使基线 84→85 阻断 CI）。
 *
 * 【现在的契约】
 * mock DB 连接为**真实 knex(pg) QueryBuilder**，直接请求生产路由 `GET /api/search`
 * （backend/src/app.ts:302），断言**生产代码实际生成**的 SQL：
 *   1. 能穿过 sanitizeInput 中间件的引号型载荷，在 SQL 文本里不得出现注入片段；
 *   2. 逐字模糊分支的每个字符必须作为 knex binding 传入，而不是拼进 SQL；
 *   3. 含 DROP / UNION / -- / ; 等 SQL 关键字的载荷由中间件在第一道防线拦截（400）。
 *
 * mock 只替换上游 DB（getDb / isMemoryMode），路由与中间件全部 import 真身。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import request from './helpers/localRequest';

const h = vi.hoisted(() => ({
  /** 生产路由实际生成的 SQL，按 await 顺序记录 */
  captured: [] as Array<{ sql: string; bindings: readonly unknown[] }>,
}));

vi.mock('../db/dbFactory', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../db/dbFactory')>();
  const { default: knex } = await import('knex');
  const pg = knex({ client: 'pg' });

  const connection = (table: string) => {
    const qb: any = (pg as any)(table);
    // 拦截 await：记录真实生成的 SQL，直接返回空结果（无需真实 PG）。
    // 精确匹配返回空 → q.length>=2 时必然进入逐字模糊分支（app.ts:340）。
    qb.then = (onFulfilled: any, onRejected?: any) =>
      Promise.resolve([]).then(() => {
        h.captured.push(qb.toSQL());
        return onFulfilled([]);
      }, onRejected);
    return qb;
  };

  return {
    ...actual,
    isMemoryMode: () => false,
    getDb: () => ({ connection }),
  };
});

import { app } from '../app';

beforeEach(() => {
  h.captured.length = 0;
});

/** 能穿过 sanitizeInput 关键字黑名单的引号型载荷（验证 SQL 层第二道防线） */
const BYPASS_PAYLOADS = [
  "a' OR '1'='1",
  "x'y'z",
  "a%' OR '1'='1",
];

describe('搜索逐字模糊匹配 · SQL 注入防护（真实 /api/search 路由）', () => {
  for (const payload of BYPASS_PAYLOADS) {
    it(`载荷 ${JSON.stringify(payload)} 被参数化，未进入 SQL 文本`, async () => {
      const res = await request(app).get('/api/search').query({ q: payload });
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);

      // 第 1 条：精确匹配查询；空结果 + q.length>=2 → 第 2 条：逐字模糊查询
      expect(h.captured.length).toBeGreaterThanOrEqual(2);
      const fuzzy = h.captured[1];

      expect(fuzzy.sql).not.toMatch(/DROP TABLE|UNION SELECT|--/i);
      expect(fuzzy.sql).toMatch(/ilike \?/i);

      // 生产查询还带 orderByRaw 的 `${qLower}%` 与 limit 两个绑定，
      // 只取形如 %x% 的 ILIKE binding，逐字匹配每个字符都必须在这里。
      const ilikeBindings = fuzzy.bindings.filter(
        (b): b is string => typeof b === 'string' && /^%.*%$/.test(b),
      );
      expect(ilikeBindings).toHaveLength(payload.length);
      for (const ch of payload) {
        expect(ilikeBindings).toContain(`%${ch}%`);
      }
    });
  }

  it('中文查询的逐字匹配语义未被参数化改变', async () => {
    const res = await request(app).get('/api/search').query({ q: '贵台' });
    expect(res.status).toBe(200);
    expect(h.captured.length).toBeGreaterThanOrEqual(2);
    const fuzzy = h.captured[1];
    expect((fuzzy.sql.match(/ilike/gi) || []).length).toBe(2);
    expect(fuzzy.bindings.filter((b) => typeof b === 'string' && /^%.*%$/.test(b)))
      .toEqual(['%贵%', '%台%']);
  });

  it('含 SQL 关键字的载荷由 sanitizeInput 中间件拦截（400），不进入 DB', async () => {
    for (const payload of ["a'; DROP TABLE stocks; --", "a' UNION SELECT 1,2,3,4,5 --"]) {
      const res = await request(app).get('/api/search').query({ q: payload });
      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
    }
    expect(h.captured).toHaveLength(0);
  });
});
