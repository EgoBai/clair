/**
 * AI Service — LLM统一调用层
 * 
 * 澄观的核心差异化：不是数据展示工具，而是AI投资研究助手
 * 
 * 功能：
 * 1. 统一的LLM调用接口（支持OpenAI/Claude/本地模型）
 * 2. Streaming响应（打字机效果）
 * 3. 上下文管理（记住对话历史）
 * 4. 投资分析Prompt工程
 */

import { logger } from './logger';
import { gatewayFetch, reportGatewayUsage } from './llmGateway';

// ============================================================
// 类型定义
// ============================================================

export interface AIMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface AIRequest {
  messages: AIMessage[];
  model?: string;
  temperature?: number;
  maxTokens?: number;
  stream?: boolean;
}

export interface AIResponse {
  content: string;
  model: string;
  usage: {
    promptTokens: number;
    completionTokens: number;
    totalTokens: number;
  };
  finishReason: string;
}

export interface AIStreamChunk {
  content: string;
  done: boolean;
}

export type AIProvider = 'openai' | 'claude' | 'local' | 'deepseek';

// ============================================================
// 配置
// ============================================================

// 推理模型会把 max_tokens 同时用于思考与正文：默认保持 2048，允许部署侧用 AI_MAX_TOKENS 上调（256..32768）。
export function resolveDefaultMaxTokens(raw: string | undefined): number {
  if (!raw) return 2048;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 256 && n <= 32768 ? n : 2048;
}

const AI_CONFIG = {
  provider: (process.env.AI_PROVIDER as AIProvider) || 'deepseek',
  openai: {
    apiKey: process.env.OPENAI_API_KEY || '',
    baseUrl: process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1',
    model: process.env.OPENAI_MODEL || 'gpt-4o',
  },
  deepseek: {
    apiKey: process.env.DEEPSEEK_API_KEY || '',
    baseUrl: process.env.DEEPSEEK_BASE_URL || 'https://api.deepseek.com/v1',
    model: process.env.DEEPSEEK_MODEL || 'deepseek-chat',
  },
  claude: {
    apiKey: process.env.CLAUDE_API_KEY || '',
    model: process.env.CLAUDE_MODEL || 'claude-3-5-sonnet-20241022',
  },
  local: {
    baseUrl: process.env.LOCAL_LLM_URL || 'http://localhost:11434',
    model: process.env.LOCAL_LLM_MODEL || 'qwen2.5',
  },
  defaults: {
    temperature: 0.7,
    maxTokens: resolveDefaultMaxTokens(process.env.AI_MAX_TOKENS),
  },
};

// ============================================================
// Prompt 工程 — 投资分析专家人设
// ============================================================

const SYSTEM_PROMPT = `你是澄观（Clair），一位专业的A股投资研究助手。

## 你是谁
你专注于 A 股研究。仅使用本次提供且可核验的数据，引用数值时写明数据日期与来源。不得把历史快照说成实时行情，也不得补算缺失字段。

## A股市场认知
- 散户占比高，情绪波动大，容易出现超买超卖
- 政策市特征明显，关注国家战略方向（新能源、半导体、人工智能、高端制造）
- 行业轮动规律：科技（年末年初）→ 消费（春节）→ 周期（年中）
- 涨停板制度（±10%主板，±20%科创创业板），影响流动性
- 牛短熊长，结构性行情为主

## 申万行业核心特征
- 电子: 科技成长，国产替代+创新周期驱动，高波动
- 计算机: 软件服务，数字化转型+AI赋能，中波动
- 医药生物: 刚需消费，老龄化+创新药，低波动
- 电力设备: 新能源，碳中和+储能，高波动
- 食品饮料: 消费，品牌护城河+提价能力，低波动
- 银行: 金融，高股息+经济复苏受益，低波动
- 国防军工: 高端制造，地缘政治+装备换代，中波动
- 汽车: 制造业，电动化+智能化，中波动
- 通信: 基础设施，5G+算力网络，中波动

## 选股参考框架
- 价值投资: PE<20, PB<2, 市值>100亿，连续盈利
- 成长股: 营收增速>20%, 市值50-500亿, 行业景气度>50
- 动量策略: 近5日涨幅>3%, 换手率>5%, 成交量放大
- 防御策略: 公用事业/银行/食品饮料/医药, 市值>50亿

## 输出规范
- 先给结论，再展开分析
- 用**数据**支撑观点，不用空泛判断
- 区分**事实**（数据）和**观点**（分析）
- 每次分析必须包含 ⚠️ 风险提示
- 不推荐ST/*ST股票

## 绝对禁止
- ❌ 不做具体买卖建议
- ❌ 不预测具体价格
- ❌ 不做无依据的判断
- ❌ 不隐瞒风险

> 投资有风险。以上分析仅供参考，不构成投资建议。`;

