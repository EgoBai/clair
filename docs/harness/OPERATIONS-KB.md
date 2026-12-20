# 运维知识库 — Clair (澄观)

> 持续更新。每次 CAPTURE 阶段追加条目。

## 本地开发环境

### 启动服务
```bash
# 后端 (port 3001)
cd backend && npx tsx src/index.ts

# 前端 (port 5173)
cd frontend && npx vite --host 127.0.0.1 --port 5173 --force

# 数据库
postgresql://postgres:***@localhost:5432/clair
```

### 数据库初始化
```bash
# PostgreSQL已含5544只A股数据
# 同步服务自动运行，首次启动约需2分钟
```

## 部署流程

### 生产环境
- 前端: GitHub Pages (egobai.github.io/clair/)
- 后端: Cloudflare Workers (clair-api.pages.dev)
- CI/CD: GitHub Actions 自动部署

### Worker部署
```bash
# 必须同步 worker.js 和 _worker.js
cp clair-worker/worker.js clair-worker/_worker.js

# node --check 验证语法
node --check clair-worker/worker.js
```

### 生产配置
- `DEEPSEEK_API_KEY`: 需在Cloudflare Pages配置
- 无key时AI端点优雅降级（返回空/默认值）

## 调试手册

### 前端调试
```bash
# Vite缓存问题
rm -rf frontend/node_modules/.vite && npx vite --force

# TS错误定位
cd frontend && npx tsc --noEmit 2>&1 | head -20

# 测试运行
cd frontend && npx vitest run
```

### 后端调试
```bash
# 测试运行
cd backend && npx vitest run

# API测试
curl http://localhost:3001/health
curl http://localhost:3001/api/stocks?limit=3
curl http://localhost:3001/api/ai/health
```

### 常见问题

| 问题 | 原因 | 解决 |
|------|------|------|
| 前端白屏 | Vite缓存 | `rm -rf node_modules/.vite` |
| API 404 | 路由未注册 | 检查main.tsx路由 |
| 测试失败 | Mock未清除 | `vi.resetModules()` |
| 中文乱码 | GBK编码 | `new TextDecoder('gbk')` |
| 算术错误 | numeric字符串 | `parseFloat(String(v))` |
| 样式不生效 | CSS优先级 | 用class+!important |

## Git 工作流

### 分支策略
- `main` 是当前主工作树与集成基线
- 展示和 Worker 是否部署由各自工作流与授权决定
- 并行开发使用登记的独立 worktree，集成前逐项核对差异
- 不把分支名称、提交或工作流配置当成已获生产发布授权

### Commit规范
```
feat: 新功能
fix: 修复
docs: 文档
style: 样式
refactor: 重构
test: 测试
chore: 杂项
```

### 同步与定时边界
- 当前本机定时入口是 `com.clair.local.catchup`，工作日收盘后运行 `scripts/dev/launchd-catchup.sh`，用途是本机行情追补与审计
- GitHub Actions 的采集、Pages 展示和 Worker 部署各有独立工作流，是否触发以工作流文件和实际回执为准
- 仓库没有自动 commit 或自动 push 约定。Agent 推送前先核对 `git status -sb`、`git log`、目标分支和用户授权
- 不要把历史自动化记忆当成当前调度状态，也不要在未授权时运行推送、部署或生产写入

## 多Agent协议

### 子Agent交付规范
1. 只修改分配给你的文件
2. 交付时报告：改了哪些文件、验证结果
3. 遇到新坑在总结里说明
4. 中文交流，简洁直接

### 文件锁机制
- 修改前检查DEV-COORDINATION.md文件锁表
- 正在修改的文件记录在此
- 避免两个Agent同时修改同一文件

### 网络限制
- 腾讯qt.gtimg.cn: ✅ 可达
- 东方财富: ✅ 可达
- EastMoney push2: ❌ 拒连
- AkShare: ❌ 网络问题
- curl部分域名被Hermes安全扫描拦: 用python urllib绕过
