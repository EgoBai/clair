import { accountId } from '../../utils/authToken';
import { withLocalWrite } from '../../utils/accountStore';
import {
  idleRecoveryConversation,
  resolveRecoveryTurn,
  useRecoveryReport,
  type RecoveryConversation,
} from '../../utils/riskRecovery';
/**
 * ChatPanel — AI对话界面组件（上下文感知版）
 * 
 * 澄

  // 外部预填问题（如ScreenerPage的AI助手栏点击chip）
  useEffect(() => {
    if (prefilledQuestion) {
      setInputValue(prefilledQuestion);
      inputRef.current?.focus();
    }
  }, [prefilledQuestion]);观的核心交互：对话式投资研究
 * 
 * 功能：
 * 1. 实时对话（Streaming打字机效果）
 * 2. 上下文记忆 + 页面感知
 * 3. 动态快捷指令（根据页面变化）
 * 4. 数据卡片嵌入
 */

import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { AiUnavailableError, chatStream, type ChatMessage } from '../../services/aiClient';
import { buildDataAvailabilityClause } from '../../utils/aiDataAvailability';
import { Tag, message as feedback } from 'antd';
import { renderMarkdown } from '../../utils/markdown';
import { saveEntry, CATEGORIES } from '../../utils/knowledgeStore';
import { retrieveRelevantNotes, buildRagContext } from '../../utils/knowledgeRetrieval';
import { startAiTimer } from '../../utils/aiMetrics';
import { useCompanion } from '../../store/useGamificationStore';

// 伴生情绪 → emoji（情绪类型来自 config 的 CompanionMood）
const COMPANION_MOOD_EMOJI: Record<string, string> = {
  excited: '🤩',
  happy: '😊',
  calm: '😌',
  sleepy: '😴',
};

// ============================================================
// 类型定义
// ============================================================

/**
 * 数据来源引用（C-02 可溯源）
 * 只由「实际成功拉取到的上下文数据」产生，取不到就不产生，严禁编造。
 */
export interface DataSourceRef {
  /** 来源名称，如「市场概览」 */
  label: string;
  /** 该来源数据的实际获取时间（epoch ms） */
  fetchedAt: number;
}

interface Message {
  id: string;
  localOnly?: boolean;
  role: 'user' | 'assistant';
  content: string;
  timestamp: Date;
  isStreaming?: boolean;
  snapshot?: string;
  snapshotError?:boolean;
  isFallback?: boolean; // 诚实降级：chatStream 失败/超时后不再返回假演示回复
  ragNoteCount?: number; // 本轮 AI 回复参考的投资笔记条数（RAG 一期）
  sources?: DataSourceRef[]; // 本轮回答实际引用的数据来源快照（C-02）
}

interface PageContext {
  page: string;
  pageName: string;
  symbol?: string;
  evidenceId?: string;
  stockName?: string;
  systemHint: string;
  /** 本页接口自报的数据可用性（real/partial/unavailable/unknown），用于给 AI 划边界 */
  dataSource?: string | null;
}

interface QuickCommand {
  label: string;
  icon: string;
  prompt: string;
  pages?: string[]; // 限定在哪些页面显示，不设则全部显示
}

// ============================================================
// 快捷指令（页面感知）
// ============================================================

const QUICK_COMMANDS: QuickCommand[] = [
  {
    label: '今日大盘',
    icon: '📊',
    prompt: '请分析今天A股大盘的整体表现，包括主要指数涨跌、市场情绪、资金流向、涨跌家数。',
    pages: ['discover', 'other'],
  },
  {
    label: '板块轮动',
    icon: '🔥',
    prompt: '今天哪些板块表现最好？有什么轮动信号？哪些板块值得关注？',
    pages: ['discover', 'screener'],
  },
  {
    label: '个股诊断',
    icon: '🔍',
    prompt: '帮我诊断当前查看的这只股票，从技术面、基本面、估值三个维度分析。',
    pages: ['stock-detail'],
  },
  {
    label: '选股建议',
    icon: '🎯',
    prompt: '根据当前市场状况，推荐几个选股方向和筛选条件。',
    pages: ['screener'],
  },
  {
    label: '组合分析',
    icon: '📋',
    prompt: '分析我的自选股组合，看看整体风险和收益特征，有什么调仓建议？',
    pages: ['watchlist'],
  },
  {
    label: '交易复盘',
    icon: '📝',
    prompt: '帮我复盘最近的交易记录，分析盈亏原因和改进空间。',
    pages: ['review'],
  },
  {
    label: '策略建议',
    icon: '💡',
    prompt: '根据当前市场状况，有什么操作建议？仓位如何调整？',
  },
  {
    label: '风险提示',
    icon: '⚠️',
    prompt: '当前市场有哪些风险信号需要注意？',
  },
];