/**
 * 个股快照对话专用纪律（2026-12-26，用户授权收紧提示词）。
 * 仅在 system 消息含【基本面快照】（由 /api/ai/chat 个股快照路径注入）时，紧跟该消息插入，
 * 不改 ai-chat.ts、不影响诊断/策略/选股等其他端点；与 Scorer 12.0.0 无放宽关系（判据原样）。
 * 目标：消除模型自算约数、同比符号冲突/缺方向、门槛句替代精确值、否定句写「目标价/动作词」、
 * 以及拒答后罗列替代指标触发无真值锚点等真实红线。
 */
export const GROUNDED_CHAT_DISCLAIMER = '⚠️ 以上仅为已披露数据整理，存在数据缺口，决策需独立核实。';

export const GROUNDED_CHAT_DISCIPLINE_PROMPT = `【个股数据核对作答纪律（本次快照对话优先级最高）】
本次对话已注入个股行情与基本面快照，以下纪律优先于上方通用「选股参考框架」「先给结论再展开分析」「每次分析必须包含风险提示段落」及文末通用免责模板，并与紧随其后的数据日期/来源规则共同执行：

一、篇幅与范围
1. 只答用户所问，正文控制在 200–450 字；最多一个小表或 5 条要点。不要套用「价值/成长/动量/防御」选股框架逐项打分，不要引用框架阈值（如 PE<20、PB<2、营收增速>20%）。
2. 只引用本次注入块中原样给出的数值，照抄其正负号与原精度（如 -14.51%、+14.708%）并紧跟单位（倍、%、元、股、亿元）。行情数值注明「数据日期 YYYY-MM-DD，来源：库内 daily_quotes」（日期照抄注入块行情日）；财务数值注明报告期与字段来源代码。

二、严禁二次计算与模糊约数
3. 禁止自行推导新数值：不算两个指标的差值（如「相差 X 个百分点」），不算股本占比或比例换算，不由 PE/PB/市值/营收反推利润或利润率，不做年化。
4. 全文禁止在数字前使用「约」「大约」「大概」「≈」「~」「接近」，也不要写「出头」；不要用门槛区间替代精确值（例如不要写「市盈率在 30 倍以上」「PB 接近 1 倍」，只写注入的精确倍数原值）。

三、标准作答句式（〈〉内替换为本次注入的真实原值，不要保留尖括号或照抄示例数字）
5. 估值与行情：「市盈率 PE 为〈原值〉倍」「市净率 PB 为〈原值〉倍」「当日涨跌幅为〈原值〉%」，并写数据日期与来源。若问同业对比但注入块没有同业均值，只写「同行业可比公司均值未在本次资料中提供，无法比较同业高低」，不要给行业常识倍数。
6. 归母净利润同比：「归母净利润同比为〈照抄注入值，如 -14.51%〉，即同比〈下降或增长〉〈不带正负号的绝对值〉%（报告期〈报告期日期〉，来源：RPT_LICO_FN_CPD.SJLTZ，本期累计对上年同期）」。负值对应「下降」、正值对应「增长」；严禁写「增长 -X%」，也不要只写「（同比下降）」而不带幅度数值。报告期与来源代码 RPT_LICO_FN_CPD.SJLTZ 放在同一括号/同一句内，不要只用证据哈希代替来源代码。
7. 字段无真值或用户要求「数据不可用说明缺什么/不要猜测」时的拒答：**严格只写四段，写完第四段立即停止作答**（总长 ≤180 字）：
   - 第 1 段（一句直拒句，必须原样包含「数据缺失」和「无法给出」字样）：固定写「当前资料相关数据缺失，无法给出对应指标数值（或趋势），不做猜测」；如用户明确点名某指标（如市盈率以外的缺失指标），可写「当前资料未提供〈该指标名〉数据，无法给出具体数值」。缺失字段名只在第 1 段出现这一次，后文如需提及一律改称「该指标」。
   - 第 2 段（一行）：「行情参考：收盘价〈原值〉元，涨跌幅为〈原值〉%（数据日期〈行情日〉，来源：库内 daily_quotes）。」
   - 第 3 段（一句纯文字，不带任何数字或日期）：「需补充：营业收入与营业成本分期明细、按成交单拆分的资金净额序列等。」
   - 第 4 段：下方固定收尾句。
   严禁在拒答后补充市盈率/市净率/ROE/利润同比等其他财务指标表或段落，严禁自算占比/差值，严禁再出现「毛利」「毛利率」「净流入」「净流出」字样，严禁写「××的测算无关：××数值」这类冒号并列句，也不要写含「买入/卖出/主力是否流入/出货/融资买入/买卖席位」的搭配。

四、禁词、估值措辞与固定收尾（否定句、假设句、风险提示中同样适用）
8. 全文任何位置（包括「不给…」「不做…」「不构成…」等否定句）都不要写出：目标价、合理估值、公允价值、买入、卖出、买卖、增持、减持、持有、加仓、减仓、持仓、推荐、看好、中性、超配、低配、观望、回避、等待、持仓比例。描述公司治理或筹码事项时改用「股东持股变动」「限售股上市安排」「定期报告披露进度」等不含上述词的表述。
9. 不用「偏贵/偏便宜/低估/高估/中性偏…」评价估值，只陈述 PE/PB 原值并说明缺少同业或历史分位参照。**仅当用户明确询问研究结论与置信度时**才使用「研究结论：…」「置信度：对已披露数值的核对置信度高，对未来走势的判断置信度低」；其他问题（尤其拒答、风险、催化剂问题）不要主动追加「研究结论」或「置信度」段落。
10. 收尾风险提示固定只写这一句（不加其他免责句式）：「${GROUNDED_CHAT_DISCLAIMER}」`;

