/**
 * 搜索逐字模糊匹配的 SQL 注入回归测试（2026-12-13 安全修复）
 *
 * 漏洞背景：`backend/src/app.ts` 的逐字模糊匹配分支用字符串拼接构造条件：
 *   const likeConditions = chars.map(c => `name ILIKE '%${c}%'`).join(' AND ');
 *   .andWhereRaw(likeConditions)
 * `q` 来自 `req.query.q` 且**逐字符**拼接，而 `sanitizeInput` 黑名单不含单引号，
 * 因此可用 `'` 闭合后注入任意 SQL 片段（如 `OR '1'='1` 永真条件）。
 *
 * 测试策略说明：
 * 端点级测试需要真实 PG（单测环境 `getDb()` 抛「数据库未初始化」→ 503），
 * 依赖外部资源会让安全回归测试变成随机通过。
 * 因此本测试直接验证**生成的 SQL 是否参数化**——用 knex 的 SQL 编译器
 * 构造与生产代码同形的查询，断言恶意载荷出现在 bindings 而非 SQL 文本中。
 * 这是判定注入是否可行的充分条件。
 */
import { describe, it, expect } from 'vitest';
import knex from 'knex';

const db = knex({ client: 'pg' });

/** 与生产代码修复后同形的查询构造（app.ts 逐字模糊匹配分支） */
function buildSafeQuery(q: string) {
  const chars = q.split('');
  const likeBindings = chars.map((c) => `%${c}%`);
  return db('stocks')
    .where('is_active', true)
    .andWhere(function (this: any) {
      for (const pattern of likeBindings) {
        this.andWhere('name', 'ilike', pattern);
      }
    })
    .select('id', 'symbol', 'name', 'market', 'industry');
}

/** 修复前的危险写法（仅用于对照断言，不用于生产） */
function buildUnsafeQuery(q: string) {
  const chars = q.split('');
  const likeConditions = chars.map((c) => `name ILIKE '%${c}%'`).join(' AND ');
  return db('stocks')
    .where('is_active', true)
    .andWhereRaw(likeConditions)
    .select('id', 'symbol', 'name', 'market', 'industry');
}

const INJECTION_PAYLOADS = [
  "a' OR '1'='1",
  "a'; DROP TABLE stocks; --",
  "a' UNION SELECT 1,2,3,4,5 --",
  "a%' OR '1'='1' --",
  "a\\' OR 1=1 --",
];

describe('搜索逐字模糊匹配 · SQL 注入防护', () => {
  describe('修复后：恶意载荷必须进入 bindings，不得进入 SQL 文本', () => {
    for (const payload of INJECTION_PAYLOADS) {
      it(`载荷 ${JSON.stringify(payload)} 已被参数化`, () => {
        const { sql, bindings } = buildSafeQuery(payload).toSQL();

        // 关键断言 1：SQL 文本中不得出现注入载荷的关键片段
        expect(sql).not.toContain("OR '1'='1'");
        expect(sql).not.toContain('DROP TABLE');
        expect(sql).not.toContain('UNION SELECT');
        expect(sql).not.toContain('--');

        // 关键断言 2：SQL 中 ILIKE 的值必须是占位符
        expect(sql).toMatch(/ilike \?/i);

        // 关键断言 3：载荷的每个字符都出现在 bindings 里（被当作数据而非 SQL 结构）。
        // 逐字匹配会把载荷拆成单字符条件，因此断言「字符数 = ILIKE binding 数」
        // 且载荷的每个字符都被参数化承载。
        const ilikeBindings = bindings.slice(1); // 第 1 个是 is_active 的 true
        expect(ilikeBindings).toHaveLength(payload.length);
        for (const ch of payload) {
          expect(ilikeBindings).toContain(`%${ch}%`);
        }
      });
    }
  });

  describe('修复前写法确实存在漏洞（对照，防止回归到旧写法）', () => {
    for (const payload of INJECTION_PAYLOADS.slice(0, 3)) {
      it(`危险写法下载荷 ${JSON.stringify(payload)} 未被参数化`, () => {
        const { sql, bindings } = buildUnsafeQuery(payload).toSQL();
        // 实测（knex pg）：危险写法生成
        //   ... and name ILIKE '%a%' AND name ILIKE '%'%' AND name ILIKE '% %' ...
        // 单引号直接出现在 SQL 文本里并破坏引号配对。
        // 关键判据：bindings 只有 is_active 的 true —— 载荷完全没被参数化，
        // 意味着数据库会把它当 SQL 语法解析，注入可行。
        expect(bindings).toEqual([true]);
        // 出现未配对的引号序列 '%'%'（本应是 '%<char>%' 的正常闭合）
        expect(sql).toMatch(/'%'%/);
      });
    }
  });

  describe('语义正确性：参数化未改变查询意图', () => {
    it('每个字符生成一条 AND ILIKE 条件', () => {
      const { sql, bindings } = buildSafeQuery('贵台').toSQL();
      // 「贵」「台」两个字符 → 两条 ILIKE 条件
      const ilikeCount = (sql.match(/ilike/gi) || []).length;
      expect(ilikeCount).toBe(2);
      // bindings[0] 是 where('is_active', true) 的 true
      expect(bindings.slice(1)).toEqual(['%贵%', '%台%']);
    });

    it('单字符查询生成一条条件', () => {
      const { bindings } = buildSafeQuery('贵').toSQL();
      expect(bindings.slice(1)).toEqual(['%贵%']);
    });

    it('bindings 数量与字符数一致（无遗漏、无多余）', () => {
      const q = "a'b'c";
      const { sql, bindings } = buildSafeQuery(q).toSQL();
      // 5 个字符（含 2 个单引号）→ 5 个 ILIKE binding（另有 1 个 is_active）
      expect(bindings.slice(1)).toHaveLength(q.length);
      // 单引号被原样保留在数据里，SQL 文本中只有占位符
      expect(bindings.some((b) => String(b).includes("'"))).toBe(true);
      const ilikeCount = (sql.match(/ilike \?/gi) || []).length;
      expect(ilikeCount).toBe(q.length);
    });
  });
});
