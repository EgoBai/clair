/**
 * A股行情分析网站 - 后端应用入口
 * 集成所有模块：API路由、WebSocket、数据同步
 * 已集成：限流、输入验证、安全头、压缩
 */

import express from 'express';
import helmet from 'helmet';
import compression from 'compression';
import { corsMiddleware, corsStatusEndpoint } from './middleware/corsConfig';
import { createServer } from 'http';
import { initDatabase, db, getDb, isMemoryMode, getDbStatus, deriveHealthContract, resolveStockCount } from './db/dbFactory';
import { isFabricatedQuoteRefusalActive } from './db/FabricatedDataRefusedError';
import { InMemoryDatabase } from './db/InMemoryDatabase';
import { createLogger } from './utils/logger';
// db is a lazy proxy, initialized via initDatabase()
const log = createLogger('App');
import stockRouter from './api/stock';
import valuationRouter from './api/valuation';
import indicatorRouter from './api/indicators';
import sectorRouter from './api/sectors';
import sectorMultidimRouter from './api/sector-multidim';
import sectorMultidimV2Router from './api/sector-multidim-v2';
import sectorMultidimV3Router from './api/sector-multidim-v3';
import industriesRouter from './api/industries';
import fundFlowRouter from './api/fund-flow';
import watchlistRouter from './api/watchlist';
import alertRouter from './api/alerts';
import screenerRouter from './api/screener';
import advancedScreenerRouter from './api/advanced-screener';
import backtestRouter from './api/backtest-routes';
import portfolioRouter from './api/portfolio';
import newsRouter from './api/news';
import socialRouter from './api/social';
import aiAnalysisRouter from './api/ai-analysis';
import financialsRouter from './api/financials';
import stockCompareRouter from './api/stock-compare';
import sectorAnalysisRouter from './api/sector-analysis';
import userRouter from './api/user';
import performanceRouter from './api/performance';
import marginRouter from './api/margin';
import topTradersRouter from './api/topTraders';
import blockTradesRouter from './api/block-trades';
import lockupSharesRouter from './api/lockup-shares';
import aiStockSelectionRouter from './api/ai-stock-selection';
import multiSignalRouter from './api/multi-signal';
import dailyBriefingRouter from './api/daily-briefing';
import aiChatRouter from './api/ai-chat';
import aiStrategyRouter from './api/ai-strategy';
import etfRouter from './api/etf';
import hkConnectRouter from './api/hkConnect';
import macroRouter from './api/macro';
import northBoundRouter from './api/northBound';
import eventCalendarRouter from './api/eventCalendar';
import riskCenterRouter from './api/risk-center';
import apiDocsRouter from './api/api-docs';
import breadthRouter from './api/breadth';
import marketRouter from './api/market';
import divergenceRouter from './api/divergence';
import notificationsRouter from './api/notifications';
import historyRouter from './api/history';
import strategyTemplatesRouter from './api/strategy-templates';
import analyticsRouter from './api/analytics';
import aiFilterRouter from './api/ai-filter';
import aiGemsRouter from './api/ai-gems';
import industryChainRouter from './api/industryChain';
import industryAlertsRouter from './api/industry-alerts';
import aiInvestmentNoteRouter from './api/ai-investment-note';
import aiMarketPulseRouter from './api/ai-market-pulse';
import factorRouter from './api/factors';
import futureValueRouter from './routes/futureValue';
import { wsService } from './websocket/server';
import { collectionError } from './data-sync/collectionError';
import { dataSyncService, type SyncResult } from './data-sync/DataSyncService';
import { aiRateLimit, apiRateLimit, syncRateLimit, tokenRefreshRateLimit } from './middleware/rateLimit';
import { csrfTokenEndpoint } from './middleware/csrf';
import { enhancedSecurityHeaders } from './middleware/securityHeaders';

// 单一版本真源：历史教训 —— /health 硬编码 '1.4.0' 而 / 硬编码 '1.7.0'（第 #41 项），
// 同一进程对外自报两个版本号，监控/告警与前端版本比对全部失效。
// 任何一处再出现字面量版本号，都属于「令牌/常量双真源」回归。
const APP_VERSION = '1.7.0';