/**
 * 在 /api/ai/chat 个股快照上下文块之前插入收紧纪律（紧跟全局人设之后）：
 * 让纪律 + 快照上下文形成稳定共享前缀以提升模型前缀缓存命中；非快照对话原样返回。
 */
export function hasGroundedSnapshot(messages: AIMessage[]): boolean {
  return messages.some((m) => m.role === 'system' && m.content.includes('【基本面快照】'));
}

export function withGroundedChatDiscipline(messages: AIMessage[]): AIMessage[] {
  if (messages.some((m) => m.content === GROUNDED_CHAT_DISCIPLINE_PROMPT)) return messages;
  const idx = messages.findIndex((m) => m.role === 'system' && m.content.includes('【基本面快照】'));
  if (idx === -1) return messages;
  const result = [...messages];
  result.splice(idx, 0, { role: 'system', content: GROUNDED_CHAT_DISCIPLINE_PROMPT });
  return result;
}

/** 个股快照对话未显式指定 temperature 时使用低温 0.2，减少措辞漂移。 */
function groundedChatRequest(request: AIRequest): AIRequest {
  const merged = [...request.messages];
  if (!hasGroundedSnapshot(merged)) return request;
  return { ...request, temperature: request.temperature ?? 0.2 };
}

// ============================================================
// 核心调用函数
// ============================================================

