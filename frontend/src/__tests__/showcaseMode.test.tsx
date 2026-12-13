// @vitest-environment jsdom
/**
 * 展示窗口（VITE_SHOWCASE=1）回归测试 —— E3 红绿双跑
 *
 * 背景：GitHub Pages 上没有后端。原实现下「无后端」的后果不是降级展示，而是
 *   1) 构建期：vite.config.ts 的 clair-require-api-base plugin 直接 throw；
 *   2) 运行期：main.tsx / config/apiBase.ts 再次 throw；
 *   → 整站白屏。
 *
 * 本文件锁两条契约：
 *   A. 展示模式：守卫被跳过（只 console.warn），4 个页面在取不到后端数据时
 *      走 demo 分支渲染出演示内容，且**必须**带「演示数据」标识（诚实红线）。
 *   B. 非展示模式：守卫**仍然 throw**（守卫是刻意设计，不允许被顺手删掉）。
 *
 * 注意：所有 fetch 一律 mock 成「后端不可达」，因此页面走的就是降级路径。
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';

import viteConfig from '../../vite.config';
import RadarPage from '../pages/RadarPage';
import DiscoverPage from '../pages/DiscoverPage';
import IndustryMapPage from '../pages/IndustryMapPage';
import WatchlistHubPage from '../pages/WatchlistHubPage';

/** 取 config 里的守卫 plugin（不改动 vite.config 的导出形状） */
function getGuardPlugin() {
  const cfg = viteConfig({ mode: 'production', command: 'build' }) as any;
  const plugins = (cfg.plugins || []).flat();
  const plugin = plugins.find((p: any) => p && p.name === 'clair-require-api-base');
  if (!plugin) throw new Error('clair-require-api-base plugin 未找到');
  return plugin;
}

/** 后端完全不可达：任何请求都 reject */
function installDeadBackend() {
  const fetchMock = vi.fn(async () => {
    throw new Error('TypeError: Failed to fetch');
  });
  (globalThis as any).fetch = fetchMock;
  (window as any).fetch = fetchMock;
  return fetchMock;
}

const DEMO_LABEL = '演示数据';

describe('展示窗口 · 构建期守卫', () => {
  const originalApiBase = process.env.VITE_API_BASE;
  const originalShowcase = process.env.VITE_SHOWCASE;

  afterEach(() => {
    if (originalApiBase === undefined) delete process.env.VITE_API_BASE;
    else process.env.VITE_API_BASE = originalApiBase;
    if (originalShowcase === undefined) delete process.env.VITE_SHOWCASE;
    else process.env.VITE_SHOWCASE = originalShowcase;
  });

  it('非展示模式：缺 VITE_API_BASE 时守卫仍然 throw（不得被删除）', () => {
    delete process.env.VITE_API_BASE;
    delete process.env.VITE_SHOWCASE;
    const plugin = getGuardPlugin();
    expect(() => plugin.buildStart()).toThrow(/VITE_API_BASE/);
  });

  it('展示模式：缺 VITE_API_BASE 时守卫不 throw，只 console.warn', () => {
    delete process.env.VITE_API_BASE;
    process.env.VITE_SHOWCASE = '1';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const plugin = getGuardPlugin();
    expect(() => plugin.buildStart()).not.toThrow();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });
});

describe('展示窗口 · 4 页演示降级', () => {
  beforeEach(() => {
    vi.stubEnv('VITE_SHOWCASE', '1');
    installDeadBackend();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  it('RadarPage：后端不可达时展示演示数据并标注「演示数据」', async () => {
    render(
      <MemoryRouter initialEntries={['/radar']}>
        <RadarPage />
      </MemoryRouter>,
    );
    await waitFor(() => {
      expect(screen.getAllByText(DEMO_LABEL).length).toBeGreaterThan(0);
    });
    // 演示内容确实渲染出来了（不是空表）
    expect(screen.getAllByText(/宁德时代|比亚迪|贵州茅台/).length).toBeGreaterThan(0);
  });

  it('DiscoverPage：后端不可达时展示演示数据并标注「演示数据」', async () => {
    render(
      <MemoryRouter initialEntries={['/']}>
        <DiscoverPage />
      </MemoryRouter>,
    );
    await waitFor(
      () => {
        expect(screen.getAllByText(DEMO_LABEL).length).toBeGreaterThan(0);
      },
      { timeout: 8000 },
    );
  });

  it('IndustryMapPage：后端不可达时展示演示产业链并标注「演示数据」', async () => {
    render(
      <MemoryRouter initialEntries={['/industry-map']}>
        <IndustryMapPage />
      </MemoryRouter>,
    );
    await waitFor(
      () => {
        expect(screen.getAllByText(DEMO_LABEL).length).toBeGreaterThan(0);
      },
      { timeout: 8000 },
    );
  });

  it('WatchlistHubPage：后端不可达时展示演示自选并标注「演示数据」', async () => {
    render(
      <MemoryRouter initialEntries={['/watchlist']}>
        <WatchlistHubPage />
      </MemoryRouter>,
    );
    await waitFor(
      () => {
        expect(screen.getAllByText(DEMO_LABEL).length).toBeGreaterThan(0);
      },
      { timeout: 8000 },
    );
    expect(screen.getAllByText(/贵州茅台|宁德时代|比亚迪/).length).toBeGreaterThan(0);
  });
});
