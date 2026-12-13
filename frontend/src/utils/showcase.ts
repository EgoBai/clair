/**
 * 展示窗口（showcase）模式 —— 没有后端时也要让前端尽量可看
 * ---------------------------------------------------------------------------
 * 背景：GitHub Pages 上只有静态产物，没有任何后端。原实现在「无后端」时的行为不是
 * 降级展示，而是**整站白屏**：
 *   · 构建期：vite.config.ts 的 `clair-require-api-base` plugin 直接 throw；
 *   · 运行期：main.tsx 与 config/apiBase.ts 再次 throw。
 *
 * VITE_SHOWCASE=1 时：
 *   · 构建期/运行期守卫**跳过 throw**（throw 分支原样保留，只是不进入），
 *     改为 console.warn 提示「当前处于展示模式」；
 *   · 取不到后端数据的页面走 demo 分支展示演示数据。
 *
 * ⚠️ 诚实红线：演示数据必须显式标注「演示数据」（DEMO_LABEL），绝不能冒充真实行情。
 *    任何走 demo 分支的页面都必须渲染这个标识。
 *
 * ⚠️ 守卫本身是刻意设计，展示模式只是「绕过」，不是「删除」：
 *    非展示模式下缺 VITE_API_BASE 仍然必须构建失败 / 启动失败。
 */

/** 演示数据在 UI 上的统一标识文案（与 FundFlowPage 的 dsTag 口径一致） */
export const DEMO_LABEL = '演示数据';

/**
 * 当前产物是否以展示模式构建。
 *
 * 读 `import.meta.env`（构建期被 Vite 内联），**每次调用时读取**而非模块顶层常量：
 * 这样单测可以用 `vi.stubEnv('VITE_SHOWCASE', '1')` 在渲染前切换，
 * 页面模块被 import 之后才 stub 也不会失效。
 */
export function isShowcaseBuild(): boolean {
  const raw = (import.meta.env?.VITE_SHOWCASE as string | undefined) ?? '';
  return raw === '1' || raw === 'true';
}

let warned = false;

/** 只提示一次，避免每个页面/每次渲染刷屏 */
export function warnShowcaseOnce(where: string): void {
  if (warned) return;
  warned = true;
  // 注意：展示模式构建会保留 console.warn（见 vite.config.ts 的 terser 配置）
  console.warn(
    `[showcase] 展示模式（VITE_SHOWCASE=1）已在 ${where} 生效：` +
      '后端地址未配置，后端请求将全部失败，页面展示的是**演示数据**，非真实行情。',
  );
}

/**
 * 探测后端是否可达。
 *
 * 展示模式下用于区分「有后端 → 走真实数据」与「无后端 → 走演示数据」。
 * 判据刻意保守：非 2xx、响应体不是 JSON、网络异常、超时，一律视为不可达。
 * （GitHub Pages 对 /api/* 返回 404 HTML，必须按不可达处理。）
 */
export async function isBackendReachable(timeoutMs = 4000): Promise<boolean> {
  if (typeof fetch !== 'function') return false;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch('/api/market/summary', { signal: ctrl.signal });
    if (!res.ok) return false;
    const text = await res.text();
    try {
      const json = JSON.parse(text);
      return !!json && typeof json === 'object';
    } catch {
      return false;
    }
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
