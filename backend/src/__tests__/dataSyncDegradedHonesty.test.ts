/**
 * 诚实红线回归测试：降级/缓存路径**不得**冒充实时行情。
 *
 * ## 被测缺陷（2026-12-13 实测定位）
 * `fetchTencentQuotes()` 在 `syncState.degraded === true` 且未到重试间隔时
 * 直接 `return fromCache()` —— 返回**内存里的旧行情**，调用方
 * `syncRealtimeQuotes()` 拿到这批数据后仍当作新数据写库，并把条数计入
 * `quotesSaved` / `lastSyncCount`。结果：行情页显示旧数据，而接口与状态
 * 都看不出任何异常（与「零值顶替空态」同类的谎报，且更隐蔽）。
 *
 * ## 本测试锁定的三条不变式
 * 1. 降级/缓存路径**不写库**（`db.createDailyQuote` / `createStock` 零调用）；
 * 2. 降级/缓存路径**不计入成功计数**（`quotesSaved === 0` / `lastSyncCount` 不被污染）；
 * 3. 状态对外暴露 `dataSource: 'stale'` + `staleAsOf`（缓存产生时间）；
 *    上游恢复后回到 `'real'`。
 *
 * 词表取自 `backend/src/utils/apiResponse.ts` 的 `HonestDataSource`
 * （real | partial | stale | demo | unavailable），不自创新词。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

// ── mock 掉会触发副作用的依赖（连库 / 加载股票表 / 起 WebSocket） ──
vi.mock('../db/dbFactory', () => ({
  db: {
    connection: { raw: async () => ({rows: [{name:'fixture', address:null}]}) },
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
// 交易日判定与本用例无关（测的是「降级态是否写库」），固定放行以免受日历影响
vi.mock('../utils/tradingCalendar', () => ({ isTradingDay: () => true }));

/** 记录 axios.get 的每次调用，供断言 */
const axiosGetMock = vi.fn();
vi.mock('axios', () => ({
  default: {
    get: (...args: unknown[]) => axiosGetMock(...args),
  },
}));

import iconv from 'iconv-lite';
import { db } from '../db/dbFactory';
import { DataSyncService } from '../data-sync/DataSyncService';

/**
 * 构造一条真实形态的腾讯行情响应行。
 * 字段索引依据 `parseTencentResponse` 的实际读取位置：
 * [1]名称 [2]代码 [3]现价 [4]昨收 [5]开 [6]量 [30]session时间戳
 * [32]涨跌幅 [33]高 [34]低 [37]成交额(万元) [38]换手 [39]PE [43]振幅
 * [44]流通市值(万) [45]总市值(万) [46]PB
 */
function buildTencentLine(): string {
  const parts: string[] = new Array(50).fill('');
  parts[0] = '1';
  parts[1] = '浦发银行';
  parts[2] = '600000';
  parts[3] = '9.65'; // 现价
  parts[4] = '9.76'; // 昨收
  parts[5] = '9.72'; // 开（非 0，否则被 P0-STALEPX 守卫跳过）
  parts[6] = '359243'; // 成交量（非 0）
  parts[30] = '20261021142418'; // session 时间戳
  parts[32] = '-1.13';
  parts[33] = '9.76';
  parts[34] = '9.61';
  parts[37] = '34720'; // 成交额（万元）
  parts[38] = '0.11';
  parts[39] = '6.27';
  parts[43] = '1.54';
  parts[44] = '3214.01';
  parts[45] = '3214.01';
  parts[46] = '0.63';
  return `v_sh600000="${parts.join('~')}"`;
}

function gbkBody(text: string): Buffer {
  return iconv.encode(text, 'gbk');
}

const okResponse = () => ({ data: gbkBody(buildTencentLine()), status: 200 });