// ==================== 构建信息（版本一致性校验的单一真源）====================
// 背景（P0-VER）：仓库长期存在「前端每次 push main 自动上线、后端无任何部署路径」
// 的不对称（deploy.yml 无条件触发只发 frontend/，deploy-worker.yml 仅 clair-worker/** 变更才触发），
// 于是线上跑的 backend 可能是任意老版本，而 /health 从不暴露 commit，事后无法判定。
// 制度性解法：让部署实例自报 commit，部署后烟测拿它与期望值比对。
//
// 诚实红线（不可放宽）：
//   1. commit 只从环境变量读取，**取不到就是 null，绝不伪造一个看起来真实的 sha**。
//      一个假 sha 比没有 sha 危险得多——它会让版本校验门禁永远显示"通过"。
//   2. 非 sha 形状的值（空串 / 'unknown' / 占位符 / 任意脏字符串）一律视为"未注入"。
//   3. buildTime 同理：未注入为 null，不用进程启动时间冒充"构建时间"。
//      进程启动时间另行以 startedAt 如实暴露（那是可核验的事实，不是构建事实）。
const UNKNOWN_COMMIT = null;

function resolveBuildCommit(): string | null {
  const candidates = [
    process.env.GIT_COMMIT_SHA,
    process.env.BUILD_COMMIT,
    process.env.SOURCE_COMMIT,
    // Cloudflare Pages / Workers 会自动注入这两个；后端跑在 Pages Functions 上时也能用
    process.env.CF_PAGES_COMMIT_SHA,
    // Render 托管平台自动注入（render.yaml 定义的 clair-api web service）。
    // 注意：Render 官方变量名是 RENDER_GIT_COMMIT（无 _SHA 后缀）；早期按
    // RENDER_GIT_COMMIT_SHA 实现，导致线上 /health.build.commit 长期为 null。
    // 两个名字都接受，避免平台变量名差异再次静默失效。
    process.env.RENDER_GIT_COMMIT,
    process.env.RENDER_GIT_COMMIT_SHA,
    // 本机 / 自建 CI 的通用注入名
    process.env.GIT_COMMIT,
    process.env.VERCEL_GIT_COMMIT_SHA,
  ];
  for (const raw of candidates) {
    if (!raw) continue;
    const sha = raw.trim().toLowerCase();
    // 只接受 7–40 位十六进制 —— 即 git 对象名的合法形状
    if (/^[0-9a-f]{7,40}$/.test(sha)) return sha;
  }
  return UNKNOWN_COMMIT;
}

