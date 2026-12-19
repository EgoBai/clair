/**
 * 用户系统 API
 * 注册/登录/设置/操作历史/RBAC集成
 * 对标Linear用户体系 + Notion权限管理
 *
 * 存储口径（S4 用户体系第一步）：
 * - 用户主数据：PostgreSQL `users` 表（见 db/migrations/006_users.sql）为唯一真源；
 * - 内存库降级态（isMemoryMode() === true，含未初始化 DB 的测试环境）：
 *   退回进程内 `users` Map（与改造前行为一致），响应 storageNote 如实说明未落库；
 * - 旧格式登录令牌（随机串）仍在进程内，重启后失效；
 * - 刷新令牌与登出撤销记录随本机账号存储装配落库（N1-4），重启后可用 refreshToken
 *   续期、旧 accessToken 的登出撤销仍生效（JWT accessToken 本身无状态，可校验签名直接使用）。
 */

import { NextFunction, Request, Response, Router } from 'express';
import { randomBytes } from 'crypto';
import bcrypt from 'bcryptjs';
import {
  signAccessToken,
  generateRefreshToken,
  discardRefreshToken,
  verifyAccessToken,
  revokeToken,
} from '../middleware/auth';
import { assetStorage, readAsset, saveAssets } from '../db/accountAssets';
import { authTokenStoreConfigured } from '../db/authTokenStore';
import { revision, requireRevision } from '../utils/assetRevision';
import { validateBody, validateQuery, schemas } from '../middleware/validation';
import { loginRateLimit, registerRateLimit } from '../middleware/rateLimit';
import { db, isMemoryMode } from '../db/dbFactory';

import { sendHonestEnvelope } from '../utils/apiResponse';
const router = Router();

/**
 * 诚实数据契约发送器（本文件统一出口）：顶层 dataSource 与 data 内同源。
 *
 * 关键：**保持 `data` 的原有形状**（对象仍是对象、数组仍是数组），
 * 只在顶层补 dataSource、在对象型载荷内部补同名行级字段 —— 不破坏既有前端契约
 * （`/api/user/profile` → `data.data`；`/api/user/history` → `data.data.items`；
 *   登录/注册 → `data.data.token` / `data.data.user`）。
 */
// 本地包装：保留 statusCode / extra / 非对象载荷透传的历史签名，
// 响应信封委托共享底层，避免 dataSource/timestamp 双写逻辑漂移。
function sendHonest(
  res: Response,
  dataSource: 'real' | 'unavailable',
  data: unknown,
  statusCode = 200,
  extra?: Record<string, unknown>,
): void {
  sendHonestEnvelope(res, { dataSource, data, statusCode, extra, preserveArrayShape: true });
}

/**
 * 失败响应统一出口：**保留原 HTTP 语义**（400/401/404/409/500 不变），
 * 只补顶层 dataSource。`message` 字段保持存在（原实现只用 message，前端读它）。
 */
function sendUnavailable(
  res: Response,
  statusCode: number,
  error: string,
  message?: string,
): void {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.status(statusCode).json({
    success: false,
    dataSource: 'unavailable',
    error,
    message: message ?? error,
    timestamp: new Date().toISOString(),
  });
}

/**
 * 成功响应统一附带的性质说明（按存储模式如实区分）：
 * - DB 模式：用户数据已落库（PostgreSQL users 表）；令牌/历史仍在进程内存；
 * - 内存降级模式：用户数据仅存进程内存，重启即丢。
 */
const STORAGE_NOTE_MEMORY =
  '用户数据存于服务进程内存（未落库），服务重启即丢失；返回的是当前进程内的真实用户数据';
const STORAGE_NOTE_DB =
  '用户数据已持久化到 PostgreSQL users 表（服务重启不丢失）；登录令牌与操作历史仍存于服务进程内存，重启后需重新登录';
const STORAGE_NOTE_SESSION_DB =
  '用户数据已持久化到 PostgreSQL users 表（服务重启不丢失）；刷新令牌与登出撤销记录已落库，重启后登录态可经刷新令牌续期、已登出令牌仍被拒绝；旧格式登录令牌与操作历史仍存于服务进程内存';

