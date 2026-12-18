import type { Knex } from 'knex';
import { randomUUID } from 'node:crypto';
import { coverage, fingerprint, symbolKey } from './dailyClose';
import type { Equity, Receipt } from './closeSource';

export async function equities(pg: Knex): Promise<Equity[]> {
  const stocks: { id: number; symbol: string }[] = await pg('stocks')
    .select('id', 'symbol')
    .where({ is_active: true })
    .orderBy('id');
  const list = stocks.flatMap(({ id, symbol }) => {
    const key = symbolKey(symbol);
    return key ? [{ id: Number(id), symbol, key }] : [];
  });
  if (!list.length || new Set(list.map((s) => s.key)).size !== list.length)
    throw Error('本库无可用股票清单或含重复证券');
  return list;
}

export type DailyReport = {
  day: string;
  expected: number;
  existing: number;
  inserted: number;
  pending: number;
  sha256: string;
  excluded: Record<string, number>;
  exceptions: Record<string, string[]>;
};

export function checkDays(stocks: Equity[], receipts: Receipt[], days: string[]) {
  const ids = stocks.map((s) => s.id);
  if (new Set(days).size !== days.length || !days.length) throw Error('缺少交易日或日期重复');
  if (
    receipts.length !== stocks.length ||
    receipts.some(
      (r, i) =>
        r.stock.id !== stocks[i].id ||
        r.stock.key !== stocks[i].key ||
        r.bars.some((b) => !days.includes(b.trade_date)),
    )
  ) {
    throw Error('股票池、日期与本批次不匹配');
  }
  return days.map((day) => {
    const observed: number[] = [];
    const exempt = new Set<number>();
    const exceptions: Record<string, string[]> = {};
    for (const { stock, bars, exclusions } of receipts) {
      for (const b of bars) if (b.trade_date === day) observed.push(stock.id);
      const reason = exclusions.get(day);
      if (reason) {
        exempt.add(stock.id);
        (exceptions[reason] ??= []).push(stock.symbol);
      }
    }
    const check = coverage(ids, observed, exempt);
    if (!check.ok) throw Error('覆盖校验失败 ' + day + ' ' + JSON.stringify(check).slice(0, 400));
    const excluded = Object.fromEntries(Object.entries(exceptions).map(([k, v]) => [k, v.length]));
    return {
      day,
      expected: observed.length,
      sha256: fingerprint(observed),
      excluded,
      exceptions,
      existing: 0,
      pending: 0,
      inserted: 0,
    };
  });
}

