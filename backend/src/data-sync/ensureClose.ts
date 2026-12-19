import { LOCAL_PG_QUERY, requireLocalPostgres } from '../db/localPostgres';
import type { Knex } from 'knex';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closedWindow, fingerprint } from './dailyClose';
import { reconcile } from './reconcile';
import { unexpectedQuoteDays } from '../utils/tradingCalendar';

// 与校验命令使用相同的 12 日窗口。先比较回执及证券集合，完整时不请求日线。
export async function unverifiedDays(pg: Knex, days: string[]): Promise<string[]> {
  const result = await pg.raw(
    `WITH audit AS (
    SELECT DISTINCT ON (d->>'day') d->>'day' AS day,d->>'sha256' AS hash
    FROM collection_logs l CROSS JOIN LATERAL jsonb_array_elements(to_jsonb(l)->'details'->'days') AS d
    WHERE l.source='tencent_close' AND l.status='success' ORDER BY d->>'day',l.id DESC
  )
  SELECT q.trade_date::text AS day,array_agg(q.stock_id) AS ids,a.hash FROM daily_quotes q
    LEFT JOIN audit a ON a.day=q.trade_date::text WHERE q.trade_date >= ?::date
    GROUP BY q.trade_date,a.hash`,
    [days[0]],
  );
  const unexpected = unexpectedQuoteDays(result.rows.map((row: { day: string }) => row.day), new Date());
  if (unexpected.length) throw Error(`行情包含未来、休市或非法日期 ${unexpected.join(', ')}`);
  const verified = new Set<string>();
  for (const { day, ids, hash } of result.rows) {
    if (
      hash &&
      Array.isArray(ids) &&
      ids.length &&
      ids.every(Number.isInteger) &&
      new Set(ids).size === ids.length &&
      fingerprint(ids) === hash
    )
      verified.add(day);
  }
  return days.filter((day) => !verified.has(day));
}

// 初检或下载期间可能跨过上海 19 时。只认可完成时仍然有效的窗口，不自动追加下载。
async function verifyCurrentWindow(pg: Knex, initial: string[], alreadyVerified: boolean) {
  const current = closedWindow(12);
  if (!alreadyVerified || current.at(-1) !== initial.at(-1)) {
    const missing = await unverifiedDays(pg, current);
    if (missing.length) throw Error(`收盘复核失败，未核验 ${missing.join(', ')}`);
    const latest = closedWindow(12).at(-1);
    if (latest !== current.at(-1)) throw Error(`收盘窗口已变化，请重新核验 ${latest}`);
  }
}

// 本机一把会话锁覆盖读取、下载、验收和提交。长下载期间不打开数据库事务。
export async function ensureClose(pg: Knex) {
  const days = closedWindow(12);
  const session = await pg.client.acquireConnection();
  let locked = false;
  try {
    const { rows } = await session.query(LOCAL_PG_QUERY);
    requireLocalPostgres(rows[0]);
    locked = (await session.query("SELECT pg_try_advisory_lock(hashtext('clair.close')) AS held"))
      .rows[0].held;
    if (!locked) throw Error('另一个收盘核验正在进行中');
    const missing = await unverifiedDays(pg, days);
    if (!missing.length) {
      await verifyCurrentWindow(pg, days, true);
      return { inserted: 0, verified: true };
    }
    // 从最早未验日到最近收盘日一次抓取。已有日的证券集合单独保留。
    const required = days.slice(days.indexOf(missing[0]));
    const batch = await mkdtemp(join(tmpdir(), 'clair-close-'));
    try {
      const report = await reconcile(pg, {
        days: required,
        directory: join(batch, 'source'),
        fetch: true,
        apply: true,
      });
      await verifyCurrentWindow(pg, days, false);
      return { inserted: report.inserted, runId: report.runId, verified: true };
    } finally {
      await rm(batch, { recursive: true, force: true });
    }
  } finally {
    try {
      if (locked) await session.query("SELECT pg_advisory_unlock(hashtext('clair.close'))");
    } finally {
      await pg.client.releaseConnection(session);
    }
  }
}
