# 部署与运行边界

> 本文描述当前可执行的本地开发与展示路径。旧平台、旧域名、Docker、Nginx、Render、Railway 和 PM2 操作均已退出执行流程，相关历史证据保留在 Git 历史与归档目录中。

## 当前路径

Clair 以本地 React、Express 和 PostgreSQL 作为验收基线。GitHub Pages 只承担展示构建，Cloudflare Worker 保留现有兼容入口。线上化、付费资源、生产写入和新增自动任务需要单独的用户裁决。

### 本地开发

在仓库根目录执行以下命令

```bash
npm install
npm run dev
```

也可以分别启动前端和后端

```bash
npm run dev:frontend
npm run dev:backend
```

后端包的直接入口位于 `backend` 目录

```bash
cd backend
npm run build
npm test
npm start
```

本地 PostgreSQL 连接通过 `backend/.env` 配置。数据采集、收盘追补、健康校验和评测预检都必须复用仓库现有脚本，不要从文档复制已经移除的 `db:init`、`db:seed` 或 `start:prod` 命令。

### 展示构建

展示构建由 `.github/workflows/deploy.yml` 管理。它只负责 Pages 展示，不代表 API、数据库或采集服务已经线上化。

### Worker 兼容入口

Worker 的部署工作流位于 `.github/workflows/deploy-worker.yml`。工作流从仓库根目录的 `clair-worker/worker.js` 生成 `_worker.js`，并通过 Worker 合约测试保证单一真源。`scripts/smoke/production-smoke.mjs` 仍由部署流程使用，不能按旧平台清理线索删除。

### 本机收盘追补

本机 LaunchAgent `com.clair.local.catchup` 在工作日收盘后运行 `scripts/dev/launchd-catchup.sh`。该任务面向本机 PostgreSQL 的追补与审计，不应改成 Worker 或 Pages 路由。

## 验收命令

```bash
npm run build
npm test
node scripts/guard/honesty-scan.mjs --strict
node --require ./clair-worker/test/block-network.cjs clair-worker/test/worker-contract.test.mjs
```

数据可用性验证必须保留真实日期、缺口、覆盖、审计回执和失败原因。评测准备阶段可以先运行不接触数据库、网络和报告文件的预检

```bash
npm run eval:dry-run
```

## 已停用或待裁决内容

以下内容不属于当前执行路径

- 旧 Render、Railway 和多套 Docker 或 Nginx 部署
- 旧域名、占位 API 地址和生产 PM2 操作
- 以不存在的 `deploy` 分支和 `/workspace/clair` 为前提的 `scripts/gh-push-treediff.sh`
- 未经用户裁决的生产发布、外发数据、付费模型调用和新增系统定时任务

需要追溯历史时，先看 `DECISION_LOG.md`、`docs/_archive/local/README.md` 和 Git 历史。不要把历史部署示例当成当前运行承诺。
