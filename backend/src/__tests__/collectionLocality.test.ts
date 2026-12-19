import { afterEach, describe, expect, it, vi } from 'vitest';
import { DataSyncService } from '../data-sync/DataSyncService';

const { raw, request, insert } = vi.hoisted(() => ({
  raw: vi.fn(async () => ({ rows: [{ name: 'test', address: '192.0.2.1' }] })),
  request: vi.fn(), insert: vi.fn(),
}));
vi.mock('../db/dbFactory', () => ({
  db: { connection: Object.assign(() => ({ insert }), { raw }) },
}));
vi.mock('../db/InMemoryDatabase', () => ({ getInMemoryDb: () => ({stocks:[]}) }));
vi.mock('../websocket/server', () => ({ wsService: {} }));
vi.mock('axios', () => ({ default: { get: request } }));
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); vi.clearAllMocks(); });

describe('行情写入仅允许本机 PostgreSQL', () => {
  it.each(['realtime', 'kline'])('手动 %s 在请求前拒绝异地库，连审计也不写', async mode => {
    vi.stubEnv('CLAIR_SYNC_MODE', 'realtime');
    const sync = new DataSyncService();
    const pending = mode === 'realtime' ? sync.syncRealtimeQuotes(['600000.SH']) : sync.syncKLineData('600000.SH');
    await expect(pending).rejects.toThrow('本机');
    expect(request).not.toHaveBeenCalled();
    expect(insert).not.toHaveBeenCalled();
  });
  it.each(['full','realtime',''])('调度模式 %s 在实时与收盘之前拒绝异地库', async mode => {
    vi.stubEnv('CLAIR_SYNC_MODE', mode);
    const sync = new DataSyncService();
    const run = vi.spyOn(sync, 'runCollection').mockRejectedValue(Error('不应运行'));
    await (sync as unknown as {runScheduledSync(): Promise<void>}).runScheduledSync();
    expect(run).not.toHaveBeenCalled();
    expect(sync.getSyncState().lastSyncError).toContain('本机');
  });
});
