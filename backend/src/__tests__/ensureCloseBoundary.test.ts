import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Knex } from 'knex';
import { closedWindow, fingerprint } from '../data-sync/dailyClose';
import { ensureClose } from '../data-sync/ensureClose';

const { reconcile } = vi.hoisted(() => ({ reconcile: vi.fn() }));
vi.mock('../data-sync/reconcile', () => ({ reconcile }));
const before = new Date('2026-12-18T10:55:00Z');
const after = new Date('2026-12-18T11:05:00Z');
const rowsFor = (now: Date) => closedWindow(12, now).map(day => ({day, ids:[1], hash:fingerprint([1])}));
function localPg() {
  const query = vi.fn(async (sql: string) => ({ rows: [sql.includes('current_database')
    ? { name:'fixture', address:null } : { held:true }] }));
  const client = { acquireConnection: async () => ({ query }), releaseConnection: vi.fn() };
  const raw = vi.fn();
  return { pg: { raw, client } as unknown as Knex, raw, released() {
    expect(query).toHaveBeenLastCalledWith(expect.stringContaining('pg_advisory_unlock'));
    expect(client.releaseConnection).toHaveBeenCalledOnce();
  } };
}
beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(before); reconcile.mockReset(); });
afterEach(() => { vi.useRealTimers(); });

it.each([true, false])('跨 19 时不能把昨日窗口当作今日已核验，需下载=%s', async download => {
  const {pg, raw, released} = localPg();
  raw.mockImplementationOnce(async () => {
    if (!download) vi.setSystemTime(after);
    return {rows: download ? rowsFor(before).slice(0,-1) : rowsFor(before)};
  }).mockResolvedValue({rows: rowsFor(before)});
  reconcile.mockImplementation(async () => { vi.setSystemTime(after); return {inserted:1, runId:'test'}; });
  await expect(ensureClose(pg)).rejects.toThrow(/收盘.*2026-12-18/);
  expect(reconcile).toHaveBeenCalledTimes(download ? 1 : 0);
  released();
});
it('跨 19 时重新核验完整的新窗口，保留新增量与批次', async () => {
  const {pg, raw, released} = localPg();
  raw.mockResolvedValueOnce({rows:rowsFor(before).slice(0,-1)}).mockResolvedValue({rows:rowsFor(after)});
  reconcile.mockImplementation(async () => { vi.setSystemTime(after); return {inserted:1, runId:'test'}; });
  await expect(ensureClose(pg)).resolves.toEqual({verified:true, inserted:1, runId:'test'});
  released();
});
it.each(['2026-12-13','2026-12-21'])('已有完整回执也要拒绝异常日 %s，不下载不改写', async day => {
  const {pg, raw, released} = localPg();
  raw.mockResolvedValue({rows:[...rowsFor(before), {day, ids:[1], hash:null}]});
  await expect(ensureClose(pg)).rejects.toThrow(day);
  expect(reconcile).not.toHaveBeenCalled();
  released();
});
it('盘中当日无收盘回执不触发追补', async () => {
  const {pg, raw, released} = localPg();
  raw.mockResolvedValue({rows:[...rowsFor(before), {day:'2026-12-18', ids:[1], hash:null}]});
  await expect(ensureClose(pg)).resolves.toEqual({verified:true, inserted:0});
  expect(reconcile).not.toHaveBeenCalled();
  released();
});
