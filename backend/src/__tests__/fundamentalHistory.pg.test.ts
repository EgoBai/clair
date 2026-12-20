/**
 * 真实 PostgreSQL 基本面证据历史契约。
 *
 * 验证 008 migration 的两层保护：历史版本只可追加，当前表的 evidence_id/evidence
 * 必须在事务结束前对应一条不可变归档。PostgreSQL 不可达时整套诚实跳过。
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Client } from 'pg';
import knexFactory, { type Knex } from 'knex';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const ADMIN_URL =
  process.env.CLAIR_FUNDAMENTAL_PG_TEST_URL ??
  process.env.CLAIR_AUTH_PG_TEST_URL ??
  `postgresql://${encodeURIComponent(process.env.USER ?? 'ego_bai')}@127.0.0.1:5432/postgres`;

const pgAvailable = await (async () => {
  const client = new Client({ connectionString: ADMIN_URL, connectionTimeoutMillis: 1500 });
  try {
    await client.connect();
    await client.query('SELECT 1');
    await client.end();
    return true;
  } catch {
    await client.end().catch(() => undefined);
    return false;
  }
})();

const migration = (name: string) => readFileSync(join(__dirname, `../db/migrations/${name}`), 'utf8');

const makeEvidenceId = (label: string) => `pg-history-${process.pid}-${Date.now()}-${label}`;

async function seedSchema(knex: Knex) {
  await knex.raw(`
    CREATE TABLE stocks (
      id integer PRIMARY KEY,
      symbol text NOT NULL,
      is_active boolean NOT NULL DEFAULT true
    )
  `);
  await knex.raw(migration('005_stock_fundamentals.sql'));
  await knex.raw(migration('008_fundamental_evidence.sql'));
}

describe.skipIf(!pgAvailable)('基本面证据历史（真实 PostgreSQL）', () => {
  const dbName = `clair_fundamental_history_${process.pid}_${Date.now()}`;
  let admin: Client;
  let knex: Knex;

  beforeAll(async () => {
    if (!/^clair_fundamental_history_[0-9]+_[0-9]+$/.test(dbName)) throw new Error('临时库名不合法');
    admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${dbName}"`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${dbName}`;
    knex = knexFactory({ client: 'pg', connection: url.toString(), pool: { min: 1, max: 4 } });
    await knex.raw('SELECT 1');
    await seedSchema(knex);
  }, 20000);

  afterAll(async () => {
    if (knex) await knex.destroy();
    if (admin) {
      await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [dbName]);
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`);
      await admin.end();
    }
  });

  it('旧历史版本拒绝 UPDATE、DELETE 和 TRUNCATE，并保留原件', async () => {
    const evidenceId = makeEvidenceId('immutable');
    await knex('stock_fundamental_history').insert({
      evidence_id: evidenceId,
      stock_id: 1,
      snapshot: { evidence_id: evidenceId, value: 1 },
    });

    await expect(
      knex('stock_fundamental_history').where({ evidence_id: evidenceId }).update({ snapshot: { value: 2 } }),
    ).rejects.toThrow('基本面版本只可追加');
    await expect(
      knex('stock_fundamental_history').where({ evidence_id: evidenceId }).delete(),
    ).rejects.toThrow('基本面版本只可追加');
    await expect(knex.raw('TRUNCATE stock_fundamental_history')).rejects.toThrow('基本面版本只可追加');

    const row = await knex('stock_fundamental_history').where({ evidence_id: evidenceId }).first();
    expect(row.snapshot).toMatchObject({ evidence_id: evidenceId, value: 1 });
  });

  it('新版本可追加，当前行和归档在同一事务结束时通过 deferred 校验', async () => {
    const stockId = 101;
    const firstId = makeEvidenceId('first');
    const secondId = makeEvidenceId('second');
    await knex('stocks').insert({ id: stockId, symbol: '600519.SH' });

    const appendVersion = async (evidenceId: string, value: number) => {
      await knex.transaction(async (trx) => {
        await trx.raw(
          `INSERT INTO stock_fundamentals
            (stock_id, evidence_id, evidence, roe, report_date, balance_date, source, updated_at)
           VALUES (?, ?, ?::jsonb, ?, ?, ?, ?, ?)
           ON CONFLICT (stock_id) DO UPDATE SET
             evidence_id=EXCLUDED.evidence_id,
             evidence=EXCLUDED.evidence,
             roe=EXCLUDED.roe,
             report_date=EXCLUDED.report_date,
             balance_date=EXCLUDED.balance_date,
             source=EXCLUDED.source,
             updated_at=EXCLUDED.updated_at
           RETURNING *`,
          [stockId, evidenceId, JSON.stringify({ version: '3', value }), value, '2026-12-18', '2026-12-18', 'pg-test', new Date('2026-12-18T08:00:00.000Z')],
        );
        await trx.raw(
          `INSERT INTO stock_fundamental_history (evidence_id, stock_id, snapshot)
           SELECT evidence_id, stock_id, to_jsonb(f)
           FROM stock_fundamentals f
           WHERE stock_id = ?`,
          [stockId],
        );
      });
    };

    await appendVersion(firstId, 10);
    await appendVersion(secondId, 20);

    const current = await knex('stock_fundamentals').where({ stock_id: stockId }).first();
    const history = await knex('stock_fundamental_history').where({ stock_id: stockId }).orderBy('recorded_at');
    expect(current.evidence_id).toBe(secondId);
    expect(Number(current.roe)).toBe(20);
    expect(history).toHaveLength(2);
    expect(history.map((row) => row.evidence_id)).toEqual([firstId, secondId]);
  }, 20000);

  it('当前值没有对应归档时事务回滚，不留下半成品', async () => {
    const stockId = 102;
    const evidenceId = makeEvidenceId('rollback');
    await knex('stocks').insert({ id: stockId, symbol: '000061.SZ' });

    await expect(
      knex.transaction(async (trx) => {
        await trx.raw(
          `INSERT INTO stock_fundamentals
            (stock_id, evidence_id, evidence, roe, report_date, balance_date, source, updated_at)
           VALUES (?, ?, ?::jsonb, ?, ?, ?, ?, ?)`,
          [stockId, evidenceId, JSON.stringify({ version: '3' }), 5, '2026-12-18', '2026-12-18', 'pg-test', new Date('2026-12-18T08:00:00.000Z')],
        );
      }),
    ).rejects.toThrow('基本面当前值与归档不一致');

    expect(await knex('stock_fundamentals').where({ stock_id: stockId })).toHaveLength(0);
    expect(await knex('stock_fundamental_history').where({ evidence_id: evidenceId })).toHaveLength(0);
  }, 20000);
});
