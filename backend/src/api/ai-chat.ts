/**
 * AI API Routes — AI对话和分析接口
 * 
 * 澄观的核心AI能力入口
 */

import { Router, Request, Response } from 'express';
import { asyncHandler, sendHonest } from '../utils/apiResponse';
import aiService from '../services/aiService';
import { logger } from '../services/logger';
import { getDb } from '../db/dbFactory';
import { getRealMarketData } from '../services/realMarketData';
import { resolveMarketQueryDate, localDayKey } from '../utils/tradingCalendar';

import { aiTiming } from '../middleware/aiTiming';

const router = Router();

// F12/A-07: AI 接口耗时日志（端点/状态/耗时/首字节）
router.use(aiTiming);

/**
 * 诚实数据契约发送器（本文件统一出口）
 *
 * 本文件多数端点用 res.json 直写 { code, data } 形态，顶层无 dataSource；
 * 这里由**同一个入参**同时写出顶层与 data 内两处，结构上杜绝
 * IP-20 那类「顶层 real / 行级 unavailable」的矛盾。
 *
 * 【收敛例外 · 2026-12-09】暂未改为从 utils/apiResponse re-export：
 * 本文件 resolveStockData 的词表是 'real' | 'partial' | 'demo'，其中 'demo'
 * （确定性演示数据）不在共享 HonestDataSource（'real'|'partial'|'unavailable'）内；
 * 直接换用共享实现会让两处 sendHonest(res, dataSource, ...) 处 tsc 报错，
 * 且把 'demo' 改写为 'unavailable' 会改变响应语义。本实现响应结构与共享实现
 * 逐字一致，差异仅在入参词表更宽；待契约层决定是否给 HonestDataSource 增补 'demo'。
 */

/**
 * 业务性降级发送器：上游数据源 / LLM 不可用（**不是崩溃**）
 *
 * 语义判据：HTTP 状态码表达的是「服务端有没有正常处理这个请求」，
 * 而不是「业务上有没有拿到结论」。上游行情源 / LLM 网关不可用时，
 * 本服务**已经正常走完了流程**，并如实回报「一条真实数据都没拿到」——
 * 这属于业务性降级，故回200 + dataSource:'unavailable' + 中文 message，
 * 让前端能渲染诚实空态。
 *
 * 为什么不能回 5xx：前端所有 AI 调用点（services/aiClient.ts、各Page 的 fetch）
 * 都写的是 `if (!res.ok) throw` / `if (!response.ok) throw`，
 * 5xx 会让它们在**解析响应体之前**就进 catch 分支，
 * 于是响应体里诚实标注的 dataSource / message 永远读不到，
 * 用户看到的只有页面报错或空白。这正是 b9b0564e2「响应体已诚实标注、
 * 但状态码仍是 500」时用户仍觉得「页面数据不可用」的直接机制。
 *
 * 真正的代码 bug / 未捕获异常才应该 5xx，且那种响应体**不得声称是数据问题**
 * （那类由 asyncHandler → globalErrorHandler 统一出错误码，不在本文件手写）。
 *
 * `code` 字段给机器判别用（避免让前端去匹配中文 message）；
 * 语义是「上游依赖不可用」，刻意不同于本服务自身的 503。
 */
const LLM_UNAVAILABLE_ERROR = 'AI服务暂时不可用';
const LLM_UNAVAILABLE_MESSAGE = 'LLM 网关不可用（余额不足/超时/模型错误），未生成任何对话内容';

function sendUnavailable(res: Response, error: string, message: string): void {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.status(200).json({
    success: false,
    dataSource: 'unavailable',
    code: 'UPSTREAM_UNAVAILABLE',
    error,
    message,
    timestamp: new Date().toISOString(),
  });
}

