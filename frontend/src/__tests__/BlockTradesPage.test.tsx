// @vitest-environment jsdom
/**
 * BlockTradesPage 页面级渲染测试
 *
 * 重点守卫从`_archived/BlockTradesPage.tsx` 迁移时修正的 4 处失效契约：
 *   1. logger 相对路径（编译期由 esbuild/route 注册守卫覆盖）
 *   2. `id` 为 **string**（后端 withStableId 产出 `symbol-date-i`）
 *   3. 默认视图**不传 date**（休市日回退最近交易日）
 *   4. 必须消费 dataSource / dataDateNote / message，unavailable 时**不渲染空表**
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

// mock 服务层：页面用 apiService.get('/block-trades')，不是裸 fetch
const mockGet = vi.fn();
vi.mock('../services/api', () => ({
  apiService: { get: (...args: unknown[]) => mockGet(...args) },
}));

import BlockTradesPage from '../pages/BlockTradesPage';
import { recordNotDeployed, clearNotDeployed } from '../services/apiGateway';

/** 3411 端口的原始节选，73 笔中只摘了一行，不能作为完整首页。 */
const REALTIME_EXCERPT = {
  success: true,
  data: {
    dataSource: 'realtime',
    date: '2026-09-30',
    dataDateNote: '数据截至 2026-09-30（2026-10-06 为休市日或当日无大宗交易）',
    trades: [
      {
        id: '601088-2026-09-30-1',   // 注意：字符串 id
        symbol: '601088',
        name: '中国神华',
        tradeDate: '2026-09-30',
        price: 39.5,
        closePrice: 39.2,
        volume: 1_200_000,
        amount: 47_400_000,
        discount: 0.78,
        buyer: '机构专用',
        seller: '机构专用',
      },
    ],
    pagination: { page: 1, pageSize: 20, total: 73, totalPages: 4 },
    summary: {
      totalAmount: 625_497_800,
      totalVolume: 285_354_694,
      avgDiscount: -5.71,
      premiumCount: 8,
      discountCount: 32,
      tradeCount: 73,
    },
  },
};

// 保留原首笔、休市说明与全日统计。其余 19 行仅用于补齐首页的测试夹具。
const REALTIME_RESP = {
  success: true,
  data: {
    ...REALTIME_EXCERPT.data,
    trades: [
      ...REALTIME_EXCERPT.data.trades,
      ...Array.from({ length: 19 }, (_, i) => ({
        ...REALTIME_EXCERPT.data.trades[0],
        id: `synthetic-${i}`, name: `合成样本 ${i + 2}`, symbol: String(900000 + i),
        price: 10, closePrice: 10, volume: 100, amount: 1000, discount: 0,
      })),
    ],
  },
};

const UNAVAILABLE_RESP = {
  success: true,
  data: {
    dataSource: 'unavailable',
    message: '上游大宗交易报表接口不可用（东方财富报表接口返回异常，非请求参数问题）',
    trades: [],
    pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 },
    summary: { totalAmount: 0, totalVolume: 0, avgDiscount: 0, premiumCount: 0, discountCount: 0, tradeCount: 0 },
  },
};

const emptyMessage = /真实源在最近交易日无大宗交易记录|真实源无大宗交易记录|暂无真实大宗交易记录/;

function expectNoEmptyClaim() {
  expect(screen.queryAllByText(emptyMessage)).toHaveLength(0);
  expect(screen.queryByTestId('block-trades-empty')).toBeNull();
}

function deferred() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<unknown>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

function pageOf(date: string, page: number, total: number) {
  const offset = (page - 1) * 20;
  const trades = Array.from({ length: Math.min(20, Math.max(0, total - offset)) }, (_, i) => ({
    ...REALTIME_RESP.data.trades[0],
    id: `case-${date}-${offset + i}`,
    name: `样本 ${date} 第${offset + i + 1}笔`,
    tradeDate: date,
    discount: 0,
  }));
  return { success: true, data: {
    dataSource: 'realtime', date, dataDateNote: `数据截至 ${date}`, trades,
    pagination: { page, pageSize: 20, total, totalPages: Math.ceil(total / 20) },
    summary: { ...UNAVAILABLE_RESP.data.summary, totalAmount: total * 47400000, totalVolume: total * 1200000, tradeCount: total },
  } };
}

