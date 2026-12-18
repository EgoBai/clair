/**
 * 对话式筛选 API
 * 自然语言 → 筛选条件 → 股票结果
 */

import { Request, Response, Router } from 'express';
import { asyncHandler, sendHonest } from '../utils/apiResponse';
import { fundamentalKeys, fundamentals } from '@shared/fundamentals';
import { fundamentalJoin } from '../utils/fundamentalEvidence';
import { screeningEvidence } from '../utils/screenerValues';
import { getDb } from '../db/dbFactory';
import aiService from '../services/aiService';

import { aiTiming } from '../middleware/aiTiming';

const router = Router();

// F12/A-07: AI 接口耗时日志（端点/状态/耗时/首字节）
router.use(aiTiming);

/**
 * 业务性降级发送器：LLM 不可用 / 数据库查询失败（**不是本服务崩溃**）
 *
 * 语义判据与 ai-chat.ts 的 sendUnavailable 完全一致：HTTP 状态码表达的是
 * 「服务端有没有正常处理这个请求」，而不是「业务上有没有拿到结论」。
 *
 * 为什么这里必须从 500 改成 200（qa 蜂群连续追踪 6+ 日的 P1-②）：
 * 前端所有 AI 调用点写的都是 `if (!res.ok) throw`，5xx 会让它们在**解析响应体
 * 之前**就进 catch 分支，于是响应体里诚实标注的 dataSource / message 永远读不到，
 * 用户看到的只有页面报错或空白。响应体早已诚实，是状态码把诚实信息挡住了。
 *
 * ⚠️ 边界（重要）：只用于**已知业务性失败**（LLM 调用抛错、JSON 解析失败、
 * DB 查询抛错）。真正的代码 bug / 未捕获异常仍走 500，由 asyncHandler →
 * globalErrorHandler 统一出错误码——那种响应体不得声称是数据问题。
 * 本文件通过**收窄 try 范围**实现该区分：三个上游依赖各自独立 try/catch
 * 降级，外层 catch 只兜真正意外的崩溃。
 */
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

// ============================================================
// 秘密脱敏（P0-LEAK C-2：安全红线）
// ============================================================
/**
 * 错误文案脱敏：清除一切 API key 指纹/后缀（**连掩码都不留**）。
 *
 * 泄露链路（audit 实测 "****0a09" 出街）：
 *   gatewayFetch 上游 401 时把响应体前 500 字符塞进 HttpStatusError.message
 *   （llmGateway.ts:21），而 DeepSeek/OpenAI 的 401 body 恰好携带掩码 key：
 *   `Incorrect API key provided: sk-xxxx...****0a09. You can find your API key at ...`
 *   此前本文件 catch 层把 error.message 原样放 `details` 返回给客户端。
 *
 * 覆盖形态：
 *   - sk-/rk-/dk-/fk- 前缀的全量 key（OpenAI/DeepSeek/自建网关惯例）
 *   - `****0a09` 这类掩码后缀（上游 401 body 的默认格式）
 *   - Authorization: Bearer xxx
 *   - 32+ 位连续 hex（自建网关/第三方平台常见的无前缀 key）
 */
