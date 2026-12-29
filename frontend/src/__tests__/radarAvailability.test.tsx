import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { message } from 'antd';
import RadarPage from '../pages/RadarPage';
import { getPageDataSource } from '../utils/pageDataSource';

vi.mock('echarts-for-react', () => ({ default: () => <div data-testid="chart" /> }));

const gem = {
  symbol: '990001.SZ', name: '合成样本', score: 80, changePercent: 0, industry: '合成行业',
  momentumScore: 15, volumeScore: 15, valuationScore: 10, sizeScore: 10, industryScore: 15, qualityScore: 15,
  marketCap: 0, price: 10, turnoverRate: 0, peRatio: null, reasons: ['合成'],
};
const empty = { gems: [], total: 0, model: '合成模型', aiSummary: '空集均分不可用' };
const full = { gems: [gem], total: 1, model: '合成模型', aiSummary: '合成解读' };

function reply(data: object, source = 'real') {
  return Response.json({ success: true, dataSource: source, data: { dataSource: source, ...data } });
}

function show(resolve: (query: { minScore: number; topN: number }) => Response | Promise<Response>) {
  const fetch = vi.fn(async (_url: string, init: RequestInit) => resolve(JSON.parse(String(init.body))));
  vi.stubGlobal('fetch', fetch);
  const view = render(<MemoryRouter><RadarPage /></MemoryRouter>);
  return { ...view, fetch };
}

function stat(label: string) {
  return screen.getByText(label).closest('.ant-statistic')?.querySelector('.ant-statistic-content')?.textContent;
}

