# L4 跨日与新快照复查：真实链路回放验证与历史版本引用修复（2026-12-24）

认领方：`wb-collab`（WorkBuddy 并行协作会话）
分支：`feat/l4-crossday-real-verify`（独立工作树 `.worktrees/l4-crossday-verify`）
基线：`a6f92d61`（开发期间主线推进至 `ca2a8ca7`，仅含 eval Scorer/证据文档，与本改动文件零交集）
范围：仅 `StockThesisPanel.tsx`、`stockThesisPanel.test.tsx` 与本证据文档；未改 `PLAN.md`、`DECISION_LOG.md`、`app.ts` 或任何后端源码，未 push。

## 一、证据等级与口径（先说明什么不是自然跨日）

本次**没有 mock 任何 `/api/**` 业务响应**，使用真实 Vite 前端（`127.0.0.1:5183`）、真实 Express（`127.0.0.1:3413`，`CLAIR_SYNC_MODE=off`，全程 0 新增 `collection_logs`）、真实 Chromium（Playwright）、真实 HTTP 注册/登录（JWT）和真实 PostgreSQL。但必须区分三层口径：

1. **数据库来源**：隔离库 `clair_wb_l4_crossday` 由正式库 `clair` 用 `pg_dump -Fc`（MVCC 快照，不锁在线会话）克隆。正式库 `clair` 全程未写入。因 `createdb -T clair` 在正式库有活跃连接时不可用，首次误删隔离库后改用 `pg_dump` 重建；`stock_fundamental_history` 有防 DELETE 触发器，无法手工回滚已发布版本，故重建隔离库保证干净初态。
2. **「跨日」口径是同一晚间的有序回放，非自然跨零点**：阶段 1 将两只样本股的当前快照表恢复为 12-23 已发布真实版本（不改历史表），阶段 2 把 `daily_quotes` 推进到正式库已真实收盘的 12-24（来自正式库克隆），阶段 3 用官方发布脚本写入 12-24 新快照。验证的是**应用与数据库在 12-23 状态 → 12-24 状态迁移时的真实行为**，不等同于「用户把页面挂过夜到第二天」的前台驻留刷新测试。
3. **「新快照」不等于「新财报披露」**：两只样本 12-23 与 12-24 快照的 ROE 未变（5.74%、4.01%），`evidence_id` 变化由 `trade_date`、`close`、`market_cap`、`evidence.date` 变化驱动。**真正新报告期披露（`REPORT_DATE` 或新 `NOTICE_DATE` 导致字段值变化）后的复查仍未验证**。

## 二、真实样本、版本与源哈希

源抓取：`/private/tmp/l4-capture-subset.mjs` 只抓两只样本的 6 个小批次（东财 `RPT_LICO_FN_CPD` / `RPT_DMSK_FN_BALANCE` / `RPT_SHAREBONUS_DET`，单标的过滤 `pages===1`）与腾讯 `qt.gtimg.cn` 报价，生成 `/private/tmp/l4-src/source-subset.json`，SHA-256 = `0f154b0222ea0a0b63f4bfa4b151c47165ebdb6038efe6062cbb1e95874045f4`。

发布通路：官方脚本 `backend/scripts/backfill-fundamentals.cjs --source ... --source-sha256 ... --expected-before ... --apply`（显式 `DB_NAME=clair_wb_l4_crossday`、`PSQL_BIN=/opt/homebrew/bin/psql`），走脚本自身 `prepare()` 计算 11 字段与 `publish()` 的 SERIALIZABLE 事务。发布结果：`float_shares 2/2`、`total_shares 2/2`、`本批有可核实字段 2 全空保留原件 0`、内容不变不重复写。

隔离库实测版本（`stock_fundamentals` 当前行 + `stock_fundamental_history` 归档）：