/** SSE 形态的 LLM 降级终止帧；字段与非流式 sendUnavailable 同构。 */
function sendStreamUnavailable(res: Response, message: string): void {
  res.write(`data: ${JSON.stringify({
    content: `\n\n⚠️ ${message}`,
    done: true,
    success: false,
    dataSource: 'unavailable',
    code: 'UPSTREAM_UNAVAILABLE',
    error: LLM_UNAVAILABLE_ERROR,
    message,
  })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

// ============================================================
// 对话接口（流式）
// ============================================================

router.post('/ai/chat', asyncHandler(async (req: Request, res: Response) => {
  const { message, context, stream = true } = req.body;

  if (!message) {
    res.status(400).json({ error: 'Message is required' });
    return;
  }

  // 构建消息历史
  const messages = [
    ...(context || []).map((msg: any) => ({
      role: msg.role,
      content: msg.content,
    })),
  ];

  // 自动注入实时市场数据作为上下文
  try {
    const db = getDb();
    const topSectors = await db.getSectorMomentumScore();
    const top5 = topSectors.slice(0, 5);
    const marketContext = `
【当前市场数据】
- 时间: ${new Date().toLocaleString('zh-CN')}
- 板块景气度Top5: ${top5.map(s => `${s.industry}(${s.score}分, 涨${s.avg_change_percent}%)`).join(', ')}
- 涨停热点: ${top5.filter(s => s.limit_up_count > 0).map(s => `${s.industry}(${s.limit_up_count}家涨停)`).join(', ') || '无'}
- 市场情绪: ${(top5.reduce((a, b) => a + Number(b.avg_change_percent), 0) / top5.length).toFixed(2)}%平均涨幅`;

    // 如果有symbol参数，注入个股数据
    let stockContext = '';
    // 2026-12-13：优先用显式 symbol，其次从自然语言消息里识别。
    // 原实现只认 req.body.symbol，导致「600707.SH 市盈率是多少」这类提问拿不到任何
    // 个股上下文，AI 只能对库内明明有数据的 PE/PB 问题拒答。
    const symbol = req.body.symbol || extractSymbolFromMessage(message);
    if (symbol) {
      // 改用 resolveStockData：它走 getStockWithLatestQuote → daily_quotes，
      // 能拿到 PE/PB/市值。原实现直接查 stocks 表，而该表 pe_ratio/pb_ratio
      // 实测全为 NULL（0/5546），即使传了 symbol 也注入不了估值。
      const { stockData, dataSource } = await resolveStockData(symbol);
      if (dataSource !== 'demo') {
        const sd = stockData as Record<string, string | null>;
        const fmt = (v: string | null | undefined, unit = '') => (v == null || v === '' ? '不可用' : `${v}${unit}`);
        // 单独取数据日期：resolveStockData 不返回 tradeDate（它被 diagnose 等端点复用，
        // 加字段会改变那些端点的输出）。AI 必须能引用数据日期，否则无法满足引用契约。
        // 用 getStockBySymbol 而非裸 where：前者走 symbolCandidates 规范化，
        // 裸码/带后缀/sh.600519 等写法都能命中同一只股票。
        const stockRow = await db.getStockBySymbol(symbol);
        const quoteRow = stockRow
          ? await db.connection('daily_quotes').where('stock_id', stockRow.id).orderBy('trade_date', 'desc').first()
          : null;
        // 时区陷阱（实测）：PG 驱动把 date 列返回成 UTC 表示的本地零点
        // （trade_date 2026-12-08 → "2026-12-07T16:00:00.000Z"），
        // 用 toISOString().slice(0,10) 会得到 12-07 —— AI 会引用错误的数据日期。
        // 必须用本地年月日格式化。
        const toLocalDate = (d: unknown): string => {
          const dt = new Date(d as string);
          if (Number.isNaN(dt.getTime())) return '不可用';
          return `${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}-${String(dt.getDate()).padStart(2, '0')}`;
        };
        const asOf = quoteRow?.trade_date ? toLocalDate(quoteRow.trade_date) : '不可用';
        // market_cap 在 daily_quotes 中的单位是**万元**（实测 max=6468703000 万元），
        // 需先换算成亿元再展示。resolveStockData 按 /1e8 算会把万元当元，
        // 结果 toFixed(0) 得 0 —— AI 会如实报告「市值 0 亿元」，属于诚实但错误的注入。
        const rawCap = quoteRow?.market_cap;
        const marketCapYi = rawCap != null && Number.isFinite(Number(rawCap))
          ? (Number(rawCap) / 1e4).toFixed(0)
          : null;
        stockContext = `\n\n【当前股票】${sd.name}(${sd.symbol}) — 行业${sd.industry}`
          + `\n- 收盘价 ${fmt(sd.price, '元')}，涨跌幅 ${fmt(sd.change, '%')}`
          + `\n- 市盈率(PE) ${fmt(sd.pe)}，市净率(PB) ${fmt(sd.pb)}，ROE ${fmt(sd.roe, '%')}`
          + `\n- 总市值 ${fmt(marketCapYi, '亿元')}`
          + `\n- 技术指标：MA5 ${fmt(sd.ma5)}，MA20 ${fmt(sd.ma20)}，MA60 ${fmt(sd.ma60)}，MACD ${fmt(sd.macd)}，RSI ${fmt(sd.rsi)}`
          + `\n- 数据日期 asOf：${asOf}`
          + `\n- 数据来源：${dataSource === 'real' ? '库内真实行情' : '部分真实（行情缺失）'}`;
      } else {
        // 无真实数据时显式告知 AI 不可用，禁止它凭行业常识编造个股数值
        stockContext = `\n\n【当前股票】${symbol} — 库内无该股行情数据，禁止编造任何价格/估值数值。`;
      }
    }

    // 注入用户自选股作为个性化上下文
    const symbols: string[] = req.body.symbols || [];
    if (symbols.length > 0) {
      const watchlistStocks = await db.connection('stocks')
        .whereIn('symbol', symbols)
        .select('symbol', 'name', 'current_price', 'change_percent', 'industry');
      if (watchlistStocks.length > 0) {
        const info = watchlistStocks.map((s: { name: string; change_percent: number | string | null }) =>
          `${s.name}(${Number(s.change_percent)>0?'+':''}${s.change_percent}%)`
        ).join('、');
        stockContext += `\n\n【用户自选股】${info}（共${watchlistStocks.length}只）`;
      }
    }

    // 引用契约（2026-12-13 实测缺口）：原提示只说「请基于以上数据回答」，
    // AI 用了 PE/PB/收盘价等真实数值却完全不提数据日期——用户无法判断
    // 「PE 15.6 是哪天的」。离线评测引用覆盖率因此只有 40%（标准 ≥90%）。
    // 这里显式要求：凡引用注入的数值，必须标注数据日期与来源。
    messages.unshift({
      role: 'system',
      content: `${marketContext}${stockContext}

请基于以上实时市场数据回答用户问题。必须遵守：
1. 凡引用上方注入的数值（价格、PE、PB、市值、涨跌幅等），必须在回答中标注数据日期（如「数据日期 2026-12-11」）与来源（库内真实行情）。
2. 上方标注为「不可用」的字段，不得给出任何具体数值，也不得用行业常识估算后当成该股数据。
3. 库内没有的数据（如财务报表、资金流），明确说明缺什么并拒绝编造。
4. 区分事实与观点：库内数据是事实，行业推断是观点，需分开表述。`,
    });
  } catch (e) {
    // 数据注入失败不阻塞对话
    console.warn('[AIChat] 数据注入失败:', e);
  }

  messages.push({ role: 'user' as const, content: message });

  if (stream) {
    // 流式响应
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    try {
      const stream = aiService.chatStream({ messages });
      let hasContent = false;

      for await (const chunk of stream) {
        // aiService 会把 401/402/超时等上游错误吞成带 ⚠️ 的 done 帧，外层 catch 收不到。
        // 必须在写 content 前识别，避免把网关错误文案当成真实 AI 回答发给前端。
        if (chunk.done && /⚠️/.test(chunk.content || '')) {
          sendStreamUnavailable(res, LLM_UNAVAILABLE_MESSAGE);
          return;
        }

        if (chunk.content) {
          res.write(`data: ${JSON.stringify({ content: chunk.content })}\n\n`);
          if (chunk.content.trim()) hasContent = true;
        }
        if (chunk.done) {
          if (!hasContent) {
            sendStreamUnavailable(res, LLM_UNAVAILABLE_MESSAGE);
            return;
          }
          // 仅真实生成了对话内容时，成功终止帧才可标注 real。
          res.write(`data: ${JSON.stringify({ content: '', done: true, dataSource: 'real' })}\n\n`);
          res.write('data: [DONE]\n\n');
          res.end();
          return;
        }
      }

      // 上游提前断流且未给 done 帧：以结构化 unavailable 终止，不能把半截流当成功。
      sendStreamUnavailable(res, LLM_UNAVAILABLE_MESSAGE);
    } catch (error) {
      logger.error('AI chat stream error:', error as Error);
      sendStreamUnavailable(res, LLM_UNAVAILABLE_MESSAGE);
    }
  } else {
    // 非流式响应
    try {
      const response = await aiService.chat({ messages });
      res.json({
        success: true,
        // 对话文本由 LLM 基于上方注入的真实市场数据生成 → 数据来源为真实
        dataSource: 'real',
        content: response.content,
        model: response.model,
        usage: response.usage,
        timestamp: new Date().toISOString(),
      });
    } catch (error) {
      logger.error('AI chat error:', error as Error);
      // LLM 网关不可用属于业务性依赖降级，而非本服务崩溃：与同族端点统一返回
      // 200 + unavailable，让调用方能先解析结构化空态，且绝不返回空 content 冒充答案。
      sendUnavailable(
        res,
        LLM_UNAVAILABLE_ERROR,
        LLM_UNAVAILABLE_MESSAGE,
      );
    }
  }
}));

// ============================================================
// 市场分析
// ============================================================

router.get('/ai/market-analysis', asyncHandler(async (_req: Request, res: Response) => {
  try {
    // 直连真实行情源（腾讯指数 + 东方财富涨跌分布），绝不回填演示/硬编码数据
    const real = await getRealMarketData();
    const breadth = real.breadth;
    // 【诚实红线 · P0-REALCLAIM 同族】breadth 为 null 时原写 `0`，于是
    // 送进 LLM 的 prompt 里就是「涨跌比: 0/0」「涨停: 0只」——LLM 会照着
    // 「零涨跌零涨停」写出一篇市场解读，再由下方 dataSource:'real' 背书。
    // 查不到就渲染成「不可用」，并保留 note 显式告知 AI 不要臆测。
    // 注意 aiService.analyzeMarket 的 prompt 直接把本对象插值成字符串，
    // 故此处给字符串而非裸 null（否则 prompt 里会出现字面量 "null"）。
    const na = '不可用';
    const marketData = {
      shanghai: { price: String(real.shanghai.price), change: String(real.shanghai.changePct) },
      shenzhen: { price: String(real.shenzhen.price), change: String(real.shenzhen.changePct) },
      chinext: { price: String(real.chinext.price), change: String(real.chinext.changePct) },
      advanceCount: breadth ? String(breadth.up) : na,
      declineCount: breadth ? String(breadth.down) : na,
      limitUp: breadth ? String(breadth.limitUp) : na,
      limitDown: breadth ? String(breadth.limitDown) : na,
      turnover: breadth ? String(breadth.turnoverYi) : na,
    };
    // 涨跌分布暂不可用时显式告知 AI，避免伪装成真实数值
    const note = breadth
      ? ''
      : '\n注意：涨跌分布/成交额数据当前不可用（下方对应字段显示为「不可用」），请仅基于上方三大指数数据进行客观分析，不要臆测涨跌家数。';

    const analysis = await aiService.analyzeMarket(marketData, note);
    res.json({
      success: true,
      dataSource: 'real',
      analysis,
      breadthAvailable: !!breadth,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    logger.error('Market analysis error:', error as Error);
    // 诚实红线：源不可达即 unavailable（此前此处误标real，属IP-20 两级矛盾同类问题）
    // 状态码：200 而非 500 —— 「真实行情源不可用」是业务性降级，不是服务端崩溃。
    // 详见 sendUnavailable 的注释：前端 `if(!res.ok) throw` 会在读body 前就抛，
    // 导致这里诚实标注的 dataSource/message 永远传不到用户眼前。
    sendUnavailable(
      res,
      '市场分析失败：真实行情源不可用',
      '未获得任何真实指数数据，市场分析未生成',
    );
  }
}));

// ============================================================
// 真实数据解析 + 确定性演示兜底
// ============================================================

// 用 symbol 字符串生成稳定哈希种子（FNV-1a）
function hashSeed(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// 确定性伪随机数发生器（mulberry32），保证同一 symbol 始终产出相同演示值
function makeRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// DB 查不到时使用的确定性演示数据（标注为演示，不写真实数值）
function buildDemoStockData(symbol: string): Record<string, unknown> {
  const rng = makeRng(hashSeed(symbol));
  const f = (v: number, d = 2) => v.toFixed(d);
  const price = 20 + rng() * 80;
  const ma5 = price * (0.95 + rng() * 0.1);
  const ma20 = price * (0.90 + rng() * 0.15);
  const ma60 = price * (0.85 + rng() * 0.2);
  const macd = rng() * 2 - 1;
  const rsi = rng() * 60 + 20;
  return {
    name: `演示-${symbol}`,
    symbol,
    industry: '演示行业',
    price: f(price),
    change: f(rng() * 10 - 5),
    pe: f(rng() * 40 + 5, 1),
    pb: f(rng() * 5 + 0.5, 1),
    roe: f(rng() * 25, 1),
    marketCap: Math.round(rng() * 900 + 100).toString(),
    ma5: f(ma5),
    ma20: f(ma20),
    ma60: f(ma60),
    macd: f(macd),
    rsi: f(rsi, 1),
    technicalIndicators: {
      ma5: f(ma5),
      ma20: f(ma20),
      macd: f(macd),
      rsi: f(rsi, 1),
    },
  };
}

// 优先取真实数据库数据；查不到或异常时降级为确定性演示数据
//
// 【台账 #33】dataSource 三态由**实际拿到的部分**推导，禁止「有股票行就标 real」：
//   - 股票行 + 最新行情都在 → 'real'
//   - 股票行在、最新行情缺失 → 'partial'（股票身份/行业/技术/财务可能是真的，
//     但 price/change/pe/pb/marketCap 全为 null——此时标 real 等于用空值给 AI 结论背书）
//   - 股票行都查不到 / 查询异常 → 'demo'（确定性演示数据，明示 demo，不冒充真实）
/**
 * 从用户自然语言消息中识别股票代码。
 *
 * 背景（2026-12-13 实测缺陷）：`/ai/chat` 原先只在 `req.body.symbol` 显式传入时
 * 才注入个股上下文。用户以自然语言提问「600707.SH 彩虹股份当前市盈率是多少」时
 * 不传 symbol，AI 拿不到任何个股数据，只能对**库内明明有数据**的 PE/PB 问题拒答。
 *
 * 识别三类写法：
 * - 带后缀：600707.SH / 000001.SZ / 300750.sz
 * - 裸六位码：600707（需 6 开头或 0/3 开头，避免误抓年份、金额）
 * - 不处理中文简称——同名/简称歧义大，宁可漏识别也不误识别（诚实优先）
 */
const SYMBOL_WITH_SUFFIX_RE = /\b([036]\d{5})\.(SH|SZ|BJ)\b/i;
const SYMBOL_BARE_RE = /(?:^|[^\d.])([036]\d{5})(?![\d.])/;

export function extractSymbolFromMessage(message: string): string | null {
  if (!message) return null;
  const withSuffix = message.match(SYMBOL_WITH_SUFFIX_RE);
  if (withSuffix) return `${withSuffix[1]}.${withSuffix[2].toUpperCase()}`;
  const bare = message.match(SYMBOL_BARE_RE);
  if (bare) return bare[1];
  return null;
}

async function resolveStockData(symbol: string): Promise<{
  stockData: Record<string, unknown>;
  dataSource: 'real' | 'partial' | 'demo';
}> {
  try {
    const db = getDb();
    const stock = await db.getStockWithLatestQuote(symbol);
    if (stock) {
      const q = stock.latestQuote;
      const ti = stock.technicalIndicators && stock.technicalIndicators.length
        ? stock.technicalIndicators[stock.technicalIndicators.length - 1]
        : undefined;
      const fin = stock.financialIndicators && stock.financialIndicators.length
        ? stock.financialIndicators[stock.financialIndicators.length - 1]
        : undefined;
      const stockData: Record<string, unknown> = {
        name: stock.name,
        symbol: stock.symbol,
        industry: stock.industry ?? '未知',
        price: q ? q.closePrice.toFixed(2) : null,
        change: q ? q.changePercent.toFixed(2) : null,
        pe: q?.peRatio != null ? q.peRatio.toFixed(1) : null,
        pb: q?.pbRatio != null ? q.pbRatio.toFixed(1) : null,
        roe: fin?.roe != null ? fin.roe.toFixed(1) : null,
        marketCap: q?.marketCap != null ? (q.marketCap / 1e8).toFixed(0) : null,
        ma5: ti?.ma5 != null ? ti.ma5.toFixed(2) : null,
        ma20: ti?.ma20 != null ? ti.ma20.toFixed(2) : null,
        ma60: ti?.ma60 != null ? ti.ma60.toFixed(2) : null,
        macd: ti?.macd != null ? ti.macd.toFixed(2) : null,
        rsi: ti?.rsi != null ? ti.rsi.toFixed(1) : null,
      };
      stockData.technicalIndicators = {
        ma5: stockData.ma5,
        ma20: stockData.ma20,
        macd: stockData.macd,
        rsi: stockData.rsi,
      };
      // 【台账 #33】q 缺失时上面 price/change/pe/pb/marketCap 均为 null；
      // 此时只能是 'partial'（部分真实），不得标 'real' 让 AI 结论被空行情背书。
      return { stockData, dataSource: q ? 'real' : 'partial' };
    }
  } catch (e) {
    console.warn('[AIChat] 获取真实股票数据失败，降级演示数据:', e);
  }
  return { stockData: buildDemoStockData(symbol), dataSource: 'demo' };
}

// ============================================================
// 个股诊断
// ============================================================

router.get('/ai/diagnose/:symbol', asyncHandler(async (req: Request, res: Response) => {
  const { symbol } = req.params;

  try {
    const { stockData, dataSource } = await resolveStockData(symbol);
    const diagnosis = await aiService.diagnoseStock(stockData);
    // 顶层与行级同用 resolveStockData 的结论（real / demo），不允许两级矛盾
    sendHonest(res, dataSource, { diagnosis });
  } catch (error) {
    logger.error('Stock diagnosis error:', error as Error);
    res.status(500).json({
      success: false,
      dataSource: 'unavailable',
      error: '个股诊断失败',
      message: '未获得任何真实个股数据，诊断未生成',
      timestamp: new Date().toISOString(),
    });
  }
}));

// ============================================================
// 策略建议
// ============================================================

router.post('/ai/strategy', asyncHandler(async (req: Request, res: Response) => {
  const { symbol, riskLevel, horizon, position } = req.body;

  // 入参校验：symbol 缺失是**客户端错误**，不是数据源不可用。
  //此前没有这道校验，symbol=undefined 会一路流进 resolveStockData →
  // buildDemoStockData(undefined) → hashSeed(undefined) 读 undefined.length
  // 抛 TypeError，被下面的 catch 接住后**误报**成「未获得任何真实个股数据」
  // ——把代码 bug 谎报成数据问题（既误导用户，也违反诚实红线）。
  if (typeof symbol !== 'string' || symbol.trim() === '') {
    res.status(400).json({
      success: false,
      dataSource: 'unavailable',
      code: 'VALIDATION_ERROR',
      error: '缺少股票代码',
      message: '请求必须提供 symbol（股票代码）；未查询任何数据，策略未生成',
      timestamp: new Date().toISOString(),
    });
    return;
  }

  try {
    const { stockData: base, dataSource } = await resolveStockData(symbol);
    const stockData = {
      name: base.name,
      symbol: base.symbol,
      price: base.price,
      technicalIndicators: base.technicalIndicators as Record<string, unknown>,
    };

    const userPreference = {
      riskLevel: riskLevel || '中等',
      horizon: horizon || '1-2周',
      position: position || '轻仓',
    };

    const strategy = await aiService.generateStrategy(stockData, userPreference);
    sendHonest(res, dataSource, { strategy });
  } catch (error) {
    logger.error('Strategy generation error:', error as Error);
    // 走到这里说明入参合法，故失败原因是 AI 服务不可用（非数据源、非客户端错误）
    // → 业务性降级 200，详见 sendUnavailable 注释。
    sendUnavailable(
      res,
      '策略生成失败：AI 服务不可用',
      '未生成任何策略内容（既未获得真实个股数据，AI 服务也不可用）',
    );
  }
}));

// ============================================================
// 每日简报
// ============================================================

router.get('/ai/daily-briefing', asyncHandler(async (_req: Request, res: Response) => {
  try {
    // TODO: 聚合多个数据源生成简报
    const briefing = await aiService.chatWithAI(
      '请生成今日A股市场简报，包括：\n1. 大盘表现\n2. 热点板块\n3. 重要消息\n4. 操作建议'
    );
    // 诚实红线：本端点为纯 LLM 生成、**未接入任何真实行情源**（见上方 TODO），
    // 故置 unavailable，避免与 daily-briefing.ts 的真实库简报（real）混淆。
    res.json({
      success: true,
      dataSource: 'unavailable',
      briefing,
      message: '本端点为 LLM 直出简报，尚未接入真实行情数据源；真实数据简报见 /api/ai/daily-briefing（daily-briefing 路由）',
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    logger.error('Daily briefing error:', error as Error);
    res.status(500).json({
      success: false,
      dataSource: 'unavailable',
      error: '简报生成失败',
      message: 'LLM 不可用，未生成任何简报内容',
      timestamp: new Date().toISOString(),
    });
  }
}));

// ============================================================
// 健康检查
// ============================================================

// ============================================================
// 市场洞察（DiscoverPage 专用）
// ============================================================

/**
 * 规则引擎生成市场解读（DiscoverPage 前端契约：summary / points / metrics + 兼容字段）
 * LLM 不可用时的统一降级来源
 *
 * 【诚实红线 · P0-REALCLAIM】本函数**不保证**有数据可解读。三类数据源各自独立可空：
 *   - breadth : db.getMarketSummary()—— 当日无行情时返回 **null**（Database.ts:483）
 *   - sectors : db.getSectorMomentumScore()—— 无数据时返回 **[]**（Database.ts:597）
 *   - limitUp : db.getSectorPerformanceEnhanced()—— 无数据时返回 **[]**
 * 任何一类缺失都**不得**用 0 / 空串冒充：此前 `summary?.risingStocks ?? 0` 把null
 * 吞成 0，再由 upPct=0 反推出「弱势调整 / 市场情绪偏谨慎，0只个股下跌」，
 * 外层还硬编码 `sendHonest(res, 'real', ...)` 给这段编造解读盖上真实背书。
 *
 * 因此返回 `{ insight, hasMarketData, hasSectorData, hasLimitUpData }`：三个布尔分别反映
 * 对应数据源是否**真的**拿到，调用方据此推导三态 dataSource
 * （三类齐全 → 'real' ／ 部分可用 → 'partial' ／ 全缺 → 'unavailable'），**禁止硬编码 'real'**。
 *
 * 【为什么不能用单一判据定性】breadth / sectors / limitUp 是三条**互相独立**的查询，
 * 只因 breadth 缺失就把整个响应标成 unavailable，会让真实取到的板块与涨停分布一起被
 * 前端的空态掩盖——那是「把真实数据标成不可用」，同样违反诚实红线。故二者都做：
 * 按分级给 dataSource，同时在 insight 内逐项标注 dataAvailability + degradedNote。
 * 字段语义：真实但确实为 0 → 0；查不到 → null。两者不可互换。
 */
async function buildRuleInsight(db: any): Promise<{
  insight: Record<string, unknown>;
  hasMarketData: boolean;
  hasSectorData: boolean;
  hasLimitUpData: boolean;
}> {
  // 三类数据源分别取，任何一个缺失都不影响其余两个的可用性判定
  // 【R3 交易日收口】不再按自然日裸查「今天」：先经交易日历解析最近真实交易日
  // （今天是交易日用今天；节假日回退最近交易日；该日库中无数据继续回退到
  // 最近「有数据」的交易日），再查库 —— 与 /api/breadth/current、/api/sectors
  // 同口径，消除「同一天 breadth/current 有真实数据、本端点按自然日查空」的分叉。
  // 所用交易日以 asOf 如实透出（P0-CALWIRE：asOf 是「你看的数据是哪天的」唯一真源）。
  const q = await resolveMarketQueryDate();
  const marketSummary: any = await db.getMarketSummary(localDayKey(q.asOf));
  const sectorScores: any[] = (await db.getSectorMomentumScore()) || [];
  const enhancedSectors: any[] = (await db.getSectorPerformanceEnhanced()) || [];

  // ---- 先判可用，再取值；不可用一律 null，绝不 ?? 0 ----
  const breadthSum = marketSummary
    ? Number(marketSummary.risingStocks) + Number(marketSummary.fallingStocks) + Number(marketSummary.unchangedStocks)
    : 0;
  const hasMarketData = !!marketSummary && (Number(marketSummary.totalStocks) > 0 || breadthSum > 0);
  const hasSectorData = sectorScores.length > 0;
  const hasLimitUpData = enhancedSectors.length > 0;

  // 以下数值字段仅在对应数据源可用时才有值，否则为 null（= 查不到，不是 0）
  const risingStocks = hasMarketData ? Number(marketSummary.risingStocks) || 0 : null;
  const fallingStocks = hasMarketData ? Number(marketSummary.fallingStocks) || 0 : null;
  const unchangedStocks = hasMarketData ? Number(marketSummary.unchangedStocks) || 0 : null;
  const totalStocks = hasMarketData
    ? Number(marketSummary.totalStocks) || (risingStocks! + fallingStocks! + unchangedStocks!)
    : null;
  const totalTurnover = hasMarketData ? Number(marketSummary.totalTurnover) || 0 : null;

  // 板块数据（领涨板块、涨停分布）
  const top3 = sectorScores.slice(0, 3);
  const topNames = hasSectorData
    ? top3.map((s: any) => `${s.industry}(${s.score}分${Number(s.avg_change_percent) >= 0 ? '+' : ''}${Number(s.avg_change_percent).toFixed(1)}%)`).join('、')
    : null;
  const hotSectors = hasSectorData ? sectorScores.filter((s: any) => (s.limit_up_count || 0) >= 2) : [];
  const hotNames = hasSectorData
    ? (hotSectors.map((s: any) => `${s.industry}${s.limit_up_count}只涨停`).join('、') || '今日无集中涨停板块')
    : null;

  // 涨停数（从板块增强数据汇总，MarketSummary 不含 limitUpCount）
  const limitUpCount = hasLimitUpData
    ? enhancedSectors.reduce((sum: number, s: any) => sum + (Number(s.limit_up_count) || 0), 0)
    : null;

  // 基于个股数据的涨跌比例（totalStocks>0 由 hasMarketData 保证）
  const upPct = hasMarketData && totalStocks! > 0
    ? Math.round(((risingStocks as number) / totalStocks!) * 100)
    : null;

  // 成交额格式化（不可用 → null，不落到「暂无数据」这种含糊文案上）
  const turnoverStr = totalTurnover == null ? null
    : totalTurnover > 1e12 ? `${(totalTurnover / 1e12).toFixed(2)}万亿`
    : totalTurnover > 1e8 ? `${(totalTurnover / 1e8).toFixed(0)}亿`
    : `${(totalTurnover / 1e4).toFixed(0)}万`;

  // ---- 文案层的可用性占位（避免把 null 插值成 "null" / "0"）----
  const cnt = (v: number | null) => (v == null ? '不可用' : String(v));
  const pct = (v: number | null) => (v == null ? '不可用' : `${v}%`);
  const limitUpText = limitUpCount == null ? '不可用' : `${limitUpCount}家`;
  const turnoverText = turnoverStr ?? '不可用';
  const topNamesText = topNames ?? '板块数据不可用';
  const focusText = hasSectorData ? topNames!.split('、').slice(0, 2).join('、') : '板块数据不可用';

  // ---- 规则引擎即时生成（仅在 breadth 真的拿到时才生成解读）----
  const sections: Array<{ icon: string; title: string; text: string }> = [];
  let mood: string | null = null;
  let moodEmoji: string | null = null;
  let overview: string | null = null;
  let points: string[];

  if (hasMarketData) {
    const up = upPct as number;
    if (up >= 65) {
      mood = '强势上攻'; moodEmoji = '🔥';
      overview = `市场做多情绪高涨，${risingStocks}只上涨、${fallingStocks}只下跌。`;
    } else if (up >= 45) {
      mood = '温和上行'; moodEmoji = '📈';
      overview = `市场结构性行情，${risingStocks}只上涨${fallingStocks}只下跌，资金聚焦热点。`;
    } else if (up >= 30) {
      mood = '震荡整理'; moodEmoji = '📊';
      overview = `市场分化明显，${risingStocks}只上涨${fallingStocks}只下跌，存量博弈特征突出。`;
    } else {
      mood = '弱势调整'; moodEmoji = '📉';
      overview = `市场情绪偏谨慎，${fallingStocks}只个股下跌，防御策略为主。`;
    }

    sections.push(
      {
        icon: '📊', title: '市场情绪',
        text: `**${mood}** · ${overview}\n\n**领涨板块**：${topNamesText}\n涨停${limitUpText}，集中：${hotNames ?? '涨停分布不可用'}`
      },
      {
        icon: '💰', title: '资金流向',
        text: `上涨**${cnt(risingStocks)}**只，下跌**${cnt(fallingStocks)}**只，平盘**${cnt(unchangedStocks)}**只\n\n**成交额**：${turnoverText}\n**涨停**：${limitUpText}\n**资金聚焦方向**：${focusText}\n操作建议：${up >= 45 ? '可适度参与强势板块，设好止损' : '控制仓位，等待右侧信号'}`
      },
      {
        icon: '📰', title: '策略参考',
        text: `${up >= 45 ? '· 关注景气度>70的高景气板块\n· 注意板块轮动节奏\n· 强势板块回调可关注' : '· 防御型配置为主\n· 关注低估值高股息品种\n· 等待市场企稳信号'}\n\n⚠️ 以上为规则引擎分析，不构成投资建议`
      },
    );

    points = [
      `**市场情绪**：${mood}${moodEmoji}，${overview}`,
      `**领涨板块**：${topNamesText}`,
      `**涨停集中**：${hotNames ?? '涨停分布不可用'}`,
      `**成交额**：${turnoverText}，上涨占比 **${upPct}%**`,
      up >= 45 ? '· 操作建议：可适度参与强势板块，设好止损' : '· 操作建议：控制仓位，等待右侧信号',
    ];
  } else {
    // breadth 不可得：**不输出任何由 0 反推的情绪/操作结论**。
    // 板块数据若可用则如实保留（它是独立数据源），否则同样标注不可用。
    const sectorNote = hasSectorData
      ? `\n\n**领涨板块（板块数据可用）**：${topNames}`
      : '\n\n**领涨板块**：板块数据亦不可用';
    sections.push({
      icon: '⚠️', title: '数据不可用',
      text: `当日行情数据源不可用：涨跌家数与成交额均未取到，未生成市场情绪、资金流向与操作建议。${sectorNote}`,
    });
    points = [
      '**市场解读未生成**：当日行情数据源不可用（涨跌家数 / 成交额未取到），不据此推断市场情绪',
      ...(hasSectorData ? [`**领涨板块**：${topNames}`] : []),
    ];
  }

  // ---- 逐项可用性 + 缺失说明（无论哪一类缺失，都不连坐其余真实数据）----
  const missingParts: string[] = [];
  if (!hasMarketData) missingParts.push('当日涨跌家数（breadth）');
  if (!hasSectorData) missingParts.push('板块动量（sectors）');
  if (!hasLimitUpData) missingParts.push('涨停分布（limitUp）');
  const availableParts: string[] = [];
  if (hasMarketData) availableParts.push('涨跌家数');
  if (hasSectorData) availableParts.push('板块');
  if (hasLimitUpData) availableParts.push('涨停分布');
  const degradedNote = missingParts.length === 0
    ? null
    : availableParts.length === 0
      ? `${missingParts.join('、')}数据源均不可用，本次未取到任何真实市场数据`
      : `${missingParts.join('、')}数据源不可用，${availableParts.join('与')}数据为真实数据`;

  const insight = {
    mood, moodEmoji,
    overview,
    topSectors: topNames,
    hotSectors: hotNames,
    risingStocks, fallingStocks, unchangedStocks, upPct,
    limitUpCount,
    totalTurnover: turnoverStr,
    _rawTotalTurnover: totalTurnover,
    source: hasMarketData ? 'rule' : 'unavailable',
    // ---- 三类数据源各自的可用性 + 人类可读缺失说明（前端可按项渲染，不全盘空态）----
    dataAvailability: { breadth: hasMarketData, sectors: hasSectorData, limitUp: hasLimitUpData },
    degradedNote,
    // ---- 数据所属交易日如实披露（R3 交易日收口）----
    asOf: q.asOf,
    asOfIsFallback: q.isFallback,
    ...(q.note ? { asOfNote: q.note } : {}),
    // ---- 前端契约字段（DiscoverPage v3 渲染依赖）----
    summary: overview ?? '当日行情数据源不可用，未生成市场解读',
    points,
    metrics: hasMarketData
      ? {
          '上涨家数': cnt(risingStocks),
          '下跌家数': cnt(fallingStocks),
          '平盘家数': cnt(unchangedStocks),
          '上涨占比': pct(upPct),
          '涨停': limitUpCount == null ? '不可用' : `${limitUpCount} 家`,
          '成交额': turnoverText,
        }
      : {
          '上涨家数': '不可用',
          '下跌家数': '不可用',
          '平盘家数': '不可用',
          '上涨占比': '不可用',
          '涨停': limitUpCount == null ? '不可用' : `${limitUpCount} 家`,
          '成交额': '不可用',
        },
    sections,
  };

  return { insight, hasMarketData, hasSectorData, hasLimitUpData };
}

router.get('/ai/market-insight', asyncHandler(async (_req: Request, res: Response) => {
  try {
    const { getDb } = await import('../db/dbFactory');
    const db = getDb();
    const { insight, hasMarketData, hasSectorData, hasLimitUpData } = await buildRuleInsight(db);
    // dataSource 由**三类数据源各自的可用性**分级推导，不再硬编码 'real'：
    // 此前无论 getMarketSummary() 是否返回 null 都声称 real，等于给
    // 「弱势调整 / 0只个股下跌」这类凭空生成的解读盖上真实背书。
    // 但也**不能只按 breadth 一个判据给整个响应定性**——那会把真实取到的
    // 板块 / 涨停分布数据一并标成不可用，同样是失真。故三态：
    //   三类齐全 → 'real' ／ 部分可用 → 'partial' ／ 三类全缺 → 'unavailable'
    const dataSource = hasMarketData ? (hasSectorData && hasLimitUpData ? 'real' : 'partial') : (hasSectorData || hasLimitUpData ? 'partial' : 'unavailable');
    sendHonest(res, dataSource, insight);
  } catch (error) {
    console.error('[AIChat] 获取市场洞察失败:', error);
    res.status(500).json({
      success: false,
      dataSource: 'unavailable',
      error: '获取市场洞察失败',
      message: '未获得任何真实市场数据，市场洞察未生成',
      timestamp: new Date().toISOString(),
    });
  }
}));

// ============================================================
// 自选股追踪总结（WatchlistPage 专用）
// ============================================================

router.post('/ai/watchlist-summary', asyncHandler(async (req: Request, res: Response) => {
  const { symbols, quotes } = req.body;

  if (!symbols || !Array.isArray(symbols) || symbols.length === 0) {
    res.status(400).json({ error: '请提供自选股列表' });
    return;
  }

  try {
    // 构建股票数据摘要
    // 【诚实红线 · P0-REALCLAIM 同族】原写 `q.changePercent || 0` / `q.turnoverRate || 0`：
    // 缺字段时 prompt 里就成了「涨跌幅0%」，LLM 会据此写「该股平盘」这类结论。
    // 缺就是缺，写「不可用」。
    const stockSummary = symbols.map((sym: string, i: number) => {
      const q = quotes?.[i] || {};
      const num = (v: unknown) => (v == null ? '不可用' : String(v));
      return `- ${sym}: 价格${q.price ?? '不可用'}, 涨跌幅${num(q.changePercent)}%, 换手率${num(q.turnoverRate)}%`;
    }).join('\n');

    const prompt = `请为以下自选股组合生成追踪总结报告。

## 自选股数据
${stockSummary}

## 输出要求
1. 整体表现概述（1-2句话）
2. 板块分布分析
3. 值得关注的信号（异动、趋势变化）
4. 操作建议（简短）

请用简洁的中文回答，控制在200字以内。`;

    const aiResponse = await aiService.chat({
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.5,
      maxTokens: 500,
    });

    res.json({
      success: true,
      dataSource: 'real',
      summary: aiResponse.content,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    logger.error('Watchlist summary error:', error as Error);
    // LLM 网关不可用（余额不足/超时/模型错误）= 业务性降级，非服务端崩溃 → 200。
    // 关键：绝不用「空字符串总结」冒充真实结果，dataSource:'unavailable' + 中文
    // message 让前端据此渲染诚实空态。详见 sendUnavailable 注释。
    sendUnavailable(
      res,
      '追踪总结生成失败：AI 服务不可用',
      'LLM 不可用，未生成任何自选股总结',
    );
  }
}));

// ============================================================
// 交易行为分析（ReviewPage 专用）
// ============================================================

router.post('/ai/trade-analysis', asyncHandler(async (req: Request, res: Response) => {
  const { trades, stats } = req.body;

  try {
    const prompt = `请根据以下交易记录，分析用户的交易行为模式并给出改进建议。

## 交易统计
- 总交易次数: ${stats?.totalTrades || 0}
- 胜率: ${stats?.winRate || 0}%
- 平均持仓天数: ${stats?.avgHoldingDays || 0}
- 总收益率: ${stats?.totalReturn || 0}%
- 最大回撤: ${stats?.maxDrawdown || 0}%

## 近期交易记录
${trades?.slice(0, 10).map((t: any) =>
  `- ${t.symbol} ${t.type} ${t.date} 价格${t.price} 数量${t.quantity} 收益${t.profit || 'N/A'}`
).join('\n') || '暂无交易记录'}

## 输出要求
请从以下维度分析：
1. 交易频率与时机偏好
2. 止损/止盈行为模式
3. 持仓周期分布
4. 策略使用偏好
5. 风险暴露评估
6. 改进建议

请用简洁的中文回答，控制在300字以内。`;

    const aiResponse = await aiService.chat({
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.5,
      maxTokens: 800,
    });

    res.json({
      success: true,
      dataSource: 'real',
      analysis: aiResponse.content,
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    logger.error('Trade analysis error:', error as Error);
    // LLM 网关不可用（余额不足/超时/模型错误）= 业务性降级，非服务端崩溃 → 200。
    // 关键：绝不用「空字符串分析」冒充真实结果，dataSource:'unavailable' + 中文
    // message 让前端据此渲染诚实空态。详见 sendUnavailable 注释。
    sendUnavailable(
      res,
      '交易分析失败：AI 服务不可用',
      'LLM 不可用，未生成任何交易分析',
    );
  }
}));

router.get('/ai/health', asyncHandler(async (_req: Request, res: Response) => {
  const health = await aiService.healthCheck();
  // HTTP 状态必须与 body 语义一致：LLM 依赖不可用时让探针收到 503，
  // 同时原样保留 healthCheck 返回的 status:'error'、provider 与 model 字段。
  res.status(health.status === 'ok' ? 200 : 503).json(health);
}));

// ============================================================
// AI市场解读（LLM生成）
// ============================================================

router.get('/ai/market-insight-llm', asyncHandler(async (_req: Request, res: Response) => {
  try {
    const db = getDb();
    // 【R3 交易日收口】板块数据由 getSectorMomentumScore 按 MAX(trade_date)（库内最新）
    // 取得，本身不按自然日查；但「数据属于哪一天」仍需经交易日历解析并如实透出，
    // 口径与 /ai/market-insight 一致（节假日/数据未同步时 asOf 如实标注回退）。
    const q = await resolveMarketQueryDate();

    // 获取板块数据
    const sectors = await db.getSectorMomentumScore();
    // 【诚实红线 · P0-REALCLAIM 同族】板块库为空时，下面 upSectors/downSectors/avgChange/
    // totalLimitUp 全都会被算成 0（分母用 `|| 1` 兜底），LLM 会照着
    //「上涨板块 0 个 / 板块平均涨幅 0%」凭空写一整篇市场解读。
    // 此时直接跳到规则引擎降级（它会按可用性诚实标注），绝不让 LLM 拿全 0 编造。
    if (!Array.isArray(sectors) || sectors.length === 0) {
      throw new Error('板块景气度数据为空，拒绝以全 0 数据生成 LLM 市场解读');
    }
    const topSectors = sectors.slice(0, 10);
    const bottomSectors = sectors.slice(-5).reverse();
    
    // 计算市场宽度
    const upSectors = sectors.filter(s => s.avg_change_percent > 0).length;
    const downSectors = sectors.filter(s => s.avg_change_percent < 0).length;
    const upRatio = Math.round((upSectors / (sectors.length || 1)) * 100);
    
    // 计算涨停跌停
    const limitUpSectors = sectors.filter(s => s.limit_up_count > 0);
    const totalLimitUp = limitUpSectors.reduce((sum, s) => sum + s.limit_up_count, 0);
    
    // 计算平均涨幅
    const avgChange = sectors.reduce((sum, s) => sum + s.avg_change_percent, 0) / (sectors.length || 1);
    
    // 构建市场数据
    const marketData = {
      sectors: topSectors.map(s => ({
        industry: s.industry,
        score: s.score,
        avgChange: s.avg_change_percent,
        limitUp: s.limit_up_count,
        stockCount: s.stock_count,
      })),
      bottomSectors: bottomSectors.map(s => ({
        industry: s.industry,
        score: s.score,
        avgChange: s.avg_change_percent,
      })),
      marketBreadth: {
        up: upSectors,
        down: downSectors,
        neutral: sectors.length - upSectors - downSectors,
        upRatio,
      },
      limitUp: totalLimitUp,
      avgChange: Math.round(avgChange * 100) / 100,
      timestamp: new Date().toISOString(),
    };
    
    // 使用LLM生成市场解读
    const prompt = `基于以下A股市场数据，生成今日市场解读：

## 板块数据（Top 10）
${topSectors.map(s => `- ${s.industry}: 景气度${s.score}分, 涨幅${s.avg_change_percent > 0 ? '+' : ''}${s.avg_change_percent}%, 涨停${s.limit_up_count}只, ${s.stock_count}只股票`).join('\n')}

## 市场宽度
- 上涨板块: ${upSectors}个
- 下跌板块: ${downSectors}个
- 平盘板块: ${sectors.length - upSectors - downSectors}个
- 上涨比例: ${upRatio}%

## 涨停统计
- 总涨停: ${totalLimitUp}只

## 平均涨幅
- 板块平均涨幅: ${avgChange > 0 ? '+' : ''}${avgChange}%

请从以下角度生成市场解读：

### 一、市场基本面
（指数表现、涨跌分布、涨停跌停、市场情绪判断）

### 二、资金面分析
（资金流入板块、资金流出板块、资金特征）

### 三、政策/消息面
（市场动态、政策观察、操作建议）

### 四、风险提示
（需要关注的风险因素）

输出格式要求：
1. 每个部分用**加粗标题**
2. 关键数据用**加粗**标注
3. 操作建议要具体可执行
4. 语言简洁专业，控制在500字以内
5. 不确定的信息明确标注"不确定"`;

    const aiResponse = await aiService.chat({
      messages: [{ role: 'user', content: prompt }],
      temperature: 0.5,
      maxTokens: 1000,
    });
    
    // 解析LLM输出，生成结构化数据
    const insight = parseMarketInsight(aiResponse.content, marketData);

    // LLM 文本 + 板块景气度/涨跌家数（本地真实行情库，上面已确保 sectors 非空）→ real
    // asOf 如实透出本次数据所属交易日（R3 交易日收口）
    sendHonest(res, 'real', {
      ...insight,
      source: 'llm',
      asOf: q.asOf,
      asOfIsFallback: q.isFallback,
      ...(q.note ? { asOfNote: q.note } : {}),
    });
  } catch (error) {
    // LLM 不可用（余额不足/超时/模型错误等）或板块数据为空时，降级为规则引擎结果。
    // 注意：降级源是否够格叫 'real' 取决于规则引擎**实际**拿到的数据，
    // 故此处按 buildRuleInsight 回传的**三类可用性**三态推导，既不硬编码 'real'，
    // 也不因 breadth 单个判据就把整个响应降级掉。
    logger.error('LLM market insight failed, falling back to rule engine:', error as Error);
    try {
      const db = getDb();
      // 与 /ai/market-insight 保持同一套三态契约：降级路径同样按三类数据源各自的
      // 可用性分级。breadth 缺失但板块/涨停真实时必须叫 'partial'——整体标
      // 'unavailable' 会把真实取到的板块数据一并掩盖，是同一种半诚实。
      const { insight: fallback, hasMarketData, hasSectorData, hasLimitUpData } = await buildRuleInsight(db);
      const fallbackDataSource = hasMarketData ? (hasSectorData && hasLimitUpData ? 'real' : 'partial') : (hasSectorData || hasLimitUpData ? 'partial' : 'unavailable');
      sendHonest(res, fallbackDataSource, {
        ...fallback,
        source: hasMarketData ? 'rule' : 'unavailable',
      });
    } catch (fallbackErr) {
      logger.error('Rule engine fallback also failed:', fallbackErr as Error);
      res.status(500).json({
        success: false,
        dataSource: 'unavailable',
        error: '市场解读生成失败',
        message: 'LLM 与规则引擎均未产出任何市场解读',
        timestamp: new Date().toISOString(),
      });
    }
  }
}));

/**
 * 解析LLM输出，生成结构化市场解读
 */
function parseMarketInsight(llmOutput: string, marketData: any) {
  // 提取各部分
  const sections = [];
  
  // 解析市场基本面
  const fundamentalMatch = llmOutput.match(/### 一、市场基本面([\s\S]*?)(?=### 二、|$)/);
  if (fundamentalMatch) {
    sections.push({
      title: '一、市场基本面',
      icon: '📊',
      text: formatInsightSection(fundamentalMatch[1]),
    });
  }
  
  // 解析资金面分析
  const capitalMatch = llmOutput.match(/### 二、资金面分析([\s\S]*?)(?=### 三、|$)/);
  if (capitalMatch) {
    sections.push({
      title: '二、资金面分析',
      icon: '💰',
      text: formatInsightSection(capitalMatch[1]),
    });
  }
  
  // 解析政策/消息面
  const policyMatch = llmOutput.match(/### 三、政策\/消息面([\s\S]*?)(?=### 四、|$)/);
  if (policyMatch) {
    sections.push({
      title: '三、政策/消息面',
      icon: '📰',
      text: formatInsightSection(policyMatch[1]),
    });
  }
  
  // 解析风险提示
  const riskMatch = llmOutput.match(/### 四、风险提示([\s\S]*?)$/);
  if (riskMatch) {
    sections.push({
      title: '四、风险提示',
      icon: '⚠️',
      text: formatInsightSection(riskMatch[1]),
    });
  }
  
  // 如果解析失败，使用整个输出
  if (sections.length === 0) {
    sections.push({
      title: '市场解读',
      icon: '📊',
      text: llmOutput,
    });
  }
  
  // 判断市场情绪
  const avgChange = marketData.avgChange;
  let mood, moodEmoji;
  if (avgChange > 1.5 && marketData.marketBreadth.upRatio > 70) {
    mood = '强势上攻';
    moodEmoji = '🔥';
  } else if (avgChange > 0.5) {
    mood = '温和上行';
    moodEmoji = '📈';
  } else if (avgChange > -0.3) {
    mood = '震荡整理';
    moodEmoji = '⚖️';
  } else if (avgChange > -1) {
    mood = '弱势调整';
    moodEmoji = '📉';
  } else {
    mood = '大幅下挫';
    moodEmoji = '🌧️';
  }
  
  // ---- 前端契约字段（DiscoverPage v3 渲染依赖）----
  const summary = `${mood}${moodEmoji}：板块平均涨幅 ${marketData.avgChange > 0 ? '+' : ''}${marketData.avgChange}%，上涨 ${marketData.marketBreadth.up} 个板块、下跌 ${marketData.marketBreadth.down} 个板块，涨停 ${marketData.limitUp} 只。`;
  const points = sections.flatMap((s: any) =>
    s.text.split('\n').filter((l: string) => l.trim())
  );
  const metrics: Record<string, string> = {
    '板块平均涨幅': `${marketData.avgChange > 0 ? '+' : ''}${marketData.avgChange}%`,
    '上涨板块': `${marketData.marketBreadth.up} 个`,
    '下跌板块': `${marketData.marketBreadth.down} 个`,
    '上涨占比': `${marketData.marketBreadth.upRatio}%`,
    '涨停': `${marketData.limitUp} 只`,
  };

  return {
    mood,
    moodEmoji,
    summary,
    points,
    metrics,
    sections,
    marketBreadth: {
      up: marketData.marketBreadth.up,
      down: marketData.marketBreadth.down,
      neutral: marketData.marketBreadth.neutral,
      breadthRatio: marketData.marketBreadth.upRatio / 100,
      stockUpRatio: marketData.marketBreadth.upRatio,
    },
    avgIndexChange: marketData.avgChange,
    topSectors: marketData.sectors.map((s: any) => ({
      industry: s.industry,
      score: s.score,
      avgChange: s.avgChange,
    })),
    weakSectors: marketData.bottomSectors.map((s: any) => ({
      industry: s.industry,
      score: s.score,
      avgChange: s.avgChange,
    })),
    limitUpCount: marketData.limitUp,
    // 【诚实红线 · P0-REALCLAIM 同族】本函数的 marketData 只来自
    // getSectorMomentumScore()（板块维度），**不含跌停家数**。
    // 此处原写死 0 = 「今天 0 家跌停」，是一个凭空的业务结论，
    // 且随 dataSource:'real' 出街。查不到就写 null。
    limitDownCount: null,
    timestamp: Date.now(),
  };
}

/**
 * 格式化洞察部分
 */
function formatInsightSection(text: string): string {
  return text
    .split('\n')
    .map(line => {
      // 处理标题
      if (line.startsWith('**') && line.endsWith('**')) {
        return line;
      }
      // 处理列表项
      if (line.startsWith('-') || line.startsWith('·') || line.startsWith('•')) {
        return line;
      }
      // 处理普通段落
      return line;
    })
    .filter(line => line.trim())
    .join('\n');
}

export default router;