beforeEach(() => {
  vi.stubEnv('VITE_SHOWCASE', '0');
  vi.spyOn(message, 'error').mockImplementation(() => undefined as never);
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('雷达按本次筛选确认空集、总数及 AI 可用性', () => {
  it.each(['0', '1'])('显示真实 0 只，空集均值留空，展示模式 %s 下也不替换为演示', async mode => {
    vi.stubEnv('VITE_SHOWCASE', mode);
    const { fetch, unmount } = show(({ minScore }) => reply(minScore === 80 ? empty : full));
    await screen.findByText('平均分');
    expect(getPageDataSource()).toBe('real');
    expect(stat('入选数')).toBe('0只');
    expect(stat('平均分')).toBe('—');
    expect(stat('平均涨幅')).toBe('—');
    expect(screen.getByText(/没有符合.*80.*条件/)).toBeTruthy();
    expect(screen.queryByTestId('api-status-notice')).toBeNull();
    expect(screen.queryByText('空集均分不可用')).toBeNull();
    expect(screen.queryByText('演示数据')).toBeNull();
    expect(message.error).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText(/全部 .*40分/));
    await screen.findByText('合成样本');
    expect(stat('入选数')).toBe('1只');
    expect(stat('平均涨幅')).toBe('0.00%');
    expect(getPageDataSource()).toBe('real');
    unmount();
    expect(getPageDataSource()).toBeNull();
  });

  it.each([
    ['上下层均不可用', () => reply(empty, 'unavailable'), 'unavailable'],
    ['仅内层不可用', () => reply({ ...full, dataSource: 'unavailable' }), 'unavailable'],
    ['空集来源未知', () => Response.json({ success: true, data: empty }), 'failed'],
    ['总数缺失', () => reply({ gems: [] }), 'failed'],
    ['空集总数冲突', () => reply({ ...empty, total: 1 }), 'failed'],
    ['非空总数为零', () => reply({ ...full, total: 0 }), 'failed'],
    ['总数为字符串', () => reply({ ...empty, total: '0' }), 'failed'],
    ['行结构异常', () => reply({ ...full, gems: [null] }), 'failed'],
    ['缺少数组', () => reply({ total: 0 }), 'failed'],
    ['错误正文', () => Response.json({ success: false, dataSource: 'real', data: full }), 'failed'],
    ['HTTP 错误', () => Response.json({ success: true, data: full }, { status: 503 }), 'failed'],
  ] as const)('%s 时不展示零入选或旧结果', async (_label, response, kind) => {
    show(response);
    await screen.findByText('平均分');
    expect(getPageDataSource()).toBe('unavailable');
    expect(screen.getByTestId('api-status-notice').getAttribute('data-status')).toBe(kind);
    expect(stat('入选数')).toBe('—');
    expect(stat('平均分')).toBe('—');
    expect(stat('平均涨幅')).toBe('—');
    expect(screen.queryByText('合成样本')).toBeNull();
    if (kind === 'failed') expect(message.error).toHaveBeenCalledWith('数据加载失败');
    else expect(message.error).not.toHaveBeenCalled();
  });

  it('后端不可达才展示标注的演示数据，AI 保持不可用', async () => {
    vi.stubEnv('VITE_SHOWCASE', '1');
    show(async () => { throw new Error('模拟网络错误'); });
    await screen.findByText('平均分');
    expect(screen.getAllByText('演示数据').length).toBeGreaterThan(0);
    expect(getPageDataSource()).toBe('unavailable');
    expect(message.error).not.toHaveBeenCalled();
  });

  it('展示模式也不能将结构异常替换成演示或真零', async () => {
    vi.stubEnv('VITE_SHOWCASE', '1');
    show(() => new Response('invalid JSON'));
    const notice = await screen.findByTestId('api-status-notice');
    expect(notice.getAttribute('data-status')).toBe('failed');
    expect(screen.queryByText('演示数据')).toBeNull();
    expect(stat('入选数')).toBe('—');
    expect(getPageDataSource()).toBe('unavailable');
  });

  it('旧 Worker 的非空列表可查看，未声明来源时不标为完整', async () => {
    show(() => Response.json({ success: true, data: full }));
    await screen.findByText('合成样本');
    expect(getPageDataSource()).toBe('partial');
    expect(screen.getByText(/完整性未确认/)).toBeTruthy();
  });

  it('重试同一筛选可恢复真实结果，卸载后迟到错误不弹提示', async () => {
    let attempts = 0;
    let finish!: (response: Response) => void;
    const late = new Promise<Response>(resolve => { finish = resolve; });
    const { unmount } = show(() => {
      attempts++;
      if (attempts === 1) return reply(empty, 'unavailable');
      return attempts === 2 ? reply(full) : late;
    });
    fireEvent.click(await screen.findByRole('button', { name: /重\s*试/ }));
    await screen.findByText('合成样本');
    // 结果行已显示时，AntD 按钮可能仍在 loading，原生 disabled 无法反映这一状态。
    const refresh = await waitFor(() => {
      const button = screen.getByRole('button', { name: /刷\s*新/ });
      expect(button.matches(':disabled, .ant-btn-loading')).toBe(false);
      expect(getPageDataSource()).toBe('real');
      return button;
    });
    expect(attempts).toBe(2);
    expect(fireEvent.click(refresh)).toBe(true);
    await waitFor(() => expect(attempts).toBe(3));
    unmount();
    await act(async () => { finish(new Response('', { status: 503 })); });
    expect(message.error).not.toHaveBeenCalled();
    expect(getPageDataSource()).toBeNull();
  });

  it('全部模式使用同一响应的总数和优质数，不从前 50 名倒推', async () => {
    show(({ minScore }) => reply(minScore === 80 ? full : {
      ...full, total: 73, over80: 57,
      gems: Array.from({ length: 50 }, (_, i) => ({ ...gem, symbol: String(i), name: '合成' + i })),
    }));
    await screen.findByText('合成样本');
    fireEvent.click(screen.getByText(/全部 .*40分/));
    await screen.findByText('合成0');
    expect(stat('入选数')).toBe('73只');
    expect(screen.getByText(/优质.*57只/)).toBeTruthy();
  });

  it.each(['success', 'failure'])('80 → 40 → 80 时迟到的 %s 不覆盖空集或报错', async mode => {
    let finish!: (response: Response) => void;
    const late = new Promise<Response>(resolve => { finish = resolve; });
    let first = true;
    show(({ minScore, topN }) => {
      if (topN === 1) return reply(full);
      if (minScore === 40) return late;
      if (!first) return reply(empty);
      first = false;
      return reply(full);
    });
    await screen.findByText('合成样本');
    fireEvent.click(screen.getByText(/全部 .*40分/));
    expect(getPageDataSource()).not.toBe('real');
    fireEvent.click(screen.getByText(/优质 .*80分/));
    await waitFor(() => expect(screen.queryByText('合成样本')).toBeNull());
    await act(async () => { finish(mode === 'success' ? reply(full) : new Response('', { status: 503 })); });
    expect(getPageDataSource()).toBe('real');
    expect(stat('入选数')).toBe('0只');
    expect(screen.queryByText('合成解读')).toBeNull();
    expect(screen.queryByText('合成样本')).toBeNull();
    expect(message.error).not.toHaveBeenCalled();
  });
});
