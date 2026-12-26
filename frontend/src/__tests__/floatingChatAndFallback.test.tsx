/**
 * W1-2 回归测试：FloatingChat / ChatPanel / KnowledgeBase 显性缺陷修复
 *
 * 1. FloatingChat 打开面板携带 .floating-chat-panel、浮动按钮携带 .floating-chat-trigger（避让 TabBar 与 375px 防溢出）
 * 2. FloatingChat 不在 useMemo 内 setState；dataSource 边界声明只注入一次
 * 3. openFloatingChat() 事件可从外部打开面板
 * 4. ChatPanel 在普通流式失败时展示诚实「服务不可用」提示，绝不输出 aiChatFallback 假大盘演示文案
 * 5. KnowledgeBase 空态「去 AI 对话中提问」触发 openFloatingChat 事件而不跳首页；手动笔记弹窗支持可选股票代码
 */
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

const mockNavigate = vi.fn();
const mockChatStream = vi.fn();

vi.mock('react-router-dom', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react-router-dom')>();
  return { ...actual, useNavigate: () => mockNavigate };
});

vi.mock('../services/aiClient', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/aiClient')>();
  return {
    ...actual,
    chatStream: (...args: unknown[]) => mockChatStream(...args),
    polishNote: vi.fn(),
  };
});

import FloatingChat, { OPEN_AI_CHAT_EVENT, openFloatingChat } from '../components/AI/FloatingChat';
import ChatPanel from '../components/AI/ChatPanel';
import KnowledgeBase from '../pages/KnowledgeBase';
import { setPageDataSource } from '../utils/pageDataSource';
import { getEntries } from '../utils/knowledgeStore';

describe('W1-2 · FloatingChat / ChatPanel / KnowledgeBase 显性缺陷修复', () => {
  beforeEach(() => {
    localStorage.clear();
    localStorage.setItem('clair_auth_user', JSON.stringify({ id: 'u1', nickname: '测试' }));
    localStorage.setItem('clair_auth_token', 'tok-u1');
    mockNavigate.mockReset();
    mockChatStream.mockReset();
    setPageDataSource(null);
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    setPageDataSource(null);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('FloatingChat 绑定移动端避让/防溢出类名，且可由 openFloatingChat() 事件打开', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { container } = render(
      <MemoryRouter initialEntries={['/knowledge']}>
        <FloatingChat />
      </MemoryRouter>,
    );

    const trigger = screen.getByRole('button', { name: '打开 AI 助手' });
    expect(trigger.classList.contains('floating-chat-trigger')).toBe(true);

    act(() => {
      openFloatingChat('测试提问');
    });

    await waitFor(() => {
      expect(container.querySelector('.floating-chat-panel')).not.toBeNull();
    });

    const badReactWarnings = errorSpy.mock.calls
      .flat()
      .map(String)
      .filter((msg) => /Cannot update a component|while rendering/i.test(msg));
    expect(badReactWarnings).toEqual([]);
  });

  it('FloatingChat 与 ChatPanel 之间 dataSource 可用性声明仅注入一次', async () => {
    setPageDataSource('unavailable');
    mockChatStream.mockImplementation(async () => {
      throw new Error('upstream unavailable');
    });

    render(
      <MemoryRouter initialEntries={['/stocks/600519']}>
        <FloatingChat />
      </MemoryRouter>,
    );

    act(() => {
      openFloatingChat();
    });

    const input = await screen.findByPlaceholderText(/问关于 600519|输入|提问/);
    fireEvent.change(input, { target: { value: '帮我分析一下' } });
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });

    await waitFor(() => expect(mockChatStream).toHaveBeenCalledTimes(1));
    const messages = mockChatStream.mock.calls[0][1] as Array<{ role: string; content: string }>;
    const systemText = messages.filter((m) => m.role === 'system').map((m) => m.content).join('\n');
    const occurrences = (systemText.match(/无法基于本页数据判断/g) ?? []).length;
    expect(occurrences).toBe(1);
  });

  it('ChatPanel 流式失败时诚实显示「服务不可用」，绝不输出假大盘演示文案', async () => {
    mockChatStream.mockRejectedValue(new Error('network timeout'));

    const { container } = render(
      <MemoryRouter>
        <ChatPanel pageContext={{ page: 'other', pageName: '澄观', systemHint: '测试' }} />
      </MemoryRouter>,
    );

    expect(container.textContent).not.toContain("'- 📊 分析大盘走势");

    const input = screen.getByPlaceholderText(/输入|提问/);
    fireEvent.change(input, { target: { value: '今天大盘怎么样' } });
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });

    await waitFor(() => {
      expect(screen.getByText('服务不可用')).toBeTruthy();
    });
    expect(screen.queryByText('降级·演示')).toBeNull();
    expect(container.textContent).toContain('AI 服务暂时不可用');
    expect(container.textContent).not.toMatch(/上证指数|沪深300|上涨\d+只|演示数据/);
  });

  it('KnowledgeBase 空态按钮触发 AI 对话事件而不跳转首页，手动笔记支持关联股票代码', async () => {
    const events: Event[] = [];
    const listener = (e: Event) => events.push(e);
    window.addEventListener(OPEN_AI_CHAT_EVENT, listener);
    try {
      render(
        <MemoryRouter initialEntries={['/knowledge']}>
          <KnowledgeBase />
        </MemoryRouter>,
      );

      fireEvent.click(screen.getByRole('button', { name: /去 AI 对话中提问/ }));
      expect(events).toHaveLength(1);
      expect(mockNavigate).not.toHaveBeenCalledWith('/');

      fireEvent.click(screen.getByRole('button', { name: /手动写第一条笔记/ }));
      fireEvent.change(screen.getByPlaceholderText(/半导体产业链投资逻辑梳理/), {
        target: { value: '茅台跟踪笔记' },
      });
      fireEvent.change(screen.getByPlaceholderText(/600519\.SH/), {
        target: { value: '600519.sh' },
      });
      fireEvent.change(screen.getByPlaceholderText(/记录你的投资思考/), {
        target: { value: '关注批价与渠道库存。' },
      });
      fireEvent.click(screen.getByRole('button', { name: '保存笔记' }));

      await waitFor(() => {
        const saved = getEntries();
        expect(saved.length).toBeGreaterThan(0);
        expect(saved[0].question).toBe('茅台跟踪笔记');
        expect(saved[0].symbol).toBe('600519.SH');
      });
    } finally {
      window.removeEventListener(OPEN_AI_CHAT_EVENT, listener);
    }
  });
});
