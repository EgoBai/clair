#!/usr/bin/env node
/**
 * P1-E 守卫：成交量单位一致性巡检（**只读 SELECT**，独立脚本，不挂 CI）
 *
 * ## 判据
 * 统一口径后 `daily_quotes.volume` 全板块都是「手」，而 `turnover` 是「元」、`close_price` 是「元/股」，
 * 因此 r = turnover / (volume × close_price) 应 ≈ 100（1 手 = 100 股）：
 *   - 68 前缀（科创板 688/689）median r ≈ 100（修复前 ≈ 1 → 分裂）
 *   - 非 68 前缀（60/00/30/4/8/92）median r ≈ 100（基线，不应被写侧归一误伤）
 * 指数行（000001.SH / 000300.SH / 000905.SH / 399001.SZ / 399006.SZ）的 turnover/volume 口径
 * 与个股不同，**必须排除**，否则会把 median 拉偏造成误报。
 *
 * 任一板块 median r 落在 [50, 150] 之外 → exit 1（单位分裂复发 / 写侧回归）。
 *
 * ## 用法
 *   node scripts/data/check-volume-unit-consistency.cjs
 *   DB_URL=clair node scripts/data/check-volume-unit-consistency.cjs
 *
 * 设计说明：刻意做成独立脚本而**不**改 scripts/guard/honesty-scan.mjs —— 后者被 CI 直接调用，
 * 新增输出/退出码会影响既有门禁；本巡检只读、可随时手动或定时跑。
 */
const { execFileSync } = require('node:child_process');

const PSQL = process.env.PSQL_BIN ?? '/opt/homebrew/opt/postgresql@15/bin/psql';
const DB = process.env.DB_URL ?? 'clair';

/** 指数行：r 口径与个股不同，median 统计必须排除 */
const INDEX_SYMBOLS = ['000001.SH', '000300.SH', '000905.SH', '399001.SZ', '399006.SZ'];
const INDEX_EXCL = `s.symbol NOT IN ('${INDEX_SYMBOLS.join("','")}')`;

/** 手口径下 r 的合理带：1 手=100 股 → r≈100（允许盘中/四舍五入误差） */
const R_MIN = 50;
const R_MAX = 150;

function sql(q) {
  return execFileSync(PSQL, ['-d', DB, '-t', '-A', '-F', '|', '-c', q], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
  })
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => l.split('|'));
}

try {
  const rows = sql(`
    WITH b AS (
      SELECT CASE
               WHEN s.symbol LIKE '68%' THEN '68'
               WHEN s.symbol LIKE '60%' THEN '60'
               WHEN s.symbol LIKE '00%' THEN '00'
               WHEN s.symbol LIKE '30%' THEN '30'
               WHEN s.symbol ~ '^(4|8|92)' THEN 'BJ(4/8/92)'
               ELSE 'other'
             END AS prefix,
             q.turnover::numeric / (q.volume::numeric * q.close_price::numeric) AS r
      FROM daily_quotes q JOIN stocks s ON s.id = q.stock_id
      WHERE q.volume > 0 AND q.close_price > 0 AND q.turnover > 0
        AND ${INDEX_EXCL}
    )
    SELECT prefix, count(*)::text,
           round(percentile_cont(0.5) WITHIN GROUP (ORDER BY r::double precision)::numeric, 4)::text
    FROM b GROUP BY prefix ORDER BY prefix`);

  console.log(`P1-E volume 单位一致性巡检（daily_quotes，指数行已排除：${INDEX_SYMBOLS.join('/')}）`);
  console.log(`判据：median r = turnover / (volume × close_price) 须 ∈ [${R_MIN}, ${R_MAX}]（手口径 ≈100）`);
  console.log('prefix       | 行数     | median r | 结论');

  const bad = [];
  for (const [prefix, cnt, mr] of rows) {
    const r = Number(mr);
    const ok = Number.isFinite(r) && r >= R_MIN && r <= R_MAX;
    console.log(`  ${String(prefix).padEnd(11)} | ${String(cnt).padStart(8)} | ${String(mr).padStart(8)} | ${ok ? 'PASS' : 'FAIL ← 单位可能分裂'}`);
    if (!ok) bad.push(`${prefix}:${mr}`);
  }

  // 68 前缀必须存在数据（防「表被清空/条件写错」导致空结果被当通过）
  const has68 = rows.some((r) => r[0] === '68');
  if (!has68) {
    console.error('✗ FAIL：未统计到 68 前缀样本（68 板块无数据或查询异常，不能判定为通过）');
    process.exit(1);
  }

  // 参考信息：stocks.volume（实时快照列，可选第二批；不参与本次退出码）
  try {
    const stk = sql(`
      SELECT CASE WHEN symbol LIKE '68%' THEN '68' ELSE 'other' END AS prefix, count(*)::text
      FROM stocks WHERE volume > 0 AND current_price > 0 AND turnover > 0
        AND symbol NOT IN ('${INDEX_SYMBOLS.join("','")}')
      GROUP BY 1 ORDER BY 1`);
    console.log('\n参考（不计入退出码）：stocks.volume 有效样本数');
    for (const [p, c] of stk) console.log(`  ${p}: ${c}`);
  } catch {
    /* stocks.volume/current_price/turnover 列结构可能因环境不同，参考信息失败不影响主判定 */
  }

  if (bad.length) {
    console.error(`\n✗ FAIL：以下板块 median r 越界（期望 ≈100）：${bad.join(', ')}`);
    process.exit(1);
  }
  console.log('\n✓ PASS：各板块 median r 均在 [50, 150]（全库 volume 统一为「手」）');
} catch (e) {
  console.error(`✗ 巡检无法完成（DB 不可达或查询失败）: ${e.message || e}`);
  process.exit(2);
}
