/**
 * 登录 / 注册页（S4 用户体系前端）
 * ============================================================================
 * 接口契约（backend/src/api/user.ts，不新增/不修改后端）：
 *   POST /api/user/login    body { email?, phone?, password }
 *   POST /api/user/register body { email?, phone?, password(>=6), nickname(>=2) }
 *   成功：{ success:true, data:{ user, token, accessToken, refreshToken, expiresIn }, ... }
 *   失败：HTTP 4xx/5xx + { success:false, error, message }（sendUnavailable 出口）
 *
 * 行为：
 *   - 成功 → 持久化 accessToken/refreshToken（utils/authToken）+ 同步 axios（apiService.setAuthToken）
 *     → 跳回 location.state?.from / ?from= 或首页 `/`。
 *   - 失败 → 页面内展示后端返回的 error/message 文案（不 alert，不吞错）。
 *   - 已登录访问 /login → 直接 redirect 到目标页（默认 `/`）。
 *
 * 设计红线：始终暗色主题（背景 #0f172a，卡片 #1a2332，无任何白色背景）。
 * 页面可能脱离 AppLayout 的 ThemeProvider 单独渲染（路由中位于 AppLayout 之外），
 * 故本页自带 ConfigProvider(darkAlgorithm)，不依赖外层主题与亮/暗切换。
 */

import React, { useMemo, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Button, ConfigProvider, Form, Input, Typography, theme as antdTheme } from 'antd';
import {
  LockOutlined,
  MailOutlined,
  MobileOutlined,
  SmileOutlined,
  UserOutlined,
} from '@ant-design/icons';
import { apiService } from '../services/api';
import { accountId, authToken } from '../utils/authToken';
import { readJson } from '../utils/api';
import { ROUTE_PATHS } from '../routes/paths';

const { Title, Text, Paragraph } = Typography;

type AuthMode = 'login' | 'register';

interface AuthResult {
  accessToken: string;
  refreshToken: string | null;
  user: Record<string, unknown> | null;
}

