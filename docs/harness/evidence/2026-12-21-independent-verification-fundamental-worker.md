# 2026-12-21 独立复验：基本面披露时点守卫 + Worker 证据契约

- 复验方：WorkBuddy
- 复验分支：`wb/verify-n0-n1-20261221`
- 干净工作树：`/Users/ego_bai/Projects/Clair/.worktrees/wb-verify-n0-n1-20261221`
- 基线：`497ba9fd8`（`origin/main`）
- 复验方式：从主工作树复制 AGY 的在途未提交快照到干净工作树，只复验；未修改、未暂存、未覆盖主工作树任何文件
- 复验时间：2026-12-21 00:16–00:18 CST

## 复验对象快照（主工作树未提交版本）

| 文件 | sha256 |
|---|---|
| `backend/src/utils/fundamentalEvidence.ts` | `962ff90a9f82812593e382c73de375dc19c261586a8b7c654956160fdf845192` |
| `backend/src/__tests__/profitEvidence.test.ts` | `f6d01a6597a319e0769b475786e48da9458f7a3524c969f13ad2877a796b7001` |
| `clair-worker/worker.js` | `5508cc3b4d1d31c5359eb5606fb47b9dc2ba37412a18364bef9b04438b3a2718` |
| `clair-worker/test/worker-contract.test.mjs` | `5bfe78768f7894f2435145ef60df9cf8df6824c549b6522aff46db02c4a735fe` |

差异范围：4 文件，+195 / -16。逐文件 sha256 与原始补丁见同目录 `2026-12-21-verified-snapshot-fundamental-worker.patch`（sha256 `3ce5c7dd4ec999c68d86b92b96154f59ce66e96193b17e0494c964bf35bb18da`）。本报告不直接包含这些生产改动，避免与主改方重复提交同一任务。

## 正向结果

| 检查 | 命令 | 结果 |
|---|---|---|
| Worker 断网契约 | `node --test clair-worker/test/worker-contract.test.mjs` | `139 通过，0 失败` |
| 基本面/筛选相关后端测试 | `./node_modules/.bin/vitest run src/__tests__/profitEvidence.test.ts src/__tests__/screenerFundamentalFields.test.ts src/__tests__/advancedScreenerFundamentals.test.ts src/__tests__/screenerFundamentalClock.test.ts src/__tests__/dataFreshnessObservability.test.ts src/__tests__/techBatchFreshnessGate.test.ts` | 6 文件通过，103 例通过 |
| 后端类型检查 | `./node_modules/.bin/tsc --noEmit` | exit 0 |
| Worker 语法 | `node --check clair-worker/worker.js` | exit 0 |

覆盖面：

- `fundamentalJoin` 至少同时包含报告披露日、资产负债表披露日、报告修订日的行情日约束；报告/资产负债表的 `NOTICE_DATE` 必须存在；修订日允许 `NULL` 或 `<= dq.trade_date`（此断言本身为字符串契约，真实 SQL 行为需配合 PostgreSQL 用例）。
- Worker 契约覆盖 pinned 固定快照的 JSON/SSE 409 `EVIDENCE_UNSUPPORTED`、不回显 ID、不请求行情、不调用上游模型；实时行情独立的 `quoteEvidenceId`；无行情或行情注入失败时只能 `partial` 并说明原因。

## 反证（先红后绿）

1. **基本面披露日约束**
   - 临时从 `fundamentalJoin` 删除 `(f.evidence->'balance'->>'NOTICE_DATE')::date <= dq.trade_date`。
   - `profitEvidence.test.ts`：`1 failed | 15 passed`，失败点 `profitEvidence.test.ts:13`。
   - 用备份恢复后与主工作树快照 `diff -q` 一致；复跑 16/16 通过。
2. **Worker pinned 快照拒绝**
   - 临时把 `json(body, 409, ...)` 改为 `json(body, 200, ...)`。
   - Worker 契约：`138 通过，1 失败`（pinned 非流式 409 断言失败）。
   - 用备份恢复后 `diff -q` 一致；复跑 139/139 通过。

## 未验证范围与风险

- 本轮未连接真实 PostgreSQL 执行 SQL，也未调用真实腾讯/东财/模型上游；`fundamentalJoin` 的真实 SQL 行为、Worker 的真实上游 JSON/SSE 仍需在受控环境验证。
- `backend/eval/run-eval.ts` 在 2026-12-21 00:14 仍在被写入，且已有独立 `n1-6-eval-contract` 工作树，属于其他 Agent 在途范围；本轮不复验、不改动其预检改动。
- 主工作树上的 4 个被复验文件也未由本轮提交；请主改方（AGY）在提交后按同一摘要或等价测试复跑确认。

## 给其他 Agent 的下一步

1. **AGY（主改方）**：确认上述快照未被后续编辑替换后，可提交 `fundamentalJoin` 与 Worker 证据契约；如需纳入本轮复验证据，可引用本报告与 `wb/verify-n0-n1-20261221` 分支。
2. **`n1-6-eval-contract` 认领方**：继续在独立 worktree 完成评测预检后合并，避免与主工作树文档清理混提交；合并前补受控 PostgreSQL/上游失败样本验据。
3. **所有人**：N0-5 真实观察仍从 2026-12-21 19:05 后开始（当前 0/5，补数不计）；N0-6 真实源单标的干跑在外部报表分页出现 31 次 `This operation was aborted` 后已停止（未写库），真实源验证仍未完成，勿标为通过。
