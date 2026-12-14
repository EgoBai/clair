#!/usr/bin/env node
/**
 * P1-E：成交量单位分裂修复 —— 科创板（688/689）volume「股」→「手」存量回填
 *
 * ## 缺陷（2026-12-14 实测）
 * `daily_quotes.volume` 单位分裂：`stocks.symbol LIKE '68%'`（科创板 688/689）存的是「股」，
 * 其余板块（60/00/30/8/4）存的是「手」，跨板块量能对比失真（选股 TOP20 全是 688、
 * 行业量能打分偏移、前端 formatVolumeLots 把 688 放大约 100 倍）。
 * 实测判据 r = turnover / (volume × close_price)：
 *   - 68 前缀 median(r) ≈ 1     （turnover=元，volume=股，close=元）
 *   - 主板/创业板 median(r) ≈ 100（turnover=元，volume=手，close=元）
 *
 * ## 修复方向：写侧归一为「手」
 * 所有读侧（screener/advanced-screener/ai-filter 阈值、前端 formatVolumeLots、worker
 * volumeScore）都已按「手」写死，故**不改读侧**，只把写侧与存量统一为「手」：
 *   volume_hands = round(volume_shares / 100)
 * 写侧代码（DataSyncService 实时/K 线、fix-intraday-rewrite、backfill-kline-history）
 * 已同步改为 68 前缀 ÷100；本脚本只负责**存量回填**。
 *
 * ## 范围（实测）
 * - daily_quotes：`stocks.symbol LIKE '68%'` 共 76,451 行（688: 76,330 行/608 只；689: 121 行/1 只），
 *   日期 2020-01-02~2026-12-14，volume 全 > 0（无 0 值行），全部要处理。
 * - 可选第二批 `--with-stocks`：`stocks.volume`（实时快照列）同样分裂，68 前缀共 607 行，同样 ÷100。
 * - **不动** `daily_quotes_hist`（列 volume_shares，单位统一是「股」不分裂）。
 * - **不动** 指数行（`000001.SH/000300.SH/000905.SH/399001.SZ/399006.SZ`）：只参与 median r 统计时排除，
 *   UPDATE 按 `68%` 前缀圈定天然不含指数。
 *
 * ## 安全边界
 * 1. 默认**干跑**：只执行 SELECT，不写任何表；仅 `--apply` 才建备份表 / UPDATE。
 * 2. `--apply` 先建备份表 `backup_dq_688_vol_20261214`（旧值全量留档，可回滚）。
 * 3. 幂等/防二次除：备份表已存在直接拒绝；68 median(r) 不在 [0.5, 2.5]（说明已归一过或口径异常）
 *    直接拒绝；存在 round(volume/100)<1 的行（<50 股）拒绝，避免 0 值顶替。
 * 4. 分批 2000 行/批，逐行乐观锁 `q.volume = 旧值`，批内 `touched` 与批大小不符即中止。
 * 5. 完结校验：68 前缀 r 簇（0.5~2.5）残留 = 0；68 前缀 r 簇（50~150）≈ 68 总行数；
 *    逐行比对 `q.volume == round(backup.volume/100)` 无偏差。
 *
 * ## 用法
 *   node scripts/data/normalize-volume-sci688.cjs                 # 干跑（只 SELECT）
 *   node scripts/data/normalize-volume-sci688.cjs --with-stocks   # 干跑 + 展示 stocks 第二批计划
 *   node scripts/data/normalize-volume-sci688.cjs --apply               # 写库：回填 daily_quotes
 *   node scripts/data/normalize-volume-sci688.cjs --apply --with-stocks # 写库：+ stocks.volume 第二批
 */
const { execFileSync } = require('node:child_process');

const argv = process.argv.slice(2);
const APPLY = argv.includes('--apply');
const WITH_STOCKS = argv.includes('--with-stocks');
const PSQL = process.env.PSQL_BIN ?? '/opt/homebrew/opt/postgresql@15/bin/psql';
const DB = process.env.DB_URL ?? 'clair';
const BAK_DQ = 'backup_dq_688_vol_20261214';
const BAK_STOCKS = 'backup_stocks_688_vol_20261214';
const BATCH = 2000;