/** 允许的站内回跳地址（防开放重定向：必须是单个 `/` 开头的站内路径，且不能回到 /login） */
export function normalizeRedirectTarget(raw: unknown): string {
  if (typeof raw !== 'string') return ROUTE_PATHS.HOME;
  const target = raw.trim();
  if (!target.startsWith('/') || target.startsWith('//')) return ROUTE_PATHS.HOME;
  if (/^\/login(?:[/?#]|$)/.test(target)) return ROUTE_PATHS.HOME;
  return target;
}

/** 调认证端点并解析「诚实信封」响应；失败抛出带后端文案的 Error */
async function requestAuth(path: string, body: Record<string, unknown>): Promise<AuthResult> {
  let resp: Response;
  try {
    resp = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
    });
  } catch {
    throw new Error('无法连接服务器，请检查网络后重试');
  }

  let payload: Record<string, any> | null = null;
  try {
    const parsed = await readJson<Record<string, any>>(resp);
    payload = parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    payload = null;
  }

  if (!resp.ok || !payload || payload.success === false) {
    const backendMsg = payload && (payload.error || payload.message);
    const message =
      typeof backendMsg === 'string' && backendMsg.trim()
        ? backendMsg.trim()
        : `请求失败（HTTP ${resp.status}）`;
    throw new Error(message);
  }

  const data = payload.data && typeof payload.data === 'object' ? payload.data : {};
  const accessToken = typeof data.accessToken === 'string' && data.accessToken
    ? data.accessToken
    : typeof data.token === 'string' && data.token
      ? data.token
      : null;
  if (!accessToken) {
    throw new Error('响应缺少访问令牌，请稍后重试');
  }
  return {
    accessToken,
    refreshToken: typeof data.refreshToken === 'string' ? data.refreshToken : null,
    user: data.user && typeof data.user === 'object' ? (data.user as Record<string, unknown>) : null,
  };
}

/** 暗色主题令牌：显式固定暗色，避免浅色主题下出现白底输入框/白底卡片 */
const DARK_THEME = {
  algorithm: antdTheme.darkAlgorithm,
  token: {
    colorPrimary: '#3b82f6',
    colorBgBase: '#0f172a',
    colorBgContainer: '#0f172a',
    colorBgElevated: '#1a2332',
    colorBorder: '#334155',
    colorBorderSecondary: '#263449',
    colorText: '#e2e8f0',
    colorTextSecondary: '#94a3b8',
    colorTextPlaceholder: '#64748b',
    borderRadius: 8,
  },
};

const PAGE_BG = '#0f172a';
const CARD_BG = '#1a2332';
const CARD_BORDER = '#2b3a55';
const TEXT_PRIMARY = '#e2e8f0';
const TEXT_SECONDARY = '#94a3b8';

const LoginPage: React.FC = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const [form] = Form.useForm();

  // 已登录访问 /login：直接重定向（仅取初始值：登录成功后的跳转由 handleFinish 显式 navigate）
  const [initiallyLoggedIn] = useState<boolean>(() => authToken.get() !== null);

  const fromState = (location.state as { from?: unknown } | null)?.from;
  const target = useMemo(
    () => normalizeRedirectTarget(fromState ?? searchParams.get('from')),
    [fromState, searchParams],
  );

  const [mode, setMode] = useState<AuthMode>('login');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const switchMode = (next: AuthMode) => {
    if (next === mode) return;
    setMode(next);
    setError(null);
    form.resetFields();
  };

  const handleFinish = async (values: Record<string, string | undefined>) => {
    setError(null);
    const password = values.password ?? '';
    const startingToken = authToken.get();
    let result: AuthResult;

    try {
      if (mode === 'login') {
        const account = (values.account ?? '').trim();
        if (!account) {
          setError('请输入邮箱或手机号');
          return;
        }
        const body = account.includes('@')
          ? { email: account, password }
          : { phone: account, password };
        setSubmitting(true);
        result = await requestAuth('/api/user/login', body);
      } else {
        const email = (values.email ?? '').trim();
        const phone = (values.phone ?? '').trim();
        const nickname = (values.nickname ?? '').trim();
        if (!email && !phone) {
          setError('请填写邮箱或手机号（至少一项）');
          return;
        }
        setSubmitting(true);
        result = await requestAuth('/api/user/register', {
          ...(email ? { email } : {}),
          ...(phone ? { phone } : {}),
          nickname,
          password,
        });
      }
    } catch (e) {
      setSubmitting(false);
      setError(e instanceof Error && e.message ? e.message : '请求失败，请稍后重试');
      return;
    }

    // 成功：持久化令牌 → 同步 axios → 回跳
    if (authToken.get() !== startingToken) {
      setSubmitting(false);
      setError('登录状态已在其他页面更改，请重新核对');
      return;
    }
    authToken.set(result.accessToken, result.refreshToken);
    authToken.setUser(result.user);
    if (authToken.get() !== result.accessToken || !accountId() || accountId() !== result.user?.id ||
      authToken.getRefresh() !== (result.refreshToken || null)) {
      if (authToken.get() === result.accessToken) authToken.clear();
      setSubmitting(false);
      setError('无法完整保存登录状态，请核对浏览器存储及当前账号');
      return;
    }
    apiService.setAuthToken(result.accessToken);
    setSubmitting(false);
    navigate(target, { replace: true });
  };

  if (initiallyLoggedIn) {
    return <Navigate to={target} replace />;
  }

  const isLogin = mode === 'login';

  return (
    <ConfigProvider theme={DARK_THEME}>
      <div className="login-page" data-testid="login-page">
        <div className="login-card" style={cardStyle}>
          <div style={{ textAlign: 'center', marginBottom: 20 }}>
            <Title level={2} style={{ margin: 0, color: TEXT_PRIMARY, letterSpacing: 2 }}>
              澄观 Clair
            </Title>
            <Paragraph style={{ margin: '6px 0 0', color: TEXT_SECONDARY }}>
              登录后同步你的自选、策略模板与投资组合
            </Paragraph>
          </div>

          {/* 模式切换：登录 / 注册 */}
          <div role="tablist" aria-label="登录或注册" style={tabRowStyle}>
            <button
              type="button"
              role="tab"
              aria-selected={isLogin}
              data-testid="auth-mode-login"
              onClick={() => switchMode('login')}
              style={tabButtonStyle(isLogin)}
            >
              登录
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={!isLogin}
              data-testid="auth-mode-register"
              onClick={() => switchMode('register')}
              style={tabButtonStyle(!isLogin)}
            >
              注册
            </button>
          </div>

          {error && (
            <div role="alert" data-testid="auth-error" style={errorStyle}>
              {error}
            </div>
          )}

          <Form
            form={form}
            layout="vertical"
            requiredMark={false}
            onFinish={handleFinish}
            autoComplete="off"
          >
            {isLogin ? (
              <>
                <Form.Item
                  name="account"
                  label={<span style={labelStyle}>邮箱或手机号</span>}
                  rules={[{ required: true, message: '请输入邮箱或手机号' }]}
                >
                  <Input
                    size="large"
                    prefix={<UserOutlined />}
                    placeholder="请输入邮箱或手机号"
                    autoComplete="username"
                    data-testid="login-account"
                  />
                </Form.Item>
                <Form.Item
                  name="password"
                  label={<span style={labelStyle}>密码</span>}
                  rules={[{ required: true, message: '请输入密码' }]}
                >
                  <Input.Password
                    size="large"
                    prefix={<LockOutlined />}
                    placeholder="请输入密码"
                    autoComplete="current-password"
                    data-testid="login-password"
                  />
                </Form.Item>
              </>
            ) : (
              <>
                <Form.Item
                  name="email"
                  label={<span style={labelStyle}>邮箱</span>}
                  rules={[{ type: 'email', message: '邮箱格式不正确' }]}
                >
                  <Input
                    size="large"
                    prefix={<MailOutlined />}
                    placeholder="邮箱（与手机号至少填一项）"
                    autoComplete="email"
                    data-testid="register-email"
                  />
                </Form.Item>
                <Form.Item
                  name="phone"
                  label={<span style={labelStyle}>手机号</span>}
                  rules={[{ pattern: /^1\d{10}$/, message: '手机号格式不正确（11 位大陆手机号）' }]}
                >
                  <Input
                    size="large"
                    prefix={<MobileOutlined />}
                    placeholder="手机号（与邮箱至少填一项）"
                    autoComplete="tel"
                    data-testid="register-phone"
                  />
                </Form.Item>
                <Form.Item
                  name="nickname"
                  label={<span style={labelStyle}>昵称</span>}
                  rules={[
                    { required: true, message: '请输入昵称' },
                    { min: 2, message: '昵称至少 2 个字符' },
                  ]}
                >
                  <Input
                    size="large"
                    prefix={<SmileOutlined />}
                    placeholder="昵称（至少 2 个字符）"
                    autoComplete="nickname"
                    data-testid="register-nickname"
                  />
                </Form.Item>
                <Form.Item
                  name="password"
                  label={<span style={labelStyle}>密码</span>}
                  rules={[
                    { required: true, message: '请输入密码' },
                    { min: 6, message: '密码至少 6 位' },
                  ]}
                >
                  <Input.Password
                    size="large"
                    prefix={<LockOutlined />}
                    placeholder="密码（至少 6 位）"
                    autoComplete="new-password"
                    data-testid="register-password"
                  />
                </Form.Item>
              </>
            )}

            <Form.Item style={{ marginBottom: 12 }}>
              <Button
                type="primary"
                htmlType="submit"
                size="large"
                block
                loading={submitting}
                data-testid="auth-submit"
              >
                {isLogin ? '登录' : '注册并登录'}
              </Button>
            </Form.Item>
          </Form>

          <div style={footerStyle}>
            <Text style={{ color: TEXT_SECONDARY, fontSize: 12 }}>
              令牌仅保存在本机浏览器；退出登录会清除本地令牌。
            </Text>
          </div>

          <div style={{ textAlign: 'center', marginTop: 8 }}>
            <Link to={ROUTE_PATHS.HOME} style={{ color: '#60a5fa', fontSize: 13 }}>
              ← 返回首页（不登录也可浏览公开行情）
            </Link>
          </div>
        </div>

        <style>{`
          .login-page {
            min-height: 100vh;
            width: 100%;
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 24px 16px;
            background: radial-gradient(circle at 20% 10%, #16233c 0%, ${PAGE_BG} 55%);
            color: ${TEXT_PRIMARY};
          }
          .login-card {
            width: 100%;
            max-width: 420px;
          }
          .login-page .ant-input-affix-wrapper,
          .login-page .ant-input,
          .login-page .ant-input-password {
            background: ${PAGE_BG} !important;
            color: ${TEXT_PRIMARY};
          }
          .login-page .ant-form-item-label > label {
            color: ${TEXT_SECONDARY};
          }
        `}</style>
      </div>
    </ConfigProvider>
  );
};

