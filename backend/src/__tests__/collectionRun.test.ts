import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DataSyncService, type SyncResult } from '../data-sync/DataSyncService';

const { db, initDatabase, ensureClose } = vi.hoisted(() => ({
  db: { connection: { raw: vi.fn() }, close: vi.fn() },
  initDatabase: vi.fn(),
  ensureClose: vi.fn(),
}));
vi.mock('../db/dbFactory', () => ({ db, initDatabase }));
vi.mock('../data-sync/ensureClose', () => ({ ensureClose }));
vi.mock('../db/InMemoryDatabase', () => ({ getInMemoryDb: vi.fn() }));
vi.mock('../websocket/server', () => ({ wsService: {} }));
vi.mock('dotenv/config', () => ({}));
vi.mock('axios', () => ({ default: { get: vi.fn() } }));

const good: SyncResult = {
  success: true, auditWritten: true, quotesSaved: 2, stocksCreated: 0, errors: [],
  duration: 1, staleSkipped: 0, dataSource: 'real', staleAsOf: null,
};
const empty: SyncResult = {
  ...good, success: false, dataSource: 'unavailable', quotesSaved: 0, errors: ['上游未返回可用行情'],
};
const local = { name: 'fixture', address: '127.0.0.1' };
const stdout = vi.fn();
const stderr = vi.fn();

beforeEach(() => {
  vi.stubEnv('CLAIR_SYNC_MODE', 'full');
  vi.spyOn(console, 'log').mockImplementation(stdout.mockClear());
  vi.spyOn(console, 'error').mockImplementation(stderr.mockClear());
  vi.spyOn(console, 'warn').mockImplementation(stderr);
  db.connection.raw.mockReset().mockResolvedValue({ rows: [local] });
  db.close.mockReset().mockResolvedValue(undefined);
  initDatabase.mockReset().mockImplementation(async () => {
    stdout('✅ 使用 PostgreSQL 数据库');
    return { db, type: 'postgres' };
  });
  ensureClose.mockReset().mockResolvedValue({ inserted: 2, verified: true });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('定时采集与收盘核验', () => {
  const service = () => {
    vi.useFakeTimers();
    const sync = new DataSyncService();
    const realtime = vi.spyOn(sync, 'syncRealtimeQuotes').mockResolvedValue(good);
    const run = () => (sync as unknown as { runScheduledSync(): Promise<void> }).runScheduledSync();
    return { sync, realtime, run };
  };

  it('实时抛错仍核验收盘，双错保留，收盘失败一小时内不重试且状态不被实时成功清掉', async () => {
    const { sync, realtime, run } = service();
    realtime.mockRejectedValueOnce(Error('实时异常'));
    ensureClose.mockRejectedValueOnce(Error('收盘故障'));
    await run();
    expect(ensureClose).toHaveBeenCalledWith(db.connection);
    expect(sync.getSyncState()).toMatchObject({
      lastSyncError: expect.stringMatching(/实时异常.*收盘故障/), running: false,
      lastSyncCount: null, totalSyncs: 1, nextSyncAt: Date.now() + 300_000,
      lastCloseInserted: null, lastCloseVerified: false, lastCloseAt: new Date().toISOString(),
      lastSyncAt: new Date().toISOString(), dataSource: 'unavailable',
    });
    vi.advanceTimersByTime(3_599_999);
    await run();
    expect(ensureClose).toHaveBeenCalledOnce();
    expect(sync.getSyncState().lastSyncError).toContain('收盘故障');
    vi.advanceTimersByTime(1);
    await run();
    expect(ensureClose).toHaveBeenCalledTimes(2);
    const verified = { lastCloseInserted: 2, lastCloseVerified: true, lastCloseAt: new Date().toISOString() };
    expect(sync.getSyncState()).toMatchObject({ lastSyncError: null, lastSyncCount: 2, totalSyncs: 3, ...verified });
    vi.advanceTimersByTime(899_999);
    await run();
    expect(ensureClose).toHaveBeenCalledTimes(2);
    expect(sync.getSyncState()).toMatchObject(verified);
    vi.advanceTimersByTime(1);
    ensureClose.mockResolvedValueOnce({ verified: true, inserted: 0 });
    await run();
    expect(ensureClose).toHaveBeenCalledTimes(3);
    expect(sync.getSyncState()).toMatchObject({
      lastCloseInserted: 0, lastCloseVerified: true, lastCloseAt: new Date().toISOString(),
    });
    vi.advanceTimersByTime(900_000);
    ensureClose.mockRejectedValueOnce(Error('又一次收盘故障'));
    await run();
    expect(sync.getSyncState()).toMatchObject({ lastCloseInserted: null, lastCloseVerified: false });
  });

  it('启动首轮 10 秒执行，收盘核验期间跳过下一次轮询', async () => {
    const { sync, realtime } = service();
    let finish!: () => void;
    ensureClose.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ inserted: 0, verified: true });
    }));
    sync.startScheduledSync();
    try {
      await vi.advanceTimersByTimeAsync(9_999);
      expect(realtime).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await vi.dynamicImportSettled();
      expect(ensureClose).toHaveBeenCalledOnce();
      expect(sync.isSyncing()).toBe(true);
      await vi.advanceTimersByTimeAsync(300_000);
      expect(realtime).toHaveBeenCalledOnce();
      finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(sync.isSyncing()).toBe(false);
    } finally {
      sync.stopScheduledSync();
    }
  });

  it('HTTP 200 空结果和实时审计失败均保留，收盘成功无法冲销告警', async () => {
    const { sync, realtime, run } = service();
    realtime.mockResolvedValueOnce({ ...empty, auditWritten: false });
    await run();
    expect(ensureClose).toHaveBeenCalledOnce();
    expect(sync.getSyncState().lastSyncError).toMatch(/上游未返回可用行情.*审计/);
    expect(sync.getSyncState()).toMatchObject({ lastSyncCount: 0, lastCloseInserted: 2 });
  });

  it('已入库但实时审计被拒，收盘失败后仍保留写入量和两处错误', async () => {
    const { sync, realtime, run } = service();
    realtime.mockResolvedValueOnce({ ...good, auditWritten: false });
    ensureClose.mockRejectedValueOnce(Error('收盘故障'));
    await run();
    expect(sync.getSyncState()).toMatchObject({
      lastSyncError: expect.stringMatching(/审计.*收盘故障/), lastSyncCount: 2, totalSyncs: 1,
    });
  });

  it('本地性校验失败不执行两路任务，realtime 模式只执行实时', async () => {
    const { realtime, run } = service();
    db.connection.raw.mockResolvedValueOnce({ rows: [{ ...local, address: '192.0.2.1' }] });
    await run();
    expect(realtime).not.toHaveBeenCalled();
    vi.stubEnv('CLAIR_SYNC_MODE', 'realtime');
    await run();
    expect(realtime).toHaveBeenCalledOnce();
    expect(ensureClose).not.toHaveBeenCalled();
  });
});