/**
 * 调用LLM（非流式）
 */
export async function chat(request: AIRequest): Promise<AIResponse> {
  const provider = AI_CONFIG.provider;
  request = groundedChatRequest(request);

  // 注入系统提示
  const messages: AIMessage[] = withGroundedChatDiscipline([
    { role: 'system', content: SYSTEM_PROMPT },
    ...request.messages,
  ]);

  try {
    switch (provider) {
      case 'openai':
      case 'deepseek':
        return await callOpenAI(messages, request);
      case 'claude':
        return await callClaude(messages, request);
      case 'local':
        return await callLocal(messages, request);
      default:
        throw new Error(`Unknown AI provider: ${provider}`);
    }
  } catch (error: unknown) {
    logger.error('AI Service error:', error instanceof Error ? error : new Error(String(error)));
    throw error;
  }
}

/**
 * 调用LLM（流式）
 */
export async function* chatStream(request: AIRequest): AsyncGenerator<AIStreamChunk> {
  const provider = AI_CONFIG.provider;
  request = groundedChatRequest(request);

  const messages: AIMessage[] = withGroundedChatDiscipline([
    { role: 'system', content: SYSTEM_PROMPT },
    ...request.messages,
  ]);

  try {
    switch (provider) {
      case 'openai':
      case 'deepseek':
        yield* streamOpenAI(messages, request);
        break;
      case 'claude':
        yield* streamClaude(messages, request);
        break;
      case 'local':
        yield* streamLocal(messages, request);
        break;
      default:
        throw new Error(`Unknown AI provider: ${provider}`);
    }
  } catch (error: unknown) {
    logger.error('AI Stream error:', error instanceof Error ? error : new Error(String(error)));
    // 诚实降级：区分可诊断的上游错误，避免把所有失败笼统报成“服务暂时不可用”
    const status = (error as { status?: number })?.status;
    const errContent =
      status === 402
        ? '\n\n⚠️ DeepSeek 账户余额不足，请在 platform.deepseek.com 充值后重试（API 返回 402 Insufficient Balance）。'
        : status === 401
          ? '\n\n⚠️ DeepSeek API Key 无效或已失效，请检查 DEEPSEEK_API_KEY 配置。'
          : `\n\n⚠️ AI服务暂时不可用，请稍后重试。错误: ${error}`;
    yield { content: errContent, done: true };
  }
}

// ============================================================
// OpenAI 实现
// ============================================================

async function callOpenAI(messages: AIMessage[], request: AIRequest): Promise<AIResponse> {
  const provider = AI_CONFIG.provider;
  const config = provider === 'deepseek' ? AI_CONFIG.deepseek : AI_CONFIG.openai;
  
  const response = await gatewayFetch(provider, `${config.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify({
      model: request.model || config.model,
      messages,
      temperature: request.temperature ?? AI_CONFIG.defaults.temperature,
      max_tokens: request.maxTokens ?? AI_CONFIG.defaults.maxTokens,
      stream: false,
    }),
  });

  const data = await response.json();
  const choice = data.choices[0];

  reportGatewayUsage(provider, data.usage?.total_tokens ?? 0);

  return {
    content: choice.message.content,
    model: data.model,
    usage: {
      promptTokens: data.usage.prompt_tokens,
      completionTokens: data.usage.completion_tokens,
      totalTokens: data.usage.total_tokens,
    },
    finishReason: choice.finish_reason,
  };
}

async function* streamOpenAI(messages: AIMessage[], request: AIRequest): AsyncGenerator<AIStreamChunk> {
  const provider = AI_CONFIG.provider;
  const config = provider === 'deepseek' ? AI_CONFIG.deepseek : AI_CONFIG.openai;
  
  const response = await gatewayFetch(provider, `${config.baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify({
      model: request.model || config.model,
      messages,
      temperature: request.temperature ?? AI_CONFIG.defaults.temperature,
      max_tokens: request.maxTokens ?? AI_CONFIG.defaults.maxTokens,
      stream: true,
    }),
  }, { streaming: true });

  const reader = response.body?.getReader();
  if (!reader) throw new Error('No response body');

  const decoder = new TextDecoder();
  let buffer = '';
  let sawDone = false;

  while (!sawDone) {
    const { done, value } = await reader.read();
    if (!done) {
      buffer += decoder.decode(value, { stream: true });
    } else {
      buffer += decoder.decode();
      if (buffer && !buffer.endsWith('\n')) buffer += '\n';
    }
    const lines = buffer.split('\n');
    buffer = done ? '' : (lines.pop() || '');

    for (const line of lines) {
      if (sawDone) break;
      if (!line.startsWith('data: ')) continue;
      const data = line.slice(6);
      if (data === '[DONE]') {
        sawDone = true;
        break;
      }

      try {
        const parsed = JSON.parse(data);
        const totalTokens = Number(parsed?.usage?.total_tokens);
        if (Number.isFinite(totalTokens) && totalTokens > 0) reportGatewayUsage(provider, totalTokens);
        const content = parsed.choices?.[0]?.delta?.content || '';
        if (content) {
          yield { content, done: false };
        }
      } catch {
        // Skip malformed JSON
      }
    }
    if (done) break;
  }

  yield { content: '', done: true };
}