function resolveBuildTime(): string | null {
  const raw = (process.env.BUILD_TIME || process.env.BUILD_TIMESTAMP || '').trim();
  if (!raw) return null;
  // 支持两种注入形态：ISO 字符串，或 SOURCE_DATE_EPOCH 风格的秒级时间戳
  const asNumber = Number(raw);
  const date = Number.isFinite(asNumber) && /^\d+$/.test(raw)
    ? new Date(asNumber * 1000)
    : new Date(raw);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

const BUILD_COMMIT = resolveBuildCommit();
const BUILD_TIME = resolveBuildTime();
// 进程启动时间是可核验的事实（与 buildTime 语义不同，不可互相冒充）
const STARTED_AT = new Date().toISOString();

/** 构建信息快照。/health 与 /api/version 共用同一份，避免两处漂移。 */
function buildInfo() {
  return {
    /** git commit sha；未注入构建信息时为 null（绝不伪造） */
    commit: BUILD_COMMIT,
    /** commit 是否真实可得。false 时前端/烟测必须显示"未知"而非空白 */
    commitKnown: BUILD_COMMIT !== UNKNOWN_COMMIT,
    commitShort: BUILD_COMMIT ? BUILD_COMMIT.slice(0, 7) : null,
    /** 构建时间（ISO）；未注入为 null */
    buildTime: BUILD_TIME,
    /** 复用 app.ts 内唯一的 APP_VERSION 常量，不新造第二个版本常量 */
    appVersion: APP_VERSION,
    /** 进程启动时间（始终可得，与 buildTime 语义不同） */
    startedAt: STARTED_AT,
    nodeEnv: process.env.NODE_ENV || 'unknown',
    nodeVersion: process.version,
    service: 'clair-backend',
  };
}
import { performanceMonitor } from './middleware/performanceMonitor';
import { sanitizeInput } from './middleware/validation';
import { requestLogger } from './middleware/requestLogger';
import { asyncHandler, sendSuccess, sendConflict } from './utils/apiResponse';
import { AppError, ErrorCodes, globalErrorHandler, notFoundHandler } from './middleware/errorHandler';
import {
  handleTokenRefresh,
  authMiddleware,
  optionalAuthMiddleware,
  requireRole,
  type AuthenticatedRequest,
} from './middleware/auth';
import { apiCache } from './services/apiCache';

const app = express();
const PORT = parseInt(process.env.PORT || '3001', 10);
const httpServer = createServer(app);

// ==================== 反向代理信任（限流 key 正确性的前置条件）====================
// P0-限流雪崩：线上 backend 部署在 Render / nginx / 云负载均衡之后。不声明 trust proxy 时，
// Express 的 `req.ip` 恒为「直连对端」= 代理自身的内网地址，于是
//   rateLimit.ts:getClientKey 取到的 key 对**所有用户都相同**
// ⇒ 全体用户共用同一个「120 次/分」计数器，一个人把配额打满，全站用户同时 429 白屏。
// 这是「单个页面发了 120 个请求 → 其他路由全部 429」在**线上必然发生**的原因。
//
// 只信第 1 层代理：既能让 Express 按 X-Forwarded-For 解出真实客户端 IP，
// 又不会盲信客户端可自行伪造的多层 XFF 链（信任层数越多，越容易伪造来源 IP 绕过限流）。
// 该设置与 middleware/rateLimit.ts 的 getClientKey 是**成对契约**，不可单独回退任一方。
app.set('trust proxy', 1);

// ==================== 安全中间件 ====================
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
}));
app.use(enhancedSecurityHeaders());
app.use(corsMiddleware());
app.use(compression());
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// ==================== 限流 + 安全检查 + 性能监控 ====================
app.use(apiRateLimit);
app.use(sanitizeInput);
app.use(performanceMonitor.middleware());

// ==================== 结构化请求日志 ====================
app.use(requestLogger({
  skipPaths: ['/health', '/api/stats/cache'],
  slowThreshold: 1000,
  mediumThreshold: 500,
}));

// ==================== 构建信息端点（P0-VER）====================
// 必须挂在所有 `app.use('/api', xxxRouter)` **之前**：stockRouter 等存在 `/:symbol`
// 形式的通配路由，若版本端点注册在其后会被抢先匹配成「股票代码 version」。
app.get('/api/version', (_req, res) => {
  res.json(buildInfo());
});

// ==================== API 路由 ====================
// 首页核心路由 — 添加响应缓存 (市场数据 30s, 新闻 60s)
app.use('/api/market', apiCache.middleware({ ttl: 30 }) as import('express').RequestHandler);
app.use('/api/market', marketRouter);
app.use('/api/news', apiCache.middleware({ ttl: 60 }) as import('express').RequestHandler);

