/**
 * 投资组合仅来源于经鉴权录入的持仓。本机使用账号分区存储。
 * 无库开发模式使用临时 Map，风控不读取临时持仓。
 */
import { Router, Request, Response } from 'express';
import { normalizeSymbol } from '../utils/symbolUtils';
import { toDateString } from '../utils/tradingCalendar';
import { db } from '../db/dbFactory';
import { validateQuery, validateBody, validateParams, schemas } from '../middleware/validation';
import { authMiddleware } from '../middleware/auth';

/**
 * 服务端身份隔离（S4 强制鉴权）
 *
 * 历史：用户体系未启用时前端 authToken 恒为 null，本地态曾用
 * optionalAuthMiddleware + 无 token 回落 'local-anonymous'。
 * S4 起已切强制鉴权，请求必须带有效 Bearer token（无 token 由 authMiddleware 直接 401）。
 * - ownerId = JWT sub（服务端解析，绝不信 req.body/req.query.userId）
 * - 组合只能被其 owner 读写；跨 owner 访问返回 404（不泄露存在性）
 */
import { assetStorage, readAsset, saveAssets, type Asset } from '../db/accountAssets';
import { getServerUserId as getOwnerId } from '../utils/serverIdentity';
import { requireRevision, revision } from '../utils/assetRevision';

function version(portfolio: PortfolioData) {
  return revision('portfolio', portfolio.ownerId, portfolio);
}

const router = Router();

// 鉴权口径（S4 强制鉴权）：本路由所有端点先过 authMiddleware，无/无效 Bearer token
// 一律 401；ownerId 只从服务端解析出的 JWT sub 取，绝不信任客户端传参。
// 必须保留 '/portfolio' 路径收敛写法：本路由挂在 '/api' 前缀下，
// 若写 router.use(middleware)（无路径），会误伤挂载于本路由之后的其它 /api 子路由。
router.use('/portfolio', authMiddleware);
// ==================== 类型 ====================

interface PortfolioPosition {
  id: number;
  portfolioId: number;
  symbol: string;
  name: string;
  quantity: number;
  costPrice: number;
  currentPrice: number | null;
  marketValue: number | null;
  costTotal: number;
  profit: number | null;
  profitPercent: number | null;
  weight: number | null;
  buyDate: string;
  notes: string;
  quoteDate: string | null;
}

interface RawPosition {
  symbol: string;
  name: string;
  quantity: number;
  costPrice: number;
  buyDate: string;
  notes: string;
}

interface PortfolioData {
  id: number;
  /** 服务端从 JWT sub 解析（强制鉴权后必有）；绝不接受客户端传值 */
  ownerId: string;
  name: string;
  description: string;
  cashBalance: number;
  positions: RawPosition[];
  createdAt: string;
}

const temporary = new Map<number, PortfolioData>();
let nextId = 1;
async function readPortfolios(owner: string) {
  const asset = await readAsset(owner, 'portfolio');
  if (!asset.persistent) return {asset, portfolios:temporary, sequence:nextId};
  const data = asset.payload as {items:PortfolioData[]; sequence:number} | undefined;
  if (data && (!Array.isArray(data.items) || data.items.some(p=>p.ownerId !== owner || !Array.isArray(p.positions))
    || !Number.isSafeInteger(data.sequence) || data.items.some(p=>p.id >= data.sequence)))
    throw Error('持仓资料无法核验');
  return {asset, portfolios:new Map((data?.items ?? []).map(p=>[p.id,p])), sequence:data?.sequence ?? 1};
}
interface PortfolioState { asset: Asset; portfolios: Map<number,PortfolioData>; sequence:number }
function portfolioState(res:Response): PortfolioState { return res.locals.portfolioState; }
async function persistPortfolio(res:Response) {
  const {asset,portfolios,sequence} = portfolioState(res);
  if (!asset.persistent) return true;
  return saveAssets(res,[{...asset, payload:{ items:[...portfolios.values()], sequence }}]);
}
router.use('/portfolio',async (req,res,next)=>{
  try {
    res.locals.portfolioState = await readPortfolios(getOwnerId(req));
    res.set('Cache-Control','private, no-store');
    res.set('X-Clair-Storage',portfolioState(res).asset.persistent ? 'postgres':'memory');
    next();
  } catch { res.status(503).json({success:false,error:'持仓存储不可用'}); }
});