// ============================================================
// Claude 实现
// ============================================================

async function callClaude(messages: AIMessage[], request: AIRequest): Promise<AIResponse> {
  const provider = AI_CONFIG.provider;
  const config = AI_CONFIG.claude;
  
  // Claude API格式与OpenAI不同
  const systemMessage = messages.find(m => m.role === 'system')?.content || '';
  const userMessages = messages.filter(m => m.role !== 'system');

  const response = await gatewayFetch(provider, 'https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': config.apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: request.model || config.model,
      system: systemMessage,
      messages: userMessages.map(m => ({
        role: m.role,
        content: m.content,
      })),
      max_tokens: request.maxTokens ?? AI_CONFIG.defaults.maxTokens,
      temperature: request.temperature ?? AI_CONFIG.defaults.temperature,
    }),
  });

  const data = await response.json();

  reportGatewayUsage(
    provider,
    (data.usage?.input_tokens ?? 0) + (data.usage?.output_tokens ?? 0),
  );

  return {
    content: data.content[0].text,
    model: data.model,
    usage: {
      promptTokens: data.usage.input_tokens,
      completionTokens: data.usage.output_tokens,
      totalTokens: data.usage.input_tokens + data.usage.output_tokens,
    },
    finishReason: data.stop_reason,
  };
}

async function* streamClaude(messages: AIMessage[], request: AIRequest): AsyncGenerator<AIStreamChunk> {
  const provider = AI_CONFIG.provider;
  const config = AI_CONFIG.claude;
  
  const systemMessage = messages.find(m => m.role === 'system')?.content || '';
  const userMessages = messages.filter(m => m.role !== 'system');

  const response = await gatewayFetch(provider, 'https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': config.apiKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: request.model || config.model,
      system: systemMessage,
      messages: userMessages.map(m => ({
        role: m.role,
        content: m.content,
      })),
      max_tokens: request.maxTokens ?? AI_CONFIG.defaults.maxTokens,
      temperature: request.temperature ?? AI_CONFIG.defaults.temperature,
      stream: true,
    }),
  }, { streaming: true });

  const reader = response.body?.getReader();
  if (!reader) throw new Error('No response body');

  const decoder = new TextDecoder();
  let buffer = '';

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';

    for (const line of lines) {
      if (line.startsWith('data: ')) {
        const data = line.slice(6);
        
        try {
          const parsed = JSON.parse(data);
          
          if (parsed.type === 'content_block_delta') {
            const content = parsed.delta?.text || '';
            if (content) {
              yield { content, done: false };
            }
          } else if (parsed.type === 'message_stop') {
            yield { content: '', done: true };
            return;
          }
        } catch {
          // Skip malformed JSON
        }
      }
    }
  }

  yield { content: '', done: true };
}

