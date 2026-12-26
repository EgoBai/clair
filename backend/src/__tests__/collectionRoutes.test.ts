import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import request from './helpers/localRequest';
import { dataSyncService, type SyncResult } from '../data-sync/DataSyncService';
import { initDatabase } from '../db/dbFactory';
import { signAccessToken } from '../middleware/auth';

let app: Parameters<typeof request>[0];
let adminToken = '';
beforeAll(async () => {
  delete process.env.DATABASE_URL;
  expect((await initDatabase()).type).toBe('memory');
  app = (await import('../app')).app;
  adminToken = signAccessToken({ sub: 'admin-test', email: 'admin@test.local', roles: ['admin'] });
});
const authHeader = () => ({ Authorization: `Bearer ${adminToken}` });
afterEach(() => { vi.restoreAllMocks(); });
const sentinel = ['fixture', 'redaction', 'probe'].join('-');
const partial: SyncResult & { unchanged: number } = {
  success:false, stocksCreated:0, quotesSaved:1, unchanged:0, errors:['跳过 1 行非交易日数据'],
  duration:1, dataSource:'partial', staleAsOf:null, staleSkipped:0,
};

it('单标的跳过休市日，保留部分写入量并报告未完成', async () => {
  vi.spyOn(dataSyncService,'syncKLineData').mockResolvedValue(partial);
  const {body} = await request(app).post('/api/sync/kline/600000.SH').set(authHeader()).expect(503);
  expect(body).toMatchObject({success:false,dataSource:'partial',data:{quotesSaved:1,dataSource:'partial'}});
});
it('批量回补即使没有一只完全成功，也要报告写入量', async () => {
  vi.spyOn(dataSyncService,'syncKLineData').mockResolvedValue(partial);
  const {body} = await request(app).post('/api/history/backfill?limit=1').set(authHeader()).expect(200);
  expect(body).toMatchObject({dataSource:'partial',data:{success:0,failed:1,totalQuotes:1,dataSource:'partial'}});
  expect(body.data.message).not.toContain('未写入');
});
it('重放未新增仍可成功，批次中另一个标的失败时为部分完成', async () => {
  const zero = {...partial,quotesSaved:0,unchanged:1,success:true,errors:[],dataSource:'real' as const};
  vi.spyOn(dataSyncService,'syncKLineData').mockResolvedValueOnce(zero).mockResolvedValueOnce(zero)
    .mockRejectedValue(Error(`本机拒绝 password=${sentinel}`));
  const replay = await request(app).post('/api/history/backfill?limit=1').set(authHeader()).expect(200);
  expect(replay.body.data).toMatchObject({dataSource:'real',success:1,totalQuotes:0,unchanged:1});
  const {body} = await request(app).post('/api/history/backfill?limit=2').set(authHeader()).expect(200);
  expect(body.data).toMatchObject({dataSource:'partial',success:1,failed:1,totalQuotes:0,unchanged:1});
  expect(JSON.stringify(body)).not.toContain(sentinel);
});
it('本机核库失败不能声称上游不可达，不回显连接信息', async () => {
  vi.spyOn(dataSyncService,'syncKLineData').mockRejectedValue(Error(`必须使用本机 PostgreSQL password=${sentinel}`));
  const {body} = await request(app).post('/api/history/backfill?limit=1').set(authHeader()).expect(200);
  expect(body.dataSource).toBe('unavailable');
  expect(body.data.message).toContain('本机');
  expect(JSON.stringify(body)).not.toContain(sentinel);
  expect(body.data.message).not.toContain('上游数据源不可达');
});

it('实时审计失败保留实际写入量，核库异常不泄露连接信息', async () => {
  vi.spyOn(dataSyncService, 'syncRealtimeQuotes')
    .mockResolvedValueOnce({...partial, success:true, dataSource:'real', errors:[], auditWritten:false})
    .mockRejectedValueOnce(Error(`需要本机 PostgreSQL password=${sentinel}`));
  const audit = await request(app).post('/api/sync/realtime').set(authHeader()).expect(503);
  expect(audit.body).toMatchObject({ success:false, data:{auditWritten:false, quotesSaved:1} });
  const rejected = await request(app).post('/api/sync/realtime').set(authHeader()).expect(503);
  expect(rejected.body.message).toContain('本机');
  expect(JSON.stringify(rejected.body)).not.toContain(sentinel);
});