| 标的 | 交易日 | 收盘价 | ROE | `evidence_id`（SHA-256） | 状态 |
|---|---|---|---|---|---|
| 600380.SH 健康元 | 2026-12-16 | — | 5.74 | `33c61c00ff746cd66e39f25ba6fcd229e0929d8b52cdc8c8303e96311834c99c` | 历史归档 |
| 600380.SH 健康元 | 2026-12-23 | 9.95 | 5.74 | `043a261514e03a24453e8d1395e4d5a5fd76f3736dbf1d436d4f6af5081218d0` | `sha_v1`，归档保留且未被改写 |
| 600380.SH 健康元 | 2026-12-24 | 9.92 | 5.74 | `3f5d613f833d21bfaf9d524028de42f2d27b972b5b3112fdfa18ca9c955ee2b2` | `sha_v2`，当前生效 |
| 000061.SZ 农产品 | 2026-12-23 | 5.28 | 4.01 | `eaeb72381f04bf81e75c9d9e2312a7ba77024bb1efe96c36749a45265ba17d16` | `sha_v1_61`，归档保留 |
| 000061.SZ 农产品 | 2026-12-24 | 5.24 | 4.01 | `064810c41094934c3edcd5511fa36f50e5dd7f6beb93ff0a65b7aea9934568af` | `sha_v2_61`，当前生效 |

补充真实「资料不足」样本：`002717.SZ`（*ST岭南）在库内 `max(trade_date)=2026-10-12`（长期停牌），其 12-23 证据按契约恒返回 `unavailable`，不冒充可用。

发布后在隔离库运行 `backend/eval/fundamental-audit.sql` 同口径 SQL（仅首个 CTE 限定 `s.symbol IN ('600380.SH','000061.SZ')`）：11 个字段 `universe=2, available=2, missing=0, mismatch=0, incoherent=0, reasons_wrong=0`（`profit_growth` 合法负值 1 行、`revenue_growth` 合法负值 2 行，`zeros=0`）。

## 三、链路验证结果

### 3.1 跨日与版本固定（无 mock）

- 阶段 1（12-23 对齐）：真实 UI 登录后建卡，引用 `roe=5.74%`，卡内记录 `evidenceId=sha_v1`、`rawValue=5.74`、`tradeDate=2026-12-23`，持久化键为 `clair-thesis-cards-v1:user:<uid>`。
- 阶段 2（推进到 12-24 行情、新快照未发布前）：无版本接口 `/api/screener/evidence/600380` 因同日门控返回 `evidence` 不可用（`dataSource` 语义为停用），编辑器下拉禁用且提示「快照不可用，仍可保存自己的判断。」，已有卡上的 12-23 引用原样保留、不伪造成 12-24 值；`?version=sha_v1` 精确返回 `043a2615…` 与 `5.74`，不回退到最新也不改写；同一浏览器 context 新开页面找回旧卡与原引用；当前快照错期时打开固定旧版 URL **不误标**「历史版本」横幅（因最新同日证据不可用，前端保守不冒充已确认有更新版）。
- 阶段 3（官方发布 12-24 新快照）：当前生效切到 `3f5d613f…`（tradeDate 12-24、close 9.92），`sha_v1` 读回仍 5.74 / 12-23；历史版本页出现「正在查看历史证据版本 …（不是当前快照，仅用于对照）」；正常编辑器自动使用 12-24 快照，更新后生成版本 2，`revision.previous` 保留旧逻辑与 `sha_v1`，「对比当前」弹窗正确呈现修改前/当前逻辑与证据。

### 3.2 发现并修复的真实缺陷（E3 红→绿）

**反例（修复前真实浏览器复现，记录于 `l4-crossday-results.json`）**：页面已经明确显示「正在查看历史证据版本 …（不是当前快照，仅用于对照）」时，编辑器「引用基本面字段」下拉**没有禁用**。实测在 `000061` 历史版本页把旧快照 `eaeb72381f…` 的 `加权净资产收益率 4.01%` 引用进了新观点卡，而该股当前生效版本已是 `064810c410…`。UI 承诺「仅用于对照」与保存行为自相矛盾。

**根因**：
1. `Select` 的 `disabled={!proof}` 只看历史快照本身能否读到，没纳入 `historyVersion`；`handleSave` 也只校验 `proof.id === version`，不拦截已确认过期的版本。
2. 「是否最新快照」是异步确认的：若用户在确认完成前打开编辑器选了字段，确认后选中值仍残留在表单里。
3. `handleSave` 的 `useCallback` 依赖数组若漏 `historyVersion` 会产生闭包过期（eslint `react-hooks/exhaustive-deps` 检出，已一并补上）。

**最小修复（仅前端 1 个组件文件）**：
- `Select` 改为 `disabled={!proof || !!historyVersion}`，`extra` 提示改为「历史证据版本仅供对照，不可引用；请在最新快照页更新引用。」
- 新增 `useEffect`：当 `historyVersion && open` 成立时清空 `form` 中的 `field`。
- `handleSave` 在 `if (k)` 内首行守卫 `if (historyVersion)` → `message.warning('历史证据版本仅供对照，不可引用')` 并 return，且把 `historyVersion` 加入依赖数组。

