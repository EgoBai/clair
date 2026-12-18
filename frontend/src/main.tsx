/**
 * 应用入口 v2.0
 * 核心循环：发掘 → 筛选 → 自选 → 复盘
 *
 * 生产环境API代理：将所有 /api/ 请求重定向到后端
 *
 * ==================== 后端地址：单一真源（P0-CONFIG） ====================
 * 历史上VITE_API_BASE 的默认值被写在**两处**且必须手工同步：
 *   1) 本文件的 fallback  'https://clair-api.pages.dev'
 *   2) .github/workflows/deploy.yml 的 `vars.VITE_API_BASE || 'https://clair-api.pages.dev'`
 * 两处只要漏改一处就**不报错**，而是静默指向错误的后端——而后端换域名/换平台时
 * 正是最容易漏改的场景。现改为：**代码里不再有任何默认地址**，真源唯一就是
 * 构建时注入的 VITE_API_BASE（来源见 .env.example）。
 *
 * 漏配时的行为是「快速失败」而不是「猜一个地址」：
 *   1) 构建期：由 frontend/vite.config.ts 的 `clair-require-api-base` plugin
 *      在 buildStart 阶段校验并throw，使构建非 0 退出。
 *   2) 运行期：本文件保留一道兜底——万一产物绕过构建期检查（例如手工拼装），
 *      页面立刻显示可读错误横幅并抛错中断启动，且**绝不安装 fetch 重定向**，
 *      不会向任何一个未知后端发请求。
 *
 * ⚠️ 不要把构建期校验搬回本文件。曾用「缺失分支里 import 一个不存在的模块」
 * 让构建失败，构建期确实生效，但**dev server 会白屏**：`vite dev` 的
 * import-analysis 会静态解析所有 import（dev 不做 DCE / 常量折叠），
 * 于是 /src/main.tsx 直接 500。即「build 通过 ≠ dev 能跑」，教训已记在
 * vite.config.ts 的 plugin 注释里。
 */

/** 构建期注入的后端地址。**刻意没有默认值**——这正是本段代码存在的全部意义。 */
const RAW_API_BASE = import.meta.env.VITE_API_BASE || '';
const isDev = import.meta.env.DEV;

/**
 * 展示窗口模式（VITE_SHOWCASE=1）：无后端也要让前端尽量可看。
 *
 * 展示模式下**跳过**下面的运行期守卫（throw 分支原样保留，只是不进入），
 * 改为 console.warn + 页面顶部显性横幅；并且**不安装 fetch 重定向**，
 * 产物因此不依赖任何后端地址（所有 /api 请求都会失败 → 页面降级展示演示数据）。
 *
 * ⚠️ 守卫本身是刻意设计：非展示模式下缺 VITE_API_BASE 仍然必须启动失败。
 */
const IS_SHOWCASE =
  import.meta.env.VITE_SHOWCASE === '1' || import.meta.env.VITE_SHOWCASE === 'true';

if (!isDev && IS_SHOWCASE) {
  console.warn(
    '[showcase] 展示模式（VITE_SHOWCASE=1）：未配置后端地址，' +
      '后端请求将全部失败，页面展示的是**演示数据**（带「演示数据」标识），非真实行情。',
  );
  // 页面级显性横幅：terser 可能删 console，且用户不该只靠控制台才知道这是演示站。
  // 挂在 body 上（不是 #root 里），避免被 React 渲染覆盖。
  if (typeof document !== 'undefined' && document.body) {
    const banner = document.createElement('div');
    banner.setAttribute('data-showcase-banner', '1');
    banner.style.cssText =
      'position:fixed;left:0;right:0;bottom:0;z-index:9999;padding:6px 12px;' +
      'background:#fff7e6;border-top:1px solid #d48806;color:#ad6800;' +
      'font:12px/1.6 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;' +
      'text-align:center;';
    banner.textContent =
      '展示模式：当前站点没有后端，页面内容为演示数据，非真实行情，请勿据此决策。';
    document.body.appendChild(banner);
  }
}

/**
 * 后端地址格式校验。
 *
 * 只判「空」是不够的：曾有仓库 Actions 变量把 VITE_API_BASE 配成一段中文说明，
 * 非空于是通过所有校验并构建上线，随后 window.fetch 被覆写成
 * `中文说明/api/...` —— **每个后端请求都失败，且没有任何横幅**，用户只看到
 * 页面空白/加载不出。静默失败比构建失败糟得多，故必须判「非空但不像 URL」。
 *
 * 放行 http://localhost:* 与 http://127.0.0.1:*：本地/自建构建拿不到域名时会
 * 指回本机，不能把这类本地构建卡死。
 */
const isHttpUrl = (v: string) =>
  /^https?:\/\/[^\s/]+(:\d+)?(\/\S*)?$/.test(v);

/** 报错必须回显实际值（截断 120 字符，避免刷爆构建日志），否则下次配错还是查半天 */
const preview = (v: string) => (v.length > 120 ? `${v.slice(0, 120)}…` : v);