// ==================== 获取投资组合列表 ====================

router.get('/portfolio', validateQuery(schemas.watchlistQuery), async (req: Request, res: Response) => {
  const {portfolios} = portfolioState(res);
  try {
    const ownerId = getOwnerId(req);
    const list = [];
    for (const [_id, portfolio] of portfolios) {
      if (portfolio.ownerId !== ownerId) continue; // 本地单用户隔离
      const snapshot = structuredClone(portfolio);
      const positions = await enrichPositionsWithQuotes(snapshot);
      list.push({
        revision: version(snapshot),
        id: portfolio.id,
        name: portfolio.name,
        description: portfolio.description,
        positionCount: positions.length,
        ...portfolioTotals(positions, snapshot.cashBalance),
        createdAt: portfolio.createdAt,
      });
    }

    res.json({ success: true, data: { portfolios: list, storageNote: assetStorage('持仓仅存内存，重启丢失') } });
  } catch (error) {
    console.error('获取投资组合失败:', error);
    res.status(500).json({ success: false, error: '获取投资组合失败' });
  }
});

// ==================== 获取投资组合详情 ====================

router.get('/portfolio/:id', validateParams(schemas.portfolioId), async (req: Request, res: Response) => {
  const {portfolios} = portfolioState(res);
  try {
    const id = parseInt(req.params.id);
    const portfolio = structuredClone(portfolios.get(id));
    // 跨 owner 返回 404，不泄露组合存在性
    if (!portfolio || portfolio.ownerId !== getOwnerId(req)) {
      return res.status(404).json({ success: false, error: '投资组合不存在' });
    }

    const positions = await enrichPositionsWithQuotes(portfolio);
    res.json({
      success: true,
      data: {
        revision: version(portfolio),
        storageNote: assetStorage('持仓仅存内存，重启丢失'),
        id: portfolio.id,
        name: portfolio.name,
        description: portfolio.description,
        ...portfolioTotals(positions, portfolio.cashBalance),
        positions,
        allocation: calculateAllocation(positions, portfolio.cashBalance),
        createdAt: portfolio.createdAt,
      },
    });
  } catch (error) {
    console.error('获取投资组合详情失败:', error);
    res.status(500).json({ success: false, error: '获取投资组合详情失败' });
  }
});

// ==================== 创建投资组合 ====================

router.post('/portfolio', validateBody(schemas.portfolioCreate), async (req: Request, res: Response) => {
  const {portfolios} = portfolioState(res);
  const { name, description, cashBalance } = req.body;
  if (!name) {
    return res.status(400).json({ success: false, error: '缺少组合名称' });
  }

  const portfolio: PortfolioData = {
    id: portfolioState(res).asset.persistent ? portfolioState(res).sequence++ : nextId++,
    // 只信服务端解析的 owner，忽略 req.body.userId / req.body.ownerId（防 IDOR）
    ownerId: getOwnerId(req),
    name,
    description: description || '',
    cashBalance: cashBalance ?? 100000,
    positions: [],
    createdAt: new Date().toISOString().split('T')[0],
  };
  portfolios.set(portfolio.id, portfolio);

  if (!await persistPortfolio(res)) return;
  res.json({ success: true, data: { ...portfolio, revision: version(portfolio) } });
});

// ==================== 添加持仓 ====================

