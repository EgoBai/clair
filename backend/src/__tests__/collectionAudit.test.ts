/**
 * 采集审计（collection_logs）回归测试 — D3 / D5。
 *
 * 锁定不变式：
 * 1. 真实采集路径 `syncRealtimeQuotes()` 每次运行后必须向 `collection_logs`
 *    写入一行审计（source / status / records_count / error_message / duration_ms）；
 * 2. status 必须如实反映来源口径（真实成功 success / 降级 stale / 失败 failed /
 *    部分 partial / 并发抢占 skipped），不得一律写 success；
 * 3. 审计写入失败不得阻塞主采集流程；
 * 4. 并发抢占（isRunning=true 提前 return）这条返回路径也要记账。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const insertMock = vi.fn();
const hasColumn = vi.fn();
const connectionMock = vi.fn((table: string) => {
  if (table === 'collection_logs') return { insert: insertMock };
  return { insert: vi.fn(), where: vi.fn() };
});
Object.assign(connectionMock, { schema: { hasColumn }, raw: async () => ({ rows: [{ name: 'fixture', address: null }] }) });

vi.mock('../db/dbFactory', () => ({
  db: {
    get connection() {
      return connectionMock;
    },
    getStockBySymbol: vi.fn(),
    createStock: vi.fn(),
    updateStock: vi.fn(),
    createDailyQuote: vi.fn(),
  },
}));
vi.mock('../db/InMemoryDatabase', () => ({ getInMemoryDb: () => ({ stocks: [] }) }));
vi.mock('../websocket/server', () => ({
  wsService: { pushQuoteUpdate: vi.fn() },
}));
vi.mock('../utils/tradingCalendar', () => ({ isTradingDay: () => true }));

const axiosGetMock = vi.fn();
vi.mock('axios', () => ({
  default: {
    get: (...args: unknown[]) => axiosGetMock(...args),
  },
}));

import iconv from 'iconv-lite';
import { db } from '../db/dbFactory';
import { DataSyncService } from '../data-sync/DataSyncService';

function buildTencentLine(): string {
  const parts: string[] = new Array(50).fill('');
  parts[0] = '1';
  parts[1] = '浦发银行';
  parts[2] = '600000';
  parts[3] = '9.65';
  parts[4] = '9.76';
  parts[5] = '9.72';
  parts[6] = '359243';
  parts[30] = '20261021142418';
  parts[32] = '-1.13';
  parts[33] = '9.76';
  parts[34] = '9.61';
  parts[37] = '34720';
  parts[38] = '0.11';
  parts[39] = '6.27';
  parts[43] = '1.54';
  parts[44] = '3214.01';
  parts[45] = '3214.01';
  parts[46] = '0.63';
  return `v_sh600000="${parts.join('~')}"`;
}

const gbkBody = (text: string) => iconv.encode(text, 'gbk');
const okResponse = () => ({ data: gbkBody(buildTencentLine()), status: 200 });

interface AuditRow {
  source: string;
  status: string;
  records_count: number;
  error_message: string | null;
  duration_ms: number;
}

function lastAuditRow(): AuditRow {
  expect(insertMock).toHaveBeenCalled();
  const rows = insertMock.mock.calls.map((c) => c[0] as AuditRow);
  return rows[rows.length - 1];
}

describe('采集审计：syncRealtimeQuotes 写 collection_logs', () => {
  let service: DataSyncService;

  beforeEach(() => {
    axiosGetMock.mockReset();
    hasColumn.mockReset().mockResolvedValue(true);
    insertMock.mockReset();
    insertMock.mockResolvedValue(undefined);
    connectionMock.mockClear();
    vi.mocked(db.getStockBySymbol).mockReset();
    vi.mocked(db.createStock).mockReset();
    vi.mocked(db.updateStock).mockReset();
    vi.mocked(db.createDailyQuote).mockReset();
    vi.mocked(db.getStockBySymbol).mockResolvedValue({
      id: 1,
      symbol: '600000.SH',
      name: '浦发银行',
    } as never);
    vi.mocked(db.createDailyQuote).mockResolvedValue({} as never);
    service = new DataSyncService();
  });

  it('真实行情写入成功 → status=success，records_count=实际入库条数', async () => {
    axiosGetMock.mockImplementation(async () => okResponse());

    const result = await service.syncRealtimeQuotes(['600000.SH']);

    expect(result.dataSource).toBe('real');
    expect(result.quotesSaved).toBe(1);
    expect(connectionMock).toHaveBeenCalledWith('collection_logs');
    const row = lastAuditRow();
    expect(row.source).toBe('tencent');
    expect(row.status).toBe('success');
    expect(row.records_count).toBe(1);
    expect(row.error_message).toBeNull();
    expect(typeof row.duration_ms).toBe('number');
    expect(row.duration_ms).toBeGreaterThanOrEqual(0);
    expect(hasColumn).toHaveBeenCalledWith('collection_logs', 'details');
    expect(JSON.parse(insertMock.mock.calls[0][0].details)).toEqual({
      sessionDates: ['2026-10-21'], dataSource: 'real', quotesSaved: 1,
      unchanged: 0, staleSkipped: 0, errorCount: 0, skipReason: null,
    });
  });

  it('旧日志表没有 details 仍写一条兼容回执，不执行迁移', async () => {
    hasColumn.mockResolvedValueOnce(false);
    axiosGetMock.mockResolvedValueOnce(okResponse());
    expect(await service.syncRealtimeQuotes(['600000.SH'])).toMatchObject({
      success: true, auditWritten: true, quotesSaved: 1,
    });
    expect(insertMock).toHaveBeenCalledOnce();
    expect(lastAuditRow()).not.toHaveProperty('details');
  });

  it.each([
    'postgres://example.invalid/db?token=private',
    'access_token=private',
    'refresh_token=private',
    '{"client_secret":"private"}',
    'PGPASSWORD=private',
    'password="first - private"',
  ])('审计和返回值隐藏 SQL 绑定值与凭据样例 %s', async credential => {
    axiosGetMock.mockResolvedValueOnce(okResponse());
    vi.mocked(db.createDailyQuote).mockRejectedValueOnce(
      Error(`insert into daily_quotes values ('private') - rejected ${credential}`),
    );
    const result = await service.syncRealtimeQuotes(['600000.SH']);
    expect(result.errors[0]).toContain('rejected');
    expect(JSON.stringify([lastAuditRow(), result])).not.toMatch(/private|example.invalid|postgres:\/\//);
  });

  it('写入成功而审计被拒：保留旁路语义，下一轮可继续，告警不含认证信息', async () => {
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      axiosGetMock.mockResolvedValue(okResponse());
      insertMock.mockRejectedValueOnce(Error('rejected {"token":"private"} Authorization: Bearer private'));
      expect(await service.syncRealtimeQuotes(['600000.SH'])).toMatchObject({
        success: true, quotesSaved: 1, auditWritten: false,
      });
      expect(service.isSyncing()).toBe(false);
      expect(await service.syncRealtimeQuotes(['600000.SH'])).toMatchObject({ auditWritten: true });
      expect(JSON.stringify(warning.mock.calls)).not.toContain('private');
    } finally {
      warning.mockRestore();
    }
  });

  it('上游失败走缓存降级 → status 必须如实为 stale（不得写 success）', async () => {
    axiosGetMock.mockImplementation(async () => okResponse());
    await (
      service as unknown as { fetchTencentQuotesWithMeta(s: string[]): Promise<unknown> }
    ).fetchTencentQuotesWithMeta(['600000.SH']);

    axiosGetMock.mockRejectedValue(new Error('Request failed with status code 400'));
    for (let i = 0; i < 3; i++) {
      await (
        service as unknown as { fetchTencentQuotesWithMeta(s: string[]): Promise<unknown> }
      )
        .fetchTencentQuotesWithMeta(['600000.SH'])
        .catch(() => undefined);
    }
    insertMock.mockClear();

    const result = await service.syncRealtimeQuotes(['600000.SH']);

    expect(result.dataSource).toBe('stale');
    expect(result.quotesSaved).toBe(0);
    const row = lastAuditRow();
    expect(row.source).toBe('tencent');
    expect(row.status).toBe('stale');
    expect(JSON.parse(insertMock.mock.calls[0][0].details)).toMatchObject({
      sessionDates: ['2026-10-21'], dataSource: 'stale', staleSkipped: 1, quotesSaved: 0,
    });
    expect(row.status).not.toBe('success');
    expect(row.records_count).toBe(0);
    expect(typeof row.error_message).toBe('string');
    expect((row.error_message as string).length).toBeGreaterThan(0);
  });

  it('上游抛错且无缓存 → status=failed，records_count=0，error_message 记录原因', async () => {
    axiosGetMock.mockRejectedValue(new Error('socket hang up'));

    const result = await service.syncRealtimeQuotes(['600000.SH']);

    expect(result.success).toBe(false);
    expect(result.dataSource).toBe('unavailable');
    const row = lastAuditRow();
    expect(row.source).toBe('tencent');
    expect(row.status).toBe('failed');
    expect(row.records_count).toBe(0);
    expect(row.error_message).toContain('socket hang up');
  });

  it('并发抢占（isRunning=true 提前 return）也要记账且 status=skipped', async () => {
    (service as unknown as { isRunning: boolean }).isRunning = true;
    try {
      const result = await service.syncRealtimeQuotes(['600000.SH']);
      expect(result.success).toBe(false);
      const row = lastAuditRow();
      expect(row.source).toBe('tencent');
      expect(row.status).toBe('skipped');
      expect(JSON.parse(insertMock.mock.calls[0][0].details)).toMatchObject({
        sessionDates: [], skipReason: 'busy',
      });
      expect(row.records_count).toBe(0);
      expect(typeof row.error_message).toBe('string');
    } finally {
      (service as unknown as { isRunning: boolean }).isRunning = false;
    }
  });

  it('审计写入失败不得阻塞主采集流程', async () => {
    axiosGetMock.mockImplementation(async () => okResponse());
    insertMock.mockRejectedValue(new Error('collection_logs insert boom'));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const result = await service.syncRealtimeQuotes(['600000.SH']);

    expect(result.success).toBe(true);
    expect(result.quotesSaved).toBe(1);
    expect(result.auditWritten).toBe(false);
    expect(insertMock).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('第二页超时，第一页写入不构成整批成功', async () => {
    axiosGetMock.mockResolvedValueOnce(okResponse()).mockRejectedValueOnce(new Error('timeout'));
    const delay = vi.spyOn(service as unknown as { delay(n: number): Promise<void> }, 'delay')
      .mockResolvedValue(undefined);
    try {
      const rows = Array.from({ length: 200 }, () => '600000.SH').concat('000001.SZ');
      const result = await service.syncRealtimeQuotes(rows);
      expect(axiosGetMock).toHaveBeenCalledTimes(2);
      expect(result).toMatchObject({ quotesSaved: 1, dataSource: 'partial', auditWritten: true, success: false });
      expect(lastAuditRow()).toMatchObject({ status: 'partial', records_count: 1 });
    } finally { delay.mockRestore(); }
  });

  it('同一页漏了一只，不能把另外一条记作完整采集', async () => {
    axiosGetMock.mockResolvedValueOnce(okResponse());
    const result = await service.syncRealtimeQuotes(['600000.SH', '000001.SZ']);
    expect(result.success).toBe(false);
    expect(result.quotesSaved).toBe(0);
    expect(lastAuditRow().error_message).toContain('行情页缺证券');
  });

  it('HTTP 200 空响应且无缓存 → unavailable / failed（不得误报 stale）', async () => {
    axiosGetMock.mockResolvedValueOnce({ data: Buffer.alloc(0), status: 200 });
    const result = await service.syncRealtimeQuotes(['600000.SH']);
    expect(result).toMatchObject({
      success: false,
      dataSource: 'unavailable',
      staleAsOf: null,
      staleSkipped: 0,
      quotesSaved: 0,
      auditWritten: true,
    });
    const row = lastAuditRow();
    expect(row.source).toBe('tencent');
    expect(row.status).toBe('failed');
    expect(row.status).not.toBe('stale');
    expect(row.records_count).toBe(0);
    expect(row.error_message).toContain('上游未返回可用行情');
    expect(JSON.parse(insertMock.mock.calls[0][0].details)).toMatchObject({
      sessionDates: [], dataSource: 'unavailable', errorCount: 1, quotesSaved: 0,
    });
  });

  it('首批真实写入、次批 HTTP 200 空响应 → partial（staleSkipped 仍为 0）', async () => {
    axiosGetMock
      .mockResolvedValueOnce(okResponse())
      .mockResolvedValueOnce({ data: Buffer.alloc(0), status: 200 });
    const delay = vi
      .spyOn(service as unknown as { delay(n: number): Promise<void> }, 'delay')
      .mockResolvedValue(undefined);
    try {
      const rows = Array.from({ length: 200 }, () => '600000.SH').concat('000001.SZ');
      const result = await service.syncRealtimeQuotes(rows);
      expect(result).toMatchObject({
        success: false,
        dataSource: 'partial',
        staleAsOf: null,
        staleSkipped: 0,
        quotesSaved: 1,
        auditWritten: true,
      });
      expect(lastAuditRow()).toMatchObject({ status: 'partial', records_count: 1 });
    } finally {
      delay.mockRestore();
    }
  });

  it('已有收盘回执的行保持原值，跳过不计新增', async () => {
    axiosGetMock.mockResolvedValueOnce(okResponse());
    vi.mocked(db.createDailyQuote).mockResolvedValueOnce(null);
    const result = await service.syncRealtimeQuotes(['600000.SH']);
    expect(result).toMatchObject({ unchanged: 1, quotesSaved: 0, success: true });
    expect(lastAuditRow()).toMatchObject({ records_count: 0, status: 'skipped' });
    expect(JSON.parse(insertMock.mock.calls[0][0].details)).toMatchObject({
      sessionDates: ['2026-10-21'], skipReason: 'already_verified', unchanged: 1,
    });
  });

  it('停止定时器后首轮不会迟到，禁写模式也不访问行情', async () => {
    vi.useFakeTimers();
    try {
      service.startScheduledSync();
      service.stopScheduledSync();
      await vi.advanceTimersByTimeAsync(12000);
      vi.stubEnv('CLAIR_SYNC_MODE', 'off');
      service.startScheduledSync();
      await vi.advanceTimersByTimeAsync(301000);
      await expect(service.syncRealtimeQuotes()).rejects.toThrow('关闭');
      await expect(service.syncKLineData('600000.SH')).rejects.toThrow('关闭');
      expect(insertMock).not.toHaveBeenCalled();
      expect(axiosGetMock).not.toHaveBeenCalled();
    } finally {
      service.stopScheduledSync();
      vi.unstubAllEnvs();
      vi.useRealTimers();
    }
  });
});