const buildConfigError = (raw: string): string | null => {
  if (!raw.trim()) {
    return (
      '[config] 生产构建缺少 VITE_API_BASE，已中止启动。\n' +
      '  线上前端必须显式指定后端地址，不要依赖代码里的默认兜底。\n' +
      '  注入方式：构建时设置环境变量 VITE_API_BASE=https://<你的后端域名>\n' +
      '  变量清单与缺失后果见仓库根目录 .env.example。'
    );
  }
  if (!isHttpUrl(raw.trim())) {
    return (
      '[config] VITE_API_BASE 不是合法的 http(s) 地址，已中止启动。\n' +
      `  实际值："${preview(raw.trim())}"\n` +
      '  该值会被拼在每个 /api 请求前面（API_BASE + \'/api/...\'），填错会导致\n' +
      '  **所有**后端请求失败，且失败是静默的（无横幅、无提示），故此处快速失败。\n' +
      '  正确示例：https://clair-api.pages.dev 、 http://127.0.0.1:3001\n' +
      '  注入方式：构建时设置环境变量 VITE_API_BASE=https://<你的后端域名>'
    );
  }
  return null;
};

if (!isDev && !IS_SHOWCASE) {
  const configError = buildConfigError(RAW_API_BASE);
  if (configError) {
    // 先把错误画到页面上：terser 生产构建会 drop console.*，
    // 抛出的异常只会进浏览器控制台，页面本身必须自带可读提示。
    if (typeof document !== 'undefined') {
      const root = document.getElementById('root');
      if (root) {
        const box = document.createElement('div');
        box.setAttribute('data-config-error', 'VITE_API_BASE');
        box.style.cssText =
          'margin:48px auto;max-width:720px;padding:24px;border:1px solid #d4380d;' +
          'border-radius:8px;background:#fff7e6;color:#a8071a;' +
          'font:14px/1.7 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;';
        box.textContent = configError;
        root.replaceChildren(box);
      }
    }
    // 运行期兜底：抛错中断启动（构建期校验见 vite.config.ts 的 plugin）
    throw new Error(configError);
  }
}

/** 归一化后的后端地址：去掉尾部斜杠，避免拼接 `/api/...` 时出现 `//api/`。 */
const API_BASE = RAW_API_BASE.trim().replace(/\/+$/, '');

if (typeof window !== 'undefined') {
  // 必须在下面的 fetch 地址重写**之前**安装：地址重写只存在于生产构建，
  // 而「端点是否部署」的判别在 dev 指 Worker、生产指 Worker 时都必须生效，
  // 否则本地永远复现不了线上的真相。
  //
  // 它只读响应体（用 Response.clone()，不消费调用方要读的那份），
  // 不改写任何返回值；判别结论登记到 services/apiGateway 的注册表，
  // 由 components/Common/ApiStatusNotice.tsx 统一渲染给客户看。
  installApiStatusInterceptor();
}

// ==================== 全局 fetch 认证包装器（S4 用户体系） ====================
// 无条件安装（dev 也要装）：dev 下不重写地址（走 Vite proxy），但仍需给 `/api/...`
// 请求注入 `Authorization: Bearer <accessToken>`，否则所有走 fetch 的私有接口
// 在本地也会 401。生产非 showcase 额外保留原有的 `VITE_API_BASE` 前缀重写。
// 401 处理（先 refresh 重放一次，失败则清 token + 跳登录页）也在包装器内完成。
if (typeof window !== 'undefined' && !IS_SHOWCASE) {
  installGlobalFetchAuth({
    apiBase: API_BASE,
    rewriteApiBase: !isDev,
    showcase: IS_SHOWCASE,
  });
}

// 启动时把本地持久化的 accessToken 同步给 axios 实例（services/api.ts），
// 让 axios 发出的请求与 fetch 一样携带 Authorization。
apiService.setAuthToken(getAuthToken());

// 401 统一出口：清 token 后由这里负责同步 axios 并真正跳转登录页。
// 保留 basename（生产/Pages 部署 BASE_URL 为 `/clair/`）：登录页地址 = `${BASE_URL}login`。
if (typeof window !== 'undefined' && !IS_SHOWCASE) {
  setUnauthorizedHandler(() => {
    apiService.setAuthToken(null);
    if (typeof window === 'undefined') return;
    const pathname = window.location.pathname || '/';
    // 已在登录页：不重复跳转
    if (/\/login\/?$/.test(pathname)) return;
    const base = (import.meta.env.BASE_URL || '/').replace(/\/+$/, ''); // '' 或 '/clair'
    const relativePath =
      base && pathname.startsWith(base) ? pathname.slice(base.length) || '/' : pathname;
    const from = `${relativePath}${window.location.search || ''}`;
    window.location.assign(`${base}/login?from=${encodeURIComponent(from)}`);
  });
}

