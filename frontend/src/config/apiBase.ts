/**
 * 后端地址解析 —— 单一真源（frontend侧）
 *
 * ## 为什么有这个文件
 *
 * 历史上「后端地址」有**两个同义异名的环境变量**，且各自解析、互不知情：
 *   - `VITE_API_BASE`     → main.tsx 的 window.fetch 重写（commit 5157486a6 收敛到此）
 *   - `VITE_API_BASE_URL` → services/api.ts 的 axios baseURL
 *
 * 危险不在于「有两个变量」，而在于**它们指同一件事却要手工同步**：
 * 切换后端时只改`VITE_API_BASE`，axios 数据层仍指向旧地址 ——
 * fetch 走新后端、axios 走老后端，**页面一半新一半旧，且不报任何错**。
 * 加之本仓`frontend/.env` 实际只设了后者，前者根本没配。
 *
 * 现在只有一个变量名：`VITE_API_BASE`。本模块负责把它解析成两种传输层各自需要的形态。
 *
 * ## 为什么 axios 必须自己拿绝对地址（不能靠 main.tsx 兜）
 *
 * `main.tsx` 只劫持了 `window.fetch`（把 `/api/*` 前缀换成后端地址）。
 * 但 axios 在浏览器里用的是 **XMLHttpRequest**，**不经过 window.fetch**，
 * 所以那层重写对 axios 完全无效。若axios 也用相对路径 `/api`，
 * 生产环境（前后端不同域）会直接打到前端站点自己的 `/api` → 404。
 * 故 axios 必须自己拿到 `https://后端域名` 这一级绝对地址。
 *
 * ## dev 模式行为（保持不变）
 *
 * `import.meta.env.DEV` 下返回相对路径 `/api`，由 Vite proxy 转发到
 * 127.0.0.1:3001（见 frontend/vite.config.ts 的 server.proxy）。
 * **dev 下绝不硬指向远端**，本地开发不需要任何环境变量。
 *
 * ## 诚实红线
 *
 * 生产构建拿不到 `VITE_API_BASE` 时，本模块**不回落任何硬编码远端地址**，
 * 而是让 `resolveApiBase()` 抛错——`main.tsx` 已有构建期 + 运行期双重防线
 * （缺配置直接构建失败 / 页面显示错误横幅），本模块与之保持同一原则，
 * 绝不「猜一个地址」把请求发到未知后端。
 */

/** 构建期注入的后端地址。刻意没有默认值——这正是单一真源的意义。 */
const RAW_API_BASE: string = import.meta.env.VITE_API_BASE || '';

/** 是否为 vite dev / 本地开发模式。 */
export const IS_DEV: boolean = import.meta.env.DEV;

/**
 * 展示窗口模式（VITE_SHOWCASE=1）：无后端也要让前端尽量可看。
 *
 * 本模块的两个 resolve* 在生产且未配置 VITE_API_BASE 时是**模块顶层抛错**，
 * 而它被 NavigationMenu / services/api.ts 等入口链路 import，
 * 一旦抛错就是**整站白屏**（不只是某个页面降级）。
 * 展示模式下改为返回相对路径（`/api` / `''`），请求打向站点自身并失败，
 * 由各页面降级展示演示数据 —— 产物因此不依赖任何后端地址。
 *
 * ⚠️ 非展示模式行为完全不变：仍然抛错，绝不猜地址。
 */
export const IS_SHOWCASE: boolean =
  import.meta.env.VITE_SHOWCASE === '1' || import.meta.env.VITE_SHOWCASE === 'true';

/** 归一化：去掉尾部斜杠，避免拼接 `/api/...` 时出现 `//api/`。 */
function normalize(raw: string): string {
  return raw.trim().replace(/\/+$/, '');
}

/**
 * 解析 axios 使用的 baseURL。
 *
 * - dev：返回相对路径 `/api`，交给 Vite proxy（行为与本次改动前完全一致）。
 * - 生产且已配置：返回 `https://后端域名/api`（含 `/api` 前缀，与 axios 调用方
 *   传入的 `/market/xxx`、`/api/xxx` 等路径拼接语义保持兼容）。
 * - 生产且未配置：**抛错**，不猜地址。由 main.tsx 的防线负责给出可读提示。
 */
export function resolveApiBase(): string {
  if (IS_DEV) return '/api';
  // 展示模式：不抛错（否则整站白屏），退回相对路径；请求会失败并由页面降级为演示数据
  if (IS_SHOWCASE) return '/api';

  const base = normalize(RAW_API_BASE);
  if (!base) {
    throw new Error(
      '[config] 生产构建缺少 VITE_API_BASE，axios 无法确定后端地址。' +
        '线上前端必须显式指定后端地址，不要依赖代码里的默认兜底。' +
        '注入方式：构建时设置环境变量 VITE_API_BASE=https://<你的后端域名>'
    );
  }
  return `${base}/api`;
}

/**
 * 解析后端**根地址**（不含 `/api` 后缀）。
 *
 * ## 谁需要它
 *
 * `services/aiClient.ts` 走fetch，且自己拼 `${地址}/api/ai/chat` 这类完整路径，
 * 所以它要的是**根地址**（`https://后端域名`），而不是 axios 用的
 * `API_BASE_URL`（`https://后端域名/api`）。若误用后者会拼出
 * `.../api/api/ai/chat` —— 多一层 `/api`，直接 404。
 *
 * - dev：返回空串 `''`，于是请求路径就是相对的 `/api/ai/chat`，
 *   交给 Vite proxy 转发（与改动前 `import.meta.env.VITE_API_BASE || ''` 行为完全一致）。
 * - 生产：返回归一化后的根地址；未配置时抛错（同 resolveApiBase 的诚实红线）。
 */
export function resolveApiOrigin(): string {
  if (IS_DEV) return '';
  // 展示模式：同resolveApiBase，不抛错，退回相对路径（根地址为空串）
  if (IS_SHOWCASE) return '';

  const base = normalize(RAW_API_BASE);
  if (!base) {
    throw new Error(
      '[config] 生产构建缺少 VITE_API_BASE，fetch 数据层无法确定后端地址。' +
        '线上前端必须显式指定后端地址，不要依赖代码里的默认兜底。' +
        '注入方式：构建时设置环境变量 VITE_API_BASE=https://<你的后端域名>'
    );
  }
  return base;
}

/**
 * 导出供 axios 直接使用的 baseURL（含 `/api` 后缀）。
 *
 * 注意这里**没有** try/catch 兜底：若生产缺配置导致抛错，那属于「构建期就该失败」
 * 的配置错误，静默吞掉只会把「漏配」重新变成「运行时连错后端」。
 */
export const API_BASE_URL: string = resolveApiBase();

/**
 * 导出供 fetch 数据层（aiClient）使用的后端根地址（不含 `/api`）。
 * 调用方自行拼接 `/api/xxx`，不要与 API_BASE_URL 混用。
 */
export const API_ORIGIN: string = resolveApiOrigin();