// ============================================================
// 流式首包超时包装器
// ============================================================
// 仅对生成器的第一次 next() 做 Promise.race：超过 timeoutMs 未收到首包则 reject，
// 由调用方捕获并降级到本地演示回复。后续 chunk 不再计时，避免长文被误杀。
async function* streamWithTimeout(
  gen: AsyncGenerator<{ content: string; done: boolean }>,
  timeoutMs: number,
): AsyncGenerator<{ content: string; done: boolean }> {
  let isFirst = true;
  while (true) {
    const next = gen.next();
    if (isFirst) {
      isFirst = false;
      const timeout = new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('流式首包超时（15s）')), timeoutMs),
      );
      const res = await Promise.race([next, timeout]);
      if (res.done || res.value?.done) return;
      yield res.value;
    } else {
      const res = await next;
      if (res.done || res.value?.done) return;
      yield res.value;
    }
  }
}

// ============================================================
// 组件
// ============================================================

interface ChatPanelProps {
  pageContext?: PageContext;
  suggestedQuestions?: Array<{ icon: string; text: string; prompt: string }>;
  prefilledQuestion?: string;
  /** 本页面已成功获取的上下文数据来源（C-02）；由 FloatingChat 传入，为空则不展示来源 */
  contextSources?: DataSourceRef[];
}

/**
 * 渲染「数据来源：X · 截至 HH:MM」
 * 时间取所有来源中最早的一次获取时间，避免高估数据新鲜度。
 */
function formatSourceLine(sources: DataSourceRef[]): string | null {
  if (!sources || sources.length === 0) return null;
  const labels = Array.from(new Set(sources.map(s => s.label))).filter(Boolean);
  if (labels.length === 0) return null;
  const oldest = Math.min(...sources.map(s => s.fetchedAt));
  if (!Number.isFinite(oldest)) return null;
  const t = new Date(oldest).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
  return `数据来源：${labels.join(' · ')} · 截至 ${t}`;
}