function storageNote(): string {
  if (isMemoryMode()) return STORAGE_NOTE_MEMORY;
  if (authTokenStoreConfigured()) {
    return assetStorage(
      STORAGE_NOTE_SESSION_DB,
      '用户设置与操作历史存于本机 PostgreSQL；刷新令牌与登出撤销记录已落库，旧格式登录令牌重启后失效',
    );
  }
  return assetStorage(STORAGE_NOTE_DB, '用户设置与操作历史存于本机 PostgreSQL，登录令牌重启后可能失效');
}

/**
 * 对外暴露用户信息时的脱敏投影。
 *
 * 安全：绝不外泄 `passwordHash`（bcrypt 摘要）、`mfaSecret`、`lockedUntil`
 * 等内部字段。注册/登录/资料页一律走这个投影。
 */
function publicUser(user: User): Record<string, unknown> {
  return {
    id: user.id,
    email: maskEmail(user.email),
    nickname: user.nickname,
    avatar: user.avatar,
    roles: user.roles,
    status: user.status,
    settings: user.settings,
    mfaEnabled: user.mfaEnabled,
    createdAt: user.createdAt,
    lastLoginAt: user.lastLoginAt,
  };
}

// ==================== 用户存储模型（DB users 表 / 内存降级 Map）====================

interface User {
  id: string;
  email: string;
  phone?: string;
  nickname: string;
  avatar?: string;
  roles: string[];          // RBAC角色列表
  status: 'active' | 'inactive' | 'banned' | 'pending';
  /** bcrypt 密码哈希（禁止存明文/可逆摘要） */
  passwordHash: string;
  failedLoginAttempts: number;
  lockedUntil?: string;
  mfaEnabled: boolean;
  mfaSecret?: string;
  settings: UserSettings;
  createdAt: string;
  lastLoginAt: string | null;
}

interface UserSettings {
  theme: 'light' | 'dark' | 'system';
  language: 'zh-CN' | 'en-US';
  notifications: {
    email: boolean;
    push: boolean;
    priceAlert: boolean;
    newsAlert: boolean;
    weeklyReport: boolean;
  };
  display: {
    defaultPageSize: number;
    chartType: 'candlestick' | 'line';
    showVolume: boolean;
    klineDefaultPeriod: string;
  };
}

/** PostgreSQL `users` 表行（snake_case 列名；见 migrations/006_users.sql） */
interface UserRow {
  id: string;
  email: string | null;
  phone: string | null;
  nickname: string;
  avatar: string | null;
  roles: unknown;                  // JSONB：array 或 JSON 字符串
  status: string;
  password_hash: string;
  failed_login_attempts: number;
  locked_until: string | Date | null;
  mfa_enabled: boolean;
  mfa_secret: string | null;
  settings: unknown;               // JSONB：object 或 JSON 字符串
  created_at: string | Date;
  last_login_at: string | Date | null;
}

/** pg 的 JSONB 列可能已解析（数组/对象），也可能是 JSON 字符串 → 统一解析 */
function parseJson<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return value as T;
}

/** 时间列归一为 ISO 字符串；空值返回 null */
function toIsoString(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === 'string') return value;
  return null;
}

/** 归一并补齐 UserSettings（DB settings 默认 {}，缺失字段用默认值） */
function normalizeSettings(value: unknown): UserSettings {
  const defaults = defaultSettings();
  const raw = parseJson<Partial<UserSettings> | null>(value, null);
  if (!raw || typeof raw !== 'object') return defaults;
  return {
    ...defaults,
    ...raw,
    notifications: { ...defaults.notifications, ...(raw.notifications ? raw.notifications : {}) },
    display: { ...defaults.display, ...(raw.display ? raw.display : {}) },
  };
}

/** users 表行 → 领域 User */
function rowToUser(row: UserRow): User {
  const rolesRaw = parseJson<unknown>(row.roles, ['user']);
  const roles = Array.isArray(rolesRaw) ? rolesRaw.map(String) : ['user'];
  const attempts = Number(row.failed_login_attempts);
  const lockedUntil = toIsoString(row.locked_until);
  return {
    id: row.id,
    email: row.email ? row.email : '',
    phone: row.phone ? row.phone : undefined,
    nickname: row.nickname,
    avatar: row.avatar ? row.avatar : undefined,
    roles,
    status: (row.status ? row.status : 'active') as User['status'],
    passwordHash: row.password_hash ? row.password_hash : '',
    failedLoginAttempts: Number.isFinite(attempts) ? attempts : 0,
    lockedUntil: lockedUntil ? lockedUntil : undefined,
    mfaEnabled: Boolean(row.mfa_enabled),
    mfaSecret: row.mfa_secret ? row.mfa_secret : undefined,
    settings: normalizeSettings(row.settings),
    createdAt: toIsoString(row.created_at) ?? '',
    lastLoginAt: toIsoString(row.last_login_at),
  };
}

