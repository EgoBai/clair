import React, { useState, useEffect, useCallback } from 'react';
import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import { NotDeployedBanner } from '../Common/ApiStatusNotice';
import { DataFreshnessBanner } from '../Common/DataFreshnessBanner';
import { useWatchlistSync } from '../../hooks/useWatchlistSync';
import NavigationMenu from './NavigationMenu';
import TabBar from './TabBar';
import ThemeToggle from '../Common/ThemeToggle';
import { SimpleErrorBoundary } from '../Common/UnifiedErrorBoundary';
import GlobalSearch, { SearchResult } from '../Common/GlobalSearch';
import { SettingOutlined, GithubOutlined } from '@ant-design/icons';
import { Modal, Typography } from 'antd';
import FloatingChat from '../AI/FloatingChat';
import { apiService, type StockSearchParams } from '../../services/api';
import { getRoutePath, ROUTE_PATHS } from '../../routes/paths';
import { searchPages } from '../../config/pageIndex';
import { resolveBuildInfo, formatBuildInfoLabel, type BuildInfo } from '../../config/buildInfo';
import {
  getAuthToken,
  getStoredUser,
  clearAuthTokens,
  type StoredAuthUser,
} from '../../utils/authToken';
import '../../styles/responsive.css';

const { Text, Link } = Typography;

/**
 * 顶部「登录 / 退出」最小入口（S4 用户体系）。
 * - 未登录：显示「登录」按钮 → 进入 /login；
 * - 已登录：显示 昵称/邮箱 + 「退出」→ POST /api/user/logout（尽力而为）→ 清本地令牌
 *   → 同步清空 axios 令牌 → 回首页。
 * 令牌状态取自 utils/authToken（localStorage），并监听 storage 事件实现跨标签页同步。
 */