// 运行对应 CLI 的真实入口，隔离环境、数据库、实时调用和收盘核验。
async function invoke(command: 'collect' | 'catchup', args: string[] = [], result: SyncResult | Error = good) {
  vi.resetModules();
  const { dataSyncService } = await import('../data-sync/DataSyncService');
  const realtime = vi.spyOn(dataSyncService, 'syncRealtimeQuotes');
  if (result instanceof Error) realtime.mockRejectedValue(result);
  else realtime.mockResolvedValue(result);
  const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  const argv = process.argv;
  try {
    process.argv = ['node', command, ...args];
    if (command === 'collect') await import('../cli/collect');
    else await import('../cli/catchup');
    await vi.waitFor(() => expect(exit).toHaveBeenCalledOnce());
    return {
      code: exit.mock.calls[0][0],
      output: stdout.mock.calls.flat().join('\n'),
      error: stderr.mock.calls.flat().join('\n'),
      realtime,
    };
  } finally {
    process.argv = argv;
  }
}

describe('data:collect', () => {
  it('实时抛错且收盘失败时保留双错、退出 1 并关闭连接', async () => {
    ensureClose.mockRejectedValueOnce(Error('收盘故障'));
    const { code, output } = await invoke('collect', [], Error('实时异常'));
    expect(ensureClose).toHaveBeenCalledWith(db.connection);
    expect(output).toContain('实时异常');
    expect(output).toContain('收盘故障');
    expect(code).toBe(1);
    expect(db.close).toHaveBeenCalledOnce();
  });

  it.each([empty, { ...good, auditWritten: false }])('实时 $dataSource 不完整也核验收盘，退出 1', async result => {
    const { code } = await invoke('collect', [], result);
    expect(ensureClose).toHaveBeenCalledOnce();
    expect(code).toBe(1);
  });

  it('默认两路成功退出 0', async () => {
    delete process.env.CLAIR_SYNC_MODE;
    expect((await invoke('collect')).code).toBe(0);
    expect(ensureClose).toHaveBeenCalledOnce();
  });

  it.each([['off', [], 1], ['full', ['--dry-run'], 0], ['realtime', [], 0]] as const)(
    '%s %s 不运行收盘', async (mode, args, expected) => {
      vi.stubEnv('CLAIR_SYNC_MODE', mode);
      const { code, realtime } = await invoke('collect', [...args]);
      expect(ensureClose).not.toHaveBeenCalled();
      expect(realtime).toHaveBeenCalledTimes(mode === 'realtime' ? 1 : 0);
      expect(code).toBe(expected);
    },
  );
});