/** 领域 User → users 表写入行（JSONB 列以 JSON 字符串写入，PG 自动转 JSONB） */
function userToRow(user: User): Record<string, unknown> {
  return {
    id: user.id,
    email: user.email ? user.email : null,
    phone: user.phone ? user.phone : null,
    nickname: user.nickname,
    avatar: user.avatar ? user.avatar : null,
    roles: JSON.stringify(user.roles),
    status: user.status,
    password_hash: user.passwordHash,
    failed_login_attempts: user.failedLoginAttempts,
    locked_until: user.lockedUntil ? user.lockedUntil : null,
    mfa_enabled: user.mfaEnabled,
    mfa_secret: user.mfaSecret ? user.mfaSecret : null,
    settings: JSON.stringify(user.settings),
    created_at: user.createdAt,
    last_login_at: user.lastLoginAt,
  };
}

/**
 * 是否走内存降级存储（未初始化 DB / PG 不可用降级到内存库）。
 * PG 模式下用户读写一律走 users 表；内存模式下退回下方 `users` Map（与改造前一致）。
 */
function useMemoryUserStore(): boolean {
  return isMemoryMode();
}

/** 按 email 查 users 表；查不到返回 null（查询异常向上抛出，由 handler 转 500） */
async function findUserRowByEmail(email: string): Promise<UserRow | null> {
  const row = await db.connection('users').where('email', email).first();
  return (row as UserRow | undefined) ?? null;
}

/** 按 phone 查 users 表；查不到返回 null（查询异常向上抛出） */
async function findUserRowByPhone(phone: string): Promise<UserRow | null> {
  const row = await db.connection('users').where('phone', phone).first();
  return (row as UserRow | undefined) ?? null;
}

/**
 * 登录凭证查找：email 优先，其次 phone（与原内存遍历「email 命中即停、否则 phone」一致）
 */
async function findUserRowByCredential(email?: string, phone?: string): Promise<UserRow | null> {
  if (email) {
    const byEmail = await findUserRowByEmail(email);
    if (byEmail) return byEmail;
  }
  if (phone) return findUserRowByPhone(phone);
  return null;
}

interface UserAction {
  id: string;
  userId: string;
  type: string;
  target: string;
  detail: string;
  timestamp: string;
  ip?: string;
  userAgent?: string;
}

// ===== 会话管理 =====

interface Session {
  token: string;
  userId: string;
  createdAt: string;
  expiresAt: string;
  ip: string;
  userAgent: string;
  lastActiveAt: string;
}

// ===== 登录尝试限流 =====

interface LoginAttempt {
  ip: string;
  count: number;
  firstAttempt: number;
  blockedUntil?: number;
}

/**
 * 进程内易失态：
 * - `users`: **仅**内存降级模式下的用户存储（PG 模式下不读写；保留导出以兼容旧引用方）
 * - `tokens`: legacy 随机 token → userId（登录令牌不做落库，重启失效）
 * - `actionHistory`: 操作历史（无库模式的临时副本）
 * - `loginAttempts`: 仅类型/常量保留（实际限流由 middleware/rateLimit 按 IP 计数）
 */
const users = new Map<string, User>();
const tokens = new Map<string, string>();
const sessions = new Map<string, Session>();
const actionHistory = new Map<string, UserAction[]>();
async function loadActivity(userId: string) {
  const asset = await readAsset(userId,'activity');
  const history = (asset.persistent ? asset.payload ?? [] : actionHistory.get(userId) ?? []) as UserAction[];
  if (!Array.isArray(history) || history.some(a=>a.userId !== userId)) throw Error('历史归属异常');
  return {asset,history};
}
const loginAttempts = new Map<string, LoginAttempt>();

// 配置常量
const MAX_LOGIN_ATTEMPTS = 5;
const LOGIN_BLOCK_DURATION = 15 * 60 * 1000; // 15分钟
const SESSION_DURATION = 24 * 60 * 60 * 1000; // 24小时
const MAX_CONCURRENT_SESSIONS = 5;
const MAX_FAILED_ATTEMPTS = 10;
const ACCOUNT_LOCK_DURATION = 30 * 60 * 1000; // 30分钟

