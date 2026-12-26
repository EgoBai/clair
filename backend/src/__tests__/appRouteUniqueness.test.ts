/**
 * Express 应用级路由唯一性与防遮蔽回归测试（W1-1）
 *
 * 背景：backend/src/app.ts 先挂载 aiAnalysisRouter、aiStockSelectionRouter、
 * dailyBriefingRouter，再挂载 aiChatRouter，导致多组同名 (METHOD, path) 被永久遮蔽：
 *   - GET /api/ai/recommendations（ai-stock-selection 静态副本被 ai-analysis 遮蔽）
 *   - GET /api/ai/sector-rotation（ai-stock-selection 静态副本被 ai-analysis 遮蔽）
 *   - GET /api/ai/diagnose/:symbol（ai-chat LLM 版被 ai-stock-selection 规则版遮蔽）
 *   - GET /api/ai/daily-briefing（ai-chat 纯 LLM 版被 daily-briefing 真实库版遮蔽）
 */
import { describe, expect, it } from 'vitest';
import { app } from '../app';

interface ExpressLayer {
  name?: string;
  route?: {
    path: string | string[];
    methods: Record<string, boolean>;
  };
  regexp?: RegExp & { fast_slash?: boolean; fast_star?: boolean };
  handle?: {
    stack?: ExpressLayer[];
  };
}

function extractMountPrefix(layer: ExpressLayer): string {
  if (!layer.regexp || layer.regexp.fast_slash) return '';
  let source = layer.regexp.source;
  source = source
    .replace(/^\^/, '')
    .replace(/\\\/\?\(\?=\\\/\|\$\)\$?$/, '')
    .replace(/\(\?=\\\/\|\$\)$/, '')
    .replace(/\\\//g, '/')
    .replace(/\?$/, '')
    .replace(/\$$/, '');
  return source.startsWith('/') ? source : '';
}

function normalizePath(prefix: string, subPath: string): string {
  const combined = `${prefix}/${subPath}`.replace(/\/+/g, '/');
  if (combined.length > 1 && combined.endsWith('/')) return combined.slice(0, -1);
  return combined || '/';
}

function collectRoutes(stack: ExpressLayer[], prefix = ''): Array<{ method: string; path: string }> {
  const routes: Array<{ method: string; path: string }> = [];
  for (const layer of stack) {
    if (layer.route) {
      const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
      const methods = Object.keys(layer.route.methods)
        .filter((method) => layer.route!.methods[method] && method !== '_all')
        .map((method) => method.toUpperCase());
      for (const routePath of paths) {
        const fullPath = normalizePath(prefix, routePath);
        for (const method of methods) {
          routes.push({ method, path: fullPath });
        }
      }
      continue;
    }
    if (layer.name === 'router' && Array.isArray(layer.handle?.stack)) {
      const mount = extractMountPrefix(layer);
      routes.push(...collectRoutes(layer.handle.stack, normalizePath(prefix, mount)));
    }
  }
  return routes;
}

describe('Express 路由唯一性与 AI 端点可达性', () => {
  const routerStack = ((app as unknown as { _router?: { stack?: ExpressLayer[] } })._router?.stack) ?? [];
  const allRoutes = collectRoutes(routerStack);

  it('全站不得存在重复注册而被遮蔽的 (METHOD, path) 路由', () => {
    const counts = new Map<string, number>();
    for (const r of allRoutes) {
      const key = `${r.method} ${r.path}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const duplicates = Array.from(counts.entries())
      .filter(([, count]) => count > 1)
      .map(([key, count]) => `${key} (x${count})`)
      .sort();

    expect(allRoutes.length).toBeGreaterThan(20);
    expect(duplicates).toEqual([]);
  });

  it('规则版与 LLM 版个股诊断和每日简报均独立注册可达', () => {
    const keys = new Set(allRoutes.map((r) => `${r.method} ${r.path}`));
    expect(keys.has('GET /api/ai/diagnose/:symbol')).toBe(true);
    expect(keys.has('GET /api/ai/diagnose-llm/:symbol')).toBe(true);
    expect(keys.has('GET /api/ai/daily-briefing')).toBe(true);
    expect(keys.has('GET /api/ai/daily-briefing-llm')).toBe(true);
    expect(keys.has('GET /api/ai/recommendations')).toBe(true);
    expect(keys.has('GET /api/ai/sector-rotation')).toBe(true);
  });
});