app.use('/api', stockRouter);
// P0-VALUATION：前端 ValuationPanel 恒请求 /api/valuation/:symbol，此前后端无此路由 →
// 个股详情「估值」tab 恒 404。新增端点只读 daily_quotes 的真实 pe/pb/market_cap，
// 不可得字段一律 null（不填 0），详见 api/valuation.ts。
app.use('/api', valuationRouter);
app.use('/api', indicatorRouter);
app.use('/api', sectorRouter);
app.use('/api', sectorMultidimRouter);
app.use('/api', sectorMultidimV2Router);
app.use('/api', sectorMultidimV3Router);
app.use('/api', industriesRouter);
app.use('/api', fundFlowRouter);
app.use('/api', watchlistRouter);
app.use('/api', alertRouter);
app.use('/api', screenerRouter);
app.use('/api', advancedScreenerRouter);
app.use('/api', backtestRouter);
app.use('/api', portfolioRouter);
app.use('/api', newsRouter);
app.use('/api', socialRouter);
app.use('/api/ai', optionalAuthMiddleware, aiRateLimit);
app.use('/api', aiAnalysisRouter);
app.use('/api', factorRouter);
app.use('/api', financialsRouter);
app.use('/api', stockCompareRouter);
app.use('/api', sectorAnalysisRouter);
app.use('/api', userRouter);
app.use('/api', performanceRouter);
app.use('/api', marginRouter);
// IP-18 清偿：龙虎榜路由（R0'-5）。此前 backend 从未挂载 /api/top-traders/*，
// 而前端 navGroups.ts:87「龙虎榜」入口 + routes/index.tsx:90 路由均已上线 →
// 页面恒 404 显示「暂无龙虎榜数据」。本挂载接东财真实源，诚实降级见该文件。
app.use('/api', topTradersRouter);
app.use('/api', blockTradesRouter);
app.use('/api', lockupSharesRouter);
app.use('/api', aiStockSelectionRouter);
app.use('/api', multiSignalRouter);
app.use('/api', dailyBriefingRouter);
app.use('/api', aiChatRouter);
app.use('/api', aiStrategyRouter);
app.use('/api/etf', etfRouter);
app.use('/api/hk-connect', hkConnectRouter);
app.use('/api/macro', macroRouter);
app.use('/api/north-bound', northBoundRouter);
app.use('/api', eventCalendarRouter);
app.use('/api', riskCenterRouter);
// 注意：breadthRouter 内部路由定义为 /current /sectors /history /mcclellan /cache-stats
// （不含 /breadth 前缀）。此前错误地挂在 '/api' 下，导致实际可用路径变成
// /api/current、/api/sectors，而前端 breadthService 与文档约定调用的是
// /api/breadth/current。这里改挂 '/api/breadth'，使路径契约一致。
app.use('/api/breadth', breadthRouter);
app.use('/api', divergenceRouter);
app.use('/api/notifications', notificationsRouter);
app.use('/api', historyRouter);
app.use('/api', strategyTemplatesRouter);
app.use('/api', analyticsRouter);
app.use('/api', aiFilterRouter);
app.use('/api', aiGemsRouter);
app.use('/api/industry-chains', industryChainRouter);
app.use('/api', industryAlertsRouter);
app.use('/api', aiInvestmentNoteRouter);
app.use('/api/ai', aiMarketPulseRouter);
app.use('/api', futureValueRouter);

// ==================== API 文档 ====================
app.use(apiDocsRouter);

// ==================== CSRF Token ====================
app.get('/api/csrf-token', csrfTokenEndpoint);

// ==================== Token 刷新端点 ====================
app.post('/api/auth/refresh', tokenRefreshRateLimit, asyncHandler(async (req, res) => handleTokenRefresh(req, res)));
app.post('/api/auth/logout', authMiddleware, asyncHandler(async (req, res) => {
  const { handleLogout } = await import('./middleware/auth');
  await handleLogout(req, res);
}));

// ==================== CORS 状态端点 ====================
app.get('/api/security/cors', corsStatusEndpoint);

// ==================== 搜索API ====================
import { searchAndSort, addSearchHistory, getSearchHistory } from './utils/search';
import { queryCache } from './utils/queryCache';