/** 指数行：r=turnover/(volume×close) 口径与个股不同，median r 统计必须排除（UPDATE 按 68% 前缀不含它们） */
const INDEX_SYMBOLS = ['000001.SH', '000300.SH', '000905.SH', '399001.SZ', '399006.SZ'];
const INDEX_EXCL = `s.symbol NOT IN ('${INDEX_SYMBOLS.join("','")}')`;

/** 只读查询：psql -t -A -F '|' → 二维字符串数组 */
const sql = (q) =>
  execFileSync(PSQL, ['-d', DB, '-t', '-A', '-F', '|', '-c', q], {
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
  })
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => l.split('|'));

const num = (x) => Number(x ?? 0);
const one = (q) => sql(q)[0] ?? [];

/** 按板块前缀的 median r（before = 现状；after = 对 68 前缀投影 ÷100 之后） */
function medianByPrefix() {
  return sql(`
    WITH b AS (
      SELECT s.symbol,
             q.turnover::numeric AS t,
             q.volume::numeric   AS v,
             q.close_price::numeric AS c,
             CASE WHEN s.symbol LIKE '68%' THEN q.volume / 100.0 ELSE q.volume::numeric END AS v_after
      FROM daily_quotes q JOIN stocks s ON s.id = q.stock_id
      WHERE q.volume > 0 AND q.close_price > 0 AND q.turnover > 0
        AND ${INDEX_EXCL}
    ), p AS (
      SELECT CASE
               WHEN symbol LIKE '68%' THEN '68'
               WHEN symbol LIKE '60%' THEN '60'
               WHEN symbol LIKE '00%' THEN '00'
               WHEN symbol LIKE '30%' THEN '30'
               WHEN symbol ~ '^(4|8|92)' THEN 'BJ(4/8/92)'
               ELSE 'other'
             END AS prefix,
             t, v, c, v_after
      FROM b
    )
    SELECT prefix,
           count(*)::text,
           round(percentile_cont(0.5) WITHIN GROUP (ORDER BY (t / (v * c))::double precision)::numeric, 4)::text AS r_before,
           round(percentile_cont(0.5) WITHIN GROUP (ORDER BY (t / (v_after * c))::double precision)::numeric, 4)::text AS r_after
    FROM p GROUP BY prefix ORDER BY prefix`);
}

function printMedianTable(rows, title) {
  console.log(`\n${title}`);
  console.log('  prefix       | 行数     | r_before(median) | r_after(median, 68 投影 ÷100)');
  for (const [prefix, cnt, rb, ra] of rows) {
    console.log(`  ${String(prefix).padEnd(12)} | ${String(cnt).padStart(8)} | ${String(rb).padStart(16)} | ${String(ra).padStart(16)}`);
  }
}

/** 某前缀的 median r（单值，用于 apply 前置守卫） */
function medianR68() {
  const r = one(`
    SELECT round(percentile_cont(0.5) WITHIN GROUP (ORDER BY (q.turnover / (q.volume * q.close_price))::double precision)::numeric, 4)
    FROM daily_quotes q JOIN stocks s ON s.id = q.stock_id
    WHERE s.symbol LIKE '68%' AND q.volume > 0 AND q.close_price > 0 AND q.turnover > 0`);
  return r[0] === undefined ? null : num(r[0]);
}