/** bcrypt 代价因子（F06：替换原 SHA-256+固定盐弱哈希） */
const BCRYPT_ROUNDS = 12;

/** 用于用户不存在时做等时比对，避免通过响应时间枚举账号 */
const DUMMY_HASH = bcrypt.hashSync('clair-dummy-password', BCRYPT_ROUNDS);

/**
 * 密码哈希（bcrypt，自动随机盐）
 */
async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, BCRYPT_ROUNDS);
}

/**
 * 密码校验；hash 缺失时仍执行一次等时比对再返回 false
 */
async function verifyPassword(password: string, hash?: string): Promise<boolean> {
  if (!hash) {
    await bcrypt.compare(password, DUMMY_HASH);
    return false;
  }
  return bcrypt.compare(password, hash);
}

function generateToken(): string {
  return randomBytes(32).toString('hex');
}

/**
 * 敏感数据脱敏 — 邮箱
 * 将 test@example.com 转为 tes***@example.com
 */
function maskEmail(email: string): string {
  if (!email || !email.includes('@')) return email;
  const [local, domain] = email.split('@');
  if (local.length <= 3) return `${local.slice(0, 1)}***@${domain}`;
  return `${local.slice(0, 3)}***@${domain}`;
}

/**
 * 敏感数据脱敏 — 手机号
 * 将 13812345678 转为 138****5678
 */
function maskPhone(phone: string): string {
  if (!phone || phone.length < 7) return phone;
  return phone.slice(0, 3) + '****' + phone.slice(-4);
}

function defaultSettings(): UserSettings {
  return {
    theme: 'system',
    language: 'zh-CN',
    notifications: {
      email: true,
      push: true,
      priceAlert: true,
      newsAlert: false,
      weeklyReport: true,
    },
    display: {
      defaultPageSize: 20,
      chartType: 'candlestick',
      showVolume: true,
      klineDefaultPeriod: 'day',
    },
  };
}

interface AuthenticatedRequest extends Request {
  userId: string;
}

/**
 * 认证中间件：接受两种令牌
 * 1. 登录/注册返回的 legacy 随机 token（存于进程内 `tokens` Map，重启失效）；
 * 2. JWT accessToken（signAccessToken 签发，无状态校验签名/有效期/撤销表）。
 */
function authMiddleware(req: Request, res: Response, next: NextFunction) {
  const token = req.headers.authorization?.replace('Bearer ', '');
  let userId: string | undefined;
  if (token) {
    userId = tokens.get(token);
    if (!userId) {
      const payload = verifyAccessToken(token);
      if (payload?.sub) userId = payload.sub;
    }
  }
  if (!token || !userId) {
    return res.status(401).json({ success: false, message: '未登录' });
  }
  (req as AuthenticatedRequest).userId = userId;
  next();
}

/**
 * 用户注册
 * POST /api/user/register
 */