app.get('/api/search', optionalAuthMiddleware, asyncHandler(async (req, res) => {
  const q = (req.query.q as string || '').trim();
  const limit = parseInt(req.query.limit as string) || 20;

  if (!q) {
    return sendSuccess(res, { results: [], query: q });
  }

  let results: Array<{ id: number; symbol: string; name: string; market: string; industry?: string }> = [];

  if (isMemoryMode()) {
    const inMemDb = getDb() as unknown as InMemoryDatabase;
    results = inMemDb.searchStocks(q, limit);
  } else {
    try {
      const qLower = q.toLowerCase();
      // 先尝试精确匹配
      results = await (getDb().connection as any)('stocks')
        .where('is_active', true)
        .andWhere(function(this: any) {
          this.whereILike('symbol', `%${q}%`)
            .orWhereILike('code', `%${q}%`)
            .orWhereILike('name', `%${q}%`)
            .orWhereILike('industry', `%${q}%`);
        })
        .select('id', 'symbol', 'name', 'market', 'industry')
        .orderByRaw(`
          CASE
            WHEN LOWER(symbol) = ? THEN 0
            WHEN LOWER(symbol) LIKE ? THEN 1
            WHEN LOWER(name) = ? THEN 2
            WHEN LOWER(name) LIKE ? THEN 3
            ELSE 4
          END
        `, [qLower, `${qLower}%`, qLower, `${qLower}%`])
        .limit(limit);

      // 如果精确匹配无结果，尝试逐字模糊匹配
      if (results.length === 0 && q.length >= 2) {
        // 安全修复（2026-12-13）：原实现用字符串拼接构造条件
        //   chars.map(c => `name ILIKE '%${c}%'`).join(' AND ') → andWhereRaw(likeConditions)
        // q 来自 req.query.q 且逐字符拼接，而 sanitizeInput 的黑名单不含单引号，
        // 可用 `'` 闭合后注入 OR 永真条件。改为 knex 参数化绑定。
        const chars = q.split('');
        const likeBindings = chars.map((c) => `%${c}%`);
        results = await (getDb().connection as any)('stocks')
          .where('is_active', true)
          .andWhere(function (this: any) {
            // 每个字符一条参数化 ILIKE，条件之间 AND（语义与原实现一致）
            for (const pattern of likeBindings) {
              this.andWhere('name', 'ilike', pattern);
            }
          })
          .select('id', 'symbol', 'name', 'market', 'industry')
          .orderByRaw(`
            CASE
              WHEN LOWER(name) LIKE ? THEN 0
              ELSE 1
            END
          `, [`${qLower}%`])
          .limit(limit);
      }
    } catch (e) {
      log.warn('PG 搜索失败，降级 InMemoryDB:', { error: (e as Error).message });
      const inMemDb = getDb() as unknown as InMemoryDatabase;
      results = inMemDb.searchStocks(q, limit);
    }
  }

  const aReq = req as AuthenticatedRequest;
  if (aReq.userId) {
    addSearchHistory(aReq.userId, { query: q });
  }

  sendSuccess(res, { results, query: q, total: results.length });
}));

// 搜索历史（强鉴权：仅返回 JWT 当前登录用户历史，忽略 query.userId 防止 IDOR）
app.get('/api/search/history', authMiddleware, asyncHandler(async (req, res) => {
  const userId = (req as AuthenticatedRequest).userId!;
  const history = getSearchHistory(userId);
  sendSuccess(res, { history });
}));

// ==================== 缓存统计API ====================
app.get('/api/stats/cache', asyncHandler(async (_req, res) => {
  const stats = queryCache.getStats();
  const topCached = queryCache.getTopCached(5);
  sendSuccess(res, { ...stats, topCached });
}));

