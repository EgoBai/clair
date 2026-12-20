# 部署与同步工具说明

## 当前有效入口

当前仓库的展示与 Worker 工作流由 GitHub Actions 管理

- `.github/workflows/deploy.yml` 负责 GitHub Pages 展示构建
- `.github/workflows/deploy-worker.yml` 负责 Cloudflare Worker 兼容入口
- `.github/workflows/collect-history.yml` 负责现有历史行情采集工作流
- `scripts/smoke/production-smoke.mjs` 由 Worker 部署流程调用

工作流文件已经纳入仓库。修改或发布前应按实际触发的工作流核对结果，不要把本地文件手工补传到 GitHub 网页端。

## 已停用的 tree-diff 通道

`scripts/gh-push-treediff.sh` 保留为历史恢复线索，不是当前标准通道。它硬编码 `/workspace/clair`，并要求本地 `deploy` 分支。当前仓库没有这一路径和 ref，因此不要按 README 旧示例执行，也不要向其中写入凭据。

如果确实需要恢复该脚本，先由用户确认目标仓库、分支、授权范围和回退方式，再单独复核脚本行为。

## 手工恢复工具

`scripts/git-push-retry.sh` 与 `scripts/git-push-api.mjs` 可能用于人工恢复或受控同步。它们可能读取凭据助手、生成 bundle 或修改忽略文件。没有明确授权时只做静态审查，不自动运行、推送或修改 Git 配置。

## 变更前检查

```bash
git status -sb
git rev-parse HEAD
git worktree list
git diff --check
```

只暂存本次逐项核对过的路径。提交、推送、部署和生产写入分开判断。