export const AuthEntry: React.FC = () => {
  const navigate = useNavigate();
  const [token, setToken] = useState<string | null>(() => getAuthToken());
  const [user, setUser] = useState<StoredAuthUser | null>(() => getStoredUser());
  const [loggingOut, setLoggingOut] = useState(false);

  useEffect(() => {
    const sync = () => {
      setToken(getAuthToken());
      setUser(getStoredUser());
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);

  const handleLogout = useCallback(async () => {
    if (loggingOut) return;
    setLoggingOut(true);
    const session = getAuthToken();
    try {
      // 通知后端注销（Authorization 由全局 fetch 包装器自动携带）；失败也继续本地登出
      await fetch('/api/user/logout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
    } catch {
      /* 网络异常/后端不可达：本地令牌仍必须清除 */
    }
    if (getAuthToken() !== session) { setLoggingOut(false); return; }
    clearAuthTokens();
    apiService.setAuthToken(null);
    setToken(null);
    setUser(null);
    setLoggingOut(false);
    navigate(ROUTE_PATHS.HOME, { replace: true });
  }, [loggingOut, navigate]);

  if (!token) {
    return (
      <div className="auth-entry" data-testid="auth-entry">
        <button
          type="button"
          className="auth-entry-btn auth-entry-btn--primary"
          data-testid="auth-login-entry"
          onClick={() => navigate(ROUTE_PATHS.LOGIN)}
        >
          登录
        </button>
      </div>
    );
  }

  const displayName = user?.nickname || user?.email || '已登录';
  return (
    <div className="auth-entry" data-testid="auth-entry">
      <span className="auth-entry-user" title={user?.email || displayName} data-testid="auth-entry-user">
        {displayName}
      </span>
      <button
        type="button"
        className="auth-entry-btn"
        data-testid="auth-logout-entry"
        onClick={handleLogout}
        disabled={loggingOut}
      >
        {loggingOut ? '退出中…' : '退出'}
      </button>
    </div>
  );
};

// 双指放大后，弹层及其入口可能都在布局视口内，却在用户眼前的可视区外。
// React 的焦点事件也覆盖通过 Portal 渲染的抽屉和弹窗。
function revealZoomedControl({ target }: React.FocusEvent<HTMLDivElement>) {
  const viewport = window.visualViewport;
  if (!viewport || viewport.scale <= 1 || !(target instanceof HTMLButtonElement)) return;
  if (target.closest('.chat-panel') ||
      !target.closest('.header-tools, .tab-bar, .more-sheet, .about-modal, .floating-chat-trigger, .floating-chat-panel')) return;

  const follow = new AbortController();
  const stop = () => follow.abort();
  const reveal = () => {
    if (follow.signal.aborted || document.activeElement !== target || viewport.scale <= 1) return stop();
    const { offsetLeft, offsetTop, width, height } = viewport;
    const rect = target.getBoundingClientRect();
    // “更多”的整行按钮在放大后比屏幕宽，居中会把左侧的菜单文字移出屏幕。
    const wide = rect.width > width;
    const clipped = wide ? Math.abs(rect.left - offsetLeft) > 1
      : rect.left < offsetLeft - 1 || rect.right > offsetLeft + width + 1;
    if (clipped || rect.top < offsetTop - 1 || rect.bottom > offsetTop + height + 1) {
      target.scrollIntoView({ block: 'center', inline: wide ? 'start' : 'center', behavior: 'instant' });
    }
  };
  requestAnimationFrame(reveal);

  // 弹层的平滑滚动可能在焦点切换后才结束。用户一旦接手，立即让出视口。
  const options = { capture: true, passive: true, signal: follow.signal };
  viewport.addEventListener('scroll', reveal, options);
  target.addEventListener('blur', stop, options);
  for (const event of ['pointerdown', 'wheel', 'keydown', 'pagehide']) window.addEventListener(event, stop, options);
}

export const AppLayout: React.FC<{ children?: React.ReactNode }> = ({ children }) => {
  const _navigate = useNavigate();
  const location = useLocation();
  const [settingsOpen, setSettingsOpen] = useState(false);
  // P0-VER：全局「当前版本」指示器。取不到 commit 时 formatBuildInfoLabel 显式渲染「未知」，
  // 不显示空白、更不显示伪造 sha。数据源：构建期 VITE_GIT_COMMIT_SHA，缺则退守运行期 /api/version。
  const [buildInfo, setBuildInfo] = useState<BuildInfo | null>(null);
  useWatchlistSync(); // 仅恢复当前身份下从未加载的自选

  useEffect(() => {
    let cancelled = false;
    resolveBuildInfo().then((info) => {
      if (!cancelled) setBuildInfo(info);
    });
    return () => { cancelled = true; };
  }, []);

  // Cmd/Ctrl+K 全局快捷键聚焦搜索
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault();
        const searchInput = document.querySelector('[data-search-input]') as HTMLInputElement;
        searchInput?.focus();
      }
    };
    document.addEventListener('keydown', handler);
    return () => document.removeEventListener('keydown', handler);
  }, []);

  // 全局搜索：股票 + 页面跳转
  const handleGlobalSearch = useCallback(async (q: string): Promise<SearchResult[]> => {
    try {
      const res = await apiService.getStocks({ search: q, limit: 8 } as StockSearchParams);
      const stocks: SearchResult[] = (res.data?.stocks ?? []).map((s) => ({
        id: s.id,
        symbol: s.symbol,
        name: s.name,
        type: 'stock',
        industry: s.industry,
      }));
      const pages: SearchResult[] = searchPages(q).map((p) => ({
        id: `page:${p.path}`,
        symbol: p.label,
        name: '页面',
        type: 'page',
        industry: p.path,
        path: p.path,
      }));
      return [...pages, ...stocks];
    } catch {
      return [];
    }
  }, []);

  const handleGlobalSelect = useCallback((result: SearchResult) => {
    if (result.type === 'page' && result.path) {
      _navigate(result.path);
    } else {
      _navigate(getRoutePath('STOCK_DETAIL', { symbol: result.symbol }));
    }
  }, [_navigate]);

  return (
    <SimpleErrorBoundary name="AppLayout">
      <div className="app-layout" onFocusCapture={revealZoomedControl}>
        <NavigationMenu />
        
        <main className="app-content">
          <header className="global-search-header">
            <div className="global-search-header-inner">
              <div className="global-search-slot">
                <GlobalSearch onSearch={handleGlobalSearch} onSelect={handleGlobalSelect} />
              </div>
              <div className="header-tools">
                {/* 版本常驻可读，齿轮和版本文字打开同一个关于弹窗。 */}
                <button
                  type="button"
                  className="about-button"
                  data-testid="global-version-indicator"
                  aria-label="关于澄观"
                  aria-describedby="app-build-label"
                  aria-haspopup="dialog"
                  aria-expanded={settingsOpen}
                  title={buildInfo?.fullCommit ? `关于澄观 · commit ${buildInfo.fullCommit}` : '关于澄观 · commit 未知'}
                  onClick={() => setSettingsOpen(true)}
                  onKeyDown={e => {
                    // 弹窗入场时焦点可能仍在触发按钮上。
                    if (e.key === 'Escape') setSettingsOpen(false);
                  }}
                >
                  <SettingOutlined />
                  <span id="app-build-label">{formatBuildInfoLabel(buildInfo)}</span>
                </button>
                <ThemeToggle />
                <AuthEntry />
              </div>
            </div>
          </header>
          <div className="content-wrapper">
            {/*
              全局「端点未部署」兜底 Banner。

              ⚠️ 顺序不能动：必须排在 {children || <Outlet />} **之前**。
              React 的 effect 按树序执行，Banner 在前才能保证「导航即清空登记表、
              并记录本次导航基线时间」早于页面自身的取数 effect；
              否则新页登记的记录会因时间戳早于基线而被过滤掉，Banner 永远不出现。

              它以 key={pathname} 强制换页重挂载，配合上述清空逻辑，避免上一页
              确认过的「未部署」结论串到当前页。
            */}
            <NotDeployedBanner key={location.pathname} />
            {/* 全局数据新鲜度（N0-3/N1-5）：PASS 一行日期；缺口醒目列出缺几日；不可达如实说无法确认 */}
            <DataFreshnessBanner />
            {children || <Outlet />}
          </div>
        </main>

        {/* AI 浮动对话入口 */}
        <FloatingChat />

        {/* 移动端底部导航栏 */}
        <TabBar />

        {/* 设置弹窗 */}
        <Modal
          className="about-modal"
          centered
          closable={{ 'aria-label': '关闭关于澄观' }}
          title="关于澄观"
          open={settingsOpen}
          afterOpenChange={visible => {
            if (visible && !document.activeElement?.closest('.about-modal .ant-modal-content')) {
              document.querySelector<HTMLButtonElement>('.about-modal .ant-modal-close')?.focus({ preventScroll: true });
            }
          }}
          onCancel={() => setSettingsOpen(false)}
          footer={null}
          width={400}
        >
          <div style={{ textAlign: 'center', padding: '16px 0' }}>
            <div style={{ fontSize: 32, marginBottom: 8 }}>🔭</div>
            <div style={{ fontSize: 20, fontWeight: 700, marginBottom: 4 }}>澄观 Clair</div>
            <Text type="secondary">AI 陪伴式投资研究助手</Text>
          </div>
          <div style={{ borderTop: '1px solid #f0f0f0', paddingTop: 16, marginTop: 8 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 12 }}>
              <Text type="secondary">版本</Text>
              {/* P0-VER：此前此处是硬编码字面量 'v2.0.0'，与后端自报的 APP_VERSION 完全无关 ——
                  属典型「令牌双真源」：页面上看得到的版本号是假的。现改为读真实构建信息。 */}
              <Text data-testid="app-version" code>
                {buildInfo ? (buildInfo.appVersion ? `v${buildInfo.appVersion}` : '版本未知') : '版本未知'}
              </Text>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 12 }}>
              <Text type="secondary">构建 Commit</Text>
              <Text data-testid="app-commit" code>
                {buildInfo?.commitLabel ?? '未知'}
              </Text>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 12 }}>
              <Text type="secondary">构建时间</Text>
              <Text data-testid="app-build-time">
                {buildInfo?.buildTime ? new Date(buildInfo.buildTime).toLocaleString('zh-CN') : '未知'}
              </Text>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 12 }}>
              <Text type="secondary">核心循环</Text>
              <Text>发掘 → 筛选 → 自选 → 复盘</Text>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 12 }}>
              <Text type="secondary">AI 引擎</Text>
              <Text>DeepSeek v4-pro</Text>
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 12 }}>
              <Text type="secondary">数据覆盖</Text>
              <Text>5541 只 A 股</Text>
            </div>
          </div>
          <div style={{ borderTop: '1px solid #f0f0f0', paddingTop: 12, marginTop: 8, textAlign: 'center' }}>
            <Link href="https://github.com/EgoBai/clair" target="_blank" rel="noopener noreferrer">
              <GithubOutlined style={{ marginRight: 4 }} /> GitHub
            </Link>
          </div>
        </Modal>

      <style>{`
        .app-layout {
          display: flex;
          min-height: 100vh;
          background: var(--bg-base);
        }

        .app-content {
          flex: 1;
          /* flex 子项默认 min-width:auto，会被表格/按钮的固有宽度撑破视口；768px 平板实测溢出 1164px */
          min-width: 0;
          margin-left: 240px;
          min-height: 100vh;
          display: flex;
          flex-direction: column;
        }

        /* 平板 769–1024px：内容区恒定让出 64px icon-rail 宽度。
           侧栏 hover/固定展开时是浮层覆盖（z-index:1000），margin 不跟着变，
           这样表格/图表密集页不会因悬停触发整页重排抖动。 */
        @media (min-width: 769px) and (max-width: 1024px) {
          .app-content {
            margin-left: 64px;
          }
        }

        .global-search-header {
          position: sticky;
          top: 0;
          z-index: 50;
          background: var(--bg-primary);
          border-bottom: 1px solid var(--border-subtle);
          padding: var(--space-3) var(--space-6);
          display: flex;
          justify-content: center;
        }

        .global-search-header-inner {
          width: 100%;
          max-width: 920px;
          display: flex;
          align-items: center;
          gap: 12px;
        }

        .global-search-slot {
          flex: 1;
          min-width: 0;
          display: flex;
          justify-content: center;
        }

        .global-search-slot .ant-input-affix-wrapper {
          min-height: 44px;
        }

        .header-tools, .auth-entry {
          display: flex;
          align-items: center;
          min-width: 0;
          gap: 8px;
        }

        .header-tools button {
          min-height: 44px;
          min-width: 44px;
          flex-shrink: 0;
          white-space: nowrap;
        }

        .about-button, .theme-toggle-button {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          gap: 8px;
          background: transparent;
          color: var(--text-primary);
          border: 0;
          border-radius: 8px;
          padding: 6px;
          font-size: 19px;
          cursor: pointer;
        }

        .about-button {
          max-width: 150px;
        }

        .about-button:hover, .theme-toggle-button:hover {
          background: var(--bg-tertiary);
        }

        #app-build-label {
          font-size: 12px;
          line-height: 16px;
          color: var(--text-secondary);
          text-align: left;
          white-space: normal;
          overflow-wrap: anywhere;
        }

        .auth-entry-user {
          min-width: 0;
          max-width: min(18vw, 140px);
          overflow: hidden;
          text-overflow: ellipsis;
          white-space: nowrap;
          font-size: 13px;
          color: var(--text-secondary, #94a3b8);
        }

        .auth-entry-btn {
          padding: 6px 14px;
          border-radius: 8px;
          border: 1px solid var(--border-default, #334155);
          background: var(--bg-elevated, #1e293b);
          color: var(--text-primary, #e2e8f0);
          font-size: 13px;
          line-height: 1.4;
          cursor: pointer;
          transition: border-color .15s, color .15s, background .15s;
        }

        .auth-entry-btn:hover:not(:disabled) {
          border-color: var(--accent-solid, #3b82f6);
          color: var(--text-primary);
        }

        .auth-entry-btn:disabled {
          opacity: 0.6;
          cursor: default;
        }

        .auth-entry-btn--primary {
          background: var(--accent-solid, #3b82f6);
          border-color: var(--accent-solid, #3b82f6);
          color: var(--text-on-accent, #ffffff);
        }

        .auth-entry-btn--primary:hover:not(:disabled) {
          color: var(--text-on-accent, #ffffff);
          filter: brightness(1.08);
        }

        @media (max-width: 768px) {
          .global-search-header {
            padding: calc(var(--space-2) + var(--safe-area-top))
              max(var(--space-3), var(--safe-area-right)) var(--space-2)
              max(var(--space-3), var(--safe-area-left));
          }
        }

        /* 小屏把搜索框单独排一行，长昵称只在自己的区域省略。 */
        @media (max-width: 540px) {
          .app-layout {
            --search-row-height: 48px;
          }

          .global-search-header-inner {
            flex-direction: column;
            gap: 4px;
          }

          .global-search-slot, .header-tools {
            flex: none;
            width: 100%;
          }

          .header-tools {
            gap: 6px;
          }

          .about-button {
            margin-right: auto;
            max-width: 44%;
          }

          .auth-entry {
            gap: 4px;
          }

          .auth-entry-btn {
            padding-inline: 10px;
          }
        }

        .content-wrapper {
          flex: 1;
          min-width: 0;
          padding: var(--space-6);
          max-width: 1400px;
          margin: 0 auto;
          width: 100%;
        }

        @media (max-width: 768px) {
          .app-content {
            margin-left: 0;
          }

          .content-wrapper {
            padding: var(--space-4);
          }
        }

        @media (max-width: 480px) {
          .content-wrapper {
            padding: var(--space-3);
          }
        }

        /* 页面过渡动画 */
        .page-enter {
          opacity: 0;
          transform: translateY(20px);
        }

        .page-enter-active {
          opacity: 1;
          transform: translateY(0);
          transition: opacity 300ms, transform 300ms;
        }

        .page-exit {
          opacity: 1;
          transform: translateY(0);
        }

        .page-exit-active {
          opacity: 0;
          transform: translateY(-20px);
          transition: opacity 300ms, transform 300ms;
        }

        /* 加载状态 */
        .loading-container {
          display: flex;
          justify-content: center;
          align-items: center;
          min-height: 400px;
          flex-direction: column;
          gap: 16px;
        }

        .loading-spinner {
          width: 40px;
          height: 40px;
          border: 3px solid #f3f3f3;
          border-top: 3px solid #667eea;
          border-radius: 50%;
          animation: spin 1s linear infinite;
        }

        @keyframes spin {
          0% { transform: rotate(0deg); }
          100% { transform: rotate(360deg); }
        }

        .loading-text {
          color: #666;
          font-size: 14px;
        }

        /* 错误状态 */
        .error-container {
          display: flex;
          justify-content: center;
          align-items: center;
          min-height: 400px;
          flex-direction: column;
          gap: 16px;
          text-align: center;
          padding: 32px;
        }

        .error-icon {
          font-size: 48px;
          color: #ff6b6b;
        }

        .error-title {
          font-size: 18px;
          font-weight: 600;
          color: #333;
          margin: 0;
        }

        .error-message {
          color: #666;
          font-size: 14px;
          margin: 8px 0 16px;
        }

        .retry-button {
          padding: 8px 16px;
          background: #667eea;
          color: white;
          border: none;
          border-radius: 6px;
          cursor: pointer;
          font-size: 14px;
          font-weight: 500;
          transition: background 0.2s;
        }

        .retry-button:hover {
          background: #5a67d8;
        }

        /* 空状态 */
        .empty-container {
          display: flex;
          justify-content: center;
          align-items: center;
          min-height: 300px;
          flex-direction: column;
          gap: 16px;
          text-align: center;
          padding: 32px;
        }

        .empty-icon {
          font-size: 48px;
          color: #a0a0a0;
        }

        .empty-title {
          font-size: 16px;
          font-weight: 500;
          color: #666;
          margin: 0;
        }

        .empty-message {
          color: #999;
          font-size: 14px;
          margin: 8px 0;
        }

        /* 卡片样式 */
        .card {
          background: var(--card-bg, #fff);
          border-radius: 12px;
          box-shadow: 0 2px 8px rgba(0, 0, 0, 0.08);
          padding: 24px;
          margin-bottom: 24px;
          transition: transform 0.2s, box-shadow 0.2s;
        }

        .card:hover {
          transform: translateY(-2px);
          box-shadow: 0 4px 16px rgba(0, 0, 0, 0.12);
        }

        .card-header {
          display: flex;
          justify-content: space-between;
          align-items: center;
          margin-bottom: 20px;
        }

        .card-title {
          font-size: 18px;
          font-weight: 600;
          color: #333;
          margin: 0;
        }

        .card-subtitle {
          font-size: 14px;
          color: #666;
          margin: 4px 0 0;
        }

        .card-actions {
          display: flex;
          gap: 8px;
        }

        /* 按钮样式 */
        .btn {
          padding: 8px 16px;
          border-radius: 6px;
          font-size: 14px;
          font-weight: 500;
          cursor: pointer;
          transition: all 0.2s;
          border: none;
          display: inline-flex;
          align-items: center;
          gap: 6px;
        }

        .btn-primary {
          background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
          color: white;
        }

        .btn-primary:hover {
          transform: translateY(-1px);
          box-shadow: 0 4px 12px rgba(102, 126, 234, 0.3);
        }

        .btn-secondary {
          background: #f0f0f0;
          color: #333;
        }

        .btn-secondary:hover {
          background: #e0e0e0;
        }

        .btn-outline {
          background: transparent;
          border: 1px solid #ddd;
          color: #333;
        }

        .btn-outline:hover {
          border-color: #667eea;
          color: #667eea;
        }

        /* 表格样式 */
        .data-table {
          width: 100%;
          border-collapse: collapse;
          font-size: 14px;
        }

        .data-table th {
          background: #f8f9fa;
          padding: 12px 16px;
          text-align: left;
          font-weight: 600;
          color: #333;
          border-bottom: 2px solid #e9ecef;
        }

        .data-table td {
          padding: 12px 16px;
          border-bottom: 1px solid #e9ecef;
          color: #555;
        }

        .data-table tr:hover {
          background: #f8f9fa;
        }

        /* 表单样式 */
        .form-group {
          margin-bottom: 20px;
        }

        .form-label {
          display: block;
          margin-bottom: 8px;
          font-weight: 500;
          color: #333;
          font-size: 14px;
        }

        .form-control {
          width: 100%;
          padding: 10px 12px;
          border: 1px solid #ddd;
          border-radius: 6px;
          font-size: 14px;
          transition: border-color 0.2s;
        }

        .form-control:focus {
          outline: none;
          border-color: #667eea;
          box-shadow: 0 0 0 3px rgba(102, 126, 234, 0.1);
        }

        .form-help {
          margin-top: 4px;
          font-size: 12px;
          color: #666;
        }

        .form-error {
          margin-top: 4px;
          font-size: 12px;
          color: #ff6b6b;
        }

        /* 工具提示 */
        .tooltip {
          position: relative;
          display: inline-block;
        }

        .tooltip .tooltip-text {
          visibility: hidden;
          background-color: rgba(0, 0, 0, 0.9);
          color: white;
          text-align: center;
          padding: 6px 10px;
          border-radius: 4px;
          font-size: 12px;
          position: absolute;
          z-index: 1;
          bottom: 125%;
          left: 50%;
          transform: translateX(-50%);
          white-space: nowrap;
          opacity: 0;
          transition: opacity 0.2s;
        }

        .tooltip:hover .tooltip-text {
          visibility: visible;
          opacity: 1;
        }

        /* 响应式工具类 */
        .hidden-mobile {
          display: block;
        }

        .hidden-desktop {
          display: none;
        }

        @media (max-width: 768px) {
          .hidden-mobile {
            display: none;
          }
          
          .hidden-desktop {
            display: block;
          }
        }
      `}</style>
    </div>
  </SimpleErrorBoundary>
  );
};

export default React.memo(AppLayout);
