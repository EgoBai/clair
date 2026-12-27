import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Link, MemoryRouter, useLocation } from 'react-router-dom';
import FloatingChat from '../components/AI/FloatingChat';
import ChatPanel from '../components/AI/ChatPanel';
import { chat, chatStream } from '../services/aiClient';
import { getPageDataSource, useSyncPageDataSource } from '../utils/pageDataSource';

import { saveManualNote } from '../utils/knowledgeStore';

const requests: Record<string, unknown>[] = [];
const pin = 'a'.repeat(64);
function response(evidenceId?: string) {
  return new Response('data: {"content":"合成回答"}\n\ndata: [DONE]\n\n',
    { headers: evidenceId ? { 'X-Clair-Evidence': evidenceId } : {} });
}
beforeEach(() => {
  requests.length = 0;
  localStorage.clear();
  saveManualNote({ title: '第一问 核对版本', content: '仅在本机的合成笔记', category: '学习笔记' });
  vi.stubGlobal('fetch', vi.fn(async (path: string, init: RequestInit) => {
    if (path !== '/api/ai/chat') return Response.json({});
    const body = JSON.parse(String(init.body));
    requests.push(body);
    return body.stream ? response(body.evidenceId) : Response.json({ success: true, content: '合成回答' });
  }));
});
afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

async function ask(message: string) {
  const field = await screen.findByRole('textbox');
  fireEvent.change(field, { target: { value: message } });
  fireEvent.keyDown(field, { key: 'Enter' });
  await waitFor(() => expect(field.hasAttribute('disabled')).toBe(false));
  expect(screen.getAllByText('合成回答').length).toBeGreaterThan(0);
}

function Pages() {
  const { pathname } = useLocation();
  useSyncPageDataSource(pathname === '/a' ? 'degraded' : undefined);
  return <><Link to="/b">换页</Link><FloatingChat /></>;
}

describe('H7 当前页可用性', () => {
  it('真实浮窗只发送归一化枚举，离开后清空，即使两页同属 other', async () => {
    const view = render(<MemoryRouter initialEntries={['/a']}><Pages /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: '打开 AI 助手' }));
    await ask('第一问');
    expect(requests[0]).toEqual({ message: '第一问', context: [], stream: true, pageAvailability: 'partial' });
    expect(screen.getByText('本地找到 1 条相关笔记，未发送给 AI')).toBeTruthy();
    expect(screen.queryByText(/已参考.*笔记/)).toBeNull();
    fireEvent.click(screen.getByRole('link', { name: '换页' }));
    expect(getPageDataSource()).toBeNull();
    await ask('第二问');
    expect(screen.queryByText(/本地找到/)).toBeNull();
    expect(requests[1]).toEqual({ message: '第二问', context: [], stream: true, pageAvailability: 'unknown' });
    view.unmount();
    expect(getPageDataSource()).toBeNull();
  });

  it('固定版本保留证据 ID，重载后按新页取值，绝不携带页面提示', async () => {
    const page = { page: 'stock-detail', pageName: '个股', symbol: '600000.SH', evidenceId: pin, systemHint: '私有自选' };
    const mount = (dataSource: string) => render(<MemoryRouter><ChatPanel pageContext={{ ...page, dataSource }} /></MemoryRouter>);
    const first = mount('unavailable');
    await ask('核对版本');
    expect(screen.queryByText(/本地找到/)).toBeNull();
    first.unmount();
    mount('real');
    await ask('再次核对');
    expect(requests).toEqual(['unavailable', 'real'].map((pageAvailability, i) => ({
      message: i ? '再次核对' : '核对版本', context: [], symbol: page.symbol, evidenceId: pin, stream: true, pageAvailability,
    })));
  });

  it('非流式兼容旧签名，非法输入不得携带自由文本', async () => {
    await chat('旧调用');
    await chat('新调用', [], undefined, 'partial');
    await chat('异常', [], undefined, '私有笔记' as never);
    expect(requests[0]).toEqual({ message: '旧调用', stream: false });
    expect(requests[1]).toMatchObject({ pageAvailability: 'partial', stream: false });
    expect(requests[2].pageAvailability).toBe('unknown');
  });

  it('real 不放行错误的证据回执或非法版本', async () => {
    const stock = { symbol: '600000.SH', evidenceId: pin };
    vi.mocked(fetch).mockResolvedValueOnce(response('b'.repeat(64)));
    await expect(chatStream('核对', [], stock, 'real').next()).rejects.toThrow('快照已变化');
    await expect(chatStream('核对', [], { ...stock, evidenceId: 'x' }, 'real').next()).rejects.toThrow('格式无效');
    expect(fetch).toHaveBeenCalledOnce();
  });
});
