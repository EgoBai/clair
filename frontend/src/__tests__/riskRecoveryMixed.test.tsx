import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import FloatingChat, { openFloatingChat } from '../components/AI/FloatingChat';
import RiskCenterPage from '../pages/RiskCenterPage';
import { watchlistKey } from '../hooks/useWatchlistGroups';
import { setAuthTokens, setStoredUser } from '../utils/authToken';
import { getPageDataSource } from '../utils/pageDataSource';

vi.mock('../utils/knowledgeRetrieval', () => ({
  retrieveRelevantNotes: () => [{ answer: '合成私有笔记' }],
  buildRagContext: () => '合成私有笔记',
}));

type Post = { message: string; context: unknown[]; pageAvailability?: string };
const mixed = '市盈率能证明这个估算靠谱吗？';
const followUp = '那这靠谱吗？';
const ordinary = '市盈率多久更新一次？';

async function openReport(periods: number, partial = false, lastPrice = 400.01) {
  setAuthTokens('fixture');
  setStoredUser({ id: 'A' });
  localStorage.setItem(watchlistKey(), JSON.stringify([{ stocks: [{ name: '合成私有自选' }] }]));
  const posts: Post[] = [];
  const prices = [...Array<number>(periods).fill(400), lastPrice];
  const returns = prices.slice(1).map((p, i) => p / prices[i] - 1);
  // 运行真实聊天客户端，只在网络出口截获合成请求。
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.includes('/risk-center/portfolio')) return Response.json({ success: true, data: {
      dataSource: 'real',
      priceDates: prices.map((_, i) => new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10)),
      holdings: [{ symbol: '600519.SH', name: '合成持仓', quantity: 100, currentPrice: lastPrice, returns }],
      continuity: { gaps: partial ? [{ date: '2025-12-29' }] : [] },
    } });
    if (url.endsWith('/api/ai/chat')) {
      posts.push(JSON.parse(String(init?.body)));
      return new Response('data: {"content":"普通回复"}\n\ndata: [DONE]\n\n');
    }
    return new Response(null, { status: 503 });
  });
  render(<MemoryRouter initialEntries={['/risk-center']}><RiskCenterPage /><FloatingChat /></MemoryRouter>);
  await screen.findByText('组合年化波动率');
  expect(getPageDataSource()).toBe(partial ? 'partial' : 'real');
  act(() => openFloatingChat());
  return posts;
}

