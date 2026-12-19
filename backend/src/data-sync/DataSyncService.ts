/**
 * 后端行情同步模块，供本地定时任务和采集 CLI 共用
 * 实现定时从腾讯API获取数据并存入数据库
 */

import { LOCAL_PG_QUERY, requireLocalPostgres } from '../db/localPostgres';
import { collectionError } from './collectionError';
import { normalizeVolumeToLots, parseExDividend, type ExDividendInfo } from './quoteUnits';
export type { ExDividendInfo } from './quoteUnits';
import axios from 'axios';
import * as iconv from 'iconv-lite';
import { db } from '../db/dbFactory';
import { getInMemoryDb } from '../db/InMemoryDatabase';
import { wsService } from '../websocket/server';
import { calendarPrecisionOfYear, dateInMarketTz, isTradingDay, prevTradingDay } from '../utils/tradingCalendar';
import { WAN_TO_YUAN } from '../utils/turnoverUnit';
// 诚实词表单一真源：real | partial | stale | demo | unavailable（不得自创新词）。
// 仅类型导入，编译期擦除，不引入运行时依赖。
import type { HonestDataSource } from '../utils/apiResponse';

export interface SyncResult {
  success: boolean;
  auditWritten?: boolean;
  unchanged?: number;
  stocksCreated: number;
  quotesSaved: number;
  errors: string[];
  duration: number;
  /**
   * 本次同步的**数据来源口径**（词表见 `apiResponse.HonestDataSource`）。
   *
   * - real：至少一个批次拿到了腾讯的**真实新数据**并落库；
   * - stale：全部批次都走了降级/缓存回放（**未写库**，`quotesSaved` 必为 0）；
   * - partial：部分批次真实、部分批次降级（降级批次未写库）；
   * - unavailable：一个批次都没拿到任何数据（真实或缓存都没有）。
   */
  dataSource: HonestDataSource;
  /**
   * `dataSource === 'stale' | 'partial'` 时，内存缓存快照的**产生时间**（ISO）。
   * 真实态为 null。
   */
  staleAsOf: string | null;
  /**
   * 因降级/缓存而被**跳过**的行情条数。
   * 仅供可观测性，**绝不计入** `quotesSaved` / `lastSyncCount`。
   */
  staleSkipped: number;
}

/**
 * 采集审计状态（写入 `collection_logs.status`）。
 *
 * 与 `SyncResult.dataSource` 同源但**不是**同一口径：dataSource 说「数据从哪来」，
 * status 说「这次采集任务结果如何」。刻意不一律写 success：
 * - success：dataSource=real 且确实写入了行情、无错误；
 * - partial：部分批次真实部分降级，或 real 但有部分行保存失败；
 * - stale  ：全部批次走缓存降级（未写库，降级≠成功）；
 * - failed ：未拿到任何可用数据（unavailable / 抛错 / 未写入任何记录）；
 * - skipped：并发抢占，本次未执行（isRunning 提前返回）。
 */
export type CollectionAuditStatus = 'success' | 'partial' | 'stale' | 'failed' | 'skipped';

function deriveCollectionAuditStatus(
  result: Pick<SyncResult, 'dataSource' | 'quotesSaved' | 'errors' | 'unchanged'>,
): CollectionAuditStatus {
  if (result.dataSource === 'stale') return 'stale';
  if (result.dataSource === 'unavailable') return 'failed';
  if (result.dataSource === 'partial') return 'partial';
  // dataSource === 'real'
  if (result.quotesSaved > 0 && result.errors.length === 0) return 'success';
  if (result.quotesSaved > 0) return 'partial';
  if (result.unchanged && !result.errors.length) return 'skipped';
  return 'failed';
}

export interface SyncState {
  running: boolean;
  lastSyncAt: string | null;
  lastSyncCount: number | null;
  /** 最近一次实际收盘核验的完成时间和结果。核验失败时新增量未知。 */
  lastCloseAt: string | null;
  lastCloseVerified: boolean | null;
  lastCloseInserted: number | null;
  lastSyncError: string | null;
  totalSyncs: number;
  nextSyncAt: number | null;  // timestamp ms
  intervalSeconds: number;
  degraded: boolean;
  consecutiveFailures: number;
  /**
   * 最近一次同步的数据来源口径。
   * 降级/缓存回放时为 `'stale'`，上游恢复后回到 `'real'`。
   * 进程启动后尚未同步过任何数据时为 `'unavailable'`（不得预设为 real）。
   */
  dataSource: HonestDataSource;
  /** 降级态下内存缓存快照的产生时间（ISO）；真实态为 null */
  staleAsOf: string | null;
}

export interface RawQuoteData {
  symbol: string;
  name: string;
  currentPrice: number;
  openPrice: number;
  highPrice: number;
  lowPrice: number;
  prevClose: number;
  volume: number;
  /**
   * 成交额，单位**万元**（上游 `parts[37]` 原值，**未换算**）。
   *
   * 万元→元的换算只发生在持久化侧（`syncRealtimeQuotes` 里的
   * `quote.turnover * WAN_TO_YUAN`）。这里若也乘，就会双乘放大 1e4 倍。
   */
  turnover: number;
  change: number;
  changePercent: number;
  amplitude: number;
  turnoverRate: number;
  peRatio?: number;
  pbRatio?: number;
  marketCap?: number;
  circulatingMarketCap?: number;
  bidPrice1?: number;
  askPrice1?: number;
  timestamp: number;
  /**
   * 上游标注的**真实成交交易日**（YYYY-MM-DD，交易所本地时间），取自腾讯
   * `parts[30]`（形如 `20261008161457`）。
   *
   * 为什么必须用它而不是本地时钟（P0-SMEARED 根因）：休市日/ 停牌日调腾讯实时接口，
   * 返回的是**上一个交易日的收盘快照**，但本地时钟仍是当天。若拿本地时钟当
   * `trade_date`，就会在非交易日凭空造出一行行情（实测2026 国庆 10-04~10-07 各
   * 5541 行，且四天 OHLCV 完全相同 = 同一批数据被复制到多个日历日）。
   * 更糟的是：真实交易日反而可能因采集器停机而缺行，于是「唯一的真实数据」
   * 被挂在了假期日期下——删掉假期行就等于删掉真实行情。
   *
   * 故：日期真源必须是上游的 session 时间戳。
   */
  sessionDate: string;
  source: string;
  /**
   * 该条数据是否来自**降级/缓存回放**（旧快照）。
   *
   * 诚实红线：缓存路径返回的每一条都必须带 `stale: true`，
   * 使其在结构上**不可能**与真实新数据混淆；持久化侧据此拒绝写库。
   * 真实请求解析出的行情**不带**该字段。
   */
  stale?: boolean;
}

type KLineResult = SyncResult & { unchanged: number };
type KLineBatch = { rows: RawKLineData[]; badDates: number; badFields: number; duplicates: number };

function newKLineResult(): KLineResult {
  return {
    success: false, stocksCreated: 0, quotesSaved: 0, unchanged: 0, errors: [], duration: 0,
    dataSource: 'unavailable', staleAsOf: null, staleSkipped: 0,
  };
}

function finishKLine(result: KLineResult, start: number): KLineResult {
  const received = result.quotesSaved + result.unchanged;
  result.success = received > 0 && !result.errors.length;
  result.dataSource = !received ? 'unavailable' : result.success ? 'real' : 'partial';
  result.duration = Date.now() - start;
  return result;
}

export interface RawKLineData {
  symbol: string;
  tradeDate: string;
  openPrice: number;
  closePrice: number;
  highPrice: number;
  lowPrice: number;
  volume: number;
  /** 成交额，单位**元**（上游给万元，此处已换算） */
  turnover: number;
  /** 换手率，单位 %（上游 index 7） */
  turnoverRate: number;
  /**
   * 该行的除权除息信息；`null` 表示**普通交易日**（上游 `item[6]` 为空对象）。
   *
   * 除权日的涨跌额/涨跌幅/振幅基数都必须用**除权参考价**而非上一交易日收盘，
   * 详见 {@link parseExDividend}。
   */
  exDividend: ExDividendInfo | null;
}

