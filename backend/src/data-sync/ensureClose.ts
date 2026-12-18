import { LOCAL_PG_QUERY, requireLocalPostgres } from '../db/localPostgres';
import type { Knex } from 'knex';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closedWindow, fingerprint } from './dailyClose';
import { reconcile } from './reconcile';

// 与校验命令使用相同的 12 日窗口。先比较回执及证券集合，完整时不请求日线。
export async function unverifiedDays(pg: Knex, days: string[]): Promise<string[]> {
  const result = await pg.raw(
    `WITH audit AS (
    SELECT DISTINCT ON (d->>'day') d->>'day' AS day,d->>'sha256' AS hash
    FROM collection_logs l CROSS JOIN LATERAL jsonb_array_elements(to_jsonb(l)->'details'->'days') AS d
    WHERE l.source='tencent_close' AND l.status='success' ORDER BY d->>'day',l.id DESC
  )
  SELECT q.trade_date::text AS day,array_agg(q.stock_id) AS ids,a.hash FROM daily_quotes q
    LEFT JOIN audit a ON a.day=q.trade_date::text WHERE q.trade_date=ANY(?::date[])
    GROUP BY q.trade_date,a.hash`,
    [days],
  );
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
    if (!missing.length) return { inserted: 0, verified: true };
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
      if ((await unverifiedDays(pg, days)).length) throw Error('收盘复核失败');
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