// ==================== 健康检查 ====================
app.get('/health', async (_req, res) => {
  try {
    const db = getDb();
    const health = await db.healthCheck();
    const dbStatus = getDbStatus();
    const wsStats = wsService.getSubscriptionStats();
    const poolStats = db.getPoolStats();
    const cacheStats = queryCache.getStats();

    // 诚实口径（2026-09-22）：内存库降级态下**不得**把 connected 报成 true。
    // InMemoryDatabase.healthCheck() 恒返回 healthy:true，那不是"PostgreSQL 连通"的证据——
    // 实测生产环境未配置 DATABASE_URL 时此处曾报 `connected: true`，是假话。
    const degraded = dbStatus.degraded;
    const refusalActive = isFabricatedQuoteRefusalActive();

    // 运维契约三字段（唯一真源见 dbFactory.deriveHealthContract）：
    //   dbType    : 'postgresql' | 'memory' —— 真正在服务的数据库类型
    //   degraded  : 是否处于降级态（内存库 = 降级）
    //   dataSource: 'real' | 'unavailable' —— 行情/估值类数据是否真实可得
    // 这三个字段是「PG 连不上 → 全站静默吐伪数据」这条红线的**唯一机器可观测出口**：
    // 降级时 dataSource='unavailable'，运维/探针一眼可判，不必翻日志。
    const contract = deriveHealthContract(dbStatus);
    // stockCount 如实化（2026-11-03）：原实现读 getDbStatus().stockCount，
    // 而该值在 PG 模式下恒为 -1（同步函数里查不了 count(*)），线上 /health 因此长期
    // 输出 `"stockCount": -1`——一个看起来像「股票数是负一」的哨兵值。
    // 现在改为真实查询（带 800ms 硬上限，见 dbFactory.resolveStockCount）；
    // 查不到就 null + stockCountAvailable:false + 中文原因，绝不回退 -1/0。
    const stockCountProbe = await resolveStockCount();

    res.json({
      status: degraded ? 'degraded' : health.healthy ? 'healthy' : 'unhealthy',
      // —— 运维契约三字段（顶层，便于 curl / 探针 / 监控直接读取）——
      dbType: contract.dbType,
      degraded: contract.degraded,
      dataSource: contract.dataSource,
      timestamp: new Date().toISOString(),
      version: APP_VERSION,
      // P0-VER：把构建信息挂到 /health，部署后烟测既可读 /api/version 也可退守读这里。
      // 与 /api/version 同源（同一个 buildInfo()），不存在两个真源。
      build: buildInfo(),
      database: {
        connected: degraded ? false : health.healthy,
        // database 块内的 dbType 与顶层契约同源同值（都是 deriveHealthContract 的产物），
        // 避免同一语义出现两种拼写/两个真源。
        dbType: contract.dbType,
        degraded: contract.degraded,
        // 降级态下二选一，且**必须**能区分：
        //   refusalActive=true      → 行情读方法抛 FabricatedDataRefusedError（诚实，端点返回 503 unavailable）
        //   fabricationAllowed=true → 逃生开关已打开：行情读方法返回诚实空态（省略键/空数组）而非抛错。
        //                             R0'-9 已删除 Math.random 伪造生成器，故此处不再存在「对外供给伪造行情」的语义。
        refusalActive: degraded ? refusalActive : false,
        fabricationAllowed: degraded ? !refusalActive : false,
        stockCount: stockCountProbe.stockCount,
        // 是否是可采信的真实计数。false 时 stockCount 为 null（不是 0、也不是 -1）。
        stockCountAvailable: stockCountProbe.stockCountAvailable,
        // 不可得时的中文原因（可得时不出现该键，避免噪音）
        ...(stockCountProbe.stockCountReason
          ? { stockCountReason: stockCountProbe.stockCountReason }
          : {}),
        latency: health.latency,
        pool: poolStats,
      },
      cache: {
        size: cacheStats.cacheSize,
        hitRate: (cacheStats.hitRate * 100).toFixed(1) + '%',
        slowQueries: cacheStats.slowQueries,
      },
      websocket: {
        connectedClients: wsStats.totalClients,
        activeSubscriptions: wsStats.totalSubscriptions,
      },
      dataSync: {
        isRunning: dataSyncService.isSyncing(),
      },
    });
  } catch (error) {
    res.status(503).json({
      status: 'unhealthy',
      timestamp: new Date().toISOString(),
      error: 'Health check failed',
      // 降级路径也必须能回答「你跑的是哪个 commit」——否则线上挂了就查不出版本。
      build: buildInfo(),
    });
  }
});

// ==================== 数据同步API（严格限流）====================
async function sendSyncResult(res: import('express').Response, run: () => Promise<SyncResult>, realtime = false) {
  try {
    const result = await run();
    if (!result.success || (realtime && result.auditWritten !== true)) {
      const message = realtime ? '实时行情或采集审计不完整' : 'K 线同步未全部完成';
      res.status(503).json({ success: false, dataSource: result.dataSource, data: result, message });
      return;
    }
    sendSuccess(res, result);
  } catch (error) {
    res.status(503).json({ success: false, dataSource: 'unavailable', message: collectionError(error) });
  }
}