/**
 * 把 `YYYY-MM-DD` 构造成**本地正午**的 Date。
 *
 * 为什么不用 `new Date('2026-09-30')`：该写法按 UTC 解析，在负时区会退化成前一天
 * （这正是 tradingCalendar 注释里点名的日期错位来源）。取本地正 noon 则
 * 「日历日」在任何时区下都稳定落在同一天，交给 PG 的 `date` 列也不会偏移。
 *
 * @throws 入参不是合法日历日时抛错（脏数据不该被静默写成邻近日期）
 */
function sessionDateToLocalNoon(dateStr: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateStr);
  if (!m) throw new Error(`DataSync: 非法 session 日期 "${dateStr}"，期望 YYYY-MM-DD`);
  const [, y, mo, d] = m;
  const probe = new Date(Number(y), Number(mo) - 1, Number(d), 12, 0, 0, 0);
  if (
    probe.getFullYear() !== Number(y) ||
    probe.getMonth() !== Number(mo) - 1 ||
    probe.getDate() !== Number(d)
  ) {
    throw new Error(`DataSync: session 日期 "${dateStr}" 不是合法日历日`);
  }
  return probe;
}

/**
 * K 线端点候选（按优先级降级，P0-QFQ）。
 *
 * ## 为什么必须是 `newfqkline` 而不是老的 `fqkline`
 * 老 `fqkline` 响应**不含成交额**，而 `daily_quotes.turnover` 是 NOT NULL，
 * 只能写 0 糊过去。`newfqkline` 的 index 8 带成交额（万元），正好补齐该列。
 *
 * ## 实测可达性（2026-10-09，逐个 curl 验证，非推断）
 * - `web.ifzq.gtimg.cn/appstock/app/fqkline/get`（**老路径**）→ **HTTP 501**，
 *   响应体是腾讯 WAF 拦截页 `waf.tencent.com/501page.html`。
 *   注意：501 是**老 fqkline 路径**被拦，**不是** `web.ifzq.gtimg.cn` 整域不可用。
 * - `proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get` → HTTP 200，连测 3 次稳定。
 * - `web.ifzq.gtimg.cn/appstock/app/newfqkline/get` → HTTP 200，连测 3 次稳定。
 *   （`proxy.finance.qq.com/appstock/...` 不带 `ifzqgtimg` 前缀会404，勿用该路径）
 *
 * 因此主备都取 `newfqkline`，仅 host 不同，用来做互相兜底。
 */
const KLINE_ENDPOINTS = [
  'https://proxy.finance.qq.com/ifzqgtimg/appstock/app/newfqkline/get',
  'https://web.ifzq.gtimg.cn/appstock/app/newfqkline/get',
] as const;

/**
 * 数据同步服务
 */
export class DataSyncService {
  private isRunning: boolean = false;
  private initialTimer: ReturnType<typeof setTimeout> | null = null;
  private closeCheckAfter = 0;
  private lastCloseError: string | null = null;
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private syncState: SyncState = {
    running: false,
    lastSyncAt: null,
    lastSyncCount: null,
    lastCloseAt: null,
    lastCloseVerified: null,
    lastCloseInserted: null,
    lastSyncError: null,
    totalSyncs: 0,
    nextSyncAt: null,
    intervalSeconds: 300,
    degraded: false,
    consecutiveFailures: 0,
    // 启动后尚未同步过任何数据 —— 不得预设成 real（那会让「还没取过数」冒充「有真实数据」）
    dataSource: 'unavailable',
    staleAsOf: null,
  };

  /** 腾讯API降级：连续失败计数 */
  private tencentFailureCount: number = 0;
  private readonly MAX_CONSECUTIVE_FAILURES: number = 3;
  /** 缓存最近一次成功的行情数据（降级时使用） */
  private cachedQuotes: RawQuoteData[] = [];

  /**
   * `cachedQuotes` 这批快照的**产生时间**（ms）。
   *
   * 诚实红线：降级态对外暴露的 `staleAsOf` 必须来自这里，
   * 即「这批旧数据是什么时候从上游真实取到的」，而不是「现在」。
   */
  private cachedQuotesAt: number = 0;

  /**
   * 上一次**真正向腾讯发出请求**的时间戳（ms）。
   *
   * 降级态下用它决定何时发起一次「恢复探测」。
   * 没有它，降级就是不可逆的死锁——见 {@link fetchTencentQuotes} 的注释。
   */
  private lastTencentAttemptAt: number = 0;

  /**
   * 降级态下的重试间隔（秒）。
   *
   * 300s 的同步周期下，每 60s 探测一次代价可忽略（每 5 次同步里 1 次真实请求），
   * 但能把「上游恢复」的发现延迟从「永久」压到 60s 内。
   */
  private readonly DEGRADED_RETRY_SECONDS: number = 60;

  /**
   * 启动定时同步 (默认每5分钟)
   */
  startScheduledSync(intervalSeconds: number = 300): void {
    if (this.syncTimer || process.env.CLAIR_SYNC_MODE === 'off') return;
    this.syncState.intervalSeconds = intervalSeconds;
    console.log(`[DataSync] 定时同步已启动，间隔 ${intervalSeconds}s`);

    // 延迟 10s 首次执行
    this.initialTimer = setTimeout(() => this.runScheduledSync(), 10000);

    this.syncTimer = setInterval(() => {
      this.runScheduledSync();
    }, intervalSeconds * 1000);
  }