router.post('/portfolio/:id/positions', validateParams(schemas.portfolioId), validateBody(schemas.positionAdd), async (req: Request, res: Response) => {
  const {portfolios} = portfolioState(res);
  try {
    const id = parseInt(req.params.id);
    const portfolio = portfolios.get(id);
    if (!portfolio || portfolio.ownerId !== getOwnerId(req)) {
      return res.status(404).json({ success: false, error: '投资组合不存在' });
    }

    if (!requireRevision(req, res, version(portfolio))) return;
    const { name, quantity, costPrice, buyDate, notes } = req.body;
    const symbol = normalizeSymbol(req.body.symbol);
    if (!symbol || !quantity || !costPrice) {
      return res.status(400).json({ success: false, error: '缺少必要参数' });
    }

    // 检查是否已持有该股票
    const existing = portfolio.positions.find((p: RawPosition) => normalizeSymbol(p.symbol) === symbol);
    if (existing) {
      // 加仓：更新均价和数量
      const totalCost = existing.costPrice * existing.quantity + costPrice * quantity;
      const totalQty = existing.quantity + quantity;
      existing.costPrice = Math.round(totalCost / totalQty * 100) / 100;
      existing.quantity = totalQty;
      existing.notes = notes ?? existing.notes;
    } else {
      portfolio.positions.push({
        symbol,
        name: name || symbol,
        quantity,
        costPrice,
        buyDate: buyDate || new Date().toISOString().split('T')[0],
        notes: notes || '',
      });
    }

    // 扣除现金
    const cost = quantity * costPrice;
    portfolio.cashBalance -= cost;

    if (!await persistPortfolio(res)) return;
    res.json({ success: true, data: { message: '持仓添加成功' } });
  } catch (error) {
    console.error('添加持仓失败:', error);
    res.status(500).json({ success: false, error: '添加持仓失败' });
  }
});

// ==================== 编辑持仓 ====================

router.put('/portfolio/:id/positions/:symbol', validateParams(schemas.portfolioPositionSymbol), validateBody(schemas.positionUpdate), async (req: Request, res: Response) => {
  const {portfolios} = portfolioState(res);
  const id = parseInt(req.params.id);
  const symbol = normalizeSymbol(req.params.symbol);
  const portfolio = portfolios.get(id);
  if (!portfolio || portfolio.ownerId !== getOwnerId(req)) {
    return res.status(404).json({ success: false, error: '投资组合不存在' });
  }

  if (!requireRevision(req, res, version(portfolio))) return;
  const pos = portfolio.positions.find((p: RawPosition) => normalizeSymbol(p.symbol) === symbol);
  if (!pos) {
    return res.status(404).json({ success: false, error: '持仓不存在' });
  }

  const { quantity, costPrice, notes } = req.body;
  const originalCost = pos.costPrice * pos.quantity;
  if (quantity !== undefined) pos.quantity = quantity;
  if (costPrice !== undefined) pos.costPrice = costPrice;
  portfolio.cashBalance += originalCost - pos.costPrice * pos.quantity;
  if (notes !== undefined) pos.notes = notes;

  if (!await persistPortfolio(res)) return;
  res.json({ success: true, data: { message: '持仓更新成功' } });
});

// ==================== 删除持仓 ====================

router.delete('/portfolio/:id/positions/:symbol', validateParams(schemas.portfolioPositionSymbol), async (req: Request, res: Response) => {
  const {portfolios} = portfolioState(res);
  const id = parseInt(req.params.id);
  const symbol = normalizeSymbol(req.params.symbol);
  const portfolio = portfolios.get(id);
  if (!portfolio || portfolio.ownerId !== getOwnerId(req)) {
    return res.status(404).json({ success: false, error: '投资组合不存在' });
  }

  if (!requireRevision(req, res, version(portfolio))) return;
  const idx = portfolio.positions.findIndex((p: RawPosition) => normalizeSymbol(p.symbol) === symbol);
  if (idx === -1) {
    return res.status(404).json({ success: false, error: '持仓不存在' });
  }

  const pos = portfolio.positions[idx];
  // 退回现金
  portfolio.cashBalance += pos.costPrice * pos.quantity;
  portfolio.positions.splice(idx, 1);

  if (!await persistPortfolio(res)) return;
  res.json({ success: true, data: { message: '持仓删除成功' } });
});

// ==================== 删除投资组合 ====================

router.delete('/portfolio/:id', validateParams(schemas.portfolioId), async (req: Request, res: Response) => {
  const {portfolios} = portfolioState(res);
  const id = parseInt(req.params.id);
  const target = portfolios.get(id);
  if (!target || target.ownerId !== getOwnerId(req)) {
    return res.status(404).json({ success: false, error: '投资组合不存在' });
  }
  if (!requireRevision(req, res, version(target))) return;
  portfolios.delete(id);
  if (!await persistPortfolio(res)) return;
  res.json({ success: true, data: { message: '投资组合删除成功' } });
});

// ==================== 辅助函数 ====================

