-- ============================================
-- 007：自选股分组表 watchlist_groups + watchlist 分组/排序列
-- ============================================
-- 背景（2026-12-16）：
--   自选股云同步升级为「完整版」（分组 + 完整快照同步 + 组内排序）。
--   此前 backend/src/api/watchlist.ts 多处已按 watchlist_groups 表写代码，
--   但该表从未建过（本地 PG 实测不存在）；watchlist 表也缺少 group_id/sort_index
--   （实测列仅 id/user_id/stock_id/added_at/notes），导致：
--     - GET /api/watchlist 的分组查询恒失败（groupsUnavailable）；
--     - POST /api/watchlist/groups insert 必然失败；
--     - PUT /api/watchlist/reorder 只能写 notes、无法落排序/分组。
--   同时旧代码有一处把表名误写成 user_watchlist（删除分组时移动股票），该表不存在。
--
-- 口径：
--   watchlist_groups : 每用户每个自定义分组一行；id 由服务端生成（group_<ts>_<rand>）
--                      或由同步快照带来（前端分组 id，如 default / g1，<=64 字符）。
--                      'default' 是「虚拟默认分组」：即便表里没有该行，API 也始终视其可用。
--                      主键为 (user_id, id) 复合主键 —— 分组 id 是「用户内唯一」的客户端
--                      id（每个用户的快照都带 id='default'，自定义组 id 如 'g1' 也会跨用户
--                      重复），单列 id 全局主键会让第二个用户同步时主键冲突。
--   watchlist.group_id / sort_index : 股票归属分组与组内排序（0 起，越小越靠前）。
--                      NOT NULL DEFAULT 'default'/0，存量行自动归入默认分组。
--   user_id 长度与 006 用户体系一致（watchlist_groups.user_id VARCHAR(128)；
--   watchlist.user_id 存量列保持 VARCHAR(50) 不动，仅新增列）。
--
-- 幂等：CREATE TABLE IF NOT EXISTS / ADD COLUMN IF NOT EXISTS，可重复执行。
-- 同步定义：backend/src/db/init-db.sql 第 7 节（两处保持同定义）。
-- 部署注意：本迁移需先于新版 watchlist API 上线执行（缺表时分组/同步会诚实返回 503，
--           不会静默伪造成功）。

CREATE TABLE IF NOT EXISTS watchlist_groups (
    id          VARCHAR(64) NOT NULL,
    user_id     VARCHAR(128) NOT NULL,
    name        VARCHAR(64) NOT NULL,
    sort_index  INTEGER NOT NULL DEFAULT 0,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, id)
);

CREATE INDEX IF NOT EXISTS idx_watchlist_groups_user_sort ON watchlist_groups(user_id, sort_index);

ALTER TABLE watchlist ADD COLUMN IF NOT EXISTS group_id VARCHAR(64) NOT NULL DEFAULT 'default';
ALTER TABLE watchlist ADD COLUMN IF NOT EXISTS sort_index INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_watchlist_user_group_sort ON watchlist(user_id, group_id, sort_index);