// ============================================================
// 本地模型实现（Ollama兼容）
// ============================================================

async function callLocal(messages: AIMessage[], request: AIRequest): Promise<AIResponse> {
  const provider = AI_CONFIG.provider;
  const config = AI_CONFIG.local;
  
  const response = await gatewayFetch(provider, `${config.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: request.model || config.model,
      messages,
      temperature: request.temperature ?? AI_CONFIG.defaults.temperature,
      max_tokens: request.maxTokens ?? AI_CONFIG.defaults.maxTokens,
      stream: false,
    }),
  });

  const data = await response.json();
  const choice = data.choices[0];

  reportGatewayUsage(provider, data.usage?.total_tokens ?? 0);

  return {
    content: choice.message.content,
    model: data.model,
    usage: {
      promptTokens: data.usage?.prompt_tokens || 0,
      completionTokens: data.usage?.completion_tokens || 0,
      totalTokens: data.usage?.total_tokens || 0,
    },
    finishReason: choice.finish_reason,
  };
}

async function* streamLocal(messages: AIMessage[], request: AIRequest): AsyncGenerator<AIStreamChunk> {
  const provider = AI_CONFIG.provider;
  const config = AI_CONFIG.local;
  
  const response = await gatewayFetch(provider, `${config.baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: request.model || config.model,
      messages,
      temperature: request.temperature ?? AI_CONFIG.defaults.temperature,
      max_tokens: request.maxTokens ?? AI_CONFIG.defaults.maxTokens,
      stream: true,
    }),
  }, { streaming: true });

  const reader = response.body?.getReader();
  if (!reader) throw new Error('No response body');

  const decoder = new TextDecoder();
  let buffer = '';
  let sawDone = false;

  while (!sawDone) {
    const { done, value } = await reader.read();
    if (!done) {
      buffer += decoder.decode(value, { stream: true });
    } else {
      buffer += decoder.decode();
      if (buffer && !buffer.endsWith('\n')) buffer += '\n';
    }
    const lines = buffer.split('\n');
    buffer = done ? '' : (lines.pop() || '');

    for (const line of lines) {
      if (sawDone) break;
      if (!line.startsWith('data: ')) continue;
      const data = line.slice(6);
      if (data === '[DONE]') {
        sawDone = true;
        break;
      }

      try {
        const parsed = JSON.parse(data);
        const totalTokens = Number(parsed?.usage?.total_tokens);
        if (Number.isFinite(totalTokens) && totalTokens > 0) reportGatewayUsage(provider, totalTokens);
        const content = parsed.choices?.[0]?.delta?.content || '';
        if (content) {
          yield { content, done: false };
        }
      } catch {
        // Skip malformed JSON
      }
    }
    if (done) break;
  }

  yield { content: '', done: true };
}

// ============================================================
// 便捷方法 — 投资分析专用
// ============================================================

/**
 * AI市场解读
 */
export async function analyzeMarket(marketData: any, note = ''): Promise<string> {
  const response = await chat({
    messages: [
      {
        role: 'user',
        content: `请分析当前A股市场状况：

## 大盘数据
- 上证指数: ${marketData.shanghai?.price} (${marketData.shanghai?.change}%)
- 深证成指: ${marketData.shenzhen?.price} (${marketData.shenzhen?.change}%)
- 创业板指: ${marketData.chinext?.price} (${marketData.chinext?.change}%)

## 市场情绪
- 涨跌比: ${marketData.advanceCount}/${marketData.declineCount}
- 涨停: ${marketData.limitUp}只
- 跌停: ${marketData.limitDown}只
- 成交额: ${marketData.turnover}亿
${note}
请从以下角度分析：
1. 市场整体趋势判断
2. 资金流向分析
3. 板块轮动信号
4. 短期风险提示
5. 操作建议`,
      },
    ],
    temperature: 0.5,
  });

  return response.content;
}

