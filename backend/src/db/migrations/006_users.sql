-- ============================================
-- 006：用户表 users（S4 用户体系 · 用户数据落库）
-- ============================================
-- 背景（2026-12-16）：
--   backend/src/api/user.ts 原先将注册用户存于 Node 进程内存 Map，
--   服务重启/多实例即丢失（watchlist.ts 的 users 表查询一直查不到任何行）。
--   本表把用户主数据落库到 PostgreSQL（唯一真源）；
--   进程内仅保留登录令牌（legacy token / JWT refresh）、操作历史等易失态。
--
-- 字段口径（与 backend/src/api/user.ts 的 User / UserSettings 一一对应）：
--   id                     TEXT 主键（当前格式 user_<ts>_<rand>）
--   email / phone          均可空；各自 UNIQUE（PG 中多行 NULL 互不冲突）。
--                          本地注册至少提供其一（handler 校验）
--   nickname               昵称（注册校验 >= 2 字符）
--   avatar                 头像 URL（可空）
--   roles                  JSONB 字符串数组，默认 ["user"]（RBAC 角色列表）
--   status                 active / inactive / banned / pending
--   password_hash          bcrypt（bcryptjs, cost 12）摘要；禁止存明文
--   failed_login_attempts  连续登录失败次数（登录成功清零）
--   locked_until           账号锁定截止时间（失败次数达阈值后写入，可空）
--   mfa_enabled/mfa_secret MFA 开关与密钥（mfa_secret 绝不对外投影）
--   settings               JSONB，UserSettings 对象（theme/language/notifications/display），
--                          默认 {} 由应用层用 defaultSettings() 归一补齐
--   created_at             注册时间
--   last_login_at          最近登录时间（从未登录为 NULL）
--
-- 幂等：IF NOT EXISTS，可重复执行。
-- 同步定义：backend/src/db/init-db.sql 第 12 节（两处保持同定义）。

CREATE TABLE IF NOT EXISTS users (
    id                    TEXT PRIMARY KEY,
    email                 TEXT UNIQUE,
    phone                 TEXT UNIQUE,
    nickname              TEXT NOT NULL,
    avatar                TEXT,
    roles                 JSONB NOT NULL DEFAULT '["user"]'::jsonb,
    status                TEXT NOT NULL DEFAULT 'active',
    password_hash         TEXT NOT NULL,
    failed_login_attempts INTEGER NOT NULL DEFAULT 0,
    locked_until          TIMESTAMPTZ,
    mfa_enabled           BOOLEAN NOT NULL DEFAULT FALSE,
    mfa_secret            TEXT,
    settings              JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_login_at         TIMESTAMPTZ
);

-- email / phone 的 UNIQUE 约束已各自自动建立唯一索引（users_email_key / users_phone_key）；
-- 这里补按注册时间排序的普通索引
CREATE INDEX IF NOT EXISTS idx_users_created_at ON users(created_at);