describe('降级态诚实性：缓存不得冒充实时行情', () => {
  let service: DataSyncService;

  beforeEach(() => {
    axiosGetMock.mockReset();
    vi.mocked(db.getStockBySymbol).mockReset();
    vi.mocked(db.createStock).mockReset();
    vi.mocked(db.updateStock).mockReset();
    vi.mocked(db.createDailyQuote).mockReset();
    vi.mocked(db.getStockBySymbol).mockResolvedValue({
      id: 1,
      symbol: '600000.SH',
      name: '浦发银行',
    } as never);
    service = new DataSyncService();
  });

  /** 先成功一次，让内存缓存里有一条**真实**行情（降级时它会被回放） */
  async function primeCache(): Promise<void> {
    axiosGetMock.mockImplementation(async () => okResponse());
    await (service as unknown as { fetchTencentQuotes(s: string[]): Promise<unknown[]> })
      .fetchTencentQuotes(['600000.SH']);
    axiosGetMock.mockReset();
  }

  /** 腾讯接口连续失败 3 次 → 进入降级 */
  async function enterDegraded(): Promise<void> {
    axiosGetMock.mockRejectedValue(new Error('Request failed with status code 400'));
    for (let i = 0; i < 3; i++) {
      await (service as unknown as { fetchTencentQuotes(s: string[]): Promise<unknown[]> })
        .fetchTencentQuotes(['600000.SH'])
        .catch(() => undefined);
    }
    expect((service as unknown as { syncState: { degraded: boolean } }).syncState.degraded).toBe(true);
  }

  it('降级态同步：缓存数据不得写库，也不得计入 quotesSaved', async () => {
    await primeCache();
    await enterDegraded();

    const result = await service.syncRealtimeQuotes(['600000.SH']);

    // 不变式 1：不写库
    expect(db.createDailyQuote).not.toHaveBeenCalled();
    expect(db.createStock).not.toHaveBeenCalled();

    // 不变式 2：不计入成功计数
    expect(result.quotesSaved).toBe(0);
    expect(result.success).toBe(false);

    // 不变式 3：可识别为 stale
    expect(result.dataSource).toBe('stale');
    const state = service.getSyncState();
    expect(state.dataSource).toBe('stale');
    expect(typeof state.staleAsOf).toBe('string');
    expect(Number.isNaN(Date.parse(state.staleAsOf as string))).toBe(false);
  });

  it('降级态同步不得污染 lastSyncCount（定时同步路径）', async () => {
    await primeCache();
    await enterDegraded();

    await (service as unknown as { runScheduledSync(): Promise<void> }).runScheduledSync();

    const state = service.getSyncState();
    expect(db.createDailyQuote).not.toHaveBeenCalled();
    expect(state.lastSyncCount).toBe(0);
    expect(state.dataSource).toBe('stale');
  });

  it('缓存路径返回的数据必须自带 stale 标记，不能与真实新数据混淆', async () => {
    await primeCache();
    await enterDegraded();

    const meta = await (
      service as unknown as {
        fetchTencentQuotesWithMeta(s: string[]): Promise<{
          quotes: Array<{ stale?: boolean }>;
          dataSource: string;
          staleAsOf: string | null;
        }>;
      }
    ).fetchTencentQuotesWithMeta(['600000.SH']);

    expect(meta.dataSource).toBe('stale');
    expect(meta.quotes.length).toBeGreaterThan(0);
    expect(meta.quotes.every((q) => q.stale === true)).toBe(true);
    expect(typeof meta.staleAsOf).toBe('string');
  });

  it('上游恢复后回到 real：正常写库并计入 quotesSaved', async () => {
    await primeCache();
    await enterDegraded();

    // 越过降级重试间隔 + 上游恢复
    (service as unknown as { lastTencentAttemptAt: number }).lastTencentAttemptAt =
      Date.now() - 120 * 1000;
    axiosGetMock.mockImplementation(async () => okResponse());

    const result = await service.syncRealtimeQuotes(['600000.SH']);

    expect(db.createDailyQuote).toHaveBeenCalledTimes(1);
    expect(result.quotesSaved).toBe(1);
    expect(result.dataSource).toBe('real');

    const state = service.getSyncState();
    expect(state.dataSource).toBe('real');
    expect(state.staleAsOf).toBeNull();
    expect(state.degraded).toBe(false);
  });
});

// ============================================================================
// 第二组：降级回放的**符号口径**与**撞号**防护
//
// 事实（主Agent 独立复核确认）：
// - `parseTencentResponse` 写入缓存时用 DB 格式 `600000.SH`；
// - `getDefaultSymbols()` 给的是腾讯格式 `sh600000`；
// - `fromCache()` 两侧都只做 `toLowerCase()` 比较 → 生产路径降级回放**恒为 0 条**；
// - 且 `asStale()` 按 `cachedQuotes.length > 0` 判定，于是「缓存有数据但一条都
//   没匹配上」仍返回 `dataSource:'stale'` + `quotes: []` —— 声称有旧快照却
//   回放不出任何东西（半诚实）。
//
// 规范化必须**保留交易所归属**：`sh000001`（上证指数）与 `sz000001`（平安银行）
// 绝不能互相匹配（P0-IDXBLEED）。
// ============================================================================