describe('data:catchup', () => {
  const args = ['--database', local.name];
  it.each([0, 2])('只核验收盘，报告实际新增 %s 条，退出 0', async inserted => {
    ensureClose.mockResolvedValueOnce({ verified: true, inserted });
    const { code, output, realtime } = await invoke('catchup', args);
    expect(realtime).not.toHaveBeenCalled();
    expect(ensureClose).toHaveBeenCalledOnce();
    expect(ensureClose).toHaveBeenCalledWith(db.connection);
    expect(JSON.parse(output.split('\n').at(-1)!)).toMatchObject({ verified: true, database: 'fixture', inserted });
    expect(code).toBe(0);
    expect(db.close).toHaveBeenCalledOnce();
  });

  it.each(['关闭', '缺库名', '错库', '非本机', '内存'])('%s 拒绝写入且退出 1', async reason => {
    if (reason === '关闭') vi.stubEnv('CLAIR_SYNC_MODE', 'off');
    if (reason === '错库') db.connection.raw.mockResolvedValueOnce({ rows: [{ ...local, name: 'other' }] });
    if (reason === '非本机') db.connection.raw.mockResolvedValueOnce({ rows: [{ ...local, address: '192.0.2.1' }] });
    if (reason === '内存') initDatabase.mockResolvedValueOnce({ db, type: 'memory' });
    const { code, realtime } = await invoke('catchup', reason === '缺库名' ? [] : args);
    expect(realtime).not.toHaveBeenCalled();
    expect(ensureClose).not.toHaveBeenCalled();
    expect(code).toBe(1);
    if (reason === '关闭' || reason === '缺库名') expect(initDatabase).not.toHaveBeenCalled();
    else expect(db.close).toHaveBeenCalledOnce();
  });

  it('两个 --database 不接受后一个覆盖前一个，建连前退出 1', async () => {
    const { code } = await invoke('catchup', ['--database', 'other', ...args]);
    expect(code).toBe(1);
    expect(initDatabase).not.toHaveBeenCalled();
    expect(ensureClose).not.toHaveBeenCalled();
  });

  it.each([true, false])('关闭连接失败时保留核验结果 verified=%s，独立脱敏告警', async verified => {
    db.close.mockRejectedValueOnce(Error('清理异常 access_token=private'));
    if (verified) ensureClose.mockResolvedValueOnce({ verified, inserted: 0 });
    else ensureClose.mockRejectedValueOnce(Error('收盘故障'));
    const { code, output, error } = await invoke('catchup', args);
    const receipt = JSON.parse((verified ? output : error).split('\n').at(-1)!);
    expect(code).toBe(verified ? 0 : 1);
    expect(receipt).toMatchObject({ verified, inserted: verified ? 0 : null });
    if (!verified) expect(receipt.error).toContain('收盘故障');
    expect(error).toContain('清理异常');
    expect(error).not.toContain('private');
    expect(db.close).toHaveBeenCalledOnce();
  });

  it('核验抛错不冒充零新增，输出脱敏错误并退出 1', async () => {
    ensureClose.mockRejectedValueOnce(Error('收盘故障 https://example.invalid/?key=private'));
    const { code, error } = await invoke('catchup', args);
    expect(code).toBe(1);
    expect(error).not.toContain('private');
    expect(JSON.parse(error)).toMatchObject({ verified: false, inserted: null, error: expect.stringContaining('收盘故障') });
    expect(db.close).toHaveBeenCalledOnce();
  });
});