import React, { useRef, useCallback, useState, useEffect } from 'react';
import { installApiStatusInterceptor } from './services/apiGateway';
import { apiService } from './services/api';
import { getAuthToken, setUnauthorizedHandler, accountId, AUTH_CHANGED } from './utils/authToken';
import { installGlobalFetchAuth } from './utils/api';
import ReactDOM from 'react-dom/client';
import { BrowserRouter, useNavigate, useLocation } from 'react-router-dom';
import { Modal, Typography } from 'antd';
import ThemeProvider from './components/Common/ThemeProvider';
import { UnifiedErrorBoundary } from './components/Common/UnifiedErrorBoundary';
import { useKeyboardShortcuts, useShortcutHints } from './hooks/useKeyboardShortcuts';
import { useAppStore } from './store/useAppStore';
import { initWebVitals } from './utils/webVitals';
import I18nProvider from './i18n';
import { analytics } from './utils/analytics';
import { AppRoutes } from './routes';
import './App.css';
import './styles/design-system.css';
import './styles/global-dark.css';
import './styles/responsive.css';
import './styles/pages-responsive.css';
import './styles/touch-interactions.css';

// 初始化 Web Vitals 监控
initWebVitals();

const { Text } = Typography;

// ==================== 全局快捷键包装器 ====================

function GlobalShortcuts({ children }: { children: React.ReactNode }) {
  const _navigate = useNavigate();
  const [showHints, setShowHints] = useState(false);
  const _searchRef = useRef<HTMLInputElement | null>(null);
  // T4 粒度优化：细粒度选择器替代全 store 解构，避免任意状态变化重渲染整个路由子树
  const setTheme = useAppStore((s) => s.setTheme);
  const currentTheme = useAppStore((s) => s.preferences.theme);

  const handleSearchFocus = useCallback(() => {
    const searchInput = document.querySelector<HTMLInputElement>(
      '.search-input input, [data-search-input], input[placeholder*="搜索"]'
    );
    if (searchInput) {
      searchInput.focus();
      searchInput.select();
    }
  }, []);

  const handleEscape = useCallback(() => {
    setShowHints(false);
  }, []);

  const handleToggleTheme = useCallback(() => {
    const themes: Array<'light' | 'dark' | 'system'> = ['light', 'dark', 'system'];
    const currentIdx = themes.indexOf(currentTheme);
    const nextTheme = themes[(currentIdx + 1) % themes.length];
    setTheme(nextTheme);
  }, [currentTheme, setTheme]);

  useKeyboardShortcuts({
    onSearchFocus: handleSearchFocus,
    onEscape: handleEscape,
    onToggleTheme: handleToggleTheme,
  });

  const hints = useShortcutHints();

  return (
    <>
      {children}
      <Modal
        title="键盘快捷键"
        open={showHints}
        onCancel={() => setShowHints(false)}
        footer={null}
        width={360}
      >
        {hints.map((h, i) => (
          <div key={i} className="shortcut-hint-row">
            <Text>{h.description}</Text>
            <div className="shortcut-keys">
              {h.keys.map((k, j) => (
                <span key={j} className="shortcut-key">{k}</span>
              ))}
            </div>
          </div>
        ))}
      </Modal>
    </>
  );
}

// ==================== 页面访问追踪组件 ====================

function PageViewTracker() {
  const location = useLocation();
  
  useEffect(() => {
    // 追踪页面访问
    analytics.trackPageView(location.pathname, document.title);
  }, [location.pathname]);
  
  return null;
}

// ==================== 应用根组件 ====================

function App() {
  const [scope, setScope] = useState(() => accountId());
  useEffect(() => {
    const update = () => {
      const next = accountId();
      apiService.setAuthToken(getAuthToken());
      if (scope !== next) Modal.destroyAll();
      setScope(next);
    };
    window.addEventListener(AUTH_CHANGED, update);
    window.addEventListener('storage', update);
    update();
    return () => {
      window.removeEventListener(AUTH_CHANGED, update);
      window.removeEventListener('storage', update);
    };
  }, [scope]);
  return (
    <ThemeProvider key={JSON.stringify(scope)}>
      <I18nProvider>
        <BrowserRouter basename={import.meta.env.BASE_URL} future={{
        v7_startTransition: true,
        v7_relativeSplatPath: true,
      }}>
        <PageViewTracker />
        <GlobalShortcuts>
          <AppRoutes />
        </GlobalShortcuts>
      </BrowserRouter>
      </I18nProvider>
    </ThemeProvider>
  );
}

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <UnifiedErrorBoundary name="App Root" maxRetries={5}>
      <div style={{ fontFamily: '-apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif', minHeight: '100vh' }}>
        <App />
      </div>
    </UnifiedErrorBoundary>
  </React.StrictMode>,
);

// Register service worker for PWA offline support
if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register(`${import.meta.env.BASE_URL}sw.js`).catch(() => {
      // SW registration failed, continue without offline support
    });
  });
}