/**
 * 构造一条**指定响应 key / 代码 / 名称**的腾讯行情行。
 * 响应 key 决定交易所归属（parse 侧优先取 key 前缀），因此
 * `v_sh000001` 与 `v_sz000001` 会分别落成 `000001.SH` / `000001.SZ`。
 */
function buildLine(respKey: string, code: string, name: string): string {
  const parts: string[] = new Array(50).fill('');
  parts[0] = '1';
  parts[1] = name;
  parts[2] = code;
  parts[3] = '9.65';
  parts[4] = '9.76';
  parts[5] = '9.72'; // 开（非 0，否则被 P0-STALEPX 守卫跳过）
  parts[6] = '359243'; // 成交量（非 0）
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
  return `v_${respKey}="${parts.join('~')}"`;
}

interface FetchMeta {
  quotes: Array<{ symbol: string; name: string; stale?: boolean }>;
  dataSource: string;
  staleAsOf: string | null;
}

describe('降级回放的符号口径：腾讯格式必须命中 DB 格式缓存，且不得撞号', () => {
  let service: DataSyncService;

  beforeEach(() => {
    axiosGetMock.mockReset();
    service = new DataSyncService();
  });

  const svc = () =>
    service as unknown as {
      fetchTencentQuotesWithMeta(s: string[]): Promise<FetchMeta>;
      cachedQuotes: Array<{ symbol: string }>;
      syncState: { degraded: boolean };
    };

  /** 用给定响应行把缓存灌成真实快照 */
  async function primeWith(lines: string[], requestSymbols: string[]): Promise<void> {
    axiosGetMock.mockImplementation(async () => ({
      data: gbkBody(lines.join('\n')),
      status: 200,
    }));
    await svc().fetchTencentQuotesWithMeta(requestSymbols);
    axiosGetMock.mockReset();
  }

  /** 腾讯接口连续失败 3 次 → 进入降级（保持在重试间隔内，下一次调用走缓存） */
  async function degrade(symbols: string[]): Promise<void> {
    axiosGetMock.mockRejectedValue(new Error('Request failed with status code 400'));
    for (let i = 0; i < 3; i++) {
      await svc().fetchTencentQuotesWithMeta(symbols).catch(() => undefined);
    }
    expect(svc().syncState.degraded).toBe(true);
  }

  it('a) 请求腾讯格式 sh600000、缓存存 600000.SH → 降级回放必须命中', async () => {
    await primeWith([buildLine('sh600000', '600000', '浦发银行')], ['sh600000']);
    // 缓存里确实是 DB 格式
    expect(svc().cachedQuotes.map((q) => q.symbol)).toEqual(['600000.SH']);

    await degrade(['sh600000']);

    const meta = await svc().fetchTencentQuotesWithMeta(['sh600000']);
    expect(meta.quotes).toHaveLength(1);
    expect(meta.quotes[0].symbol).toBe('600000.SH');
    expect(meta.quotes[0].stale).toBe(true);
    expect(meta.dataSource).toBe('stale');
    expect(typeof meta.staleAsOf).toBe('string');
  });

  it('b) 缓存含 000001.SH(指数) 与 000001.SZ(个股)，请求 sz000001 只能命中个股', async () => {
    await primeWith(
      [
        buildLine('sh000001', '000001', '上证指数'),
        buildLine('sz000001', '000001', '平安银行'),
      ],
      ['sh000001', 'sz000001'],
    );
    expect(svc().cachedQuotes.map((q) => q.symbol)).toEqual(['000001.SH', '000001.SZ']);

    await degrade(['sz000001']);

    const meta = await svc().fetchTencentQuotesWithMeta(['sz000001']);
    // 绝不能撞号：指数那一条不许被匹配进来
    expect(meta.quotes).toHaveLength(1);
    expect(meta.quotes[0].symbol).toBe('000001.SZ');
    expect(meta.quotes[0].name).toBe('平安银行');
    expect(meta.dataSource).toBe('stale');
  });

  it('c) 缓存有数据但与请求完全无交集 → unavailable，不得谎称 stale', async () => {
    await primeWith([buildLine('sh600000', '600000', '浦发银行')], ['sh600000']);
    await degrade(['sh600000']);

    const meta = await svc().fetchTencentQuotesWithMeta(['sz000002']);
    expect(meta.quotes).toHaveLength(0);
    expect(meta.dataSource).toBe('unavailable');
    expect(meta.staleAsOf).toBeNull();
  });
});
