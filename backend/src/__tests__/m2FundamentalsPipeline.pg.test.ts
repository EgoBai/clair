/**
 * M2 真实 PostgreSQL 契约测试（<=3 交易日 prior_aligned_snapshot 与严格日线互证）。
 *
 * 与 authSessionPersistence.pg.test.ts 同口径：随机临时库，结束后立即删除；
 * 绝不触碰正式 clair 数据库。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Client } from 'pg';
import knexFactory, { type Knex } from 'knex';
import { buildPriorAlignedFundamentalJoin } from '../utils/fundamentalEvidence';
import {
  readFundamentalFreshness,
  readPriorAlignedCoverage,
  resolveFundamentalClockMode,
} from '../services/fundamentalFreshness';

const ADMIN_URL =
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

const migrationSql = (name: string) =>
  readFileSync(resolve(__dirname, '../db/migrations', name), 'utf8');

describe.skipIf(!pgAvailable)('M2 · 真实 PostgreSQL prior_aligned_snapshot 契约', () => {
  const dbName = `clair_m2_contract_${process.pid}_${Date.now()}`;
  let admin: Client;
  let knex: Knex;

  beforeAll(async () => {
    if (!/^clair_m2_contract_[0-9]+_[0-9]+$/.test(dbName)) throw new Error('临时库名不合法');
    admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${dbName}"`);
    const url = new URL(ADMIN_URL);
    url.pathname = `/${dbName}`;
    knex = knexFactory({ client: 'pg', connection: url.toString(), pool: { min: 1, max: 4 } });
    await knex.raw(`
      CREATE TABLE stocks (id integer PRIMARY KEY, symbol text NOT NULL UNIQUE, is_active boolean NOT NULL DEFAULT true);
      CREATE TABLE daily_quotes (
        stock_id integer NOT NULL REFERENCES stocks(id),
        trade_date date NOT NULL,
        close_price numeric NOT NULL,
        market_cap numeric,
        PRIMARY KEY (stock_id, trade_date)
      );
    `);
    await knex.raw(migrationSql('005_stock_fundamentals.sql'));
    await knex.raw(migrationSql('008_fundamental_evidence.sql'));
  }, 20000);

  afterAll(async () => {
    if (knex) await knex.destroy();
    if (admin) {
      await admin.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1', [dbName]);
      await admin.query(`DROP DATABASE IF EXISTS "${dbName}"`);
      await admin.end();
    }
  });

  beforeEach(async () => {
    await knex.raw('TRUNCATE TABLE stock_fundamentals, daily_quotes, stocks RESTART IDENTITY CASCADE');
  });

  it('T+1 滞后时 strict 状态为 mismatch，但 prior_aligned_snapshot 按 T_prev 收盘价互证通过；T+5 熔断', async () => {
    await knex('stocks').insert([
      { id: 1, symbol: '600519.SH', is_active: true },
      { id: 2, symbol: '000001.SZ', is_active: true },
    ]);
    await knex('daily_quotes').insert([
      { stock_id: 1, trade_date: '2026-12-24', close_price: 1500, market_cap: 188400000 },
      { stock_id: 1, trade_date: '2026-12-25', close_price: 1550, market_cap: 194680000 },
      { stock_id: 2, trade_date: '2026-12-24', close_price: 12, market_cap: 23000000 },
      { stock_id: 2, trade_date: '2026-12-25', close_price: 12.5, market_cap: 24000000 },
    ]);

    const makeEvidence = (symbol: string, close: number, cap: number) => ({
      version: 3,
      symbol,
      date: '2026-12-24',
      close,
      cap,
      fetchedAt: '2026-12-24T12:00:00Z',
      report: { REPORTDATE: '2026-09-30', NOTICE_DATE: '2026-10-30', UPDATE_DATE: null },
      balance: { REPORT_DATE: '2026-09-30', NOTICE_DATE: '2026-10-30', UPDATE_DATE: null },
    });
    // stock 1 严格对齐 2026-12-24 收盘价 1500；stock 2 故意篡改 close=12.5（错用 12-25 价），必须被拒绝！
    const rows = [
      { stock_id: 1, evidence_id: 'ev-m2-1', roe: 24.5, report_date: '2026-09-30', balance_date: '2026-09-30', source: 'test', evidence: makeEvidence('600519.SH', 1500, 188400000) },
      { stock_id: 2, evidence_id: 'ev-m2-2', roe: 9.2, report_date: '2026-09-30', balance_date: '2026-09-30', source: 'test', evidence: makeEvidence('000001.SZ', 12.5, 24000000) },
    ];
    await knex.transaction(async (trx) => {
      for (const r of rows) {
        await trx.raw(
          `WITH ins AS (
             INSERT INTO stock_fundamentals
               (stock_id, roe, report_date, balance_date, source, evidence_id, evidence, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?::jsonb, '2026-12-24T12:00:00Z')
             RETURNING *
           )
           INSERT INTO stock_fundamental_history (evidence_id, stock_id, snapshot)
           SELECT evidence_id, stock_id, to_jsonb(ins) FROM ins`,
          [r.stock_id, r.roe, r.report_date, r.balance_date, r.source, r.evidence_id, JSON.stringify(r.evidence)],
        );
      }
    });

    const freshness = await readFundamentalFreshness(knex);
    expect(freshness?.fundamentalsStatus).toBe('mismatch');
    expect(freshness?.clockSkewDays).toBe(1);
    const mode = resolveFundamentalClockMode(freshness);
    expect(mode).toMatchObject({ mode: 'prior_aligned_snapshot', allowed: true, snapshotDate: '2026-12-24', lagTradingDays: 1 });

    // 2026-12-24 互证：仅 stock 1 通过（stock 2 错用 12-25 价格被拒）
    const prior = await readPriorAlignedCoverage(knex, '2026-12-24');
    expect(prior).toEqual({ universe: 2, matched: 1 });

    const joinSql = buildPriorAlignedFundamentalJoin('2026-12-24');
    const joined = await knex.raw(`
      SELECT s.symbol, f.roe, f.evidence_id
      FROM stocks s
      ${joinSql}
      ORDER BY s.id
    `);
    expect(joined.rows).toEqual([
      { symbol: '600519.SH', roe: '24.5000', evidence_id: 'ev-m2-1' },
      { symbol: '000001.SZ', roe: null, evidence_id: null },
    ]);

    // 行情推进到 2026-12-31（滞后 5 个交易日）：自动熔断 blocked
    await knex('daily_quotes').insert({ stock_id: 1, trade_date: '2026-12-31', close_price: 1600, market_cap: 200000000 });
    const staleFreshness = await readFundamentalFreshness(knex);
    const staleMode = resolveFundamentalClockMode(staleFreshness);
    expect(staleMode.mode).toBe('blocked');
    expect(staleMode.allowed).toBe(false);
  }, 20000);
});
