import express from 'express';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import request from './helpers/localRequest';
import stock from '../api/stock';
import { LOCAL_PG_QUERY } from '../db/localPostgres';
import { freshnessCalendar } from '../services/dataFreshness';
import { queryCache } from '../utils/queryCache';

const { transaction } = vi.hoisted(() => ({ transaction: vi.fn() }));
vi.mock('../db/dbFactory', () => ({
  db: { connection: { transaction } },
  getDbStatus: () => ({ type: 'postgres' }),
}));
vi.mock('../data-sync/DataSyncService', () => ({ dataSyncService: { getSyncState: () => ({}) } }));
const app = express().use('/api', stock);
const now = new Date('2026-12-19T05:00:00Z');
const { expectedDays, expectedTradeDate } = freshnessCalendar(now);
const coverage = expectedDays.map(day => ({ day, latest: expectedTradeDate,
  fingerprint: 'a'.repeat(64), receipt_day: day, sha256: 'a'.repeat(64), duplicate_or_null: '0' }));
function snapshot(name: string, address: string | null, count = 1) {
  const raw = vi.fn(async (sql: string) => sql === LOCAL_PG_QUERY ? { rows: [{ name, address }] } : { rows: coverage });
  const conn = Object.assign(() => ({
    where: () => ({ count: () => ({ first: async () => ({ cnt: count }) }) }),
  }), { raw, transaction: async () => { throw Error('旧库无基本面'); } });
  transaction.mockImplementation((read: (pg: typeof conn) => unknown) => read(conn));
  return raw;
}
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(now); });
afterEach(() => { vi.useRealTimers(); queryCache.invalidate(); transaction.mockReset(); });

it('非本机库即使有完整 12 日覆盖也必须在读行情前返回不可用', async () => {
  const raw = snapshot('other', '192.0.2.1');
  const { body } = await request(app).get('/api/data/freshness').expect(200);
  expect(body).toMatchObject({ dataSource: 'unavailable', data: { verdict: null, latestTradeDate: null, stockCount: null } });
  expect(body.unavailableReason).toContain('本机');
  expect(raw.mock.calls).toEqual([[LOCAL_PG_QUERY]]);
  expect(transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: 'repeatable read', readOnly: true });
});

it('缓存期间也要核库，同名异地库被拒，另一本机库重新读取', async () => {
  const first = snapshot('one', null);
  const get = () => request(app).get('/api/data/freshness').expect(200);
  expect((await get()).body.data).toMatchObject({ verdict: 'PASS', stockCount: 1, fundamentalsStatus: 'unavailable' });
  await get();
  expect(first.mock.calls.filter(([sql]) => sql.includes('daily_quotes'))).toHaveLength(1);
  const remote = snapshot('one', '192.0.2.1');
  expect((await get()).body.dataSource).toBe('unavailable');
  expect(remote.mock.calls).toEqual([[LOCAL_PG_QUERY]]);
  snapshot('two', '127.0.0.1', 2);
  expect((await get()).body.data).toMatchObject({ verdict: 'PASS', stockCount: 2 });
});