const cardStyle: React.CSSProperties = {
  background: CARD_BG,
  border: `1px solid ${CARD_BORDER}`,
  borderRadius: 14,
  padding: '28px 28px 22px',
  boxShadow: '0 18px 48px rgba(0, 0, 0, 0.45)',
};

const tabRowStyle: React.CSSProperties = {
  display: 'flex',
  gap: 8,
  background: PAGE_BG,
  border: `1px solid ${CARD_BORDER}`,
  borderRadius: 10,
  padding: 4,
  marginBottom: 18,
};

const tabButtonStyle = (active: boolean): React.CSSProperties => ({
  flex: 1,
  padding: '8px 0',
  borderRadius: 8,
  border: 'none',
  cursor: 'pointer',
  fontSize: 14,
  fontWeight: 600,
  background: active ? '#2563eb' : 'transparent',
  color: active ? '#ffffff' : TEXT_SECONDARY,
  transition: 'background .15s, color .15s',
});

const labelStyle: React.CSSProperties = { color: TEXT_SECONDARY };

const errorStyle: React.CSSProperties = {
  marginBottom: 14,
  padding: '10px 12px',
  borderRadius: 8,
  background: 'rgba(239, 68, 68, 0.12)',
  border: '1px solid rgba(239, 68, 68, 0.45)',
  color: '#fca5a5',
  fontSize: 13,
  lineHeight: 1.5,
};

const footerStyle: React.CSSProperties = {
  textAlign: 'center',
  marginTop: 4,
  marginBottom: 4,
};

export default LoginPage;