const firstDay = '2026-09-30';
const nextDay = '2026-10-09';

function wrongLength(page: number, total: number, rows: number) {
  const response = pageOf(nextDay, page, total);
  response.data.trades = pageOf(nextDay, page, (page - 1) * 20 + rows).data.trades;
  return response;
}

function expectInconsistentPage() {
  expect(screen.getByTestId('block-trades-degraded').textContent).toContain('无法核对');
  expect(screen.queryByRole('table')).toBeNull();
  expect(screen.queryByText('成交笔数')).toBeNull();
  expect(screen.queryByTestId('block-trades-datanote')).toBeNull();
  expectNoEmptyClaim();
}

async function goToSecondPage() {
  await screen.findByText(`样本 ${firstDay} 第1笔`);
  fireEvent.click(screen.getByTitle('2'));
  expect(mockGet).toHaveBeenNthCalledWith(2, '/block-trades', { page: 2, pageSize: 20 });
}

const renderPage = () =>
  render(<MemoryRouter><BlockTradesPage /></MemoryRouter>);

beforeEach(() => {
  mockGet.mockReset();
});

describe('BlockTradesPage', () => {
  describe('契约 3：默认视图不传 date（休市日回退最近交易日）', () => {
    it('应调用 /block-trades 且不带 date 参数', async () => {
      mockGet.mockResolvedValue(REALTIME_RESP);
      renderPage();
      await waitFor(() => expect(mockGet).toHaveBeenCalled());

      const [path, params] = mockGet.mock.calls[0];
      expect(path).toBe('/block-trades');
      // 若误传今天（休市日），后端必然返回空 → 用户误读成「当天零成交」
      expect(params).not.toHaveProperty('date');
      expect(params).toMatchObject({ page: 1, pageSize: 20 });
    });
  });

  describe('契约 2 + 4：真实数据渲染 + 诚实契约消费', () => {
    it('应渲染真实成交记录（含字符串 id 的行）', async () => {
      mockGet.mockResolvedValue(REALTIME_RESP);
      renderPage();

      await waitFor(() => expect(screen.getByText('中国神华')).toBeTruthy());
      expect(screen.getByText('601088')).toBeTruthy();
      expect(screen.getAllByRole('link')).toHaveLength(20);
      // 统计卡用真实 summary（73 笔）
      expect(screen.getByText('73')).toBeTruthy();
    });

    it('应展示 dataDateNote，让用户知道看到的是哪个交易日的数据', async () => {
      mockGet.mockResolvedValue(REALTIME_RESP);
      renderPage();

      await waitFor(() => expect(screen.getByTestId('block-trades-datanote').textContent).toContain('数据截至 2026-09-30'));
      expect(screen.getByText(/数据截至 2026-09-30/)).toBeTruthy();
      expect(screen.getByText(/休市日或当日无大宗交易/)).toBeTruthy();
      expect(screen.getByText('中国神华')).toBeTruthy();
    });
  });

  describe('契约 4：dataSource=unavailable 时渲染可解释文案，绝不渲染空表', () => {
    it('应展示降级原因，且表格不渲染', async () => {
      mockGet.mockResolvedValue(UNAVAILABLE_RESP);
      renderPage();

      await waitFor(() => expect(screen.getByTestId('block-trades-degraded')).toBeTruthy());
      expect(screen.getByText(/上游大宗交易数据源暂不可用/)).toBeTruthy();
      // 后端 message 必须被透出
      expect(screen.getByText(/东方财富报表接口返回异常/)).toBeTruthy();
      // 关键：空表会被误读成「当天零成交」，因此不能出现
      expect(screen.queryByRole('table')).toBeNull();
      expect(screen.queryByText('中国神华')).toBeNull();
      expectNoEmptyClaim();
    });
  });

  describe('契约 4：请求异常与「源可达但无成交」是两种不同事实', () => {
    it('请求失败应展示失败文案（而非「无大宗交易」）', async () => {
      mockGet.mockRejectedValue(new Error('Network Error'));
      renderPage();

      await waitFor(() => expect(screen.getByTestId('block-trades-degraded')).toBeTruthy());
      expect(screen.getByText(/请求失败/)).toBeTruthy();
      // 必须点明「未能取到」≠「当天没有」
      expect(screen.getByText(/不代表当天没有大宗交易/)).toBeTruthy();
      // 形态必须是「真失败」，不能误报成「未挂载」或「暂无数据」
      expect(screen.getByTestId('api-status-notice').getAttribute('data-status')).toBe('failed');
      expect(screen.queryByRole('table')).toBeNull();
      expectNoEmptyClaim();
    });

    /**
     * 线上 Worker 场景：/api/block-trades 不在 Worker 路由表，返回 404 + Not found。
     * 此时必须说「演示环境未挂载，需连完整后端」，**不能**说「接口请求失败」
     * ——后者会把环境部署缺失说成服务故障。
     */
    it('端点未部署时应显示环境说明，且不出现「接口请求失败」', async () => {
      recordNotDeployed('/api/block-trades', 404, 'Not found');
      mockGet.mockRejectedValue(new Error('HTTP 404'));
      renderPage();

      await waitFor(() => expect(screen.getByTestId('block-trades-degraded')).toBeTruthy());
      const notice = screen.getByTestId('api-status-notice');
      expect(notice.getAttribute('data-status')).toBe('not-deployed');
      expect(notice.textContent).toContain('需要连接完整后端');
      expect(notice.textContent).not.toContain('接口请求失败');
      expect(screen.queryByRole('table')).toBeNull();
      expectNoEmptyClaim();
      clearNotDeployed();
    });

    it('源可达但当日无成交：dataSource=realtime + message，渲染表格 + 说明', async () => {
      mockGet.mockResolvedValue({
        success: true,
        data: {
          dataSource: 'realtime',
          message: '最近交易日 真实源无大宗交易记录',
          trades: [],
          pagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 },
          summary: { totalAmount: 0, totalVolume: 0, avgDiscount: 0, premiumCount: 0, discountCount: 0, tradeCount: 0 },
        },
      });
      renderPage();

      await waitFor(() => expect(screen.getByText(/真实源无大宗交易记录/)).toBeTruthy());
      // 与 unavailable 不同：这里仍渲染表格（空表 + 明确说明，语义是「真的没有」）
      expect(screen.queryByTestId('block-trades-degraded')).toBeNull();
      expect(screen.getByRole('table')).toBeTruthy();
      expect(screen.getByText('暂无真实大宗交易记录')).toBeTruthy();
    });
  });

  describe('请求归属与全日笔数', () => {
    it('请求未返时没有空表或零成交提示，回包后展示同一天的日期、休市说明和明细', async () => {
      const request = deferred();
      mockGet.mockReturnValueOnce(request.promise);
      renderPage();
      expect(mockGet).toHaveBeenCalledTimes(1);
      expectNoEmptyClaim();
      expect(screen.queryByRole('table')).toBeNull();
      expect(screen.queryByTestId('block-trades-datanote')).toBeNull();
      await act(async () => request.resolve(REALTIME_RESP));
      expect(screen.getByText(/数据截至 2026-09-30/)).toBeTruthy();
      expect(screen.getByText(/休市日或当日无大宗交易/)).toBeTruthy();
      expect(screen.getByText('中国神华')).toBeTruthy();
      expectNoEmptyClaim();
    });

    it('没有日期说明的非空响应不能造日期，合法零折溢价保留', async () => {
      const response = pageOf(firstDay, 1, 1);
      mockGet.mockResolvedValueOnce({ success: true, data: { ...response.data, dataDateNote: undefined } });
      renderPage();
      await screen.findByText(`样本 ${firstDay} 第1笔`);
      expect(screen.queryByTestId('block-trades-datanote')).toBeNull();
      expect(screen.queryByText(/数据截至|休市日/)).toBeNull();
      expect(screen.getAllByText('0.00%').length).toBeGreaterThan(0);
      expectNoEmptyClaim();
    });

    it.each([
      ['缺总数', undefined, 0],
      ['缺汇总', 0, undefined],
      ['双空', null, null],
      ['总数为零但有汇总', 0, 7],
      ['总数为七但汇总为零', 7, 0],
      ['字符串零', '0', '0'],
      ['负笔数', -1, -1],
      ['小数笔数', 0.5, 0.5],
    ])('缺失或冲突的计数不能证明全日为空 · %s', async (_, total, tradeCount) => {
      const { data } = pageOf(nextDay, 1, 0);
      mockGet.mockResolvedValueOnce({ success: true, data: {
        ...data, pagination: { ...data.pagination, total }, summary: { ...data.summary, tradeCount },
      } });
      renderPage();
      await screen.findByTestId('block-trades-degraded');
      expectNoEmptyClaim();
      expect(screen.queryByRole('table')).toBeNull();
      expect(screen.queryByText('成交笔数')).toBeNull();
      expect(mockGet).toHaveBeenCalledTimes(1);
    });

    it('有日期的真实零笔同时展示日期、空态说明和表格空文案', async () => {
      mockGet.mockResolvedValueOnce(pageOf(nextDay, 1, 0));
      renderPage();
      await screen.findByText('数据截至 ' + nextDay);
      expect(screen.getByTestId('block-trades-empty').textContent).toContain('无大宗交易记录');
      expect(screen.getByText('暂无真实大宗交易记录')).toBeTruthy();
      expect(screen.queryByText('成交笔数')).toBeNull();
    });

    it.each([
      ['请求未成功', { ...pageOf(nextDay, 1, 0), success: false }],
      ['来源未知', { success: true, data: { ...pageOf(nextDay, 1, 0).data, dataSource: 'unknown' } }],
      ['总数为零却有明细', { success: true, data: { ...pageOf(nextDay, 1, 0).data, trades: pageOf(nextDay, 1, 1).data.trades } }],
      ['非空却无日期', { success: true, data: { ...pageOf(nextDay, 1, 1).data, date: undefined } }],
      ['混入旧日明细', { success: true, data: { ...pageOf(nextDay, 1, 1).data, trades: pageOf(firstDay, 1, 1).data.trades } }],
    ])('%s时不报全日为零，也不渲染明细', async (_, response) => {
      mockGet.mockResolvedValueOnce(response);
      renderPage();
      await screen.findByTestId('block-trades-degraded');
      expectNoEmptyClaim();
      expect(screen.queryByRole('table')).toBeNull();
      expect(screen.queryByTestId('block-trades-datanote')).toBeNull();
    });

    it.each([
      ['原 73 笔节选仅有 1 行', REALTIME_EXCERPT],
      ['7 笔却多出 1 行', wrongLength(1, 7, 8)],
    ])('首页%s时隐藏明细和统计', async (_, response) => {
      const first = deferred();
      mockGet.mockReturnValueOnce(first.promise);
      renderPage();
      await act(async () => first.resolve(response));
      expectInconsistentPage();
      expect(mockGet).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['翻页', 1], ['翻页', 4], ['刷新', 1], ['刷新', 4],
    ] as const)('%s时末页应有 3 行，实得 %i 行不能显示旧统计或误报空页', async (action, rows) => {
      const incomplete = deferred();
      mockGet.mockResolvedValueOnce(pageOf(firstDay, 1, 23));
      if (action === '刷新') mockGet.mockResolvedValueOnce(pageOf(firstDay, 2, 23));
      mockGet.mockReturnValueOnce(incomplete.promise);
      renderPage();
      await goToSecondPage();
      if (action === '刷新') {
        await screen.findByText(`样本 ${firstDay} 第23笔`);
        expect(screen.getAllByText(/^样本 /)).toHaveLength(3);
        fireEvent.click(screen.getByRole('button', { name: /刷\s*新/ }));
      }
      await act(async () => incomplete.resolve(wrongLength(2, 23, rows)));
      expectInconsistentPage();
      expect(mockGet.mock.calls.map(call => call[1].page)).toEqual(action === '刷新' ? [1, 2, 2] : [1, 2]);
    });

    it('全日有成交却缺当前有效页的明细时停止，不循环回首页', async () => {
      const { data } = pageOf(nextDay, 1, 7);
      mockGet.mockResolvedValue({ success: true, data: { ...data, trades: [] } });
      renderPage();
      await screen.findByTestId('block-trades-degraded');
      expectNoEmptyClaim();
      expect(mockGet).toHaveBeenCalledTimes(1);
    });

    it('页二遇到日切 21→7，只回首页一次，日期、明细和统计一起更新', async () => {
      const second = deferred();
      const current = deferred();
      mockGet.mockResolvedValueOnce(pageOf(firstDay, 1, 21))
        .mockReturnValueOnce(second.promise).mockReturnValueOnce(current.promise);
      renderPage();
      await goToSecondPage();
      expect(screen.queryByText('数据截至 ' + firstDay)).toBeNull();
      expectNoEmptyClaim();
      await act(async () => second.resolve(pageOf(nextDay, 2, 7)));
      expect(mockGet).toHaveBeenNthCalledWith(3, '/block-trades', { page: 1, pageSize: 20 });
      expectNoEmptyClaim();
      expect(screen.queryByText('成交笔数')).toBeNull();
      await act(async () => current.resolve(pageOf(nextDay, 1, 7)));
      expect(screen.getByText('数据截至 ' + nextDay)).toBeTruthy();
      expect(screen.getAllByText(/^样本 2026-10-09 第/)).toHaveLength(7);
      expect(screen.getByText('成交笔数').parentElement?.textContent).toBe('成交笔数7');
      expect(screen.queryByText(/2026-09-30/)).toBeNull();
      expectNoEmptyClaim();
      expect(mockGet).toHaveBeenCalledTimes(3);
    });

    it.each([
      ['返回旧日', pageOf(firstDay, 1, 7)],
      ['同日汇总矛盾', pageOf(nextDay, 1, 0)],
      ['同日仍缺明细', { success: true, data: { ...pageOf(nextDay, 1, 7).data, trades: [] } }],
      ['同日 7 笔只返回 1 行', wrongLength(1, 7, 1)],
      ['同日 7 笔却返回 8 行', wrongLength(1, 7, 8)],
    ])('越界返回首页后%s，停止自动查找并提示核对', async (_, recovery) => {
      mockGet.mockResolvedValueOnce(pageOf(firstDay, 1, 21))
        .mockResolvedValueOnce(pageOf(nextDay, 2, 7)).mockResolvedValueOnce(recovery);
      renderPage();
      await goToSecondPage();
      await screen.findByTestId('block-trades-degraded');
      expectInconsistentPage();
      expect(mockGet.mock.calls.map(call => call[1].page)).toEqual([1, 2, 1]);
    });

    it.each(['翻页', '日切回首页'])('%s收到短页后，可用一次刷新取回完整首页', async (action) => {
      const retry = deferred();
      mockGet.mockResolvedValueOnce(pageOf(firstDay, 1, 21));
      if (action === '日切回首页') {
        mockGet.mockResolvedValueOnce(pageOf(nextDay, 2, 7)).mockResolvedValueOnce(wrongLength(1, 7, 1));
      } else {
        mockGet.mockResolvedValueOnce(wrongLength(2, 23, 1));
      }
      mockGet.mockReturnValueOnce(retry.promise);
      renderPage();
      await goToSecondPage();
      await screen.findByTestId('block-trades-degraded');
      expectInconsistentPage();
      const pages = action === '翻页' ? [1, 2] : [1, 2, 1];
      expect(mockGet.mock.calls.map(call => call[1].page)).toEqual(pages);
      const refresh = screen.getByRole('button', { name: /刷\s*新/ });
      expect(refresh.hasAttribute('disabled')).toBe(false);
      fireEvent.click(refresh);
      expect(mockGet).toHaveBeenLastCalledWith('/block-trades', { page: 1, pageSize: 20 });
      expectNoEmptyClaim();
      await act(async () => retry.resolve(pageOf(nextDay, 1, 7)));
      expect(screen.getByText('数据截至 ' + nextDay)).toBeTruthy();
      expect(screen.getByText('成交笔数').parentElement?.textContent).toBe('成交笔数7');
      expect(screen.getAllByText(/^样本 2026-10-09 第/)).toHaveLength(7);
      expect(screen.queryByTestId('block-trades-degraded')).toBeNull();
      expectNoEmptyClaim();
      expect(mockGet.mock.calls.map(call => call[1].page)).toEqual([...pages, 1]);
    });

    it('回首页的旧请求不能覆盖主动刷新得到的新日期', async () => {
      const recovery = deferred();
      mockGet.mockResolvedValueOnce(pageOf(firstDay, 1, 21)).mockResolvedValueOnce(pageOf(firstDay, 2, 7))
        .mockReturnValueOnce(recovery.promise).mockResolvedValueOnce(pageOf(nextDay, 1, 1));
      renderPage();
      await goToSecondPage();
      await screen.findByText(/正在返回第一页/);
      fireEvent.click(screen.getByRole('button', { name: /刷\s*新/ }));
      await screen.findByText('数据截至 ' + nextDay);
      await act(async () => recovery.resolve(pageOf(firstDay, 1, 7)));
      expect(screen.getByText('数据截至 ' + nextDay)).toBeTruthy();
      expect(screen.queryByText(/2026-09-30/)).toBeNull();
      expect(screen.getByText('成交笔数').parentElement?.textContent).toBe('成交笔数1');
      expect(mockGet.mock.calls.map(call => call[1].page)).toEqual([1, 2, 1, 1]);
    });

    it('有效的第二页照常展示，刷新仍请求当前页', async () => {
      mockGet.mockResolvedValueOnce(pageOf(firstDay, 1, 21)).mockResolvedValue(pageOf(firstDay, 2, 21));
      renderPage();
      await goToSecondPage();
      await screen.findByText(`样本 ${firstDay} 第21笔`);
      fireEvent.click(screen.getByRole('button', { name: /刷\s*新/ }));
      await screen.findByText(`样本 ${firstDay} 第21笔`);
      expect(mockGet.mock.calls.map(call => call[1].page)).toEqual([1, 2, 2]);
      expectNoEmptyClaim();
    });

    it.each(['旧页', '旧日空页', '旧请求失败'])('刷新先完成时忽略迟到的%s', async (late) => {
      const second = deferred();
      mockGet.mockResolvedValueOnce(pageOf(firstDay, 1, 21)).mockReturnValueOnce(second.promise)
        .mockResolvedValueOnce(pageOf(nextDay, 1, 7));
      renderPage();
      await goToSecondPage();
      fireEvent.click(screen.getByRole('button', { name: /刷\s*新/ }));
      await screen.findByText(`样本 ${nextDay} 第7笔`);
      await act(async () => {
        if (late === '旧请求失败') second.reject(new Error('late'));
        else second.resolve(pageOf(firstDay, 2, late === '旧页' ? 21 : 7));
      });
      expect(screen.getAllByText(/^样本 2026-10-09 第/)).toHaveLength(7);
      expect(screen.queryByText(/2026-09-30/)).toBeNull();
      expect(screen.queryByTestId('block-trades-degraded')).toBeNull();
      expectNoEmptyClaim();
      expect(mockGet.mock.calls.map(call => call[1].page)).toEqual([1, 2, 1]);
    });
  });
});