router.post('/user/register', registerRateLimit, async (req: Request, res: Response) => {
  try {
    const { email, phone, password, nickname } = req.body;

    if (!email && !phone) {
      return sendUnavailable(res, 400, '请提供邮箱或手机号');
    }
    if (!password || password.length < 6) {
      return sendUnavailable(res, 400, '密码至少6位');
    }
    if (!nickname || nickname.length < 2) {
      return sendUnavailable(res, 400, '昵称至少2个字符');
    }

    // 检查邮箱/手机号重复（PG 模式查 users 表；内存降级查进程 Map）
    if (useMemoryUserStore()) {
      for (const existing of users.values()) {
        if (email && existing.email === email) {
          return sendUnavailable(res, 409, '邮箱已注册');
        }
        if (phone && existing.phone === phone) {
          return sendUnavailable(res, 409, '手机号已注册');
        }
      }
    } else {
      if (email) {
        const dupEmail = await db.connection('users').where('email', email).select('id').first();
        if (dupEmail) {
          return sendUnavailable(res, 409, '邮箱已注册');
        }
      }
      if (phone) {
        const dupPhone = await db.connection('users').where('phone', phone).select('id').first();
        if (dupPhone) {
          return sendUnavailable(res, 409, '手机号已注册');
        }
      }
    }

    const userId = `user_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const token = generateToken();
    const now = new Date().toISOString();

    const user: User = {
      id: userId,
      email: email || '',
      phone: phone || undefined,
      nickname,
      roles: ['user'],
      status: 'active',
      passwordHash: await hashPassword(password),
      failedLoginAttempts: 0,
      mfaEnabled: false,
      settings: defaultSettings(),
      createdAt: now,
      lastLoginAt: now,
    };

    // 生成 JWT token：先签发访问令牌，再与账号同事务写入刷新令牌。
    // 注册必须原子：签发会话失败时不能留下一个"返回了 500 却已存在"的账号（重试会变成 409）。
    const accessToken = signAccessToken({ sub: userId, email: email || '', roles: user.roles });
    let refreshToken: string;
    if (useMemoryUserStore()) {
      refreshToken = await generateRefreshToken(userId, email || '');
      users.set(userId, user);
    } else {
      refreshToken = await db.connection.transaction(async (trx: any) => {
        await trx('users').insert(userToRow(user));
        return generateRefreshToken(userId, email || '', trx);
      });
    }
    tokens.set(token, userId);
    actionHistory.set(userId, []);

    sendHonest(
      res,
      'real',
      {
        user: {
          id: user.id,
          email: maskEmail(user.email),
          nickname: user.nickname,
          roles: user.roles,
          status: user.status,
          createdAt: user.createdAt,
        },
        token,                  // 旧格式兼容
        accessToken,            // JWT 访问令牌
        refreshToken,           // 刷新令牌
        expiresIn: 900,
      },
      201,
      { storageNote: storageNote() },
    );
  } catch (error) {
    console.error('注册失败:', error);
    // 并发注册同一 email/phone 时由 PG 唯一约束兜底（SQLSTATE 23505）→ 保持原 409 契约
    const pgErr = error as { code?: string; constraint?: string };
    if (pgErr && pgErr.code === '23505') {
      const constraint = pgErr.constraint ? pgErr.constraint : '';
      return sendUnavailable(res, 409, constraint.includes('phone') ? '手机号已注册' : '邮箱已注册');
    }
    sendUnavailable(res, 500, '注册失败');
  }
});

/**
 * 用户登录
 * POST /api/user/login
 */
router.post('/user/login', loginRateLimit, async (req: Request, res: Response) => {
  try {
    const { email, phone, password } = req.body;

    if (!password) {
      return sendUnavailable(res, 400, '请输入密码');
    }

    let foundUser: User | undefined;
    if (useMemoryUserStore()) {
      for (const user of users.values()) {
        if (email && user.email === email) { foundUser = user; break; }
        if (phone && user.phone === phone) { foundUser = user; break; }
      }
    } else {
      const row = await findUserRowByCredential(email, phone);
      if (row) foundUser = rowToUser(row);
    }

    // 账号锁定期检查（users.locked_until 落库；锁定阈值见 MAX_FAILED_ATTEMPTS）
    const lockedUntilMs = foundUser?.lockedUntil ? Date.parse(foundUser.lockedUntil) : NaN;
    if (foundUser && Number.isFinite(lockedUntilMs) && lockedUntilMs > Date.now()) {
      return sendUnavailable(res, 423, '账号已锁定，请稍后再试');
    }

    // F06: 必须校验密码；用户不存在时也走一次等时比对，响应文案保持一致
    const passwordOk = await verifyPassword(password, foundUser?.passwordHash);
    if (!foundUser || !passwordOk) {
      // 失败计数落库；达到 MAX_FAILED_ATTEMPTS 后写入 locked_until
      if (foundUser) {
        const attempts = foundUser.failedLoginAttempts + 1;
        const lockUntil =
          attempts >= MAX_FAILED_ATTEMPTS
            ? new Date(Date.now() + ACCOUNT_LOCK_DURATION).toISOString()
            : null;
        foundUser.failedLoginAttempts = attempts;
        if (lockUntil) foundUser.lockedUntil = lockUntil;
        if (!useMemoryUserStore()) {
          const patch: Record<string, unknown> = { failed_login_attempts: attempts };
          if (lockUntil) patch.locked_until = lockUntil;
          await db.connection('users').where('id', foundUser.id).update(patch);
        }
      }
      return sendUnavailable(res, 401, '用户不存在或密码错误');
    }

    // 先算好无状态的访问令牌：纯签名，不产生持久化副作用，失败时尚未动任何状态
    const accessToken = signAccessToken({ sub: foundUser.id, email: foundUser.email, roles: foundUser.roles });

    // 登录成功：写回 last_login_at 并清零失败计数/锁定；
    // 只有刷新令牌签发成功后才允许这些状态生效，避免返回 500 却已改写登录时间/失败计数。
    const now = new Date().toISOString();
    const loginPatch = { last_login_at: now, failed_login_attempts: 0, locked_until: null };
    let refreshToken: string;
    if (!useMemoryUserStore() && authTokenStoreConfigured()) {
      // PG + 登录会话存储已装配：用户状态写回与刷新令牌落库同事务，任一失败整体回滚
      refreshToken = await db.connection.transaction(async (trx: any) => {
        await trx('users').where('id', foundUser.id).update(loginPatch);
        return generateRefreshToken(foundUser.id, foundUser.email, trx);
      });
    } else if (!useMemoryUserStore()) {
      // PG 可用但登录会话存储未装配（启动降级态）：刷新令牌只进进程内存。
      // 先签发令牌再写用户表；写回失败则撤回未交付的内存令牌，不留下可用孤儿。
      refreshToken = await generateRefreshToken(foundUser.id, foundUser.email);
      try {
        await db.connection('users').where('id', foundUser.id).update(loginPatch);
      } catch (error) {
        discardRefreshToken(refreshToken);
        throw error;
      }
    } else {
      // 内存用户降级态：先签发令牌，成功后才更新内存里的用户状态
      refreshToken = await generateRefreshToken(foundUser.id, foundUser.email);
    }
    foundUser.lastLoginAt = now;
    foundUser.failedLoginAttempts = 0;
    foundUser.lockedUntil = undefined;

    // 生成本地 token（旧格式兼容）
    const token = generateToken();
    tokens.set(token, foundUser.id);

    // 对敏感字段脱敏再返回
    const safeUser = {
      id: foundUser.id,
      email: maskEmail(foundUser.email),
      nickname: foundUser.nickname,
      avatar: foundUser.avatar,
      roles: foundUser.roles,
      status: foundUser.status,
      settings: foundUser.settings,
      mfaEnabled: foundUser.mfaEnabled,
      createdAt: foundUser.createdAt,
      lastLoginAt: foundUser.lastLoginAt,
    };

    sendHonest(
      res,
      'real',
      {
        user: safeUser,
        token,                  // 旧格式兼容
        accessToken,            // JWT 访问令牌
        refreshToken,           // 刷新令牌
        expiresIn: 900,         // 15分钟（秒）
      },
      200,
      { storageNote: storageNote() },
    );
  } catch (error) {
    console.error('登录失败:', error);
    sendUnavailable(res, 500, '登录失败');
  }
});

/**
 * 获取用户信息
 * GET /api/user/profile
 */
router.get('/user/profile', authMiddleware, async (req: Request, res: Response) => {
  const userId = (req as AuthenticatedRequest).userId;
  try {
    let user: User | undefined;
    if (useMemoryUserStore()) {
      user = users.get(userId);
    } else {
      const row = await db.connection('users').where('id', userId).first();
      if (row) user = rowToUser(row as UserRow);
    }
    if (!user) {
      return sendUnavailable(res, 404, '用户不存在');
    }
    // 脱敏投影：绝不外泄 passwordHash / mfaSecret 等内部字段
    res.setHeader('ETag', '"' + revision('settings', userId, user.settings) + '"');
    sendHonest(res, 'real', publicUser(user), 200, { storageNote: storageNote() });
  } catch (error) {
    console.error('获取用户信息失败:', error);
    sendUnavailable(res, 500, '获取用户信息失败');
  }
});

/**
 * 更新用户设置
 * PUT /api/user/settings
 */
router.put('/user/settings', authMiddleware, async (req: Request, res: Response) => {
  const userId = (req as AuthenticatedRequest).userId;
  try {
    let user: User | undefined;
    let original: unknown;
    if (useMemoryUserStore()) {
      user = users.get(userId);
    } else {
      const row = await db.connection('users').where('id', userId).first();
      if (row) { original = row.settings; user = rowToUser(row as UserRow); }
    }
    if (!user) {
      return sendUnavailable(res, 404, '用户不存在');
    }

    if (!requireRevision(req, res, revision('settings', userId, user.settings))) return;
    const { theme, language, notifications, display } = req.body;
    const nextSettings: UserSettings = {
      ...user.settings,
      notifications: { ...user.settings.notifications },
      display: { ...user.settings.display },
    };
    if (theme) nextSettings.theme = theme;
    if (language) nextSettings.language = language;
    if (notifications) nextSettings.notifications = { ...nextSettings.notifications, ...notifications };
    if (display) nextSettings.display = { ...nextSettings.display, ...display };

    if (useMemoryUserStore()) {
      user.settings = nextSettings;
    } else {
      // PostgreSQL JSONB 等值比较在同一条 UPDATE 内完成，避免读写之间的并发覆盖。
      const changed = await db.connection('users').where('id', userId)
        .where('settings', original).update({ settings: JSON.stringify(nextSettings) });
      if (!changed) return sendUnavailable(res, 412, '设置已更新，请重新核对');
    }
    res.setHeader('ETag', '"' + revision('settings', userId, nextSettings) + '"');
    sendHonest(res, 'real', nextSettings as unknown as Record<string, unknown>, 200, {
      storageNote: storageNote(),
    });
  } catch (error) {
    console.error('更新用户设置失败:', error);
    sendUnavailable(res, 500, '更新用户设置失败');
  }
});

/**
 * 记录操作历史
 * POST /api/user/history
 *
 * 本机账号库使用独立分区，写入冲突时保留较新记录。
 */
router.post('/user/history', authMiddleware, async (req: Request, res: Response) => {
  const userId = (req as AuthenticatedRequest).userId;
  const { type, target, detail } = req.body;

  if (!type || !target) {
    return sendUnavailable(res, 400, '缺少必要参数');
  }

  const action: UserAction = {
    id: `action_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    userId,
    type,
    target,
    detail: detail || '',
    timestamp: new Date().toISOString(),
  };

  const source = await loadActivity(userId).catch(() => null);
  if (!source) return sendUnavailable(res,503,'历史读取失败');
  const {asset, history} = source;
  history.unshift(action);
  // 保留最近500条
  if (history.length > 500) history.length = 500;
  if (asset.persistent) {
    if (!await saveAssets(res,[{...asset,payload:history}])) return;
  } else actionHistory.set(userId, history);

  sendHonest(res, 'real', action as unknown as Record<string, unknown>, 200, {
    storageNote: storageNote(),
  });
});

