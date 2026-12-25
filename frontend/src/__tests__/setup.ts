/**
 * Vitest 全局设置
 * 提供 jsdom 缺失的浏览器 API mock
 */
import { vi } from 'vitest';

// 测试存储实现统一用内存 Storage（仅测试环境，不参与被测逻辑）：
// - Node ≥ 22 注入的实验性 localStorage 占位对象 setItem/getItem 为 undefined（本机 Node 25 实测）；
// - Node 20 下 jsdom 的 Storage 是遗留代理对象，vi.spyOn(localStorage, 'setItem') 无法拦截（CI 实测）。
// 无条件替换后，写入失败注入测试在本地 Node 25 与 CI Node 20 行为一致。
{
  const store = new Map<string, string>();
  const memoryStorage = {
    getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
    removeItem: (key: string) => { store.delete(key); },
    clear: () => { store.clear(); },
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    get length() { return store.size; },
  };
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    writable: true,
    value: memoryStorage,
  });
}

// matchMedia mock (Ant Design 依赖) - 仅在 jsdom 环境
if (typeof window !== 'undefined' && !window.matchMedia) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

// ResizeObserver mock - 必须是可构造函数（rc-resize-observer 用 new 调用）
if (typeof globalThis.ResizeObserver === 'undefined') {
  (globalThis as any).ResizeObserver = class {
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
  };
}

// IntersectionObserver mock - 必须是可构造函数
if (typeof globalThis.IntersectionObserver === 'undefined') {
  (globalThis as any).IntersectionObserver = class {
    observe = vi.fn();
    unobserve = vi.fn();
    disconnect = vi.fn();
    root = null;
    rootMargin = '';
    thresholds: number[] = [];
    constructor(_callback?: IntersectionObserverCallback, _options?: IntersectionObserverInit) {}
  };
}

// scrollIntoView mock
if (typeof Element !== 'undefined' && !Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = vi.fn() as any;
}