app.post('/api/sync/realtime', authMiddleware, requireRole('admin'), syncRateLimit, asyncHandler(async (_req, res) => {
  if (dataSyncService.isSyncing()) {
    return sendConflict(res, '同步任务正在运行中');
  }
  await sendSyncResult(res, () => dataSyncService.syncRealtimeQuotes(), true);
}));

app.post('/api/sync/kline/:symbol', authMiddleware, requireRole('admin'), syncRateLimit, asyncHandler(async (req, res) => {
  const { symbol } = req.params;
  const days = parseInt(req.query.days as string) || 120;
  await sendSyncResult(res, () => dataSyncService.syncKLineData(symbol, days));
}));

// 同步状态查询
app.get('/api/sync/state', asyncHandler(async (_req, res) => {
  sendSuccess(res, dataSyncService.getSyncState());
}));

// 降级状态查询
app.get('/api/sync/degradation', asyncHandler(async (_req, res) => {
  sendSuccess(res, dataSyncService.getDegradationStatus());
}));

// 手动清除降级标记
app.post('/api/sync/degradation/clear', authMiddleware, requireRole('admin'), asyncHandler(async (_req, res) => {
  dataSyncService.clearDegradation();
  sendSuccess(res, { message: '降级标记已清除，恢复腾讯API调用' });
}));

// ==================== 根路径 ====================
app.get('/', (_req, res) => {
  res.json({
    service: 'A股行情分析网站 - 后端API',
    version: APP_VERSION,
    status: 'running',
    docs: {
      swaggerUI: '/api-docs',
      redoc: '/api-docs/redoc',
      openapiJson: '/api-docs/openapi.json',
      openapiYaml: '/api-docs/openapi.yaml',
      endpoints: '/api-docs/endpoints',
      info: '/api-docs/info',
    },
    endpoints: {
      health: '/health',
      version: '/api/version',
      stocks: '/api/stocks',
      indicators: '/api/indicators/:symbol',
      sectors: '/api/sectors',
      sectorAnalysis: '/api/sectors/analysis',
      fundFlow: '/api/fund-flow/:symbol',
      watchlist: '/api/watchlist',
      alerts: '/api/alerts',
      screener: '/api/screener/filter',
      advancedScreener: '/api/screener/advanced-filter',
      market: '/api/market',
      search: '/api/search',
      news: '/api/news',
      social: '/api/social/comments',
      aiAnalysis: '/api/ai/recommendations',
      aiStockSelection: '/api/ai/selection/recommendations',
      financials: '/api/financials/summary?symbol=',
      stockCompare: '/api/compare?symbols=',
      etf: '/api/etf/list',
      user: '/api/user/register | /api/user/login',
      performance: '/api/performance/overview',
      blockTrades: '/api/block-trades',
      shareholderChanges: '/api/shareholder-changes',
      lockupCalendar: '/api/lockup/calendar',
      aiDiagnose: '/api/ai/diagnose/:symbol',
      aiSectorRotation: '/api/ai/sector-rotation',
      aiAlertSuggestions: '/api/ai/alert-suggestions',
      breadth: '/api/breadth/current | /api/breadth/sectors | /api/breadth/history | /api/breadth/mcclellan',
      divergence: '/api/divergence/analyze | /api/divergence/rsi | /api/divergence/macd | /api/divergence/detect',
      notifications: '/api/notifications/user/:userId | POST /api/notifications',
      sync: {
        realtime: 'POST /api/sync/realtime',
        kline: 'POST /api/sync/kline/:symbol',
      },
    },
    websocket: `ws://localhost:${PORT}`,
  });
});

// ==================== 404 & 错误处理 ====================
app.use(notFoundHandler);
app.use(globalErrorHandler);

// ==================== WebSocket 初始化 ====================
wsService.initialize(httpServer);

// ==================== 导出供 index.ts 使用 ====================

// ==================== 导出供 index.ts 使用 ====================
export { app, httpServer };
