// @vitest-environment jsdom
/**
 * 「策略信号」诚实标注回归测试（P0-DEADLINK）
 *
 * 背景：
 *   `/api/stocks/:symbol/strategy` 这条死链曾在前端三处被调用
 *   （StockDetailPage / WatchlistPage / useWatchlistData），实测后端 404：
 *   `{"code":"NOT_FOUND","message":"接口未找到: GET /api/stocks/600519/strategy"}`，
 *   且 `rg "stocks/.*strategy" backend/src` 零命中——后端**从未注册**该端点。
 *
 *   按项目诚实数据红线：页面要展示「综合评分 / 仓位建议 / RSI」这类**推断性内容**，
 *   后端无真实算法支撑时**不得**新造一个返回编造评分的端点，
 *   正确做法是前端显式标注「该功能未接入」，而不是留空白 / 展示 0 值 / 报错。
 *
 * 本测试锁定两件事：
 *   1. 前端**不得**存在指向 `/api/stocks/:symbol/strategy` 的可执行调用
 *      （注释 / 文档字符串里的历史说明不算，故只剥离注释后再断言）；
 *   2. 指数详情页必须把「技术分析不可用」作为**说明文案**展示，
 *      而不是空白、不是 0 值、不是抛错——即 unavailable 列表里必须有这条。
 *
 * ── 2026-10-31 契约更新（工单 #165 后续，红灯成因）──────────────
 * 指数详情页已接入真实端点 `GET /api/market/index-tech/:symbol`（后端真实算法，
 * 返回 MA / RSI14 / 综合评分 / 仓位建议，dataSource:'real'）。于是页面对技术分析
 * 的诚实表述从「未接入」变为**按实际请求结果判定**：
 *   - 端点真实返回 → 渲染技术分析卡（并注明「规则计算，仅供参考」）；
 *   - 端点不可用（Worker 未部署 → 404 / dataSource:'unavailable' / 请求失败）
 *     → unavailable 列表 push「技术分析：数据源暂不可用（后端端点未部署或源失败）」。
 * 因此旧断言 `/技术分析.*未接入|未接入.*技术分析/` 失配：**不是诚实性被削弱**，
 * 而是「未接入」在端点已接入的前提下反而是**不准确的表述**（若继续写「未接入」，
 * 等于向用户隐瞒「前端已接、后端未部署」这一事实）。
 * 本文件据此放宽正则到「未接入 | 暂不可用」两种等价诚实表述，并**新增 DOM 级断言**：
 * 光靠源码正则只能证明代码里写了这句，必须证明用户真的在页面上看到，且看到时没有 0 值占位。
 *
 * ── 2026-11-04 契约更新（D70）────────────────────────────────
 * `/api/stocks/:symbol/strategy` 已由 Cloudflare Worker 实现（clair-worker/worker.js
 * handleStockStrategy，真实计算均线排列/金叉死叉/MACD/RSI/支撑压力 → 评分与仓位），
 * 线上实测 200 且 dataSource:'real'。因此**前端必须调用**它，原先「不得调用」的断言
 * 反而与事实相反：继续标注「未接入」才是对用户隐瞒。
 * 诚实性要求平移为：取不到（404 / dataSource:'unavailable' / 请求失败）时不得展示
 * 0 值或编造评分，也不得把「取不到」渲染成「该股无信号」。
 * 指数详情页（index-tech）部分的历史断言保持不变。
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import React from 'react';
import { render, screen, waitFor, cleanup } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import { readFileSync } from 'fs';
import { execSync } from 'child_process';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import IndexDetailPage from '../pages/IndexDetailPage';

const here = dirname(fileURLToPath(import.meta.url));
const readSrc = (rel: string) => readFileSync(join(here, rel), 'utf-8');

/** 剥离块注释与行注释，避免把「历史死链说明」误判成可执行调用 */
function stripComments(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

describe('策略信号：无后端支撑时诚实标注，不留死链', () => {
  describe('死链断言', () => {
    // StockDetailPage 已改调真实端点（见下方「个股策略端点」describe），不在禁调清单内
    const targets = [
      '../pages/IndexDetailPage.tsx',
      '../pages/WatchlistPage.tsx',
      '../hooks/useWatchlistData.ts',
      '../pages/BacktestPage.tsx',
    ];

    it.each(targets)('%s 不含指向 /api/stocks/:symbol/strategy 的可执行调用', (rel) => {
      const code = stripComments(readSrc(rel));
      // 允许 strategy-templates / ai/strategy-recommend / ai/strategy 等真实端点，
      // 只拦「stocks/.../strategy」这一条不存在的路径
      expect(code, `${rel} 仍存在指向未注册端点 /api/stocks/:symbol/strategy 的调用`).not.toMatch(
        /api\/stocks\/[^`'"]*\/strategy/,
      );
    });

    it('Express 后端仍未实现该端点（真源是 Worker，不是 backend/src）', () => {
      const beRoot = join(here, '../../../backend/src');
      const out = execSync(
        `rg -n "stocks/.*strategy|/:symbol/strategy" ${JSON.stringify(beRoot)} || true`,
        { encoding: 'utf-8' },
      );
      expect(out.trim(), 'backend/src 出现了该端点实现，需同步核对 Express 与 Worker 两套契约').toBe('');
    });
  });

  describe('个股策略端点已由 Worker 注册（2026-11-04）', () => {
    const readRepo = (rel: string) => readFileSync(join(here, '../../..', rel), 'utf-8');

    it('Worker 注册了 /api/stocks/:symbol/strategy 路由并回传 dataSource', () => {
      const worker = readRepo('clair-worker/worker.js');
      // 形如 const strategyMatch = path.match(/^\/api\/stocks\/(\d+)\/strategy$/);
      expect(worker).toContain('handleStockStrategy(strategyMatch[1])');
      expect(worker).toContain('/strategy$/');
      expect(worker).toMatch(/function handleStockStrategy/);
      expect(worker).toMatch(/dataSource: 'real'/);
    });

    it('股票详情页调用该端点，不再写死「尚未接入」', () => {
      const code = stripComments(readSrc('../pages/StockDetailPage.tsx'));
      expect(code).toContain('/strategy');
      expect(code).not.toMatch(/AI 策略建议（综合评分[^」]*尚未接入/);
    });

    it('取不到时如实说明，不渲染 0 值或编造评分', () => {
      const code = stripComments(readSrc('../pages/StockDetailPage.tsx'));
      expect(code).toMatch(/HTTP 404/);
      expect(code).toMatch(/dataSource === 'unavailable'/);
      expect(code).toMatch(/策略请求失败/);
      expect(code).toMatch(/fmtNum\(aiStrategy\.score/);
      expect(code).not.toMatch(/score\s*\|\|\s*0/);
      expect(code).not.toMatch(/stopLoss\s*\|\|\s*0/);
    });

    it('aiNarrative 是结构化对象，必须逐字段渲染（整对象渲染会炸整页）', () => {
      const code = stripComments(readSrc('../pages/StockDetailPage.tsx'));
      // 线上实测：{aiNarrative} 直接渲染 → "Objects are not valid as a React child"
      // 允许字符串分支渲染，但必须先判定 object 再逐字段取，否则对象会炸整页
      expect(code).toMatch(/typeof aiStrategy\.aiNarrative === 'object'/);
      for (const field of ['overall', 'trend', 'signals', 'risk']) {
        expect(code).toContain(`aiStrategy.aiNarrative.${field}`);
      }
    });
  });

  describe('未接入时的展示形态：说明文案，而非空白/ 0 值', () => {
    it('指数详情页把技术分析列入 unavailable 说明列表', () => {
      // 用剥离注释后的源码断言：注释里出现「未接入」不算数，必须是可执行代码里的说明文案
      const src = stripComments(readSrc('../pages/IndexDetailPage.tsx'));
      // 「未接入」与「数据源暂不可用」是等价的诚实表述（端点已接入时后者才是准确表述），
      // 但「技术分析」这一条**必须**出现在不可用说明里 —— 诚实要求不因放宽而削弱
      expect(src).toMatch(/技术分析.*(未接入|暂不可用)|(未接入|暂不可用).*技术分析/);
      expect(src).toMatch(/综合评分|仓位建议|RSI/);
      // 且必须真的进 unavailable 列表（不只是出现在渲染模板里）
      expect(src).toMatch(/missing\.push\(\s*['"`]技术分析/);
    });

    it('unavailable 非空时才渲染 Alert，空态不留白', () => {
      const src = readSrc('../pages/IndexDetailPage.tsx');
      // 有条件渲染 + 逐条列出文案
      expect(src).toMatch(/unavailable\.length\s*>\s*0/);
      expect(src).toMatch(/unavailable\.map\(/);
    });

    it('诚实说明块不得用 0 值 / 空数组冒充已接入', () => {
      const src = readSrc('../pages/IndexDetailPage.tsx');
      const block = src.slice(src.indexOf('const missing'), src.indexOf('setUnavailable(missing)'));
      // 该段只允许 push 说明文案，不允许把评分类字段置0 充数
      expect(block).not.toMatch(/(综合评分|评分|仓位|RSI)\s*[:=]\s*0\b/);
    });
  });

  // ─────────────────────────────────────────────────────────────
  // DOM 级补证：源码正则只能证明「代码里写了这句」，
  // 必须再证明「用户真的在页面上看到了」，且看到时没有任何 0 值 / 占位数值。
  // ─────────────────────────────────────────────────────────────
  describe('DOM 级补证：index-tech 不可用时页面如实告知且不造 0 值', () => {
    const INDEX_ROW = {
      symbol: 'sz399006', name: '创业板指',
      closePrice: 2634.76, changePercent: 3.4, volume: 181409982, category: 'index',
    };

    const routeFetch = (routes: Record<string, { status?: number; body: unknown }>) => {
      vi.stubGlobal('fetch', vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        for (const [key, val] of Object.entries(routes)) {
          if (url.includes(key)) {
            return Promise.resolve({
              ok: (val.status ?? 200) < 400,
              status: val.status ?? 200,
              json: () => Promise.resolve(val.body),
            } as Response);
          }
        }
        return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({ success: false, error: 'Not found' }) } as Response);
      }));
    };

    // 本文件是 .ts（不是 .tsx），故用 createElement 而非 JSX 书写 —— 不为了加断言去改名文件
    const renderIndexPage = () =>
      render(
        React.createElement(
          MemoryRouter,
          { initialEntries: ['/index/sz399006'] },
          React.createElement(
            Routes,
            null,
            React.createElement(Route, {
              path: '/index/:symbol',
              element: React.createElement(IndexDetailPage),
            }),
          ),
        ),
      );

    afterEach(() => {
      cleanup();
      vi.unstubAllGlobals();
      vi.restoreAllMocks();
    });

    it('index-tech 404 → DOM 真的出现「技术分析：数据源暂不可用」说明', async () => {
      routeFetch({
        '/api/market/indices': { body: { success: true, dataSource: 'real', data: { indices: [INDEX_ROW] } } },
        '/api/market/index-tech/': { status: 404, body: { success: false, error: 'Not found' } },
      });
      renderIndexPage();
      await waitFor(() => {
        expect(screen.getByText(/技术分析：数据源暂不可用/)).toBeTruthy();
      });
      // 不可用说明必须挂在「本指数的部分数据暂不可用」Alert 里（即进了 unavailable 列表）
      expect(screen.getByText('本指数的部分数据暂不可用')).toBeTruthy();
    });

    it('index-tech 404 → 不渲染技术分析卡（无 RSI14 / 综合评分 / 仓位建议，更无 0 值占位）', async () => {
      routeFetch({
        '/api/market/indices': { body: { success: true, dataSource: 'real', data: { indices: [INDEX_ROW] } } },
        '/api/market/index-tech/': { status: 404, body: { success: false, error: 'Not found' } },
      });
      renderIndexPage();
      await waitFor(() => {
        expect(screen.getByText(/技术分析：数据源暂不可用/)).toBeTruthy();
      });
      expect(screen.queryByText('RSI14')).toBeNull();
      expect(screen.queryByText('综合评分')).toBeNull();
      expect(document.body.textContent).not.toContain('仓位建议：');
      expect(document.body.textContent).not.toContain('规则计算，仅供参考');
      expect(document.body.textContent).not.toMatch(/NaN/);
    });

    it('index-tech dataSource:"unavailable" 形态同样落诚实说明（三态兼容）', async () => {
      routeFetch({
        '/api/market/indices': { body: { success: true, dataSource: 'real', data: { indices: [INDEX_ROW] } } },
        '/api/market/index-tech/': { body: { success: true, dataSource: 'unavailable', message: '上游源失败' } },
      });
      renderIndexPage();
      await waitFor(() => {
        expect(screen.getByText(/技术分析：数据源暂不可用/)).toBeTruthy();
      });
      expect(screen.queryByText('RSI14')).toBeNull();
    });
  });
});
