// 与组合页一样只读取当前账号的首个持久化组合。无持仓或行情不可用时明确降级。
import { getServerUserId } from '../utils/serverIdentity';
import { Router, Request, Response } from 'express';
import { isTradingDay, toDateString } from '../utils/tradingCalendar';
import { analyzeQuoteContinuity, type QuoteContinuityResult } from '../utils/quoteContinuity';
import { asyncHandler } from '../utils/apiResponse';
import { getDb } from '../db/dbFactory';
import { getDefaultPortfolio } from './portfolio';
import { authMiddleware } from '../middleware/auth';

const router = Router();

// 鉴权口径（S4 强制鉴权）：本路由所有端点先过 authMiddleware，无/无效 Bearer token
// 一律 401（此前因用户体系未启用曾临时用 optionalAuthMiddleware 放行，S4 已切回）。
// 必须保留 '/risk-center' 路径收敛写法：本路由挂在 '/api' 前缀下，
// 若写 router.use(middleware)（无路径），会误伤挂载在其后的其它 /api 子路由。
router.use('/risk-center', authMiddleware);

const TRADING_DAYS = 252;

// 仅对同一连续交易日段计算收益，不能按数组下标拼接跨缺口报价。
function dateRange(from: string, to: string): string[] {
  const dates: string[] = [];
  const cursor = new Date(`${from}T00:00:00Z`);
  const end = new Date(`${to}T00:00:00Z`);
  while (cursor <= end) {
    const date = cursor.toISOString().slice(0, 10);
    if (isTradingDay(date)) dates.push(date);
    cursor.setUTCDate(cursor.getUTCDate() + 1);
  }
  return dates;
}

async function commonReturns(symbols: string[], asOf: string): Promise<{ days: string[]; returns: (symbol: string) => number[]; continuity: QuoteContinuityResult }> {
  const db = getDb();
  const rows = await db.connection('daily_quotes as q')
    .join('stocks as s','s.id','q.stock_id')
    .whereIn('s.symbol',symbols).where('q.trade_date','<=',asOf)
    .whereIn('q.trade_date',db.connection('daily_quotes').distinct('trade_date')
      .where('trade_date','<=',asOf).orderBy('trade_date','desc').limit(TRADING_DAYS + 1))
    .select('q.trade_date','q.close_price','s.symbol').orderBy('q.trade_date','asc');
  const points = rows.map((row: { symbol: string; trade_date: Date | string; close_price: unknown }) => ({
    symbol: row.symbol,
    date: toDateString(row.trade_date),
    value: Number(row.close_price),
  }));
  const observedDates = points.map((point: { date: string }) => point.date).sort();
  const firstDate = observedDates[0] ?? asOf;
  const continuity = analyzeQuoteContinuity({ symbols, points, tradingDays: dateRange(firstDate, asOf) });
  const latestSegment = continuity.segments.at(-1);
  const days = latestSegment?.dates ?? [];
  const byDay = new Map<string, Map<string, number>>();
  for (const point of points) {
    if (!days.includes(point.date) || !Number.isFinite(point.value) || point.value < 0) continue;
    const prices = byDay.get(point.date) ?? new Map<string, number>();
    prices.set(point.symbol, point.value);
    byDay.set(point.date, prices);
  }
  const intervals = days.slice(1);
  const returns = (symbol: string) => intervals.map((day, index) =>
    byDay.get(day)!.get(symbol)! / byDay.get(days[index])!.get(symbol)! - 1);
  return { days, returns, continuity };
}

router.get('/risk-center/portfolio', asyncHandler(async (_req: Request, res: Response) => {
  try {
    const positions = await getDefaultPortfolio(getServerUserId(_req));
    if (!positions || positions.length === 0) {
      // 诚实契约：顶层与 data 内**同时**标 unavailable（此前只有 data 内有，
      // 顶层缺失，前端按顶层判定时会误判为有数据——qa 蜂群 P2-⑨ 同类问题）。
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.status(200).json({
        success: true,
        dataSource: 'unavailable',
        data: {
          holdings: [],
          dataSource: 'unavailable',
          notes: '组合风控：当前账号没有可核对的持久化持仓。',
        },
        timestamp: new Date().toISOString(),
      });
      return;
    }

    const asOf = positions[0].quoteDate;
    const series = asOf && positions.every(p => p.quoteDate === asOf && p.currentPrice !== null)
      ? await commonReturns(positions.map(p => p.symbol), asOf) : null;
    const candidate = series && series.days.length >= 3 && series.days.at(-1) === asOf
      ? positions.map(({symbol,name,quantity,costPrice,currentPrice}) =>
          ({symbol,name,quantity,costPrice,currentPrice,returns:series.returns(symbol)}))
      : [];
    const withReturns = candidate.length > 0 && candidate.every((holding) => holding.returns.every(Number.isFinite))
      ? candidate : [];
    const ds = withReturns.length ? 'real' : 'partial';
    // 顶层与 data 内同标（qa P2-⑩ 同类：顶层不得缺 dataSource）
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.status(200).json({
      success: true,
      dataSource: ds,
      data: {
        holdings: withReturns,
        priceDates: series?.days ?? [],
        continuity: series?.continuity ?? { days: [], segments: [], gaps: [] },
        dataSource: ds,
        notes: withReturns.length
          ? '持仓由用户经鉴权接口自行录入，收益仅按同一连续交易日段计算'
          : series?.continuity?.gaps.length
            ? `持仓历史存在${series.continuity.gaps.length}个交易日缺口，已停止跨缺口风险汇总`
            : '持仓存在，但有标的缺少当日价格或历史收益数据，未汇总风险',
      },
      timestamp: new Date().toISOString(),
    });
  } catch (e) {
    // 顶层与 data 内同标 unavailable；error 改中文说明，不透传上游细节
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.status(200).json({
      success: false,
      dataSource: 'unavailable',
      data: { holdings: [], dataSource: 'unavailable' },
      error: '组合风控计算失败',
      timestamp: new Date().toISOString(),
    });
  }
}));

export default router;