export async function applyClose(
  pg: Knex,
  stocks: Equity[],
  days: string[],
  source: { receipts: Receipt[]; matched: number; sha: string },
  apply: boolean,
  runId = randomUUID(),
  started = Date.now(),
): Promise<{
  runId: string;
  applied: boolean;
  sourceSha256: string;
  matched: number;
  universe: number;
  staged: number;
  existing: number;
  pending: number;
  inserted: number;
  days: DailyReport[];
}> {
  const reports: DailyReport[] = checkDays(stocks, source.receipts, days);
  const bars = source.receipts.flatMap((r) => r.bars.map((b) => ({ stock_id: r.stock.id, ...b })));
  return pg.transaction(async (tx: Knex) => {
    await tx.raw("SET LOCAL lock_timeout='5s'");
    await tx.raw("SET LOCAL statement_timeout='45s'");
    // 暂存表不使用正式表的序列，预演与重放均不消耗行情主键。
    await tx.raw(
      'CREATE TEMP TABLE clair_close_stage ON COMMIT DROP AS SELECT stock_id,trade_date,open_price,close_price,high_price,low_price,volume,turnover,change_amount,change_percent,amplitude,turnover_rate,market_cap,pe_ratio,pb_ratio FROM daily_quotes WITH NO DATA',
    );
    await tx.raw('ALTER TABLE clair_close_stage ADD PRIMARY KEY (stock_id,trade_date)');
    for (let i = 0; i < bars.length; i += 1500) {
      await tx.raw(
        'INSERT INTO clair_close_stage SELECT * FROM jsonb_populate_recordset(NULL::clair_close_stage, ?::jsonb)',
        [JSON.stringify(bars.slice(i, i + 1500))],
      );
    }
    if (apply) {
      // 串行化收盘导入与实时 upsert。锁仅覆盖最后的差量比较和同事务审计。
      await tx.raw('LOCK TABLE daily_quotes IN SHARE ROW EXCLUSIVE MODE');
      await tx.raw('LOCK TABLE stocks IN SHARE MODE');
      if (JSON.stringify(await equities(tx)) !== JSON.stringify(stocks))
        throw Error('抓取期间股票池变化，拒绝提交');
    }
    const conflicts = await tx.raw(`SELECT s.stock_id,s.trade_date::text FROM clair_close_stage s
      JOIN daily_quotes q USING(stock_id,trade_date)
      WHERE (s.open_price,s.high_price,s.low_price,s.close_price,s.volume)
        IS DISTINCT FROM (q.open_price,q.high_price,q.low_price,q.close_price,q.volume)
       OR q.turnover IS NULL OR abs(s.turnover-q.turnover)>10000 LIMIT 8`);
    if (conflicts.rows.length)
      throw Error('已有行情与日线冲突，保留原记录 ' + JSON.stringify(conflicts.rows));
    const unexpected = await tx.raw(
      `SELECT q.trade_date::text,q.stock_id FROM daily_quotes q
      LEFT JOIN clair_close_stage s USING(stock_id,trade_date)
      WHERE q.trade_date=ANY(?::date[]) AND s.stock_id IS NULL LIMIT 8`,
      [days],
    );
    if (unexpected.rows.length)
      throw Error('原库存在本次未核实的证券，保留原记录 ' + JSON.stringify(unexpected.rows));
    const seen =
      await tx.raw(`SELECT s.trade_date::text AS d,count(*)::int AS n FROM clair_close_stage s
          JOIN daily_quotes q USING(stock_id,trade_date) GROUP BY 1`);
    for (const report of reports) {
      report.existing = seen.rows.find((r: { d: string }) => r.d === report.day)?.n ?? 0;
      report.pending = report.expected - report.existing;
    }
    const pending = reports.reduce((n, d) => n + d.pending, 0);
    if (apply) {
      const inserted =
        await tx.raw(`INSERT INTO daily_quotes (stock_id,trade_date,open_price,close_price,
        high_price,low_price,volume,turnover,change_amount,change_percent,amplitude,turnover_rate,market_cap,pe_ratio,pb_ratio)
        SELECT s.* FROM clair_close_stage s WHERE NOT EXISTS
          (SELECT 1 FROM daily_quotes q WHERE q.stock_id=s.stock_id AND q.trade_date=s.trade_date)
        ON CONFLICT (stock_id,trade_date) DO NOTHING`);
      if (inserted.rowCount !== pending) throw Error('差量行数与计划不一致');
      const now = await tx.raw(
        `SELECT trade_date::text AS d,array_agg(stock_id ORDER BY stock_id) AS ids
         FROM daily_quotes WHERE trade_date=ANY(?::date[]) GROUP BY 1`,
        [days],
      );
      for (const report of reports) {
        const ids = now.rows.find((x: { d: string }) => x.d === report.day)?.ids;
        if (!ids || ids.length !== report.expected || fingerprint(ids) !== report.sha256)
          throw Error('落库证券集合不符 ' + report.day);
        report.inserted = report.pending;
      }
      const details = {
        runId,
        window: days,
        feed: 'Tencent newfqkline/day',
        snapshotMatches: source.matched,
        sha256: source.sha,
        universe: stocks.length,
        inserted: pending,
        duplicates: bars.length - pending,
        rejected: 0,
        failed: 0,
        days: reports,
      };
      // 窄迁移兼容原有实时日志。审计失败必须回滚行情。
      if (!(await tx.schema.hasColumn('collection_logs', 'details'))) {
        await tx.raw('ALTER TABLE collection_logs ADD COLUMN IF NOT EXISTS details jsonb');
      }
      await tx('collection_logs').insert({
        source: 'tencent_close',
        status: 'success',
        records_count: pending,
        duration_ms: Date.now() - started,
        details: JSON.stringify(details),
      });
    }
    return {
      runId,
      applied: apply,
      sourceSha256: source.sha,
      matched: source.matched,
      universe: stocks.length,
      staged: bars.length,
      existing: bars.length - pending,
      pending,
      inserted: apply ? pending : 0,
      days: reports,
    };
  });
}

export async function recordCloseFailure(pg: Knex, runId: string, started: number, error: unknown) {
  const reason = (
    error instanceof Error ? error.message.split(' - ').at(-1)! : '收盘核对失败'
  ).replace(/(?:postgres(?:ql)?|https?):\/\/\S+/gi, '[地址已隐藏]');
  await pg('collection_logs').insert({
    source: 'tencent_close',
    status: 'failed',
    records_count: 0,
    duration_ms: Date.now() - started,
    error_message: (runId + ' ' + reason).slice(0, 1500),
  });
}