function portfolioTotals(positions: PortfolioPosition[], cashBalance: number) {
  const totalCost = positions.reduce((sum,p) => sum + p.costTotal, 0);
  let value = 0;
  for (const position of positions) {
    if (position.marketValue === null) return {
      cashBalance, totalCost: Math.round(totalCost), quoteDate: null,
      totalMarketValue: null, totalValue: null, totalProfit: null, totalProfitPercent: null,
    };
    value += position.marketValue;
  }
  const profit = value - totalCost;
  return {
    cashBalance, totalCost: Math.round(totalCost),
    quoteDate: positions.find(p=>p.quoteDate)?.quoteDate ?? null,
    totalMarketValue: Math.round(value),
    totalValue: Math.round(value + cashBalance),
    totalProfit: Math.round(profit),
    totalProfitPercent: totalCost <= 0 ? null : Math.round(profit / totalCost * 10000) / 100,
  };
}

async function enrichPositionsWithQuotes(portfolio: PortfolioData): Promise<PortfolioPosition[]> {
  const {positions} = portfolio;
  if (!positions.length) return [];
  const prices = new Map<string, {price:number;date:string}>();
  // 行情缺失不应让持仓消失，成本也不能充当当日现价。
  try {
    const symbols = positions.map(p => normalizeSymbol(p.symbol));
    const quotes = await db.connection('daily_quotes')
      .join('stocks', 'stocks.id', 'daily_quotes.stock_id')
      .whereIn('stocks.symbol', symbols)
      .where('daily_quotes.trade_date', db.connection('daily_quotes').max('trade_date'))
      .select('stocks.symbol','daily_quotes.trade_date','daily_quotes.close_price');
    for (const q of quotes) {
      const price = Number(q.close_price);
      if (Number.isFinite(price) && price > 0) prices.set(q.symbol,{price,date:toDateString(q.trade_date)});
    }
  } catch { prices.clear(); }
  return positions.map((pos, idx) => {
    const symbol = normalizeSymbol(pos.symbol);
    const quote = prices.get(symbol);
    const currentPrice = quote?.price ?? null;
    const costTotal = pos.costPrice * pos.quantity;
    const marketValue = currentPrice === null ? null : currentPrice * pos.quantity;
    const profit = marketValue === null ? null : marketValue - costTotal;
    return {
      id: idx + 1,
      portfolioId: portfolio.id,
      symbol,
      name: pos.name,
      quantity: pos.quantity,
      costPrice: pos.costPrice,
      currentPrice,
      marketValue: marketValue === null ? null : Math.round(marketValue * 100) / 100,
      costTotal: Math.round(costTotal * 100) / 100,
      profit: profit === null ? null : Math.round(profit * 100) / 100,
      profitPercent: profit === null || costTotal <= 0 ? null : Math.round(profit / costTotal * 10000) / 100,
      weight: null,
      buyDate: pos.buyDate,
      notes: pos.notes,
      quoteDate: quote?.date ?? null,
    };
  });
}

export async function getDefaultPortfolio(owner?: string): Promise<PortfolioPosition[]> {
  if (!owner) return [];
  const state = await readPortfolios(owner);
  if (!state.asset.persistent) return [];
  const first = state.portfolios.values().next().value;
  return first ? enrichPositionsWithQuotes(first) : [];
}

function calculateAllocation(positions: PortfolioPosition[], cashBalance: number) {
  const known = positions.filter((p): p is PortfolioPosition & {marketValue:number} => p.marketValue !== null);
  if (known.length !== positions.length) return [];
  const totalMarketValue = known.reduce((s,p) => s+p.marketValue, 0);
  const totalValue = totalMarketValue + cashBalance;
  if (totalValue <= 0) return [];

  const allocation: { name: string; value: number; weight: number }[] = [];

  // 按持仓分组
  for (const pos of known) {
    pos.weight = Math.round(pos.marketValue / totalValue * 10000) / 100;
    allocation.push({
      name: pos.name,
      value: pos.marketValue,
      weight: pos.weight,
    });
  }

  // 加入现金
  if (cashBalance > 0) {
    allocation.push({
      name: '现金',
      value: cashBalance,
      weight: Math.round(cashBalance / totalValue * 10000) / 100,
    });
  }

  return allocation;
}

export default router;