function ChatPanel({ pageContext, suggestedQuestions = [], prefilledQuestion, contextSources = [], recovery }:
  ChatPanelProps & { recovery: ReturnType<typeof useRecoveryReport> }) {
  const owner = accountId();
  const companion = useCompanion();
  const [timeline, setMessages] = useState<Message[]>([]);
  // 本地复述和对应的问题都不能进入后续模型上下文。
  const messages = useMemo(() => timeline.filter(m => !m.localOnly), [timeline]);
  const limited = recovery === null || recovery?.short;
  const [conversation, setConversation] = useState<RecoveryConversation>(idleRecoveryConversation);
  const explaining = conversation.subject === 'estimate';
  const [inputValue, setInputValue] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [savingMsgId, setSavingMsgId] = useState<string | null>(null);
  const [savedMsgIds, setSavedMsgIds] = useState<Set<string>>(new Set());
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // 根据页面过滤快捷指令
  const filteredCommands = useMemo(() => {
    if (!pageContext) return QUICK_COMMANDS.filter(c => !c.pages);
    return QUICK_COMMANDS.filter(c => !c.pages || c.pages.includes(pageContext.page));
  }, [pageContext?.page]);

  // 构建系统提示
  const systemHint = useMemo(() => {
    const base = `你是澄观（Clair），一位温暖的A股投资研究伙伴。
你不是冷冰冰的数据终端，而是陪伴用户理解市场的朋友。
你的风格：
- 用平实的语言解释复杂概念，像朋友聊天一样自然
- 给建议时温和但诚实，不回避风险但也不吓唬人
- 适时用emoji让对话更有温度 📊💡
- 承认不确定性，说"我不确定"比瞎编好
- 关心用户的投资心态，不只是数据
回答要简洁专业，使用Markdown格式。`;
    if (!pageContext) return base;
    const availability = buildDataAvailabilityClause(pageContext.dataSource);
    const tail = availability ? `\n\n${availability}` : '';
    return `${base}\n\n当前上下文：${pageContext.systemHint}${tail}`;
  }, [pageContext]);

  // 自动滚动到底部
  const scrollToBottom = useCallback(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, []);

  useEffect(() => {
    scrollToBottom();
  }, [timeline, scrollToBottom]);

  // 初始化欢迎消息（根据页面变化）
  useEffect(() => {
    const pageName = pageContext?.pageName || '澄观';
    const symbolHint = pageContext?.symbol ? `（正在查看 ${pageContext.symbol}）` : '';
    
    setMessages([
      {
        id: 'welcome',
        role: 'assistant',
        content: `你好！我是**澄观** ${symbolHint} 👋

我在${pageName}这里陪你。

我可以帮你：
${pageContext?.page === 'stock-detail' ? '- 🔍 深度诊断当前股票\n- 📊 技术面+基本面分析\n- 💡 买卖信号判断' :
  pageContext?.page === 'screener' ? '- 🎯 选股策略建议\n- 📊 筛选条件优化\n- 🔥 热门板块解读' :
  pageContext?.page === 'watchlist' ? '- 📋 组合分析\n- ⚠️ 风险评估\n- 📊 个股对比' :
  pageContext?.page === 'review' ? '- 📝 交易复盘\n- 📊 盈亏归因\n- 💡 策略改进' :
  '- 📊 分析大盘走势\n- 🔥 解读板块轮动\n- 🔍 诊断个股\n- 💡 策略建议'}

直接输入问题，或点击下方快捷指令开始。`,
        timestamp: new Date(),
      },
    ]);
  }, [pageContext?.page, pageContext?.symbol]);

  // 统一的流式发送入口：新增用户消息 + 占位 AI 消息，逐 chunk 追加（打字机）
  const startChat = useCallback(async (rawPrompt: string, riskClause?: string) => {
    const content = rawPrompt.trim();
    if (!content || isLoading) return; // 防重复发送：发送中直接忽略

    // 添加用户消息
    const userMessage: Message = {
      id: Date.now().toString(),
      role: 'user',
      content,
      timestamp: new Date(),
    };
    setMessages(prev => [...prev, userMessage]);
    setInputValue('');
    setIsLoading(true);

    // 添加 AI 占位消息（流式）
    const aiMessageId = (Date.now() + 1).toString();

    const pinned = pageContext?.evidenceId !== undefined;
    // RAG 一期：检索用户投资笔记，命中则注入为系统提示（静默容错）
    let ragContext = '';
    let ragNoteCount = 0;
    try {
      const notes = pinned ? [] : retrieveRelevantNotes(
        content,
        pageContext?.symbol ? { symbol: pageContext.symbol } : undefined,
      );
      if (notes.length > 0) {
        ragContext = buildRagContext(notes);
        ragNoteCount = notes.length;
      }
    } catch {
      // 检索失败静默跳过，不影响对话
    }

    // C-02：快照本轮实际可用的数据来源，避免后续刷新导致展示与回答不一致
    const sourcesSnapshot = !pinned && contextSources.length > 0 ? [...contextSources] : undefined;

    const aiMessage: Message = {
      id: aiMessageId,
      role: 'assistant',
      content: '',
      timestamp: new Date(),
      isStreaming: true,
      ...(ragNoteCount > 0 ? { ragNoteCount } : {}),
      ...(sourcesSnapshot ? { sources: sourcesSnapshot } : {}),
    };
    // 风控普通对话也不使用本地研究，不能把本地命中显示为模型已参考。
    if (riskClause !== undefined && 'ragNoteCount' in aiMessage) delete aiMessage.ragNoteCount;
    setMessages(prev => [...prev, aiMessage]);

    // 固定证据的追问只发送股票代码、快照 ID 和本页对话，由服务端核验，不附本地研究资料。
    const systemContent = pageContext?.symbol
      ? `${systemHint}\n\n[当前查看标的: ${pageContext.symbol}]`
      : systemHint;
    const context: ChatMessage[] = [
      ...(pinned ? [] : [{ role: 'system' as const, content: systemContent }]),
      ...(ragContext ? [{ role: 'system' as const, content: ragContext }] : []),
      ...messages.filter(m=>m.id!=='welcome' && !m.isFallback).slice(-5).map(m => ({ role: m.role, content: m.content })),
    ];

    // 风控页仅保留可用性和普通对话，剔除系统前缀中的自选与笔记。
    if (riskClause !== undefined) {
      while (context[0]?.role === 'system') context.shift();
      if (riskClause) context.unshift({ role: 'system', content: riskClause });
    }

    // F12/A-07：采集首字时延与完整响应时延（本地聚合，无第三方 SDK）
    const timer = startAiTimer('ai/chat');

    let acc = '';
    try {
      // 流式逐 chunk 追加；首包 15s 超时 -> streamWithTimeout 抛错进入降级
      for await (const chunk of streamWithTimeout(chatStream(content, context,
        pageContext?.symbol ? {symbol:pageContext.symbol,evidenceId:pageContext.evidenceId} : undefined), 15000)) {
        timer.firstToken(); // 仅首次生效，记录首字时延
        acc += chunk.content;
        setMessages(prev =>
          prev.map(m => (m.id === aiMessageId ? { ...m, content: acc } : m)),
        );
      }
      // 占位或空响应也视为失败，回退演示
      if (!acc.trim()) throw new Error('AI 返回内容为空');
      timer.end(true);
      setMessages(prev =>
        prev.map(m => (m.id === aiMessageId ? { ...m, content: acc, isStreaming: false, snapshot:pageContext?.evidenceId } : m)),
      );
    } catch (error) {
      timer.end(false);
      // 诚实降级：流式失败/首包超时不再伪造演示行情文案
      console.warn('[ChatPanel] 流式请求未完成', error);
      const fallback = pinned
        ? error instanceof AiUnavailableError ? error.message : '本次快照分析未完成，请稍后重试。'
        : error instanceof AiUnavailableError
          ? error.message
          : 'AI 服务暂时不可用或请求超时，本次未生成分析结论。请稍后重试，或直接查看页面上的行情与财务证据。';
      // 降级回复由本地兜底生成，未使用远端数据，故清除来源标注避免误导
      setMessages(prev =>
        prev.map(m =>
          m.id === aiMessageId
            ? { ...m, content: fallback, isStreaming: false, isFallback: true, snapshotError:pinned, sources: undefined }
            : m,
        ),
      );
    } finally {
      setIsLoading(false);
      inputRef.current?.focus();
    }
  }, [isLoading, messages, systemHint, pageContext?.symbol, pageContext?.evidenceId, contextSources]);

  // 输入框和建议问题共用同一入口，先判断本页是否只允许复述。
  const handleSendWithPrompt = useCallback((rawPrompt: string) => {
    const content = rawPrompt.trim();
    if (!content || isLoading) return;
    const turn = resolveRecoveryTurn(recovery, content, conversation);
    setConversation(turn.conversation);
    const reply = turn.reply;
    if (reply === undefined) {
      void startChat(content, recovery === undefined ? undefined : buildDataAvailabilityClause(pageContext?.dataSource));
      return;
    }
    const timestamp = new Date();
    setMessages(prev => [...prev,
      { id: 'question-' + prev.length, role: 'user', content, timestamp, localOnly: true },
      { id: 'recovery-' + prev.length, role: 'assistant', content: reply, timestamp, localOnly: true },
    ]);
    setInputValue('');
    inputRef.current?.focus();
  }, [isLoading, recovery, startChat, conversation, pageContext?.dataSource]);

  // 输入框发送
  const handleSend = useCallback(() => {
    handleSendWithPrompt(inputValue);
  }, [handleSendWithPrompt, inputValue]);

  // 快捷指令点击
  const handleQuickCommand = useCallback((command: QuickCommand) => {
    // 如果是个股页面且指令需要股票代码，注入当前股票
    let prompt = command.prompt;
    if (pageContext?.symbol && command.pages?.includes('stock-detail')) {
      prompt = prompt.replace('当前查看的这只股票', `${pageContext.symbol}`);
    }
    setInputValue(prompt);
    inputRef.current?.focus();
  }, [pageContext?.symbol]);

  // 键盘事件
  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === 'Enter' && !e.shiftKey) {
        e.preventDefault();
        handleSend();
      }
    },
    [handleSend]
  );

  // 渲染 Markdown。renderMarkdown 内部已做「先转义、后消毒(DOMPurify)」，
  // 故此处输出可安全用于 dangerouslySetInnerHTML（F04）。
  const renderContent = (content: string) => {
    return renderMarkdown(content);
  };

  return (
    <div className="chat-panel">
      {/* 头部 — 显示当前页面上下文 */}
      <div className="chat-header">
        <div className="chat-title">
          <span className="ai-icon">🤖</span>
          <span>澄观 AI</span>
          {pageContext && (
            <span className="page-badge">{recovery !== undefined ? '组合风控中心' : pageContext.pageName}</span>
          )}
          <span className="page-badge" style={{ background: 'rgba(251,191,36,0.18)', color: '#fbbf24' }}>
            {COMPANION_MOOD_EMOJI[companion.mood]} {companion.name}
          </span>
        </div>
        <div className="chat-status">
          {limited || explaining ? '本地说明' : isLoading ? '生成中...' : '在线'}
        </div>
      </div>

      {/* 消息列表 */}
      <div className="chat-messages">
        {/* 猜你想问 — 仅首次打开无消息时显示 */}
        {limited && <div style={{ padding: 12 }}>{recovery
          ? '短样本下仅复述本页恢复期公式输出、实际期数与局限。'
          : '暂无可核对的恢复期估算。'}</div>}
        {!limited && timeline.length === 0 && suggestedQuestions.length > 0 && (
          <div style={{ padding: '12px 16px 8px' }}>
            <div style={{ fontSize: 12, color: '#94a3b8', marginBottom: 8, fontWeight: 600 }}>
              💡 猜你想问
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              {suggestedQuestions.map((q, i) => (
                <div
                  key={i}
                  onClick={() => handleSendWithPrompt(q.prompt)}
                  style={{
                    padding: '8px 12px', borderRadius: 8, cursor: 'pointer',
                    background: '#1e293b', border: '1px solid #334155',
                    fontSize: 13, color: '#cbd5e1', transition: 'all 0.15s',
                    display: 'flex', alignItems: 'center', gap: 8,
                  }}
                  onMouseEnter={e => { e.currentTarget.style.background = '#334155'; e.currentTarget.style.borderColor = '#667eea'; }}
                  onMouseLeave={e => { e.currentTarget.style.background = '#1e293b'; e.currentTarget.style.borderColor = '#334155'; }}
                >
                  <span>{q.icon}</span>
                  <span>{q.text}</span>
                </div>
              ))}
            </div>
          </div>
        )}
        {timeline.filter(m => !limited || m.id !== 'welcome').map(message => (
          <div
            key={message.id}
            className={`message ${message.role}`}
          >
            <div className="message-avatar">
              {message.role === 'user' ? '👤' : '🤖'}
            </div>
            <div className="message-content">
              <div
                className="message-text"
                dangerouslySetInnerHTML={{
                  __html: renderContent(message.content),
                }}
              />
              {message.isStreaming && (
                <span className="typing-cursor">▊</span>
              )}
              {/* 诚实降级徽标（流式失败/超时，不伪造演示内容） */}
              {message.isFallback && (
                <Tag color="gold" style={{ marginTop: 6 }}>{message.snapshotError ? '未完成核对' : '服务不可用'}</Tag>
              )}
              {message.snapshot && <div className="message-sources" title={message.snapshot}>核对快照 · {message.snapshot.slice(0,12)}</div>}
              {/* RAG 一期：已参考 N 条笔记 */}
              {message.ragNoteCount ? (
                <Tag color="blue" style={{ marginTop: 6 }}>已参考 {message.ragNoteCount} 条笔记</Tag>
              ) : null}
              {/* C-02 可溯源：仅在确有真实来源时展示，来源与时间均来自实际请求 */}
              {message.role === 'assistant' && !message.isStreaming && !message.isFallback && (() => {
                const line = message.sources ? formatSourceLine(message.sources) : null;
                return line ? (
                  <div className="message-sources" title="来源与时间取自本轮实际获取的数据">
                    {line}
                  </div>
                ) : null;
              })()}
              {/* AI消息的保存按钮 */}
              {message.role === 'assistant' && !message.localOnly && !message.isStreaming && message.content && !message.isFallback && (
                <div style={{ marginTop: 6 }}>
                  {savingMsgId === message.id ? (
                    <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
                      {CATEGORIES.slice(0, 4).map(cat => (
                        <span key={cat.key} onClick={async () => {
                          try {
                            await withLocalWrite(owner, () => saveEntry({ question: messages.find(m => m.role === 'user' && messages.indexOf(m) < messages.indexOf(message))?.content || '', answer: message.content, category: cat.key, tags: [], page: pageContext?.page || '', symbol: pageContext?.symbol }, owner));
                          } catch { feedback.warning('笔记未保存，请检查账号和本机存储'); return; }
                          setSavedMsgIds(prev => new Set(prev).add(message.id));
                          setSavingMsgId(null);
                        }} style={{ padding: '2px 8px', borderRadius: 4, cursor: 'pointer', background: '#334155', color: '#cbd5e1', fontSize: 11 }}>{cat.icon} {cat.label}</span>
                      ))}
                      <span onClick={() => setSavingMsgId(null)} style={{ padding: '2px 8px', cursor: 'pointer', color: '#94a3b8', fontSize: 11 }}>取消</span>
                    </div>
                  ) : savedMsgIds.has(message.id) ? (
                    <span style={{ fontSize: 11, color: 'var(--color-down)' }}>✅ 已保存到投资笔记</span>
                  ) : (
                    <span onClick={() => setSavingMsgId(message.id)} style={{ fontSize: 11, color: '#667eea', cursor: 'pointer', padding: '2px 6px', borderRadius: 4, background: 'rgba(102,126,234,0.1)' }}>
                      📝 保存到投资笔记
                    </span>
                  )}
                </div>
              )}
            </div>
          </div>
        ))}
        <div ref={messagesEndRef} />
      </div>

      {/* 快捷指令 — 页面感知 */}
      {!limited && timeline.length <= 1 && filteredCommands.length > 0 && (
        <div className="quick-commands">
          {filteredCommands.map((cmd, index) => (
            <button
              key={index}
              className="quick-command-btn"
              onClick={() => handleQuickCommand(cmd)}
            >
              <span className="command-icon">{cmd.icon}</span>
              <span className="command-label">{cmd.label}</span>
            </button>
          ))}
        </div>
      )}

      {explaining && !limited && (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6, padding: '8px 12px' }}>
          <span role="status">恢复期本地说明</span>
          <button type="button" className="quick-command-btn" onClick={() => {
            setConversation(idleRecoveryConversation);
            inputRef.current?.focus();
          }}>切换到普通对话</button>
        </div>
      )}

      {/* 输入框 */}
      <div className="chat-input">
        <input
          ref={inputRef}
          type="text"
          value={inputValue}
          onChange={e => setInputValue(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder={pageContext?.symbol ? `问关于 ${pageContext.symbol} 的问题...` : '输入你的问题...'}
          disabled={isLoading}
        />
        <button
          className="send-btn"
          onClick={handleSend}
          disabled={isLoading || !inputValue.trim()}
        >
          {isLoading ? '⏳' : '➤'}
        </button>
      </div>

      {/* 样式 */}
      <style>{`
        .chat-panel {
          display: flex;
          flex-direction: column;
          height: 100%;
          background: #1a1a2e;
          color: #eee;
          font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
        }

        .chat-header {
          display: flex;
          justify-content: space-between;
          align-items: center;
          padding: 12px 16px;
          background: #16213e;
          border-bottom: 1px solid #0f3460;
        }

        .chat-title {
          display: flex;
          align-items: center;
          gap: 8px;
          font-weight: 600;
        }

        .ai-icon {
          font-size: 20px;
        }

        .page-badge {
          font-size: 11px;
          padding: 2px 8px;
          border-radius: 10px;
          background: rgba(96, 165, 250, 0.2);
          color: #60a5fa;
          font-weight: 500;
        }

        .chat-status {
          font-size: 12px;
          color: #4ade80;
        }

        .chat-messages {
          flex: 1;
          overflow-y: auto;
          padding: 16px;
        }

        .message {
          display: flex;
          gap: 12px;
          margin-bottom: 16px;
        }

        .message.user {
          flex-direction: row-reverse;
        }

        .message-avatar {
          width: 32px;
          height: 32px;
          border-radius: 50%;
          background: #0f3460;
          display: flex;
          align-items: center;
          justify-content: center;
          font-size: 16px;
          flex-shrink: 0;
        }

        .message-content {
          max-width: 80%;
        }

        .message.user .message-content {
          text-align: right;
        }

        .message-text {
          padding: 12px 16px;
          border-radius: 12px;
          line-height: 1.6;
          font-size: 14px;
        }

        .message.user .message-text {
          background: #0f3460;
          border-bottom-right-radius: 4px;
        }

        .message.assistant .message-text {
          background: #16213e;
          border-bottom-left-radius: 4px;
        }

        .message-text h3,
        .message-text h4 {
          margin: 12px 0 8px 0;
          color: #60a5fa;
        }

        .message-text strong {
          color: #f59e0b;
        }

        .message-text li {
          margin-left: 16px;
          margin-bottom: 4px;
        }

        /* 代码块 / 表格 — 与暗色主题保持一致，禁止白底 */
        .message-text pre {
          background: #0f172a;
          border: 1px solid #0f3460;
          color: #cbd5e1;
        }

        .message-text code {
          color: #7dd3fc;
        }

        .message-text table {
          width: 100%;
          border-collapse: collapse;
          background: #0f172a;
          margin: 8px 0;
          font-size: 13px;
        }

        .message-text th,
        .message-text td {
          border: 1px solid #0f3460;
          padding: 6px 10px;
          text-align: left;
          color: #cbd5e1;
        }

        .message-text th {
          background: #16213e;
          color: #60a5fa;
          font-weight: 600;
        }

        .message-text blockquote {
          margin: 8px 0;
          padding: 6px 12px;
          border-left: 3px solid #0f3460;
          background: rgba(15, 52, 96, 0.35);
          color: #94a3b8;
        }

        /* C-02 数据来源脚注 */
        .message-sources {
          margin-top: 6px;
          font-size: 11px;
          line-height: 1.5;
          color: #94a3b8;
          padding: 4px 8px;
          border-left: 2px solid #0f3460;
          background: rgba(15, 52, 96, 0.28);
          border-radius: 0 4px 4px 0;
        }

        .typing-cursor {
          animation: blink 0.8s infinite;
          color: #60a5fa;
        }

        @keyframes blink {
          0%, 100% { opacity: 1; }
          50% { opacity: 0; }
        }

        .quick-commands {
          display: flex;
          gap: 8px;
          padding: 12px 16px;
          flex-wrap: wrap;
        }

        .quick-command-btn {
          display: flex;
          align-items: center;
          gap: 6px;
          padding: 8px 12px;
          background: #16213e;
          border: 1px solid #0f3460;
          border-radius: 20px;
          color: #eee;
          cursor: pointer;
          transition: all 0.2s;
          font-size: 13px;
        }

        .quick-command-btn:hover {
          background: #0f3460;
          border-color: #60a5fa;
        }

        .command-icon {
          font-size: 16px;
        }

        .chat-input {
          display: flex;
          gap: 8px;
          padding: 12px 16px;
          background: #16213e;
          border-top: 1px solid #0f3460;
        }

        .chat-input input {
          flex: 1;
          padding: 10px 16px;
          background: #1a1a2e;
          border: 1px solid #0f3460;
          border-radius: 8px;
          color: #eee;
          font-size: 14px;
          outline: none;
        }

        .chat-input input:focus {
          border-color: #60a5fa;
        }

        .chat-input input::placeholder {
          color: #666;
        }

        .send-btn {
          padding: 10px 16px;
          background: #3b82f6;
          border: none;
          border-radius: 8px;
          color: white;
          cursor: pointer;
          font-size: 16px;
          transition: background 0.2s;
        }

        .send-btn:hover:not(:disabled) {
          background: #2563eb;
        }

        .send-btn:disabled {
          background: #374151;
          cursor: not-allowed;
        }
      `}</style>
    </div>
  );
}

export default function ScopedChatPanel(props: ChatPanelProps) {
  const recovery = useRecoveryReport();
  // 刷新、换号或离开风控页时销毁旧会话，迟到的流式回复也不会落入新报告。
  return <ChatPanel key={recovery === undefined ? 'general' : recovery?.revision ?? 'pending'}
    {...props} recovery={recovery} />;
}