/**
 * 获取操作历史
 * GET /api/user/history?type=stock_view&page=1&pageSize=20
 *
 * 与 POST /api/user/history 使用相同的账号分区。
 */
router.get('/user/history', authMiddleware, async (req: Request, res: Response) => {
  const userId = (req as AuthenticatedRequest).userId;
  const type = req.query.type as string;
  const page = parseInt(req.query.page as string) || 1;
  const pageSize = Math.min(parseInt(req.query.pageSize as string) || 20, 100);

  const source = await loadActivity(userId).catch(() => null);
  if (!source) return sendUnavailable(res,503,'历史读取失败');
  let {history} = source;
  if (type) {
    history = history.filter(a => a.type === type);
  }

  const total = history.length;
  const data = history.slice((page - 1) * pageSize, page * pageSize);

  sendHonest(
    res,
    'real',
    {
      items: data,
      pagination: { page, pageSize, total, totalPages: Math.ceil(total / pageSize) },
    },
    200,
    { storageNote: storageNote() },
  );
});

/**
 * 登出
 * POST /api/user/logout
 */
router.post('/user/logout', authMiddleware, async (req: Request, res: Response) => {
  const token = req.headers.authorization?.replace('Bearer ', '');
  try {
    // 若为 JWT accessToken，先按 jti 写撤销记录（持久化模式下落库），再删旧格式令牌
    const payload = token ? verifyAccessToken(token) : null;
    if (payload?.jti) await revokeToken(payload.jti, payload.exp ? payload.exp * 1000 : undefined);
    if (token) tokens.delete(token);
  } catch (error) {
    console.error('登出失败:', error);
    return sendUnavailable(res, 503, '登出记录未能保存，请稍后重试');
  }
  sendHonest(res, 'real', { message: '已登出' }, 200, { message: '已登出' });
});

export { authMiddleware, users, tokens };
export default router;