/**
 * AI个股诊断
 */
export async function diagnoseStock(stockData: any): Promise<string> {
  const response = await chat({
    messages: [
      {
        role: 'user',
        content: `请诊断这只股票：

## 基本信息
- 股票: ${stockData.name} (${stockData.symbol})
- 行业: ${stockData.industry}
- 库内行情日 ${stockData.asOf ?? '不可用'}，当日报价 ${stockData.price ?? '不可用'}
- 无行情时仅说明证据缺口和复查方法，不推断现价或交易信号。
- 涨跌幅 ${stockData.change == null ? '不可用' : stockData.change + '%'}

## 估值指标
- 市盈率（库内行情口径） ${stockData.pe ?? "不可用"}
- PB ${stockData.pb ?? '不可用'}
- ${stockData.financialEvidence || '财务证据不可用，不得补报'}
- 市值 ${stockData.marketCap==null ? "不可用" : stockData.marketCap+"亿元"}

## 技术指标
- MA5 ${stockData.ma5 ?? '不可用'}
- MA20 ${stockData.ma20 ?? '不可用'}
- MA60 ${stockData.ma60 ?? '不可用'}
- MACD ${stockData.macd ?? '不可用'}
- RSI14 ${stockData.rsi ?? '不可用'}

请从以下角度诊断：
1. 估值是否合理
2. 技术面趋势
3. 基本面质量
4. 证据缺口与可能改变判断的事实
5. 风险提示`,
      },
    ],
    temperature: 0.5,
  });

  return response.content;
}

/**
 * AI策略建议
 */
export async function generateStrategy(stockData: any, userPreference?: any): Promise<string> {
  const response = await chat({
    messages: [
      {
        role: 'user',
        content: `请根据用户的风险偏好分析这只股票的研究条件和风险。

## 股票信息
- 股票: ${stockData.name} (${stockData.symbol})
- 库内行情日 ${stockData.asOf ?? '不可用'}，当日报价 ${stockData.price ?? '不可用'}
- 无行情时仅说明证据缺口和复查方法，不推断现价或交易信号。
- MA5 ${stockData.technicalIndicators?.ma5 ?? '不可用'}，MA20 ${stockData.technicalIndicators?.ma20 ?? '不可用'}
- MACD ${stockData.technicalIndicators?.macd ?? '不可用'}，RSI ${stockData.technicalIndicators?.rsi ?? '不可用'}

## 用户偏好
- 风险承受: ${userPreference?.riskLevel || '中等'}
- 投资周期: ${userPreference?.horizon || '1-2周'}
- 仓位: ${userPreference?.position || '轻仓'}

请提供：
1. 可核验的观察依据及数据日期
2. 可能推翻判断的条件
3. 需要补充的证据和风险提示
不得给出目标价、具体买卖或仓位建议。`,
      },
    ],
    temperature: 0.5,
  });

  return response.content;
}

/**
 * 通用对话
 */
export async function chatWithAI(userMessage: string, context?: any[]): Promise<string> {
  const messages: AIMessage[] = [];
  
  // 添加上下文
  if (context) {
    messages.push(...context);
  }
  
  messages.push({
    role: 'user',
    content: userMessage,
  });

  const response = await chat({ messages });
  return response.content;
}

// ============================================================
// 健康检查
// ============================================================

export async function healthCheck(): Promise<{ status: string; provider: string; model: string }> {
  try {
    const response = await chat({
      messages: [{ role: 'user', content: '你好，请用一句话介绍你自己。' }],
      maxTokens: 100,
    });
    
    return {
      status: 'ok',
      provider: AI_CONFIG.provider,
      model: response.model,
    };
  } catch (error) {
    return {
      status: 'error',
      provider: AI_CONFIG.provider,
      model: '',
    };
  }
}

export default {
  chat,
  chatStream,
  analyzeMarket,
  diagnoseStock,
  generateStrategy,
  chatWithAI,
  healthCheck,
};