**边界说明（刻意保留的保守语义）**：若 URL 带 `?evidence=<old>` 但「查询最新快照」请求失败或 429（全局限流 120 次/分/IP），前端不知道旧版是否过期，按既定设计**不显示**历史版本横幅（不冒充确认）。此时旧版快照若本身可读，仍按用户显式钉住的 `?version=` 展示其真实行情日并允许引用。本次只消除「已亮明仅用于对照却仍允许引用」的矛盾，不改变「未确认最新时不冒充」原则。

### 3.3 修复后验证汇总

| 检查 | 结果 |
|---|---|
| 单测 `stockThesisPanel.test.tsx` | 11/11 通过（新增 2 例：历史版本禁用且保存后 `cards[0].evidence` 为 `[]`；URL 恰为最新快照时不误伤） |
| 观点卡相关 6 个测试文件 | 6 文件 38 测试全过 |
| 前端全量 `vitest run` | **91 文件 1380 通过 / 0 失败**（基线 1378 + 新增 2） |
| `./node_modules/.bin/tsc --noEmit` | exit 0 |
| `./node_modules/.bin/eslint src/components/Stock/StockThesisPanel.tsx` | exit 0（0 error / 0 warning） |
| `npm run guard` | exit 0（ast-scan 0/0/0；baseline-scan 0 错误、3 个既有 warning、5 个 INFO，均不在本次改动文件） |
| 真实 Chromium 修复后复验（`l4-verify-fix-final.mjs`） | **8/8 PASS**：历史页下拉禁用、强点也不展开（`openDropdownOptions=0`）；最新版本固定 URL 下拉可用且无历史横幅；375px 保存 A 卡、同浏览器换号到 B 看不到 A 的卡、B 写入后 `aIntact=true, bOwn=true`；375px 面板 `left=20, right=355, docScroll=375`；全程 `pageErrors=[]`，观点卡/证据/认证接口 **0 非 200** |

截图（在 `/private/tmp/l4-shots/`，本地证据未入库）：`01-stageA-saved.png`、`04-compare-modal.png`（首段尾因 antd 按钮「关 闭」匹配超时未执行完收尾，截图本身已生成且有效）、`06-history-version-fixed-375.png`、`08-settled-375-A-card.png`、`09-settled-375-compare.png`。

## 四、顺带查明的既有行为（非本次引入，未改）

1. **`GET /api/stocks/:symbol/strategy` 404**：该接口是 Cloudflare Worker 已注册端点，本地 Express 未挂载（`StockDetailPage.tsx:141` 已注明，本地只有 `/strategy-templates`）。个股页对此走 `strategyError` 诚实降级，不影响观点卡。因此浏览器日志里会出现该路径 404，其余 `/api/` 请求全 200。
2. **观点卡只存浏览器 `localStorage`，不落服务端**：按 `:user:<uid>` 分区。换浏览器或清站点数据后卡片不随之迁移；「跨日找回」与「换号隔离」都在同一浏览器本地存储前提下成立（本次已实测验证）。若后续要求跨设备同步，属于新后端存储范围，须另立项与用户裁决。
3. **`card.evidence` 只增不减**：`handleSave` 以 `[...(card?.evidence || [])]` 追加引用，同字段不会替换旧引用。复查更新到 12-24 后，「当前证据」与「对比当前」的当前列会同时列出 12-23 与 12-24 两条同字段（label 含各自日期与 hash 前缀，不冒充、可点回旧快照，但当前依据不够聚焦）。属产品口径取舍（多证据并列 vs 同字段替换），建议用户拍板后再做小改，本次不擅自变更语义。

## 五、未验证项与回退

未验证：新财报报告期/新公告 `NOTICE_DATE` 实际变化后的字段值刷新与复查；页面跨零点驻留自动感知；真机 Safari/微信内浏览器；观点卡跨浏览器同步（当前架构本就不支持）。

回退：本改动为单一本地 commit（不 push），合入前可不合并直接弃置分支；若已合入 `main`，`git revert <commit>` 即可恢复 `disabled={!proof}` 与原 `handleSave`，无数据库或后端迁移依赖。