  /**
   * 停止定时同步
   */
  stopScheduledSync(): void {
    if (this.initialTimer) clearTimeout(this.initialTimer);
    this.initialTimer = null;
    if (this.syncTimer) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
      console.log('[DataSync] 定时同步已停止');
    }
  }

  /**
   * 获取同步状态
   */
  getSyncState(): SyncState {
    return { ...this.syncState, running: this.isRunning || this.syncState.running };
  }

  /** 仅在调用方已确认本机库后核验收盘。两路独立，保留实时写入量与各自的失败原因。 */
  async runCollection(checkClose: boolean) {
    if (process.env.CLAIR_SYNC_MODE === 'off') throw Error('行情写入已关闭');
    let realtime: SyncResult | null = null;
    const errors: string[] = [];
    try {
      realtime = await this.syncRealtimeQuotes();
      if (!realtime.success) errors.push(realtime.errors[0] || '实时行情未完成');
      if (realtime.auditWritten !== true) errors.push('实时采集审计未写入');
    } catch (error) {
      errors.push(`实时采集失败：${collectionError(error)}`);
    }

    let close: Awaited<ReturnType<typeof import('./ensureClose').ensureClose>> | null = null;
    let closeError: string | null = null;
    if (checkClose) {
      try {
        const { ensureClose } = await import('./ensureClose');
        close = await ensureClose(db.connection);
        if (!close.verified) throw Error('收盘复核失败');
      } catch (error) {
        closeError = `收盘核验失败：${collectionError(error)}`;
      }
    }
    return { realtime, realtimeError: errors.join('；') || null, close, closeError };
  }

  // 写入前先核实数据库身份。失败时不得进入会写采集审计的异常处理路径。
  private async requireLocalTarget(): Promise<void> {
    const { rows } = await db.connection.raw(LOCAL_PG_QUERY);
    requireLocalPostgres(rows?.[0]);
  }

  private async runScheduledSync(): Promise<void> {
    if (this.syncState.running || this.isRunning || process.env.CLAIR_SYNC_MODE === 'off') return;
    const full = process.env.CLAIR_SYNC_MODE === 'full';
    this.syncState.running = true;
    try {
      await this.requireLocalTarget();
      const checkClose = full && Date.now() >= this.closeCheckAfter;
      const { realtime, realtimeError, close, closeError } = await this.runCollection(checkClose);
      if (checkClose) {
        // 限频从核验结束算起。退避期间实时成功不能清掉尚未复验的收盘故障。
        this.lastCloseError = closeError;
        this.syncState.lastCloseAt = new Date().toISOString();
        this.syncState.lastCloseVerified = close?.verified === true;
        this.syncState.lastCloseInserted = close?.verified ? close.inserted : null;
        this.closeCheckAfter = Date.now() + (closeError ? 60 : 15) * 60 * 1000;
      }
      this.syncState.lastSyncAt = new Date().toISOString();
      this.syncState.lastSyncCount = realtime?.quotesSaved ?? null;
      this.syncState.dataSource = realtime?.dataSource ?? 'unavailable';
      this.syncState.staleAsOf = realtime?.staleAsOf ?? null;
      this.syncState.lastSyncError = [realtimeError, full && this.lastCloseError]
        .filter(Boolean).join('；') || null;
      this.syncState.totalSyncs++;
      const summary = {
        quotesSaved: this.syncState.lastSyncCount,
        ...(checkClose ? { inserted: this.syncState.lastCloseInserted, verified: this.syncState.lastCloseVerified } : {}),
      };
      if (this.syncState.lastSyncError) console.warn('[DataSync] 定时同步不完整', this.syncState.lastSyncError, summary);
      else console.log('[DataSync] 定时同步完成', summary);
    } catch (error) {
      this.syncState.lastSyncError = collectionError(error);
      console.error('[DataSync] 定时同步失败:', this.syncState.lastSyncError);
    } finally {
      this.syncState.nextSyncAt = Date.now() + this.syncState.intervalSeconds * 1000;
      this.syncState.running = false;
    }
  }

  /**
   * 从腾讯API获取实时行情并同步到数据库
   */
  async syncRealtimeQuotes(symbols?: string[]): Promise<SyncResult> {
    if (process.env.CLAIR_SYNC_MODE === 'off') throw Error('行情写入已关闭');
    await this.requireLocalTarget();
    if (this.isRunning) {
      const busyResult: SyncResult = {
        success: false,
        stocksCreated: 0,
        quotesSaved: 0,
        errors: ['同步任务正在运行中'],
        duration: 0,
        dataSource: this.syncState.dataSource,
        staleAsOf: this.syncState.staleAsOf,
        staleSkipped: 0,
        unchanged: 0,
      };
      // 提前返回路径也必须记账（跳过 ≠ 没发生），写审计失败不阻塞返回
      busyResult.auditWritten = await this.writeCollectionAudit('skipped', busyResult);
      return busyResult;
    }

    this.isRunning = true;
    const startTime = Date.now();
    const result: SyncResult = {
      success: false,
      stocksCreated: 0,
      quotesSaved: 0,
      errors: [],
      duration: 0,
      dataSource: 'unavailable',
      staleAsOf: null,
      staleSkipped: 0,
    };

    /** 批次级来源统计：用于汇总出诚实的 dataSource 口径 */
    result.unchanged = 0;
    let realBatches = 0;
    let staleBatches = 0;
    const observedDates = new Set<string>();

    try {
      const targetSymbols = symbols || await this.getDefaultSymbols();
      const batchSize = 200;
      const batches = this.chunk(targetSymbols, batchSize);

      for (const batch of batches) {
        try {
          const fetched = await this.fetchTencentQuotesWithMeta(batch);
          const quotes = fetched.quotes;
          for (const quote of quotes) observedDates.add(quote.sessionDate);

          // ── 诚实红线：降级/缓存回放的旧快照**绝不写库、绝不推送、绝不计数** ──
          // 修复前：这里拿到 fromCache() 的旧行情后照常写库并计入 quotesSaved，
          // 行情页因此显示旧数据，而接口与状态都看不出任何异常。
          // 判据取两处（结构上互为兜底）：meta 口径 + 每条数据自带的 stale 标记。
          const isCacheReplay =
            fetched.dataSource === 'stale' || quotes.some((q) => q.stale === true);
          if (isCacheReplay || fetched.dataSource !== 'real') {
            if (isCacheReplay) {
              staleBatches++;
              result.staleSkipped += quotes.length;
              if (fetched.staleAsOf) result.staleAsOf = fetched.staleAsOf;
            }
            result.errors.push(
              isCacheReplay
                ? `降级态跳过写库：缓存快照 ${quotes.length} 条（asOf=${fetched.staleAsOf ?? '未知'}），未计入 quotesSaved`
                : `上游未返回可用行情，跳过写库（${quotes.length} 条）`,
            );
            console.warn(
              `[DataSync] 批次来源=${fetched.dataSource}，跳过写库（${quotes.length} 条，asOf=${fetched.staleAsOf ?? '无'}）`,
            );
            continue;
          }
          realBatches++;

          // ── P0-SMEARED 守卫：只在真实交易日落库，且用上游 session 日期而非本地时钟 ──
          // 休市日腾讯返回的是「上一交易日收盘快照」，若照写就会在假期凭空造行。
          const sessionDates = [...new Set(quotes.map((x) => x.sessionDate))];
          const tradingSessions = sessionDates.filter((d) => isTradingDay(d));
          if (tradingSessions.length === 0) {
            result.errors.push('无有效交易日，本页不写入');
            console.warn(
              `[DataSync] 批次无真实交易日数据（session=${sessionDates.join(',') || '无'}），跳过写入`,
            );
            continue;
          }
          if (sessionDates.length > 1) {
            console.warn(
              `[DataSync] 批次内session 日期不一致（${sessionDates.join(',')}），本页不写入`,
            );
          }
          if (sessionDates.length !== tradingSessions.length || tradingSessions.length !== 1) {
            result.errors.push('行情页交易日混杂，拒绝本页写入');
            continue;
          }
          const sessionDate = tradingSessions[0];
          const quotesToSave = quotes.filter((x) => x.sessionDate === sessionDate);
          const tradeDate = sessionDateToLocalNoon(sessionDate);
          if (db.connection?.client?.config?.client === 'pg') {
            if (sessionDate > dateInMarketTz(new Date()) ||
                calendarPrecisionOfYear(Number(sessionDate.slice(0, 4))) !== 'official') {
              throw Error('实时行情日期未确认或晚于上海当前日期');
            }
            const { rows } = await db.connection.raw(`SELECT 1 FROM collection_logs l
              WHERE source='tencent_close' AND status='success'
              AND to_jsonb(l)->'details'->'window' @> jsonb_build_array(?::text) LIMIT 1`, [sessionDate]);
            if (rows.length) {
              result.unchanged += quotesToSave.length;
              if (batches.length > 1) await this.delay(500);
              continue;
            }
          }

          for (const quote of quotesToSave) {
            try {
              // 获取或创建股票
              let stock = await db.getStockBySymbol(quote.symbol);
              if (!stock) {
                stock = await db.createStock({
                  symbol: quote.symbol,
                  name: quote.name,
                  market: this.getMarketFromSymbol(quote.symbol),
                  isActive: true,
                });
                result.stocksCreated++;
              }

              // 更新股票名称
              if (stock.name !== quote.name) {
                await db.updateStock(stock.id, { name: quote.name });
              }

                // 保存日行情
                // tradeDate 用上游 session 日期，**不用 new Date()**：
                // 那样会在非交易日把上一交易日快照写成当天的行情（P0-SMEARED 根因）。
                const saved = await db.createDailyQuote({
                  stockId: stock.id,
                  tradeDate,
                  openPrice: quote.openPrice,
                  closePrice: quote.currentPrice,
                  highPrice: quote.highPrice,
                  lowPrice: quote.lowPrice,
                  volume: quote.volume,
                  change: quote.change,
                  changePercent: quote.changePercent,
                  amplitude: quote.amplitude,
                  turnoverRate: quote.turnoverRate,
                  marketCap: quote.marketCap,
                  turnover: quote.turnover * WAN_TO_YUAN, // 腾讯API返回万元，转为元存储
                  peRatio: quote.peRatio,
                  pbRatio: quote.pbRatio,
                });

              if (saved === null) { result.unchanged++; continue; }
              result.quotesSaved++;

              // 推送到 WebSocket 实时行情
              try {
                wsService.pushQuoteUpdate(quote.symbol, {
                  symbol: quote.symbol,
                  name: quote.name,
                  currentPrice: quote.currentPrice,
                  change: quote.change,
                  changePercent: quote.changePercent,
                  volume: quote.volume,
                  turnover: quote.turnover,
                  bidPrice1: quote.bidPrice1,
                  askPrice1: quote.askPrice1,
                });
              } catch (e) { console.warn('[DataSync] WebSocket推送失败:', e); }
            } catch (error) {
              result.errors.push(`保存失败 ${quote.symbol}: ${collectionError(error)}`);
            }
          }

          // 批次间延迟
          if (batches.length > 1) {
            await this.delay(500);
          }
        } catch (error) {
          result.errors.push(`批量获取失败: ${collectionError(error)}`);
        }
      }

      result.success = (result.quotesSaved + result.unchanged) > 0 && result.errors.length === 0;

      // ── 汇总诚实口径：真实批次 / 降级批次 / 全无 ──
      // 注意：stale 批次一行都没写库，因此 quotesSaved 天然为 0，
      // lastSyncCount 也不会被旧数据污染。
      if (realBatches > 0 && (staleBatches > 0 || result.errors.length > 0)) {
        result.dataSource = 'partial';
      } else if (realBatches > 0) {
        result.dataSource = 'real';
        result.staleAsOf = null;
      } else if (staleBatches > 0) {
        result.dataSource = 'stale';
      } else {
        result.dataSource = 'unavailable';
      }
    } catch (error) {
      result.errors.push(`同步失败: ${collectionError(error)}`);
    } finally {
      result.duration = Date.now() - startTime;
      // 同步状态对外暴露同一口径（上游恢复后自然回到 real）
      this.syncState.dataSource = result.dataSource;
      this.syncState.staleAsOf =
        result.dataSource === 'real' || result.dataSource === 'unavailable'
          ? null
          : result.staleAsOf;

      // D3 采集审计：真实采集路径每次运行后向 collection_logs 写一行。
      // 放在 finally 里保证任何返回路径都记账；写失败只 warn，不阻塞主流程。
      try {
        result.auditWritten = await this.writeCollectionAudit(
          deriveCollectionAuditStatus(result), result, [...observedDates].sort(),
        );
      } finally {
        this.isRunning = false;
      }
    }

    return result;
  }

  /**
   * 写一行采集审计到 `collection_logs`。
   *
   * 审计是旁路：任何失败（表不存在 / 连接不可用 / 测试桩未提供 connection）
   * 都只 console.warn，绝不把采集主流程带崩。
   */
  private async writeCollectionAudit(
    status: CollectionAuditStatus,
    result: SyncResult,
    sessionDates: string[] = [],
  ): Promise<boolean> {
    try {
      let errorMessage =
        result.errors.length > 0 ? result.errors.join('; ').slice(0, 2000) : null;
      if (errorMessage === null && status === 'failed') {
        errorMessage = `采集未写入任何记录（dataSource=${result.dataSource}，quotesSaved=${result.quotesSaved}）`;
      }
      // 实时旁路不迁移旧库，仅记录上游日期与汇总，不能拿它充当收盘日覆盖凭证。
      const hasDetails = await db.connection.schema?.hasColumn('collection_logs', 'details');
      const details = {
        sessionDates,
        dataSource: result.dataSource,
        quotesSaved: result.quotesSaved,
        unchanged: result.unchanged,
        staleSkipped: result.staleSkipped,
        errorCount: result.errors.length,
        skipReason: status === 'skipped' ? (result.unchanged ? 'already_verified' : 'busy') : null,
      };
      await db.connection('collection_logs').insert({
        ...(hasDetails ? { details: JSON.stringify(details) } : {}),
        source: 'tencent',
        status,
        records_count: result.quotesSaved,
        error_message: errorMessage,
        duration_ms: result.duration,
      });
      return true;
    } catch (error) {
      console.warn(
        '[DataSync] 采集审计写入 collection_logs 失败（不阻塞主流程）:',
        collectionError(error),
      );
      return false;
    }
  }

  /**
   * 从腾讯API获取K线数据并同步到数据库
   */
  async syncKLineData(symbol: string, days: number = 120): Promise<KLineResult> {
    if (process.env.CLAIR_SYNC_MODE === 'off') throw Error('行情写入已关闭');
    await this.requireLocalTarget();
    const startTime = Date.now();
    const result = newKLineResult();

    try {
      const { rows: klineData, badDates, badFields, duplicates } = await this.fetchTencentKLine(symbol, days);
      if (duplicates) result.errors.push(`跳过 ${duplicates} 行日期重复的K线数据`);
      if (badFields) result.errors.push(`跳过 ${badFields} 行字段缺失或非法的K线数据`);
      const stock = await db.getStockBySymbol(symbol);

      if (!stock) {
        result.errors.push(`股票不存在: ${symbol}`);
        return finishKLine(result, startTime);
      }

      // 只用紧邻上一交易日的收盘价作为基准。
      // 首行没有前收盘（响应窗口被截断），此时涨跌额无意义 —— 留null，不拿开盘价顶替。
      let previous: RawKLineData | null = null;
      let skippedNonTrading = 0;
      let skippedBadDate = badDates;
      let skippedNoPrevClose = 0;

      for (const kline of klineData) {
        try {
          // ── 非交易日守卫：复用 tradingCalendar 唯一真源（P0-5D）──
          // 腾讯在休市日可能返回假期区间的行，直接写库就是 P0-SMEARED 抹布行。
          if (!isTradingDay(kline.tradeDate)) {
            skippedNonTrading++;
            continue;
          }

          if (db.connection?.client?.config?.client === 'pg' &&
              (kline.tradeDate > dateInMarketTz(new Date()) ||
               calendarPrecisionOfYear(Number(kline.tradeDate.slice(0, 4))) !== 'official')) {
            skippedBadDate++;
            continue;
          }
          let tradeDate: Date;
          try {
            // 复用 syncRealtimeQuotes 路径的同一helper：
            // `new Date('2026-09-30')` 按 UTC 解析，负时区会退化成前一天。
            tradeDate = sessionDateToLocalNoon(kline.tradeDate);
          } catch {
            skippedBadDate++;
            continue;
          }

          // ── 前收盘基准：除权日必须换成「除权参考价」──
          // 除权除息日的涨跌基准在交易所口径下不是上一交易日收盘，而是除权参考价：
          //   参考价 = (上一收盘 − 每股派息) ÷ (1 + 每股送转比例)，再舍入到 2 位
          // 直接用上一收盘会算出假腰斩（实测 300980「10转4股」错算 −30.22%，正确 −2.32%）。
          // 被拒收、停牌或上游漏日后，不能把更早的价格当成上一交易日的收盘。
          const prevClose = previous?.tradeDate === prevTradingDay(kline.tradeDate) ? previous.closePrice : null;
          let basePrice: number | null = prevClose;
          if (prevClose !== null && kline.exDividend) {
            const { cashPerShare, shareRatio } = kline.exDividend;
            const reference = (prevClose - cashPerShare) / (1 + shareRatio);
            // 参考价按交易所惯例取 2 位（库内既有值即此口径）
            basePrice = Number.isFinite(reference) ? Math.round(reference * 100) / 100 : prevClose;
          }

          const change = basePrice === null ? null : kline.closePrice - basePrice;
          const changePercent =
            change !== null && basePrice !== null && basePrice > 0 ? (change / basePrice) * 100 : null;

          // ── 振幅基数：普通交易日用开盘价，除权日用除权参考价 ──
          // 库内既有锚点实测：300980@09-30 = (16.69−15.87)/16.36 = 5.0122（用参考价），
          // 若用开盘价 16.63 会得 4.9308 —— 口径不符。
          const amplitudeBase = kline.exDividend && basePrice === null ? null
            : basePrice !== null && basePrice > 0 ? basePrice : kline.openPrice;
          const amplitude =
            amplitudeBase !== null && amplitudeBase > 0 ? ((kline.highPrice - kline.lowPrice) / amplitudeBase) * 100 : null;

          if (change === null) {
            // 首行无前收盘：仍写入 OHLCV，但涨跌口径留 NULL，不编造
            skippedNoPrevClose++;
          }

          const saved = await db.createDailyQuote({
            stockId: stock.id,
            tradeDate,
            openPrice: kline.openPrice,
            closePrice: kline.closePrice,
            highPrice: kline.highPrice,
            lowPrice: kline.lowPrice,
            volume: kline.volume,
            turnover: kline.turnover,
            change: change === null ? null : parseFloat(change.toFixed(4)),
            changePercent: changePercent === null ? null : parseFloat(changePercent.toFixed(4)),
            amplitude: amplitude === null ? null : parseFloat(amplitude.toFixed(4)),
            turnoverRate: kline.turnoverRate,
            // K 线不含市值/估值：留NULL，绝不编造
            marketCap: null,
            peRatio: null,
            pbRatio: null,
          }, true);

          if (saved === null) {
            // ON CONFLICT DO NOTHING 只说明没写入，须确认库内同日收盘价再沿用。
            const stored = await db.getDailyQuotes(stock.id, tradeDate, tradeDate);
            if (stored.length !== 1 || stored[0].closePrice !== kline.closePrice) {
              result.errors.push(`${symbol} ${kline.tradeDate} 已有收盘价与上游不符或无法核实`);
              previous = null;
              continue;
            }
            result.unchanged++;
          } else {
            result.quotesSaved++;
          }
          previous = kline;
        } catch (error) {
          // 只有数据库明确返回 null 才能计作未变更，其他冲突不能吞掉。
          result.errors.push(`保存K线失败: ${collectionError(error)}`);
        }
      }

      if (skippedNonTrading > 0) {
        const msg = `跳过 ${skippedNonTrading} 行非交易日数据（交易日历判定）`;
        result.errors.push(msg);
        console.warn(`[DataSync] ${symbol} ${msg}`);
      }
      if (skippedBadDate > 0) {
        result.errors.push(`跳过 ${skippedBadDate} 行非法日期数据`);
      }
      if (skippedNoPrevClose > 0) {
        console.warn(
          `[DataSync] ${symbol} ${skippedNoPrevClose} 行缺少前收盘基准（窗口首行或缺口），涨跌额/幅留 NULL`,
        );
      }
    } catch (error) {
      result.errors.push(`K线同步失败: ${collectionError(error)}`);
    }
    return finishKLine(result, startTime);
  }

  /**
   * 获取同步状态
   */
  isSyncing(): boolean {
    return this.isRunning || this.syncState.running;
  }

  /**
   * 获取降级状态
   */
  getDegradationStatus(): {
    degraded: boolean;
    consecutiveFailures: number;
    cacheAvailable: boolean;
    dataSource: HonestDataSource;
    staleAsOf: string | null;
  } {
    return {
      degraded: this.syncState.degraded,
      consecutiveFailures: this.tencentFailureCount,
      cacheAvailable: this.cachedQuotes.length > 0,
      // 诚实红线：降级态必须能看出「当前对外的是旧快照」，而不是只给一个布尔值
      dataSource: this.syncState.dataSource,
      staleAsOf: this.syncState.staleAsOf,
    };
  }

  /**
   * 手动清除降级标记（用于运维恢复）
   *
   * 同时清零 `lastTencentAttemptAt`，让下一次调用**立即**放行真实请求，
   * 而不是被降级重试间隔再挡 60s。
   */
  clearDegradation(): void {
    this.syncState.degraded = false;
    this.tencentFailureCount = 0;
    this.syncState.consecutiveFailures = 0;
    this.lastTencentAttemptAt = 0;
    console.log('[DataSync] 降级标记已清除，恢复API调用');
  }

  // ==================== 私有方法 ====================

  /**
   * 从腾讯API获取实时行情
   *
   * ## 两个已修复的缺陷（2026-10-21 实测定位）
   *
   * ### 缺陷一：axios 走系统环境代理 → 上游返回 HTTP 400
   * axios（1.x）会自动读取 `HTTP_PROXY` / `HTTPS_PROXY` 环境变量。
   * 本机存在 `HTTPS_PROXY=http://127.0.0.1:62897`，而该代理对
   * `qt.gtimg.cn` 返回 **400**（不是 502/超时，是明确的 400），
   * 于是 `fetchTencentQuotes` 连续三次 400 → 触发降级 → 同步彻底停摆。
   *
   * 实测对照（`proxy: false` 即直连）：
   * - axios 默认配置 → `Request failed with status code 400`
   * - axios + `proxy: false` → HTTP 200，正常返回 GBK 行情
   * - 同一 URL 用 `curl` → HTTP 200
   * - 同一 URL 用原生 `fetch`（`api/stock.ts:369`，不读 env 代理）→ 正常
   *
   * ⟹ 这里显式 `proxy: false` 与项目里既有的原生 fetch 路径**行为对齐**
   * （都是直连）。腾讯 `qt.gtimg.cn` 是境内域名，直连是正确路径；
   * 若将来部署环境强制要求代理出网，改这一处即可。
   *
   * ### 缺陷二：降级态是死锁，永不恢复
   * 原实现在函数开头就 `if (degraded) return 缓存`，**在任何网络请求之前**返回，
   * 因此降级后永远不再发出请求，永远触发不到下面的「退出降级模式」逻辑。
   * 实测表现：进程一旦进入降级，日志就无限刷「降级中，使用缓存数据 (0 条)」，
   * 即使上游早已恢复也不会自愈——只能重启进程。
   *
   * 修法：降级态下每 {@link DEGRADED_RETRY_SECONDS} 秒仍放行一次真实请求
   * （「恢复探测」）。成功 → 退出降级；失败 → 继续降级。
   *
   * ### 缺陷三（2026-12-13）：降级态用内存缓存**冒充实时行情**
   * 修复前，降级/缓存路径 `return fromCache()` 返回的是**内存里的旧行情**，
   * 而调用方 `syncRealtimeQuotes` 无法区分它与真实新数据 —— 照常写库、
   * 照常计入 `quotesSaved` / `lastSyncCount`。行情页因此显示旧数据，
   * 而接口与状态都看不出任何异常。
   *
   * 修法：本方法改为返回 `{ quotes, dataSource, staleAsOf }`，
   * 缓存路径的每一条都带 `stale: true` 标记，且 `dataSource` 恒不为 `'real'`；
   * 持久化侧据此**拒绝写库 / 拒绝推送 / 拒绝计数**。
   * 「周期性恢复探测」逻辑**保持不变**。
   */
  private async fetchTencentQuotesWithMeta(symbols: string[]): Promise<{
    quotes: RawQuoteData[];
    dataSource: HonestDataSource;
    staleAsOf: string | null;
  }> {
    const symbolSet = new Set(symbols.map(s => this.toCanonicalSymbol(s)));

    /** 缓存快照的产生时间（ISO）——不是「现在」 */
    const cacheAsOf = (): string | null =>
      this.cachedQuotesAt > 0 ? new Date(this.cachedQuotesAt).toISOString() : null;

    /**
     * 缓存回放：返回**副本**并逐条打上 `stale: true`。
     * 副本是为了不污染 `cachedQuotes`（它保存的是真实快照本身）。
     *
     * 两侧符号都先过 {@link toCanonicalSymbol} 归一，否则腾讯格式请求
     * （`sh600000`）永远匹配不上 DB 格式缓存（`600000.SH`），降级回放恒为 0 条。
     */
    const fromCache = (): RawQuoteData[] =>
      this.cachedQuotes
        .filter(q => symbolSet.has(this.toCanonicalSymbol(q.symbol)))
        .map(q => ({ ...q, stale: true }));

    const asStale = (): { quotes: RawQuoteData[]; dataSource: HonestDataSource; staleAsOf: string | null } => {
      const quotes = fromCache();
      // 诚实红线：按**实际匹配到的条数**判定，而不是「缓存里有没有东西」。
      // 修复前按 `cachedQuotes.length > 0` 判定，于是「缓存有数据但一条都没匹配上」
      // 仍返回 `dataSource:'stale'` + `quotes: []` —— 声称有旧快照却回放不出任何东西。
      const dataSource: HonestDataSource = quotes.length > 0 ? 'stale' : 'unavailable';
      const staleAsOf = dataSource === 'stale' ? cacheAsOf() : null;
      this.syncState.dataSource = dataSource;
      this.syncState.staleAsOf = staleAsOf;
      return { quotes, dataSource, staleAsOf };
    };

    // ── 降级态：不是死锁，周期性探测恢复 ──
    if (this.syncState.degraded) {
      const sinceSeconds = (Date.now() - this.lastTencentAttemptAt) / 1000;
      if (sinceSeconds < this.DEGRADED_RETRY_SECONDS) {
        console.warn(
          `[DataSync] 腾讯API降级中，使用缓存数据 (${this.cachedQuotes.length} 条)，` +
            `${Math.ceil(this.DEGRADED_RETRY_SECONDS - sinceSeconds)}s 后探测恢复`,
        );
        return asStale();
      }
      console.warn(
        `[DataSync] 腾讯API降级中，距上次真实请求 ${Math.floor(sinceSeconds)}s，发起一次恢复探测`,
      );
    }
    this.lastTencentAttemptAt = Date.now();

    const symbolStr = symbols.map(s => this.toTencentSymbol(s)).join(',');
    const url = `https://qt.gtimg.cn/q=${symbolStr}`;

    try {
      const response = await axios.get(url, {
        timeout: 10000,
        // 禁用代理：见上方「缺陷一」。不加这一项，环境里的 HTTP_PROXY 会让
        // 上游返回 400，整个同步链路静默失效。
        proxy: false,
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
          'Referer': 'https://finance.qq.com',
        },
        responseType: 'arraybuffer',  // GBK 编码，不能当 UTF-8 直接读
      });

      // 腾讯行情 API 返回 GBK 编码，需手动转 UTF-8
      const rawText = iconv.decode(Buffer.from(response.data), 'gbk');
      const quotes = this.parseTencentResponse(rawText);
      // 停牌及退市行虽不落行情表，仍应在原始响应中出现。缺页不能报整批成功。
      const received = new Set(Array.from(rawText.matchAll(/v_((?:sh|sz|bj)\d{6})=/g), m => this.toCanonicalSymbol(m[1])));
      if (quotes.length && symbols.some(k => !received.has(this.toCanonicalSymbol(k)))) {
        throw Error('行情页缺证券，拒绝不完整响应');
      }
      if (quotes.some(q => !symbolSet.has(this.toCanonicalSymbol(q.symbol))) ||
          new Set(quotes.map(q => q.symbol)).size !== quotes.length) {
        throw Error('行情页含未请求或重复的证券');
      }

      // 成功：重置失败计数，缓存数据，清除降级标记
      this.tencentFailureCount = 0;
      if (quotes.length > 0) {
        this.cachedQuotes = quotes;
        this.cachedQuotesAt = Date.now();
      }
      if (this.syncState.degraded) {
        console.log('[DataSync] 腾讯API恢复，退出降级模式');
        this.syncState.degraded = false;
        this.syncState.consecutiveFailures = 0;
      }

      // 真实响应但解析出 0 行 → 没有可用数据，不得标成 real
      const dataSource: HonestDataSource = quotes.length > 0 ? 'real' : 'unavailable';
      this.syncState.dataSource = dataSource;
      this.syncState.staleAsOf = null;
      return { quotes, dataSource, staleAsOf: null };
    } catch (error) {
      this.tencentFailureCount++;
      this.syncState.consecutiveFailures = this.tencentFailureCount;

      console.error(
        `[DataSync] 腾讯API请求失败 (${this.tencentFailureCount}/${this.MAX_CONSECUTIVE_FAILURES}):`,
        collectionError(error)
      );

      // 连续失败达到阈值：自动降级
      if (this.tencentFailureCount >= this.MAX_CONSECUTIVE_FAILURES) {
        console.error('[DataSync] 腾讯API连续失败3次，自动降级到缓存模式');
        this.syncState.degraded = true;
      }

      // 有缓存数据则返回缓存（**带 stale 标记**，调用方不得写库）
      if (this.cachedQuotes.length > 0) {
        console.warn(`[DataSync] 降级使用缓存数据 (${this.cachedQuotes.length} 条)，标记 stale，调用方不得写库`);
        return asStale();
      }

      throw error; // 无缓存数据，抛出错误
    }
  }

  /**
   * 兼容旧签名：只返回行情数组。
   *
   * ⚠️ 缓存路径返回的条目带 `stale: true`，**不得**被当作新数据持久化。
   * 新代码请用 {@link fetchTencentQuotesWithMeta}。
   */
  private async fetchTencentQuotes(symbols: string[]): Promise<RawQuoteData[]> {
    const { quotes } = await this.fetchTencentQuotesWithMeta(symbols);
    return quotes;
  }

  /**
   * 从腾讯API获取K线数据（**不复权**口径）
   *
   * ## 口径：为什么不复权（P0-QFQ 根因）
   * 本库 `daily_quotes` 存的是**不复权价**（实测 601390.SH 2026-09-24 收 4.25、
   * 2026-09-30 收 4.33，与腾讯 newfqkline 不复权一致；库内**无一行**等于前复权值）。
   * 而旧实现请求 `...,qfq`（前复权）——除权除息日之前的整段历史都会被写成前复权价，
   * 与库内既有口径不一致，导致同一只股票的历史序列在除权日「跳变」、收益率算错。
   * 故此处 `fq` 位**留空**（腾讯约定：空 = 不复权）。
   *
   * ## 端点降级
   * 逐个尝试 {@link KLINE_ENDPOINTS}，任一成功即返回；WAF 拦截页（HTML/501）
   * 同样视为该端点失败继续降级。全部失败才抛错——**绝不返回空数组冒充成功**。
   */
  private async fetchTencentKLine(symbol: string, days: number): Promise<KLineBatch> {
    const tencentSymbol = this.toTencentSymbol(symbol);
    // 末位 fq 留空 = 不复权（切勿填 qfq/hfq，否则与本库口径冲突）
    const param = `${tencentSymbol},day,,,${days},`;

    const failures: string[] = [];

    for (const url of KLINE_ENDPOINTS) {
      try {
        const response = await axios.get(url, {
          params: { param },
          timeout: 15000,
          headers: {
            'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
            'Referer': 'https://finance.qq.com',
          },
        });

        // 腾讯 WAF 拦截会返回 HTTP 200 + HTML 页面（实测老 fqkline 路径为 501 + HTML）。
        // 若不识别，`parseKLineResponse` 会静默返回空数组 → 上层误判「同步成功但0 条」。
        const body = response?.data;
        if (typeof body === 'string' || body?.code !== 0) {
          throw new Error(
            `响应非预期 code=${body?.code} data=${typeof body === 'string' ? body.slice(0, 80) : 'object'}`,
          );
        }

        const parsed = this.parseKLineResponse(body, symbol);
        if (!parsed.rows.length) {
          throw new Error(`无可用K线（非法日期 ${parsed.badDates} 行，字段异常 ${parsed.badFields} 行，日期重复 ${parsed.duplicates} 行）`);
        }
        return parsed;
      } catch (error) {
        const msg = collectionError(error);
        failures.push(`${new URL(url).host}: ${msg}`);
        console.warn(`[DataSync] K线端点失败，降级重试 (${new URL(url).host}): ${msg}`);
      }
    }

    throw new Error(`K线全部端点失败: ${failures.join(' | ')}`);
  }

  /**
   * 解析腾讯实时行情响应
   */
  private parseTencentResponse(raw: string): RawQuoteData[] {
    const quotes: RawQuoteData[] = [];
    const lines = raw.split('\n').filter(line => line.trim());

    for (const line of lines) {
      let rawSymbol = '';
      try {
        /**
         * 匹配时**捕获响应 key**（如 `sh000001`），因为它是上游给出的、
         * 唯一无歧义的交易所归属信息。
         *
         * 为什么必须用它（P0-IDXBLEED）：`parts[2]` 只有 6 位数字代码，而
         * **指数与个股共用数字代码**——`sh000001`(上证指数) 与
         * `sz000001`(平安银行) 的 parts[2] 都是 '000001'。若再按数字前缀反推
         * 交易所，`000001` 以 `0` 开头会被判成 SZ，于是**上证指数点位被写进
         * 「000001.SZ 平安银行」那一行**。
         * 实测：平安银行曾出现 close=4068.57，恰为上证指数同日收盘点位。
         */
        const match = line.match(/v_(\w+)="(.+)"/);
        if (!match) continue;

        const respSymbol = match[1];
        const parts = match[2].split('~');
        if (parts.length < 45) continue;

        rawSymbol = parts[2];
        if (/^(sh|sz|bj)\d{6}$/.test(respSymbol) && respSymbol.slice(2) !== rawSymbol) {
          throw Error('交易所响应标识和证券代码不一致');
        }
        // 交易所归属优先取响应 key 前缀（sh/sz/bj），仅当 key 无前缀时才退回数字推断
        const market = this.marketFromResponseKey(respSymbol) ?? this.getMarketFromSymbol(rawSymbol);
        if (market === 'UNKNOWN') continue;

        const v = (idx: number) => { const x = parseFloat(parts[idx]); return Number.isFinite(x) ? x : 0; };

        /**
         * 解析上游标注的真实成交交易日（`parts[30]`，形如 `20261008161457`）。
         *
         * 该字段是**交易所本地时间**，无需再做时区换算（末尾 6 位是时分秒）。
         * 解析失败返回 null —— 调用方必须据此跳过写库，绝不允许退回本地时钟。
         */
        const rawSession = parts[30] ?? '';
        const m = /^(\d{4})(\d{2})(\d{2})\d{6}$/.exec(rawSession.trim());
        const sessionDate = m ? `${m[1]}-${m[2]}-${m[3]}` : null;

        // 上游没给 session 时间戳 → 无法确证这批数据属于哪个交易日。
        // 此时若仍按本地时钟写库，就会重新制造 P0-SMEARED 抹布行，故直接跳过。
        if (sessionDate === null) {
          console.warn(
            `[DataSync] ${rawSymbol} 上游未返回可解析的 session 时间戳（parts[30]=${JSON.stringify(rawSession)}），` +
              '跳过写入以免把非交易日数据写成行情',
          );
          continue;
        }

        const currentPrice = v(3);
        const prevClose = v(4);
        const change = currentPrice - prevClose;
        const changePct = v(32);
        const finalChangePct = Number.isFinite(changePct) ? changePct :
          (prevClose > 0 ? (change / prevClose) * 100 : 0);

        const openPrice = v(5);
        // ── P1-E 成交量单位归一：68 前缀（科创板）上游是「股」，÷100 存「手」；其余本就是「手」──
        // rawVolume 保留上游原值，仅供下方 P0-STALEPX 零成交判据使用（不改变守卫语义）。
        const rawVolume = v(6);
        const volume = normalizeVolumeToLots(rawVolume, rawSymbol);

        // ── P0-STALEPX 守卫：当日零成交的标的没有行情，不写这一行 ──
        // 退市 / 长期停牌标的，腾讯实时接口仍会返回一行数据：开盘价与成交量都是 0，
        // 价格是「最后一次已知收盘价」的陈旧值，但 `parts[30]` 给的session
        // 时间戳却是**当天**（实测 600005 已退市，parts[30]=20261008090000）。
        // 于是上面的交易日守卫会放行，把陈旧价当成当天行情写进 daily_quotes
        // （实测 476 只标的 / 21558 行）。
        //
        // 判据用 open 与 volume **两个**字段：任一为 0 都说明当天没有真实成交，
        // 这时开盘价与成交量根本无从取值。缺行= 数据缺失，是诚实的；
        // 写陈旧价 + 0 开盘价则会让「最新价」变成假数据。
        if (openPrice === 0 || rawVolume === 0) {
          continue;
        }

        quotes.push({
          symbol: `${rawSymbol}.${market}`,
          name: parts[1],
          currentPrice,
          openPrice,
          highPrice: v(33) || currentPrice,
          lowPrice: v(34) || currentPrice,
          prevClose,
          volume,
          // ⚠️ 这里是**上游原值（万元）**，不要在这里乘 WAN_TO_YUAN！
          // 万元→元的换算只允许发生在**持久化侧**（syncRealtimeQuotes 的
          // `quote.turnover * WAN_TO_YUAN`）。历史上曾两处都乘，导致 turnover
          // 被放大 1e4 倍（实测 r=turnover/(close×volume) 从 ~100 变成 ~1e6）。
          // 单一转换点是 turnoverUnit.ts 立此常量的目的。
          turnover: v(37),
          change,
          changePercent: finalChangePct,
          amplitude: v(43),
          turnoverRate: v(38),
          peRatio: (() => { const v = parseFloat(parts[39]); return Number.isFinite(v) ? v : undefined; })(),
          pbRatio: (() => { const v = parseFloat(parts[46]); return Number.isFinite(v) ? v : undefined; })(),
          marketCap: (() => { const v = parseFloat(parts[45]); return Number.isFinite(v) ? v * 10000 : undefined; })(),
          circulatingMarketCap: (() => { const v = parseFloat(parts[44]); return Number.isFinite(v) ? v * 10000 : undefined; })(),
          bidPrice1: (() => { const v = parseFloat(parts[9]); return Number.isFinite(v) ? v : undefined; })(),
          askPrice1: (() => { const v = parseFloat(parts[19]); return Number.isFinite(v) ? v : undefined; })(),
          timestamp: Date.now(),
          sessionDate,
          source: 'tencent',
        });
      } catch (error) {
        console.warn(`[DataSync] 行情解析失败: ${rawSymbol || 'unknown'}`, error instanceof Error ? error.message : error);
      }
    }

    return quotes;
  }

  /**
   * 解析K线响应（腾讯 `newfqkline`）
   *
   * ## 日期真源（P0-QFQ）
   * 是响应数组的 **`item[0]`**（形如 `"2026-09-30"`），它本来就是上游给的真实交易日。
   *
   * **不要用 `parts[30]`** —— 那是腾讯**实时行情**接口（`qt` 行情串）的字段，
   * K 线响应里根本没有这回事。它只在 {@link parseTencentResponse} 里成立。
   *
   * 非法日期（脏数据/结构变化）一律**丢弃该行**，绝不退回本地时钟。
   *
   * ## 字段下标（实测 newfqkline，勿凭记忆改动）
   * ```
   * 0=日期  1=开  2=收  3=高  4=低  5=成交量(科创板 68 前缀=股，其余=手；经 normalizeVolumeToLots 统一为手)
   * 6=除权信息**对象**（除权日才有内容，其余为 {}）← 不是数字，别喂parseFloat
   * 7=换手率%   8=成交额(万元)
   * ```
   * 旧实现把 index 6喂给 `parseFloat` → NaN → 成交额恒为 0（P0-QFQ 附带缺陷）。
   */
  private parseKLineResponse(data: any, symbol: string): KLineBatch {
    const batch: KLineBatch = { rows: [], badDates: 0, badFields: 0, duplicates: 0 };
    const stock = data?.data?.[this.toTencentSymbol(symbol)] ?? data?.data?.[symbol];
    // 只接受不复权 day，禁止把 qfqday 混进不复权库。
    if (!Array.isArray(stock?.day)) return batch;
    // 同一交易日有多个候选时整日拒收，不按上游顺序选取其中一条。
    const counts = new Map<string, number>();
    for (const item of stock.day) {
      if (!Array.isArray(item) || typeof item[0] !== 'string') continue;
      const day = item[0].trim();
      counts.set(day, (counts.get(day) ?? 0) + 1);
    }
    for (const item of stock.day) {
      if (!Array.isArray(item)) {
        batch.badFields++;
        continue;
      }
      const tradeDate = typeof item[0] === 'string' ? item[0].trim() : '';
      try {
        sessionDateToLocalNoon(tradeDate);
      } catch {
        batch.badDates++;
        continue;
      }
      if (counts.get(tradeDate) !== 1) {
        batch.duplicates++;
        continue;
      }
      // 缺失、空串和只含数字前缀的字段不可作为真实零或有效数字写库。
      const values = [1, 2, 3, 4, 5, 7, 8].map(i => {
        const v = item[i];
        if (typeof v !== 'string' && typeof v !== 'number') return NaN;
        const text = String(v).trim();
        // 四价存 NUMERIC(10,2)，不能用被数据库舍入前的值推算涨跌。
        if (i <= 4) return /^\d+(?:\.\d{1,2}0*)?$/.test(text) && Number(text) < 1e8 ? Number(text) : NaN;
        return /^\d+(?:\.\d+)?$/.test(text) ? Number(text) : NaN;
      });
      if (!values.every(v => Number.isFinite(v) && v >= 0)) {
        batch.badFields++;
        continue;
      }
      const [openPrice, closePrice, highPrice, lowPrice, volume, turnoverRate, turnoverWan] = values;
      // 成交额单位：上游万元 → 本库元（daily_quotes.turnover 与实时行情路径同口径）
      //
      // ⚠️ 口径对齐（实测 6 只标的，2026-10-08）：
      // 实时路径 `parts[37]` = round(K线 idx8)，即**先把万元四舍五入到整数万元**再 ×10000。
      // 库内既有 turnover_rate/turnover 全部沿用该口径（psql 逐值核对 6/6 命中）。
      //   600519 idx8=314541.32 → round=314541 → 库内 3,145,410,000.00✓
      //   000002 idx8=304890.64 → round=304891 → 库内 3,048,910,000.00 ✓
      // 若直接用 idx8×10000（不取整），与库内最多差 3800 元（同一天同一标的两个值）。
      // 故这里必须先 round，保持与实时路径**逐位一致**。
      batch.rows.push({
        symbol, tradeDate, openPrice, closePrice, highPrice, lowPrice, turnoverRate,
        volume: normalizeVolumeToLots(volume, symbol),
        turnover: Math.round(turnoverWan) * WAN_TO_YUAN,
        exDividend: parseExDividend(item[6]),
      });
    }
    batch.rows.sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));
    return batch;
  }

  /**
   * 从腾讯响应的 key 提取交易所（`sh000001` → `SH`）。
   *
   * 这是**唯一无歧义**的交易所来源：数字代码本身无法区分交易所
   * （`000001` 既是上证指数代码、也是平安银行代码），而 key 前缀由上游明确给出。
   *
   * @returns `SH` / `SZ` / `BJ`；key 无交易所前缀时返回 null（交由调用方退回数字推断）
   */
  private marketFromResponseKey(respSymbol: string): string | null {
    const m = /^(sh|sz|bj)/i.exec(respSymbol.trim());
    if (!m) return null;
    return m[1].toUpperCase();
  }

  private toTencentSymbol(symbol: string): string {
    const canonical = /^(\d{6})\.(SZ|SH|BJ)$/i.exec(symbol);
    if(canonical)return canonical[2].toLowerCase() + canonical[1];
    if(/^(sh|sz|bj)\d{6}$/i.test(symbol))return symbol.toLowerCase();
    const code = symbol.replace(/\.(SZ|SH|BJ)$/i, '');
    if (code.startsWith('6') || code.startsWith('9')) {
      return `sh${code}`;
    }
    return `sz${code}`;
  }

  /**
   * 符号**规范化**（唯一比较键）：把腾讯格式与 DB 格式归一到同一个键。
   *
   * - `^(sh|sz|bj)(\d{6})$`（不分大小写）→ `${code}.${MARKET}`，如 `sh600000` → `600000.SH`
   * - `^(\d{6})\.(SZ|SH|BJ)$`（不分大小写）→ 原样大写，如 `600000.sh` → `600000.SH`
   * - 其他无法识别的写法 → **原样小写**返回（不抛错、不猜交易所）
   *
   * ## 为什么必须保留交易所归属（P0-IDXBLEED）
   * `sh000001`（上证指数）与 `sz000001`（平安银行）的 6 位数字代码完全相同。
   * 若只比数字（或用 `getMarketFromSymbol` 按数字前缀反推），指数点位就会被
   * 匹配到个股那一行 —— 实测曾出现平安银行 close=4068.57（= 上证指数收盘点位）。
   * 故规范化**绝不能丢掉 key 前缀给出的交易所**，只做「格式归一」，不做「交易所推断」。
   */
  private toCanonicalSymbol(symbol: string): string {
    const s = (symbol ?? '').trim();

    const prefixed = /^(sh|sz|bj)(\d{6})$/i.exec(s);
    if (prefixed) return `${prefixed[2]}.${prefixed[1].toUpperCase()}`;

    const suffixed = /^(\d{6})\.(sz|sh|bj)$/i.exec(s);
    if (suffixed) return `${suffixed[1]}.${suffixed[2].toUpperCase()}`;

    return s.toLowerCase();
  }

  /**
   * 从股票代码获取市场
   */
  private getMarketFromSymbol(symbol: string): string {
    const code = symbol.replace(/\.(SZ|SH|BJ)$/i, '');
    if (code.startsWith('6') || code.startsWith('9')) return 'SH';
    if (code.startsWith('0') || code.startsWith('3')) return 'SZ';
    if (code.startsWith('8') || code.startsWith('4')) return 'BJ';
    return 'UNKNOWN';
  }

  /**
   * 获取默认股票列表
   */
  /**
   * 行情同步兜底符号表（仅在内存库股票数 < 100 时启用）
   * 含主要指数（sh/sz 开头）+ 蓝筹，用于拉取行情；不写入 stocks 表。
   * 抽为命名常量，避免在方法体内散落魔法数组。
   */
  private static readonly DEFAULT_FALLBACK_SYMBOLS: string[] = [
    // 三大指数
    'sh000001', 'sh000300', 'sh000905', 'sz399001', 'sz399006',
    // 银行
    'sh600036', 'sh601398', 'sh601288', 'sh601166', 'sh600000', 'sh601818', 'sh600015', 'sh601328',
    // 白酒/消费
    'sh600519', 'sz000858', 'sz000568', 'sh600809', 'sz002304', 'sh603369', 'sz000596', 'sz000799',
    // 新能源/汽车
    'sz002594', 'sz300750', 'sz002475', 'sz300014', 'sz300274', 'sz002126', 'sz300037',
    // 医药
    'sh600276', 'sz300015', 'sz002422', 'sz300003', 'sh600196', 'sz002007', 'sz300347', 'sh600763',
    // 科技/半导体
    'sh688981', 'sz300059', 'sh688036', 'sz002230', 'sz300496', 'sz002049', 'sz300782', 'sh688008',
    // 地产/建筑
    'sz000002', 'sz000069', 'sh600048', 'sz001979', 'sh600383', 'sz000031',
    // 保险/证券
    'sh601318', 'sh601601', 'sh600030', 'sh601688', 'sh601211', 'sz000776', 'sh600837',
    // 钢铁/有色
    'sh600019', 'sz000709', 'sh601899', 'sh600362', 'sz002460', 'sh601600', 'sh600547',
    // 石油/化工
    'sh600028', 'sh601857', 'sh600309', 'sz000338', 'sh600585', 'sz002493', 'sz000830',
    // 电力/公用
    'sh600900', 'sh601985', 'sh600886', 'sz000027', 'sh600023', 'sh601669',
    // 家电/制造
    'sz000651', 'sz000333', 'sz002032', 'sz002508', 'sh600690', 'sz000921',
    // 通信/传媒
    'sh601888', 'sz002153', 'sz300122', 'sz002602', 'sz300413', 'sz002555', 'sz300027',
    // 农业/食品
    'sz002714', 'sz002352', 'sh600887', 'sz000895', 'sz002311', 'sz002157',
    // 交通运输
    'sh601111', 'sh600009', 'sh601006', 'sz000089', 'sh600115', 'sh601872',
    // 其他蓝筹
    'sh600703', 'sh601012', 'sh601919', 'sh600588', 'sz002241', 'sz000725', 'sz002466',
  ];

  private async getDefaultSymbols(): Promise<string[]> {
    if (db.connection?.client?.config?.client === 'pg') {
      const {equities} = await import('./closeStore');
      return (await equities(db.connection)).map(stock => stock.key);
    }
    // 尝试从数据库获取所有活跃股票
    try {
      const memDb = getInMemoryDb();
      const stocks = (memDb as any).stocks;
      if (stocks && stocks.length > 100) {
        return stocks
          .filter((s: any) => s.isActive !== false)
          .map((s: any) => this.toTencentSymbol(s.symbol));
      }
    } catch (error) {
      console.warn('[DataSync] 无法从数据库获取股票列表，使用默认列表');
    }

    return DataSyncService.DEFAULT_FALLBACK_SYMBOLS;
  }

  /**
   * 数组分批
   */
  private chunk<T>(arr: T[], size: number): T[][] {
    const result: T[][] = [];
    for (let i = 0; i < arr.length; i += size) {
      result.push(arr.slice(i, i + size));
    }
    return result;
  }

  /**
   * 延迟
   */
  private delay(ms: number): Promise<void> {
    return new Promise(resolve => setTimeout(resolve, ms));
  }
}

// 单例导出
export const dataSyncService = new DataSyncService();