(async () => {
  console.log(`P1-E normalize-volume-sci688  mode=${APPLY ? 'APPLY（写库）' : 'DRY-RUN（只读 SELECT）'}  with-stocks=${WITH_STOCKS}`);

  // ── 0. 并发守卫（只读观察）──
  const busy = num(
    one(`SELECT count(*) FROM pg_stat_activity
      WHERE datname = current_database() AND pid <> pg_backend_pid()
        AND xact_start IS NOT NULL AND state <> 'idle'`)[0],
  );
  if (busy > 0) {
    console.error(`✗ 有其他未提交事务（${busy}），拒绝执行`);
    process.exit(2);
  }
  console.log('并发守卫 ✓（无其他未提交事务）');

  // ── 1. 现状盘点（全部 SELECT）──
  const dq = one(`SELECT count(*), count(*) FILTER (WHERE q.volume > 0),
        count(*) FILTER (WHERE q.volume <= 0), count(DISTINCT q.stock_id),
        min(q.trade_date)::text, max(q.trade_date)::text
      FROM daily_quotes q JOIN stocks s ON s.id = q.stock_id
      WHERE s.symbol LIKE '68%'`);
  const [dqTotal, dqPos, dqNonPos, dqStocks, dqMin, dqMax] = dq;
  console.log(`\n== daily_quotes 受影响面（stocks.symbol LIKE '68%'）==`);
  console.log(`  68 前缀行数: ${dqTotal}（volume>0: ${dqPos}，volume<=0: ${dqNonPos}，标的数: ${dqStocks}，日期 ${dqMin}~${dqMax}）`);

  const byBoard = sql(`SELECT left(s.symbol, 3), count(*), count(DISTINCT s.id)
    FROM daily_quotes q JOIN stocks s ON s.id = q.stock_id
    WHERE s.symbol LIKE '68%' GROUP BY 1 ORDER BY 1`);
  for (const [p, c, n] of byBoard) console.log(`    ${p}xxx: ${c} 行 / ${n} 只`);

  const shape = one(`SELECT count(*) FILTER (WHERE q.volume % 100 <> 0),
        count(*) FILTER (WHERE q.volume > 0 AND round(q.volume / 100.0) < 1)
      FROM daily_quotes q JOIN stocks s ON s.id = q.stock_id
      WHERE s.symbol LIKE '68%'`);
  console.log(`  非整百股行数: ${shape[0]}（按 round(v/100.0) 取整，非整百会被四舍五入到最近整数手）`);
  console.log(`  除后为 0 的行数(volume<50): ${shape[1]}（应为 0，否则 --apply 拒绝）`);

  // 幂等 / 已归一检测：68 前缀 r 落在旧簇(0.5~2.5) vs 新簇(50~150)
  const clusters = one(`SELECT
        count(*) FILTER (WHERE q.turnover / (q.volume * q.close_price) BETWEEN 0.5 AND 2.5),
        count(*) FILTER (WHERE q.turnover / (q.volume * q.close_price) BETWEEN 50 AND 150)
      FROM daily_quotes q JOIN stocks s ON s.id = q.stock_id
      WHERE s.symbol LIKE '68%' AND q.volume > 0 AND q.close_price > 0 AND q.turnover > 0`);
  console.log(`  68 前缀 r∈[0.5,2.5]（股口径簇）: ${clusters[0]} 行；r∈[50,150]（手口径簇）: ${clusters[1]} 行`);

  // ── 2. 前后 median r 对比（按前缀）──
  const mb = medianByPrefix();
  printMedianTable(mb, '== median r = turnover/(volume×close_price) 按前缀（前后对比）==');
  const r68Before = mb.find((r) => r[0] === '68')?.[2] ?? null;
  console.log(`\n  判读：68 前缀 r_before≈1（股）→ r_after≈100（手，与主板/创业板同口径）；非 68 前缀 before=after≈100 不受影响。`);
  console.log(`  （指数行 ${INDEX_SYMBOLS.join('/')} 已从本统计排除，不参与也不被 UPDATE）`);

  // ── 3. 抽样 5 行（UPDATE 前后）──
  const samples = sql(`SELECT s.symbol, q.trade_date::text, q.volume::text,
        round(q.volume / 100.0)::bigint::text, q.close_price::text, q.turnover::text
      FROM daily_quotes q JOIN stocks s ON s.id = q.stock_id
      WHERE s.symbol LIKE '68%' AND q.volume > 0
      ORDER BY q.trade_date DESC, s.symbol LIMIT 5`);
  console.log('\n== 抽样 5 行（最新交易日）==');
  console.log('  symbol      | trade_date | volume_before(股) | volume_after(手) | close   | turnover(元)');
  for (const [sym, td, vb, va, c, t] of samples) {
    console.log(`  ${String(sym).padEnd(11)} | ${td} | ${String(vb).padStart(17)} | ${String(va).padStart(16)} | ${String(c).padStart(7)} | ${t}`);
  }

  // ── 4. 可选第二批：stocks.volume（实时快照列）──
  let stk = null;
  if (WITH_STOCKS) {
    stk = one(`SELECT count(*), count(*) FILTER (WHERE volume > 0),
          count(*) FILTER (WHERE volume = 0), count(*) FILTER (WHERE volume > 0 AND round(volume / 100.0) < 1)
        FROM stocks WHERE symbol LIKE '68%'`);
    console.log(`\n== stocks.volume 第二批（--with-stocks，实时快照列）==`);
    console.log(`  68 前缀标的数: ${stk[0]}（volume>0: ${stk[1]}，volume=0: ${stk[2]}，除后为 0: ${stk[3]}）`);
    const ss = sql(`SELECT symbol, volume::text, round(volume / 100.0)::bigint::text FROM stocks
      WHERE symbol LIKE '68%' AND volume > 0 ORDER BY symbol LIMIT 5`);
    console.log('  symbol      | volume_before(股) | volume_after(手)');
    for (const [sym, vb, va] of ss) console.log(`  ${String(sym).padEnd(11)} | ${String(vb).padStart(17)} | ${String(va).padStart(16)}`);
  } else {
    console.log('\n（未加 --with-stocks：本次不处理 stocks.volume 第二批；它是实时快照列，与 daily_quotes 历史无关）');
  }

  // ── 5. 前置守卫（--apply 才需要；干跑也打印，便于预判）──
  const bakDqExists = one(`SELECT to_regclass('${BAK_DQ}') IS NOT NULL`)[0] === 't';
  const bakStkExists = WITH_STOCKS ? one(`SELECT to_regclass('${BAK_STOCKS}') IS NOT NULL`)[0] === 't' : false;
  console.log('\n== 前置守卫 ==');
  console.log(`  备份表 ${BAK_DQ} 已存在: ${bakDqExists}（存在即拒绝，防重复执行二次除 100）`);
  if (WITH_STOCKS) console.log(`  备份表 ${BAK_STOCKS} 已存在: ${bakStkExists}（存在即拒绝）`);
  console.log(`  r68_before=${r68Before}（须落在 [0.5, 2.5]，否则说明已归一过或口径异常 → 拒绝）`);
  console.log(`  volume<50 行数=${shape[1]}（须为 0）`);

  if (!APPLY) {
    console.log(`\nDRY-RUN 结束：仅执行了 SELECT，未写任何表。`);
    console.log(`将修 daily_quotes ${dqPos} 行（68 前缀 volume>0）；${WITH_STOCKS ? `另修 stocks.volume ${stk[1]} 行` : 'stocks.volume 未纳入（需 --with-stocks）'}。`);
    console.log(`确认无误后加 --apply 执行（真实回填需主 Agent 征得用户同意）。`);
    return;
  }

  // ══════════════════════ 以下仅 --apply 可达（写库） ══════════════════════
  const abort = (msg) => { console.error(`✗ 拒绝执行：${msg}`); process.exit(2); };

  if (bakDqExists) abort(`备份表 ${BAK_DQ} 已存在，本脚本可能已执行过（重复执行会把 volume 再除 100）`);
  if (WITH_STOCKS && bakStkExists) abort(`备份表 ${BAK_STOCKS} 已存在，拒绝重复执行`);
  if (r68Before === null || r68Before < 0.5 || r68Before > 2.5) abort(`68 前缀 median r=${r68Before} 不在 [0.5, 2.5]，非「股」口径或已归一，拒绝`);
  if (num(shape[1]) !== 0) abort(`存在 ${shape[1]} 行 volume<50（除 100 后为 0），拒绝`);
  if (WITH_STOCKS && num(stk[3]) !== 0) abort(`stocks 存在 ${stk[3]} 行 volume<50（除 100 后为 0），拒绝`);

  // ── 6. daily_quotes：备份表 + 分批乐观锁 UPDATE ──
  sql(`CREATE TABLE ${BAK_DQ} AS
       SELECT q.id, q.stock_id, q.trade_date, q.volume
       FROM daily_quotes q JOIN stocks s ON s.id = q.stock_id
       WHERE s.symbol LIKE '68%'`);
  const bakCntDq = num(one(`SELECT count(*) FROM ${BAK_DQ}`)[0]);
  console.log(`\n备份表已创建: ${BAK_DQ} (${bakCntDq} 行；期望 76451)`);

  const targets = sql(`SELECT q.id, q.volume::text
    FROM daily_quotes q JOIN stocks s ON s.id = q.stock_id
    WHERE s.symbol LIKE '68%' AND q.volume > 0 ORDER BY q.id`);
  const missing = num(one(`SELECT count(*) FROM (
      SELECT q.id FROM daily_quotes q JOIN stocks s ON s.id = q.stock_id
      WHERE s.symbol LIKE '68%' AND q.volume > 0
      EXCEPT SELECT id FROM ${BAK_DQ}) t`)[0]);
  if (bakCntDq < targets.length || missing !== 0) {
    abort(`备份 ${bakCntDq} 行未覆盖目标 ${targets.length} 行（缺 ${missing}），拒绝`);
  }
  console.log(`目标 ${targets.length} 行，备份覆盖校验 ✓`);

  let newly = 0;
  for (let i = 0; i < targets.length; i += BATCH) {
    const chunk = targets.slice(i, i + BATCH).map(([id, v]) => {
      const oldv = Number(v);
      return `(${id},${oldv},${Math.round(oldv / 100)})`;
    });
    // 与工单 UPDATE 等价：volume = round(volume/100.0)::bigint；额外加行级乐观锁 q.volume = 旧值
    const r = one(`WITH v(id, oldv, newv) AS (VALUES ${chunk.join(',')}),
      u AS (UPDATE daily_quotes q SET volume = v.newv FROM v
            WHERE q.id = v.id AND q.volume = v.oldv
            RETURNING q.id)
      SELECT (SELECT count(*) FROM u) AS touched,
             (SELECT count(*) FROM daily_quotes q JOIN v ON v.id = q.id
                WHERE q.volume <> v.oldv AND q.volume <> v.newv) AS bad`);
    const [touched, bad] = r.map(Number);
    if (bad !== 0) abort(`批 ${Math.floor(i / BATCH) + 1} 有 ${bad} 行值异常（既非旧值也非目标值），中止（可用 ${BAK_DQ} 回滚已改批次）`);
    if (touched !== Math.min(BATCH, targets.length - i)) {
      abort(`批 ${Math.floor(i / BATCH) + 1} 触达 ${touched}/${Math.min(BATCH, targets.length - i)}（可能并发修改），中止（可用 ${BAK_DQ} 回滚已改批次）`);
    }
    newly += touched;
    console.log(`  批 ${Math.floor(i / BATCH) + 1}/${Math.ceil(targets.length / BATCH)}: touched ${touched}，bad 0`);
  }
  console.log(`daily_quotes 写入完成: ${newly} 行`);

  // ── 7. daily_quotes 验证 ──
  const v = one(`SELECT
      (SELECT count(*) FROM daily_quotes q JOIN stocks s ON s.id = q.stock_id
        WHERE s.symbol LIKE '68%' AND q.volume > 0 AND q.close_price > 0 AND q.turnover > 0
          AND q.turnover / (q.volume * q.close_price) BETWEEN 0.5 AND 2.5),
      (SELECT count(*) FROM daily_quotes q JOIN stocks s ON s.id = q.stock_id
        WHERE s.symbol LIKE '68%' AND q.volume > 0 AND q.close_price > 0 AND q.turnover > 0
          AND q.turnover / (q.volume * q.close_price) BETWEEN 50 AND 150),
      (SELECT count(*) FROM ${BAK_DQ} b JOIN daily_quotes q ON q.id = b.id
        WHERE q.volume <> round(b.volume / 100.0)::bigint),
      (SELECT count(*) FROM ${BAK_DQ} b JOIN daily_quotes q ON q.id = b.id WHERE q.volume = b.volume)`);
  const [residOld, atNew, mismatch, unchanged] = v.map(Number);
  console.log(`\n== daily_quotes 验证 ==`);
  console.log(`  68 前缀 旧簇 r∈[0.5,2.5] 残留: ${residOld}（应 0）`);
  console.log(`  68 前缀 新簇 r∈[50,150] 行数: ${atNew}（应 ≈ ${dqPos}）`);
  console.log(`  与备份 round(old/100) 不一致行数: ${mismatch}（应 0）`);
  console.log(`  未变化行数: ${unchanged}（应 0）`);
  const mb2 = medianByPrefix();
  printMedianTable(mb2, '== 写后 median r 按前缀 ==');

  // ── 8. 可选第二批：stocks.volume ──
  if (WITH_STOCKS) {
    sql(`CREATE TABLE ${BAK_STOCKS} AS SELECT id, symbol, volume FROM stocks WHERE symbol LIKE '68%'`);
    const bakCntStk = num(one(`SELECT count(*) FROM ${BAK_STOCKS}`)[0]);
    console.log(`\n备份表已创建: ${BAK_STOCKS} (${bakCntStk} 行；期望 607)`);
    const stkTargets = sql(`SELECT id, volume::text FROM stocks WHERE symbol LIKE '68%' AND volume > 0 ORDER BY id`);
    const stkMissing = num(one(`SELECT count(*) FROM (
      SELECT id FROM stocks WHERE symbol LIKE '68%' AND volume > 0
      EXCEPT SELECT id FROM ${BAK_STOCKS}) t`)[0]);
    if (bakCntStk < stkTargets.length || stkMissing !== 0) abort(`stocks 备份 ${bakCntStk} 未覆盖目标 ${stkTargets.length}（缺 ${stkMissing}）`);
    let stkNewly = 0;
    for (let i = 0; i < stkTargets.length; i += BATCH) {
      const chunk = stkTargets.slice(i, i + BATCH).map(([id, v]) => {
        const oldv = Number(v);
        return `(${id},${oldv},${Math.round(oldv / 100)})`;
      });
      const r = one(`WITH v(id, oldv, newv) AS (VALUES ${chunk.join(',')}),
        u AS (UPDATE stocks st SET volume = v.newv FROM v
              WHERE st.id = v.id AND st.volume = v.oldv
              RETURNING st.id)
        SELECT (SELECT count(*) FROM u) AS touched,
               (SELECT count(*) FROM stocks st JOIN v ON v.id = st.id
                  WHERE st.volume <> v.oldv AND st.volume <> v.newv) AS bad`);
      const [touched, bad] = r.map(Number);
      if (bad !== 0) abort(`stocks 批 ${Math.floor(i / BATCH) + 1} 有 ${bad} 行值异常，中止`);
      if (touched !== Math.min(BATCH, stkTargets.length - i)) abort(`stocks 批 ${Math.floor(i / BATCH) + 1} 触达 ${touched}/${Math.min(BATCH, stkTargets.length - i)}，中止`);
      stkNewly += touched;
    }
    const sm = one(`SELECT count(*) FROM ${BAK_STOCKS} b JOIN stocks st ON st.id = b.id
      WHERE st.volume <> round(b.volume / 100.0)::bigint`)[0];
    console.log(`stocks.volume 写入完成: ${stkNewly} 行；与备份 round(old/100) 不一致行数: ${sm}（应 0）`);
  }
})().catch((e) => {
  console.error('执行失败:', e.message || e);
  process.exit(1);
});