async function ask(text: string) {
  const input = screen.getByRole<HTMLInputElement>('textbox');
  fireEvent.change(input, { target: { value: text } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(input.disabled).toBe(false));
  expect(input.value).toBe('');
}

function lastAnswer() {
  return Array.from(document.querySelectorAll('.message.assistant .message-text')).pop()?.textContent ?? '';
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it.each([
  { periods: 61, partial: false }, { periods: 61, partial: true },
  { periods: 252, partial: false }, { periods: 252, partial: true },
])('$periods 期 partial=$partial，混合追问与下一句均留在本地，直到明确换题', async ({ periods, partial }) => {
  const posts = await openReport(periods, partial);
  await ask('恢复期可靠吗？');
  const counts = [posts.length];
  for (const question of [mixed, followUp, '再确认一下，我该如何理解这个数字？']) {
    await ask(question);
    counts.push(posts.length);
  }
  expect(counts).toEqual([0, 0, 0, 0]);
  expect(screen.getByText('恢复期本地说明')).toBeTruthy();
  const answers = Array.from(document.querySelectorAll('.message.assistant .message-text')).slice(-4);
  expect(answers).toHaveLength(4);
  for (const answer of answers) {
    expect(answer.textContent).toContain(periods + ' 期连续日收益');
    expect(answer.textContent).toContain('不构成投资建议');
  }

  await ask(ordinary);
  await ask(followUp);
  expect(screen.queryByText('恢复期本地说明')).toBeNull();
  expect(posts.map(p => p.message)).toEqual([ordinary, followUp]);
  // 原客户端在上下文里传可用性，H7 客户端改用独立字段。
  const source = partial ? 'partial' : 'real';
  const prefix = partial && !('pageAvailability' in posts[0])
    ? [{ role: 'system', content: expect.stringContaining('dataSource=partial') }] : [];
  if ('pageAvailability' in posts[0]) expect(posts.map(p => p.pageAvailability)).toEqual([source, source]);
  expect(posts[0].context).toEqual(prefix);
  expect(posts[1].context).toEqual([...prefix, { role: 'user', content: ordinary }, { role: 'assistant', content: '普通回复' }]);
  expect(JSON.stringify(posts)).not.toMatch(/合成私有|合成持仓|公式输出|这个估算/);
  expect(getPageDataSource()).toBe(source);
});

it('其他指标用来核实刚才的结论时不换题，询问指标本身时换题', async () => {
  const posts = await openReport(61);
  await ask('恢复期可靠吗？');
  for (const question of [
    '市净率能验证刚才那个结果吗？', '现金流会改变上面的天数吗？', '股息率能佐证它吗？',
    '市盈率跟刚才说的时间有什么关系？', '股息率高也要这么多天吗？', '市盈率是这次估算的依据吗？',
  ]) {
    await ask(question);
    expect(posts, question).toHaveLength(0);
  }
  await ask('解释市盈率的含义');
  expect(posts.map(p => p.message)).toEqual(['解释市盈率的含义']);
});

it.each(['市盈率这个指标怎么算？', '现金流的估算方法有哪些？', '市净率能说明公司被低估吗？', '市盈率之前的更新时间在哪里看？'])(
  '已进入说明，询问独立指标时退出 %s', async question => {
    const posts = await openReport(61);
    await ask('恢复期可靠吗？');
    await ask(question);
    expect(posts.map(p => p.message)).toEqual([question]);
    expect(screen.queryByText('恢复期本地说明')).toBeNull();
  },
);

it('未进入说明时，独立估值问题和相同措辞不触发本地说明', async () => {
  const posts = await openReport(252);
  await ask('市盈率估值方法靠谱吗？');
  await ask('市盈率为 79,373 倍怎么理解？');
  await ask(mixed);
  expect(posts.map(p => p.message)).toEqual(['市盈率估值方法靠谱吗？', '市盈率为 79,373 倍怎么理解？', mixed]);
  expect(screen.queryByText('恢复期本地说明')).toBeNull();
});

it.each([
  '现金流变化会影响本次测算吗？',
  '市净率能验证刚才算出来的结果吗？',
  '股息率能佐证前文所说的结论吗？',
  '市盈率不同会改变这两个天数吗？',
  '股息率能说明它的可靠性吗？',
  '市盈率这个数值会影响刚才算的天数吗？',
])('回指当前报告后继续本地说明 %s', async question => {
  const posts = await openReport(252, true);
  await ask('恢复期可靠吗？');
  await ask(question);
  await ask(followUp);
  expect(posts).toEqual([]);
  expect(screen.getByText('恢复期本地说明')).toBeTruthy();
  const answers = Array.from(document.querySelectorAll('.message.assistant .message-text')).slice(-2);
  expect(answers).toHaveLength(2);
  for (const answer of answers) {
    expect(answer.textContent).toContain('79373 天');
    expect(answer.textContent).toContain('252 期连续日收益');
  }
});

it.each([
  '市盈率能说明它的历史分位吗？',
  '现金流应该估算几年？',
  '现金流该估算几年？',
  '市盈率这个数值在哪里查看？',
  '请问，市净率多久更新一次？',
  '市盈率为 79,373 倍怎么理解？',
  '市净率为 0.79373 怎么理解？',
])('询问新主题时切回普通对话 %s', async question => {
  const posts = await openReport(252);
  await ask('恢复期可靠吗？');
  await ask(question);
  expect(posts.map(p => p.message)).toEqual([question]);
  expect(posts[0].context).toEqual([]);
  expect(screen.queryByText('恢复期本地说明')).toBeNull();
});

it.each(['79,373', '为何要 ７９，３７３ 天？', '79,373 这个数字呢？'])('明确提及公式天数时可直接打开本地说明 %s', async question => {
  const posts = await openReport(252);
  await ask(question);
  expect(posts).toEqual([]);
  expect(screen.getByText('恢复期本地说明')).toBeTruthy();
});

it.each([
  '换个话题：市盈率这个数值在哪里查看？',
  '另外问一下，现金流该估算几年？',
  '另外问个问题，市盈率这个数值在哪里查看？',
  '另外问，成交量这个指标靠谱吗？',
  '请问，另外问一下，市净率这个公式怎么用？',
  '先不讨论刚才的恢复期，市净率的更新时间在哪里看？',
  '先不讨论 79,373 天，市盈率这个数值在哪里看？',
])('明确换题后按新主题解析，后续只带普通历史 %s', async question => {
  const posts = await openReport(252);
  await ask('恢复期可靠吗？');
  await ask(question);
  await ask(followUp);
  expect(posts.map(p => p.message)).toEqual([question, followUp]);
  expect(posts[0].context).toEqual([]);
  expect(posts[1].context).toEqual([{ role: 'user', content: question }, { role: 'assistant', content: '普通回复' }]);
  expect(screen.queryByText('恢复期本地说明')).toBeNull();
});

it.each([
  '另外问一下，市盈率这个数值能佐证刚才的估算吗？',
  '另外问一下，那这靠谱吗？',
  '另外问个问题，准不准？',
  '先不谈市盈率，刚才估算的天数靠谱吗？',
])('开头带有换题式语句，实际仍核实恢复期 %s', async question => {
  const posts = await openReport(252, true);
  await ask('恢复期可靠吗？');
  await ask(question);
  await ask(followUp);
  expect(posts).toEqual([]);
  expect(screen.getByText('恢复期本地说明')).toBeTruthy();
});

// 一次 1.63% 的合成涨幅让 61 期样本的“大盘急跌”公式输出 60 天。
it.each([
  '市盈率是按第 60 个交易日的数据算的吗？',
  '股息率按 60 天的滚动窗口统计吗？',
  '市净率的 60 天移动平均线怎么看？',
  '现金流里 −60 天作为日期偏移是什么意思？',
  '现金流里负 60 天作为日期偏移是什么意思？',
])('与天数同值的序号、窗口或偏移走普通对话 %s', async question => {
  const posts = await openReport(61, false, 406.52);
  expect(await screen.findByText('60 天')).toBeTruthy();
  await ask('恢复期可靠吗？');
  await ask(question);
  expect(posts.map(p => p.message)).toEqual([question]);
  expect(posts[0].context).toEqual([]);
  expect(screen.queryByText('恢复期本地说明')).toBeNull();
});

it.each(['60 个交易日？', '为什么这个数是 60.00 天？', '请问，60 是怎么得出的？', '第 60 天能恢复吗？'])(
  '提问对象是 60 天公式输出时打开本地说明 %s', async question => {
    const posts = await openReport(61, false, 406.52);
    expect(await screen.findByText('60 天')).toBeTruthy();
    await ask(question);
    expect(posts).toEqual([]);
    expect(screen.getByText('恢复期本地说明')).toBeTruthy();
  },
);

it('不同的小数天数与 60 天公式输出分别识别', async () => {
  const posts = await openReport(61, false, 406.52);
  expect(await screen.findByText('60 天')).toBeTruthy();
  const question = '60.01 个交易日是什么意思？';
  await ask(question);
  expect(posts.map(p => p.message)).toEqual([question]);
  expect(screen.queryByText('恢复期本地说明')).toBeNull();
});

it.each([
  { periods: 61, partial: false }, { periods: 61, partial: true },
  { periods: 252, partial: false }, { periods: 252, partial: true },
])('$periods 期 partial=$partial，“你的估算”与再追问均留在本地，明确换题恢复普通对话', async ({ periods, partial }) => {
  const posts = await openReport(periods, partial);
  await ask('恢复期可靠吗？');
  const counts = [posts.length];
  for (const question of ['市盈率能证明你的估算靠谱吗？', followUp, '再确认一下，我该如何理解这个数字？']) {
    await ask(question);
    counts.push(posts.length);
    expect(screen.getByText('恢复期本地说明')).toBeTruthy();
    expect(lastAnswer()).toContain(periods + ' 期连续日收益');
    expect(lastAnswer()).toContain('不构成投资建议');
  }
  expect(counts).toEqual([0, 0, 0, 0]);

  await ask('市盈率多久更新一次？');
  await ask('恢复默认布局');
  expect(posts.map(p => p.message)).toEqual(['市盈率多久更新一次？', '恢复默认布局']);
  expect(screen.queryByText('恢复期本地说明')).toBeNull();
  const source = partial ? 'partial' : 'real';
  const prefix = partial && !('pageAvailability' in posts[0])
    ? [{ role: 'system', content: expect.stringContaining('dataSource=partial') }] : [];
  if ('pageAvailability' in posts[0]) expect(posts.map(p => p.pageAvailability)).toEqual([source, source]);
  expect(posts[0].context).toEqual(prefix);
  expect(posts[1].context).toEqual([
    ...prefix,
    { role: 'user', content: '市盈率多久更新一次？' },
    { role: 'assistant', content: '普通回复' },
  ]);
  expect(JSON.stringify(posts)).not.toMatch(/恢复期可靠吗|你的估算|再确认|公式输出|合成私有|合成持仓/);
});

it('手动退出本地说明后，相同的“你的估算”问题不再沿用恢复期状态', async () => {
  const posts = await openReport(252);
  await ask('恢复期可靠吗？');
  expect(screen.getByText('恢复期本地说明')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '切换到普通对话' }));
  await ask('市盈率能证明你的估算靠谱吗？');
  expect(posts.map(p => p.message)).toEqual(['市盈率能证明你的估算靠谱吗？']);
  expect(screen.queryByText('恢复期本地说明')).toBeNull();
  expect(JSON.stringify(posts)).not.toMatch(/恢复期可靠吗|公式输出|合成私有/);
});

it('尚未进入说明时，“你的估算”不会凭代词拦截普通问题', async () => {
  const posts = await openReport(252);
  await ask('市盈率能证明你的估算靠谱吗？');
  expect(posts.map(p => p.message)).toEqual(['市盈率能证明你的估算靠谱吗？']);
  expect(screen.queryByText('恢复期本地说明')).toBeNull();
});

it.each(['市盈率能证明您的估算靠谱吗？', '市盈率能证明你刚才算出的结果靠谱吗？'])(
  '已进入说明时，助理拥有的估算表述也保持本地 %s', async question => {
    const posts = await openReport(252);
    await ask('恢复期可靠吗？');
    await ask(question);
    await ask(followUp);
    expect(posts).toEqual([]);
    expect(screen.getByText('恢复期本地说明')).toBeTruthy();
  },
);