export function redactSecrets(input: string): string {
  return input
    .replace(/\b(?:sk|rk|dk|fk)-[A-Za-z0-9_-]{4,}/g, '[REDACTED]')
    .replace(/\*{2,}[0-9a-zA-Z]{2,}/g, '[REDACTED]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/\b[A-Fa-f0-9]{32,}\b/g, '[REDACTED]');
}

interface FilterCondition {
  field: string;
  operator: 'gt' | 'gte' | 'lt' | 'lte' | 'eq' | 'between' | 'in';
  value: number | number[] | string[];
}

interface ParsedFilter {
  conditions: FilterCondition[];
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
  limit?: number;
  explanation: string;
}

/**
 * POST /api/ai/filter
 * 自然语言筛选
 */
router.post('/ai/filter', asyncHandler(async (req: Request, res: Response) => {
  const { query, watchlistSymbols } = req.body;

  if (!query || typeof query !== 'string') {
    res.status(400).json({
      success: false,
      dataSource: 'unavailable',
      error: '请提供筛选条件描述',
      message: '缺少必需参数 query，未执行任何筛选',
    });
    return;
  }

  try {
    // 用AI解析自然语言为筛选条件
    const industries = ['交通运输','传媒','公用事业','农林牧渔','化工','医药生物','商贸零售','国防军工','基础化工','家用电器','建筑材料','建筑装饰','房地产','有色金属','机械设备','汽车','煤炭','环保','电力设备','电子','石油石化','社会服务','纺织服饰','综合','美容护理','计算机','轻工制造','通信','钢铁','银行','非银金融','食品饮料'];

    // 判断是否为自选股查询
    const isWatchlistQuery = Array.isArray(watchlistSymbols) && watchlistSymbols.length > 0;
    
    // 空自选股直接返回
    if (Array.isArray(watchlistSymbols) && watchlistSymbols.length === 0 && /自选|我的股票|我的持仓/.test(query)) {
      // 诚实空态：自选股为空 = 无真实标的可筛，不是「筛选结果为 0」
      sendHonest(res, 'unavailable', {
        query,
        filter: { conditions: [], explanation: '自选股列表为空' },
        results: [],
        total: 0,
        isWatchlistQuery: true,
        watchlistCount: 0,
        message: '用户自选股列表为空，本地真实行情库无标的可供筛选',
      });
      return;
    }
    
    const watchlistContext = isWatchlistQuery
      ? `\n重要：用户查询的是自己的自选股（共${watchlistSymbols.length}只）。请返回的conditions中不要包含通用筛选条件，只需返回空conditions数组，系统会自动限定在用户自选股范围内。explanation中说明这是自选股分析。`
      : '';

    const prompt = `你是A股筛选助手。用户用自然语言描述筛选需求，你需要将其准确转换为JSON筛选条件。

用户描述: "${query}"
${watchlistContext}

可筛选的字段和单位:
- changePercent: 涨跌幅(%) 
- turnoverRate: 换手率(%)
- marketCap: 市值(万元，1亿=10000万)
- volume: 成交量(手)
- price: 股价(元)
- peRatio / pbRatio 为倍
${fundamentalKeys.map(k=>'- '+k+' 为'+fundamentals[k][0]+'，单位'+fundamentals[k][1]).join('\n')}
基本面字段只能使用上述原键，百分数 3 表示 3%。不可将其他指标替代问题所问的字段。
- industry: 行业(必须是以下之一: ${industries.join('、')})

行业名称理解（用户口语→标准名称）:
- "科技/TMT" → ["电子", "计算机", "通信"]
- "消费" → ["食品饮料", "商贸零售", "家用电器", "纺织服饰", "轻工制造", "汽车"]
- "金融" → ["银行", "非银金融"]
- "医药/医疗" → ["医药生物"]
- "新能源" → ["电力设备", "汽车"]
- "制造/工业" → ["机械设备", "基础化工", "有色金属", "钢铁"]
- "基建" → ["建筑装饰", "建筑材料"]
- "农业" → ["农林牧渔"]
- "军工/国防" → ["国防军工"]
- "传媒/互联网" → ["传媒", "计算机"]
- "资源/周期" → ["煤炭", "石油石化", "有色金属", "钢铁"]
- "地产" → ["房地产"]
- "电力/能源" → ["公用事业", "电力设备", "煤炭"]
- "交通/物流" → ["交通运输"]

数字理解:
- "涨超5%" → changePercent > 5
- "跌超3%" → changePercent < -3
- "换手超过8%" → turnoverRate > 8
- "市值超100亿" → marketCap > 1000000
- "市盈率低于20" → pe < 20
- "股价低于10元" → price < 10

如果用户没有指定行业，conditions数组中不要包含industry条件。
如果用户描述模糊无法解析为具体筛选条件，返回空的conditions数组并解释原因。

返回纯JSON格式（不要markdown代码块）:
{"conditions": [{...}], "sortBy": "changePercent", "sortOrder": "desc", "limit": 50, "explanation": "一句话解释筛选逻辑"}`;

    // 用AI解析自然语言为筛选条件
    // ── 上游依赖 1：LLM 调用 ──
    // 独立 try/catch：LLM 网关不可用是**业务性**失败（本服务已正常走完流程、
    // 如实回报一条真实数据都没拿到），故降级为 200 + unavailable，
    // 不能让它落进外层 catch 被当成服务端崩溃返回 500。
    let aiResponse: Awaited<ReturnType<typeof aiService.chat>>;
    try {
      aiResponse = await aiService.chat({
        messages: [{ role: 'user', content: prompt }],
        temperature: 0,
        maxTokens: 200,
      });
    } catch (e) {
      console.error('对话式筛选 LLM 调用失败:', redactSecrets((e as Error).message));
      sendUnavailable(
        res,
        'AI服务暂时不可用',
        '自然语言解析服务（LLM）当前不可用，未能生成筛选条件，未执行任何数据库查询'
      );
      return;
    }

    // 解析AI返回的JSON
    let parsed: ParsedFilter;
    try {
      // 提取JSON部分
      const content = aiResponse?.content || '';
      const jsonMatch = content.match(/\{[\s\S]*\}/);
      if (!jsonMatch) {
        throw new Error('AI返回格式错误: ' + content.substring(0, 100));
      }
      // 清理JSON字符串
      const jsonStr = jsonMatch[0]
        .replace(/,\s*}/g, '}')  // 移除尾逗号
        .replace(/,\s*]/g, ']'); // 移除数组尾逗号
      parsed = JSON.parse(jsonStr);
    } catch (e) {
      // LLM 没能把自然语言解析成有效 JSON：这是**业务性**失败（上游输出不可用），
      // 不是本服务崩溃。故回 200 + unavailable，让前端能渲染诚实空态；
      // 此前这里返回 500，前端 `if (!res.ok) throw` 在解析响应体前就抛，
      // 响应体里诚实的 dataSource / message 永远读不到（P1-② 的机制）。
      sendUnavailable(
        res,
        'AI解析失败，请换个说法试试',
        'LLM 未能把自然语言解析成有效筛选条件，未执行任何数据库查询'
      );
      return;
    }

    // 构建数据库查询
    const dbInstance = getDb();
    const knex = dbInstance.connection;
    let queryBuilder = (knex as any)('stocks as s')
      .leftJoin('daily_quotes as dq', function(this: any) {
        this.on('s.id', '=', 'dq.stock_id')
          .andOn('dq.trade_date', '=', knex.raw(
            '(SELECT MAX(trade_date) FROM daily_quotes)'
          ));
      })
      .where('s.is_active', true)
      .where('dq.close_price','>',0)
      .select(
        's.symbol',
        's.name',
        's.industry',
        'dq.close_price as price',
        'dq.change_percent as changePercent',
        'dq.turnover_rate as turnoverRate',
        'dq.trade_date','dq.pe_ratio as peRatio','dq.pb_ratio as pbRatio','dq.volume',
        'dq.market_cap as marketCap'
      );

    // 如果是自选股查询，限定范围
    if (isWatchlistQuery) {
      queryBuilder = queryBuilder.whereIn('s.symbol', watchlistSymbols);
    }

    const columns:Record<string,string>={industry:'s.industry',price:'dq.close_price',changePercent:'dq.change_percent',
      turnoverRate:'dq.turnover_rate',marketCap:'dq.market_cap',volume:'dq.volume',peRatio:'dq.pe_ratio',pbRatio:'dq.pb_ratio',
      ...Object.fromEntries(fundamentalKeys.map(k=>[k,'f.'+k]))};
    const unsupported=()=>sendHonest(res,'unavailable',{query,results:[],total:0},'无可核验的条件或字段，不执行筛选');
    if (!Array.isArray(parsed.conditions) || (!parsed.conditions.length && !isWatchlistQuery) ||
      (parsed.sortBy && !Object.hasOwn(columns,parsed.sortBy)) ||
      (parsed.sortOrder && !['asc','desc'].includes(parsed.sortOrder))) return unsupported();
    const keys=new Set([...parsed.conditions.map(c=>c?.field),parsed.sortBy]);
    const requested=fundamentalKeys.filter(k=>keys.has(k));
    if (requested.length) {
      queryBuilder=queryBuilder.joinRaw(fundamentalJoin);
      try {
        const counts=await queryBuilder.clone().clearSelect()
          .count(Object.fromEntries(requested.map(k=>[k,'f.'+k]))).first();
        if (!counts || requested.some(k=>!Number(counts[k]))) return unsupported();
      } catch { return unsupported(); }
      queryBuilder=queryBuilder.select('f.evidence_id','f.report_date','f.balance_date','f.evidence',...fundamentalKeys.map(k=>'f.'+k));
    }
    for (const cond of parsed.conditions) {
      if (!cond || !Object.hasOwn(columns,cond.field)) return unsupported();
      const field=columns[cond.field];
      const arr=Array.isArray(cond.value);
      if (!['gt','gte','lt','lte','eq','in','between'].includes(cond.operator)
        || (arr !== ['in','between'].includes(cond.operator))
        || (Array.isArray(cond.value) && (!cond.value.length || (cond.operator==='between' && cond.value.length!==2)))
        || (cond.field!=='industry' && ![cond.value].flat().every(v=>typeof v==='number' && Number.isFinite(v))))
        return unsupported();
      switch (cond.operator) {
        case 'gt':
          queryBuilder = queryBuilder.where(field, '>', cond.value);
          break;
        case 'gte':
          queryBuilder = queryBuilder.where(field, '>=', cond.value);
          break;
        case 'lt':
          queryBuilder = queryBuilder.where(field, '<', cond.value);
          break;
        case 'lte':
          queryBuilder = queryBuilder.where(field, '<=', cond.value);
          break;
        case 'eq':
          queryBuilder = queryBuilder.where(field, cond.value);
          break;
        case 'between':
          if (Array.isArray(cond.value) && cond.value.length === 2) {
            queryBuilder = queryBuilder.whereBetween(field, cond.value as [number, number]);
          }
          break;
        case 'in':
          if (Array.isArray(cond.value)) {
            queryBuilder = queryBuilder.whereIn(field, cond.value as string[]);
          }
          break;
      }
    }

    // 排序
    const sortField=columns[parsed.sortBy || 'changePercent'];
    queryBuilder=queryBuilder.orderBy(sortField,parsed.sortOrder || 'desc');
    queryBuilder=queryBuilder.limit(Number.isInteger(parsed.limit) ? Math.max(1,Math.min(200,Number(parsed.limit))) : 50);

    // ── 上游依赖 2：数据库查询 ──
    // 同样独立 try/catch：库不可用/查询异常是业务性失败，降级为 200 + unavailable。
    // 只包住 `await queryBuilder` 这一行（真正的 I/O 点），查询**构建**段的代码
    // bug 仍落外层 catch 走 500——避免把编程错误误报成「数据不可用」。
    let results: any[];
    try {
      results = await queryBuilder;
      results=results.map(row=>{
        const evidence=screeningEvidence(row);
        const stock={...row};
        delete stock.evidence;
        for (const k of fundamentalKeys) if (k in stock) stock[k]=evidence.fundamentalEvidence?.values[k] ?? null;
        return {...stock,tradeDate:evidence.tradeDate,marketCapUnit:'万元',fundamentalEvidence:evidence.fundamentalEvidence};
      });
    } catch (e) {
      console.error('对话式筛选 DB 查询失败:', redactSecrets((e as Error).message));
      sendUnavailable(
        res,
        '行情库查询失败',
        '本地真实行情库查询异常，未能执行筛选，未返回任何筛选结果'
      );
      return;
    }

    // 诚实契约：先探测真实行情库是否真有当日行情（与本次筛选条件无关），
    // 否则「results 为空」会被误读成「今天没有股票符合你的条件」。
    let marketHasData = true;
    try {
      const probe = await (knex as any)('daily_quotes')
        .whereRaw('trade_date = (SELECT MAX(trade_date) FROM daily_quotes)')
        .first();
      marketHasData = !!probe;
    } catch {
      marketHasData = false;
    }

    if (!marketHasData) {
      sendHonest(res, 'unavailable', {
        query,
        filter: parsed,
        results: [],
        total: 0,
        isWatchlistQuery,
        watchlistCount: isWatchlistQuery ? watchlistSymbols.length : undefined,
        message: '本地真实行情库无任何当日行情记录，筛选未在真实数据上执行，空结果不代表「无标的符合条件」',
      });
      return;
    }

    sendHonest(res, 'real', {
      query,
      filter: parsed,
      results,
      total: results.length,
      isWatchlistQuery,
      watchlistCount: isWatchlistQuery ? watchlistSymbols.length : undefined,
    });
  } catch (error) {
    // 能走到这里说明是**真正意外的崩溃**（查询构建段代码 bug、未预期异常等），
    // 不是已识别的业务性降级——那三类（LLM 调用 / JSON 解析 / DB 查询）都在
    // 上方各自独立 try/catch 里返回 200 + unavailable 了。
    // 故这里保持 500，且不得声称是数据问题（会误导排查方向）。
    //
    // 【P0-LEAK C-2 安全红线】此前这里把 error.message 原样放 `details` 出街，
    // 而 message 可能是 HttpStatusError 的「上游 401 body 前 500 字符」，
    // 内含掩码 key（实测 "****0a09"）。修复：
    //   1. 响应体**完全不透传**上游错误 message——响应里连掩码指纹都不留，
    //      比任何正则脱敏更稳（正则总有形态漏网：非 sk- 前缀的自建 key、
    //      DB 连接串里的密码等都可能进 message）；
    //   2. 服务端日志同样脱敏后再落盘，避免 stdout 里留全量/半量 key。
    console.error('对话式筛选失败:', redactSecrets((error as Error).message));
    res.status(500).json({
      success: false,
      dataSource: 'unavailable',
      error: '筛选失败，请稍后重试',
      message: '筛选流程失败（LLM 或数据库查询异常），未返回任何筛选结果',
    });
  }
}));

export default router;
