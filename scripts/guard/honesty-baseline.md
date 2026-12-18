# 诚实红线门禁基线报告（honesty-scan）

> **门禁模式**：脚本默认非阻断（exit 0）；传 `--strict` 时，存在未豁免 RED 或过期豁免则 exit 1。
> 本报告措辞与调用方式无关，且不含生成时间戳 / 「剩余天数」等随运行漂移的字段，故可幂等提交；
> 台账「状态」列仅在条目真正到期（或代码变更致未命中）时变化，属真实状态变更。

- 运行命令：`node scripts/guard/honesty-scan.mjs`（默认，非阻断；**只输出 stdout，不写任何文件**）/ `node scripts/guard/honesty-scan.mjs --strict`（未豁免 RED / 过期豁免 / 台账不同步 → exit 1）/ `node scripts/guard/honesty-scan.mjs --update-baseline`（**显式 opt-in：额外把本报告覆盖写入本文件**）；均在仓库根执行
- 扫描根：`backend/src`、`frontend/src`（仅 `*.ts` / `*.tsx`）
- 规则 A 判据：`Math.random` 按路径分域（RED=供数路径 / YELLOW=其它 / 豁免域=归档·测试·种子）；**注释与字符串文本内提及**单列、不计违规（模板 `${}` 插值仍算代码）。
- 规则 B 判据：`backend/src/api/*.ts` 一层内 路由数 N>0 且 `dataSource` 次数 M==0 → `CONTRACT-MISSING`。
- 豁免匹配：`allowlist.json` 以 **path + match（源行片段）** 匹配，**行号仅提示不作判据**；每条必须有 `expiresAt`，到期自动转计为 RED。

## 摘要

| 域 / 指标 | 判据 | 命中数 |
|---|---|---|
| **RED**（供数路径，原始命中） | 路径含 `backend/src/api/` / `backend/src/services/` / `backend/src/db/` | **4** |
| ├ 其中已豁免 | 命中 allowlist 且类别合法、未过期 | 4 |
| ├ **未豁免 RED（阻断项）** | 无豁免条目 / 类别越界 / 无 expiresAt / **已过期** | **0** |
| └ 其中过期豁免 | 豁免已到期，自动转计为 RED | 0（0 条条目） |
| **YELLOW**（其它） | 其余前端/后端代码 | **5** |
| 豁免域 | `_archived` / `.bak` / `.test.` / `.spec.` / `__tests__` / `seeds/` | 43 行 / 17 文件（仅计数） |
| 注释/字符串中提及（非违规） | 位于注释或字符串文本内，不产生运行期伪数据 | 60 |
| **规则 B 命中文件数** | 有路由但全文无 `dataSource` | **5** |
| **规则 C 命中（数值兜底）** | `backend/src/api/**` 内代码出现 `?? 0` / `?? -1` | **182** |
| 豁免台账规模 | allowlist 条目数（未命中 0 条） | 4 |

## 规则 A 明细

### RED 域（供数路径）

| 路径:行 | 行内容（截断 120 字符） | 豁免状态 |
|---|---|---|
| `backend/src/api/user.ts:466` | `const userId = `user_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;` | 豁免 `AL-001` |
| `backend/src/api/user.ts:720` | `id: `action_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,` | 豁免 `AL-002` |
| `backend/src/services/logger.ts:242` | `const requestId = req.headers['x-request-id'] || `req_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;` | 豁免 `AL-004` |
| `backend/src/services/notification/service.ts:364` | `return `notif_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;` | 豁免 `AL-007` |

### YELLOW 域（非供数路径，待评估）

| 路径:行 | 行内容（截断 120 字符） |
|---|---|
| `backend/src/middleware/securityHeaders.ts:144` | `return `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;` |
| `frontend/src/components/Common/UnifiedErrorBoundary.tsx:263` | `return `error_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;` |
| `frontend/src/utils/analytics.ts:240` | `return `session_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;` |
| `frontend/src/utils/knowledgeStore.ts:84` | `id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6),` |
| `frontend/src/utils/webVitals.ts:63` | `return `${Date.now()}-${Math.random().toString(36).substring(2, 9)}`;` |

### 豁免域（仅计数，不逐行列出）

| 文件 | 命中行数 |
|---|---|
| `backend/src/__tests__/backtestProper.test.ts` | 8 |
| `backend/src/__tests__/futureValueEngine.test.ts` | 1 |
| `backend/src/__tests__/indicators.test.ts` | 4 |
| `backend/src/__tests__/momentumDivergenceEngine.test.ts` | 2 |
| `backend/src/__tests__/priorityRouter.test.ts` | 1 |
| `backend/src/__tests__/wsPushEngine.test.ts` | 1 |
| `frontend/src/__tests__/correlationEngine.test.ts` | 3 |
| `frontend/src/__tests__/eventCalendarEngine.test.ts` | 1 |
| `frontend/src/__tests__/factorICEngine.test.ts` | 1 |
| `frontend/src/__tests__/factorMiningEngine.test.ts` | 4 |
| `frontend/src/__tests__/macroCalendarEngine.test.ts` | 1 |
| `frontend/src/__tests__/quantFactorBacktestEngine.test.ts` | 2 |
| `frontend/src/__tests__/sectorMomentumRotationEngine.test.ts` | 5 |
| `frontend/src/__tests__/sectorRotationEngine.test.ts` | 2 |
| `frontend/src/__tests__/sectorRotationV2Engine.test.ts` | 4 |
| `frontend/src/__tests__/tailRiskEngine.test.ts` | 2 |
| `frontend/src/__tests__/webVitals.test.ts` | 1 |

### 注释 / 字符串文本中提及（非违规，仅供参考）

| 路径:行 | 类型 | 行内容（截断 120 字符） |
|---|---|---|
| `backend/src/__tests__/ai-analysis.test.ts:10` | 注释 | `* - 严禁任何路径出现 Math.random 伪造（路由文件已去除此类逻辑）。` |
| `backend/src/__tests__/ai-analysis.test.ts:357` | 字符串 | `it('api/ai-analysis.ts 文件零 Math.random 残留', async () => {` |
| `backend/src/__tests__/ai-analysis.test.ts:364` | 字符串 | `expect(file).not.toContain('Math.random');` |
| `backend/src/__tests__/ai-analysis.test.ts:367` | 字符串 | `it('utils/aiAnalysis.ts 文件零 Math.random 残留', async () => {` |
| `backend/src/__tests__/ai-analysis.test.ts:374` | 字符串 | `expect(file).not.toContain('Math.random');` |
| `backend/src/__tests__/aiAnalysisExtended.test.ts:12` | 注释 | `// 构造一批真实风格的测试股票数据（无 Math.random），供批量分析函数使用` |
| `backend/src/__tests__/aiAnalysisExtended.test.ts:249` | 字符串 | `it('capitalInflow 应诚实为 0（无真实资金流源，不 Math.random 伪造）', () => {` |
| `backend/src/__tests__/blockTradesDataService.test.ts:4` | 注释 | `* 约定：大宗交易不再包含任何硬编码种子 / Math.random 伪造数据。` |
| `backend/src/__tests__/etf.test.ts:8` | 注释 | `* - 全程不调用 Math.random（避免回归到旧版净值模拟）。` |
| `backend/src/__tests__/etf.test.ts:97` | 注释 | `// 不含 Math.random 伪造字段` |
| `backend/src/__tests__/etf.test.ts:197` | 字符串 | `it('真实源可用时返回真实净值历史（非 Math.random 模拟）', async () => {` |
| `backend/src/__tests__/etf.test.ts:210` | 注释 | `// 净值应为固定真实值，不应每次调用都变化（即非 Math.random）` |
| `backend/src/__tests__/etf.test.ts:271` | 字符串 | `describe('Math.random 回归守卫', () => {` |
| `backend/src/__tests__/etf.test.ts:272` | 字符串 | `it('整个 ETF 路由响应中不应出现 Math.random 伪造的随机净值', async () => {` |
| `backend/src/__tests__/etf.test.ts:273` | 注释 | `// 监视 Math.random，确保路由处理过程中未被调用` |
| `backend/src/__tests__/fabricatedEndpointsRemoved.test.ts:6` | 注释 | `* 绝不允许用 Math.random / 字符码算术 / 静态常量冒充真实行情。**` |
| `backend/src/__tests__/financialsHonestData.test.ts:5` | 注释 | `* - financials 路由与服务不得使用 Math.random / 硬编码伪造财务数据；` |
| `backend/src/__tests__/financialsHonestData.test.ts:20` | 注释 | `// ==================== 诚实数据红线：源文件不得包含 Math.random ====================` |
| `backend/src/__tests__/financialsHonestData.test.ts:28` | 字符串 | `it(`${f.split('/').pop()} 不含 Math.random 伪造`, () => {` |
| `backend/src/__tests__/financialsHonestData.test.ts:30` | 字符串 | `expect(src).not.toContain('Math.random');` |
| `backend/src/__tests__/financialsHonestData.test.ts:138` | 字符串 | `it('真实源可用时返回汇总 + indicators（含真实 revenueGrowth/profitGrowth，非 Math.random）', async () => {` |
| `backend/src/__tests__/financialsHonestData.test.ts:193` | 字符串 | `it('metric=roa 时结合资产负债表真实计算（不调用 Math.random）', async () => {` |
| `backend/src/__tests__/healthHonestDegradation.test.ts:10` | 注释 | `* `dbType`，致使「PG 不可用 → 后端静默供给 5541 只 Math.random 伪造行情」` |
| `backend/src/__tests__/helpers/deterministicUpstream.ts:19` | 注释 | `* 不含 Date.now() / Math.random()。` |
| `backend/src/__tests__/helpers/deterministicUpstream.ts:26` | 注释 | `// ==================== 确定性伪随机（种子化，非 Math.random） ====================` |
| `backend/src/__tests__/indicatorsAPI.test.ts:17` | 注释 | `* 数据全部确定性构造（无 Math.random）：旧文件用随机游走生成 K 线，断言无法复现，已替换为固定波形。` |
| `backend/src/__tests__/klineDataService.test.ts:5` | 注释 | `* 绝不包含任何 Math.random / 硬编码假 K 线。` |
| `backend/src/__tests__/memoryDbHonestEmpty.test.ts:9` | 注释 | `* 来自 clair-worker/all_stocks_compact.json）。OHLCV / 估值全部是 Math.random 伪造，` |
| `backend/src/__tests__/memoryDbHonestEmpty.test.ts:105` | 注释 | `/** 由 Math.random 伪造的行情字段名 —— R3：这些字段的值绝不能是数字（含 0） */` |
| `backend/src/__tests__/technicalIndicatorsAdvanced.test.ts:10` | 注释 | `* - 原用例中的 Math.random 随机价格全部换成确定性序列（仓库红线：测试数据禁止随机）` |
| `backend/src/__tests__/technicalIndicatorsAdvanced.test.ts:122` | 注释 | `// 确定性微幅波动序列，替代原 Math.random（仓库红线）` |
| `backend/src/__tests__/technicalIndicatorsAdvanced.test.ts:176` | 注释 | `// 确定性序列替代原 Math.random：平稳 ±0.1 vs 剧烈 ±10` |
| `backend/src/__tests__/technicalIndicatorsAdvanced.test.ts:216` | 注释 | `// 确定性序列替代原 Math.random（仓库红线）` |
| `backend/src/__tests__/topTraders.test.ts:10` | 注释 | `* 说明：本文件替换了原先基于 Math.random 的「伪数据生成器」测试。` |
| `backend/src/api/etf.ts:4` | 注释 | `* - 单位净值(NAV) 与净值历史：东方财富 fundf10 lsjz（免 key），替换原 Math.random 模拟` |
| `backend/src/api/etf.ts:193` | 注释 | `* 获取 ETF 净值历史（真实源，替换原 Math.random 模拟）` |
| `backend/src/api/eventCalendar.ts:18` | 注释 | `* - 现有 lockup-shares 接口为 Math.random 伪数据，按红线剔除，真实解禁源待接入。` |
| `backend/src/api/lockup-shares.ts:4` | 注释 | `* 红线：本文件内 **严禁出现 Math.random**（backend/src/api/ 属诚实门禁 RED 域）。` |
| `backend/src/api/margin.ts:30` | 注释 | `* 【历史沿革】本文件原实现为 100% `Math.random` 伪数据（红线违规），已被整体移除；` |
| `backend/src/api/margin.ts:100` | 注释 | `// 所有端点数值字段一律 null、列表一律 []，绝无 0 值顶替、绝无 Math.random。` |
| `backend/src/api/northBound.ts:77` | 注释 | `* - 本文件内 **严禁出现 Math.random**。` |
| `backend/src/api/topTraders.ts:4` | 注释 | `* 背景：原实现位于 `backend/src/api/_archived/top-traders.ts`，为 100% Math.random 伪数据` |
| `backend/src/api/topTraders.ts:19` | 注释 | `* - 本文件内 **严禁出现 Math.random**（backend/src/api/ 属诚实门禁 RED 域）。` |
| `backend/src/api/watchlist.ts:510` | 注释 | `// 随机后缀用 crypto（不用 Math.random：供数路径禁 Math.random，见 honesty-scan 规则 A），避免同毫秒创建撞主键` |
| `backend/src/api/watchlist.ts:510` | 注释 | `// 随机后缀用 crypto（不用 Math.random：供数路径禁 Math.random，见 honesty-scan 规则 A），避免同毫秒创建撞主键` |
| `backend/src/app.ts:441` | 注释 | `// R0'-9 已删除 Math.random 伪造生成器，故此处不再存在「对外供给伪造行情」的语义。` |
| `backend/src/db/FabricatedDataRefusedError.ts:5` | 注释 | `* 内存库 (InMemoryDatabase) 曾用 `Math.random()` 伪造 OHLCV / 涨跌幅 / 成交额 /` |
| `backend/src/db/InMemoryDatabase.ts:241` | 注释 | `* R0′-9 已删除 Math.random 伪行情生成器（原 `generateQuotes` / `generatePrice`），` |
| `backend/src/db/InMemoryDatabase.ts:320` | 注释 | `// 行情/估值一律不生成（R0′-9 已删除 Math.random 伪造生成器），读取方只会得到诚实空态。` |
| `backend/src/db/InMemoryDatabase.ts:323` | 字符串 | ``（symbol/name/market/industry）；不生成任何行情/估值（Math.random 伪造生成器已移除），` +` |
| `backend/src/db/dbFactory.ts:71` | 注释 | `* ⚠️ 内存库已**不再生成**任何行情/估值（R0′-9 已删除 Math.random 伪造生成器），` |
| `backend/src/services/aiDiagnosisEngine.ts:4` | 注释 | `* 替换原 ai-stock-selection.ts 中基于 Math.random 的伪随机评分。` |
| `backend/src/services/etfDataService.ts:328` | 注释 | `* 获取 ETF 净值历史（真实源，替换原 Math.random 模拟）` |
| `backend/src/services/fundFlowProviders.ts:51` | 注释 | `// ============ 确定性随机：FNV-1a + LCG（禁用 Math.random） ============` |
| `backend/src/services/fundFlowProviders.ts:532` | 注释 | `/** 导出 DemoProvider 实例工厂，供 api 层复用其确定性历史生成（替代 Math.random mock） */` |
| `frontend/src/__tests__/correlationEngine.test.ts:188` | 字符串 | `it('同一相关系数矩阵两次调用应给出相同的特征值与解释方差（禁 Math.random 初始化）', () => {` |
| `frontend/src/services/reviewSnapshot.ts:14` | 注释 | `* 3. 不使用 Math.random()。快照 id 用 crypto.randomUUID()，不可用时退化为` |
| `frontend/src/utils/correlationEngine.ts:224` | 注释 | `// 确定性洗牌式取窗：同一输入必须给出同一稳定性结论（禁 Math.random）` |
| `frontend/src/utils/correlationEngine.ts:278` | 注释 | `// 确定性初始向量：PCA 结果不得随刷新变化（禁 Math.random）` |
| `frontend/src/utils/demoData.ts:124` | 注释 | `* 原实现用 Math.random() 生成成交量/PE/PB：演示数据每次刷新都在变，` |

## 豁免台账（allowlist）

- version：1　updatedAt：2026-12-16
- 共 4 条；未命中 0 条。

### 按类别分组计数

| category | 条目数 |
|---|---:|
| `id-generation` | 4 |
| `stochastic-algorithm` | 0 |
| `behavioral-random` | 0 |
| `unwired-module` | 0 |
| `acknowledged-debt` | 0 |

### 明细

| 豁免ID | category | 路径 | match | 到期日期(expiresAt) | clearingTicket | 状态 |
|---|---|---|---|---|---|---|
| `AL-001` | `id-generation` | `backend/src/api/user.ts` | `user_${Date.now()}_` | 2027-03-20 | — | 生效中 |
| `AL-002` | `id-generation` | `backend/src/api/user.ts` | `action_${Date.now()}_` | 2027-03-20 | — | 生效中 |
| `AL-004` | `id-generation` | `backend/src/services/logger.ts` | `req_${Date.now()}_` | 2027-03-20 | — | 生效中 |
| `AL-007` | `id-generation` | `backend/src/services/notification/service.ts` | `notif_${Date.now()}_` | 2027-03-20 | — | 生效中 |

## 规则 B 明细（backend/src/api/*.ts）

| 文件 | 路由数 N | dataSource 次数 M | 标记 |
|---|---:|---:|---|
| `backend/src/api/advanced-screener.ts` | 5 | 13 |  |
| `backend/src/api/ai-analysis.ts` | 6 | 5 |  |
| `backend/src/api/ai-chat.ts` | 10 | 38 |  |
| `backend/src/api/ai-filter.ts` | 1 | 5 |  |
| `backend/src/api/ai-gems.ts` | 1 | 9 |  |
| `backend/src/api/ai-investment-note.ts` | 1 | 0 | `CONTRACT-MISSING` |
| `backend/src/api/ai-market-pulse.ts` | 1 | 9 |  |
| `backend/src/api/ai-stock-selection.ts` | 4 | 2 |  |
| `backend/src/api/ai-strategy.ts` | 2 | 13 |  |
| `backend/src/api/alerts.ts` | 9 | 10 |  |
| `backend/src/api/analytics.ts` | 5 | 1 |  |
| `backend/src/api/api-docs.ts` | 0 | 0 |  |
| `backend/src/api/backtest-routes.ts` | 3 | 13 |  |
| `backend/src/api/block-trades.ts` | 3 | 6 |  |
| `backend/src/api/breadth.ts` | 5 | 12 |  |
| `backend/src/api/daily-briefing.ts` | 1 | 0 | `CONTRACT-MISSING` |
| `backend/src/api/divergence.ts` | 4 | 1 |  |
| `backend/src/api/etf.ts` | 4 | 13 |  |
| `backend/src/api/eventCalendar.ts` | 1 | 5 |  |
| `backend/src/api/factors.ts` | 1 | 2 |  |
| `backend/src/api/financials.ts` | 6 | 12 |  |
| `backend/src/api/fund-flow.ts` | 6 | 60 |  |
| `backend/src/api/history.ts` | 2 | 4 |  |
| `backend/src/api/hkConnect.ts` | 2 | 4 |  |
| `backend/src/api/indicators.ts` | 6 | 13 |  |
| `backend/src/api/industries.ts` | 6 | 9 |  |
| `backend/src/api/industry-alerts.ts` | 1 | 0 | `CONTRACT-MISSING` |
| `backend/src/api/industryChain.ts` | 8 | 7 |  |
| `backend/src/api/industryChainConcepts.ts` | 0 | 0 |  |
| `backend/src/api/industryChainFilters.ts` | 0 | 0 |  |
| `backend/src/api/lockup-shares.ts` | 3 | 8 |  |
| `backend/src/api/macro.ts` | 1 | 6 |  |
| `backend/src/api/margin.ts` | 4 | 5 |  |
| `backend/src/api/market.ts` | 5 | 4 |  |
| `backend/src/api/multi-signal.ts` | 2 | 2 |  |
| `backend/src/api/news.ts` | 8 | 21 |  |
| `backend/src/api/northBound.ts` | 1 | 8 |  |
| `backend/src/api/notifications.ts` | 11 | 7 |  |
| `backend/src/api/performance.ts` | 7 | 3 |  |
| `backend/src/api/portfolio.ts` | 7 | 4 |  |
| `backend/src/api/risk-center.ts` | 1 | 9 |  |
| `backend/src/api/screener.ts` | 7 | 14 |  |
| `backend/src/api/sector-analysis.ts` | 2 | 10 |  |
| `backend/src/api/sector-multidim-v2.ts` | 1 | 1 |  |
| `backend/src/api/sector-multidim-v3.ts` | 2 | 0 | `CONTRACT-MISSING` |
| `backend/src/api/sector-multidim.ts` | 1 | 1 |  |
| `backend/src/api/sectors.ts` | 6 | 15 |  |
| `backend/src/api/social.ts` | 10 | 8 |  |
| `backend/src/api/stock-compare.ts` | 2 | 9 |  |
| `backend/src/api/stock.ts` | 14 | 4 |  |
| `backend/src/api/strategy-templates.ts` | 8 | 3 |  |
| `backend/src/api/topTraders.ts` | 4 | 13 |  |
| `backend/src/api/user.ts` | 7 | 7 |  |
| `backend/src/api/valuation.ts` | 1 | 0 | `CONTRACT-MISSING` |
| `backend/src/api/watchlist.ts` | 7 | 5 |  |

> 注意：规则 B 必有误报（纯鉴权 / 健康检查 / meta / docs 端点本就不供数），第一版**只列不判死**，供主理人建白名单。
> 已知覆盖边界：本规则仅统计 `router.(get|post|put|delete)(` 前缀，**不涵盖** `app.get` / `router.use` / `router.route` 等其它挂载写法（可能漏计）。

## 规则 C 明细（backend/src/api/** 数值兜底）

> 判据：代码位置出现 `?? 0` / `?? -1`（注释、字符串示例不算）。**棘轮门禁**：存量按 file+行文本记入 `scripts/guard/rulec-baseline.json` 放行，**新增命中 --strict 即阻断**；修掉存量后必须 `--update-rulec-baseline` 收缩，否则「基线失效」也阻断。

| 路径:行 | 行内容（截断 120 字符） |
|---|---|
| `backend/src/api/advanced-screener.ts:809` | `totalConditions: groups.reduce((sum, g) => sum + (g.conditions?.length || 0), 0),` |
| `backend/src/api/ai-analysis.ts:252` | `bucket.volumes.push(numOrNull(r.volume) ?? 0);` |
| `backend/src/api/ai-chat.ts:629` | `const risingStocks = hasMarketData ? Number(marketSummary.risingStocks) || 0 : null;` |
| `backend/src/api/ai-chat.ts:630` | `const fallingStocks = hasMarketData ? Number(marketSummary.fallingStocks) || 0 : null;` |
| `backend/src/api/ai-chat.ts:631` | `const unchangedStocks = hasMarketData ? Number(marketSummary.unchangedStocks) || 0 : null;` |
| `backend/src/api/ai-chat.ts:635` | `const totalTurnover = hasMarketData ? Number(marketSummary.totalTurnover) || 0 : null;` |
| `backend/src/api/ai-chat.ts:642` | `const hotSectors = hasSectorData ? sectorScores.filter((s: any) => (s.limit_up_count || 0) >= 2) : [];` |
| `backend/src/api/ai-chat.ts:649` | `? enhancedSectors.reduce((sum: number, s: any) => sum + (Number(s.limit_up_count) || 0), 0)` |
| `backend/src/api/ai-chat.ts:887` | `- 总交易次数: ${stats?.totalTrades || 0}` |
| `backend/src/api/ai-chat.ts:888` | `- 胜率: ${stats?.winRate || 0}%` |
| `backend/src/api/ai-chat.ts:889` | `- 平均持仓天数: ${stats?.avgHoldingDays || 0}` |
| `backend/src/api/ai-chat.ts:890` | `- 总收益率: ${stats?.totalReturn || 0}%` |
| `backend/src/api/ai-chat.ts:891` | `- 最大回撤: ${stats?.maxDrawdown || 0}%` |
| `backend/src/api/ai-gems.ts:89` | `sectorScores.set(s.industry, Number(s.score) || 0);` |
| `backend/src/api/ai-gems.ts:126` | `const changePercent = Number(s.change_percent) || 0;` |
| `backend/src/api/ai-gems.ts:127` | `const turnoverRate = Number(s.turnover_rate) || 0;` |
| `backend/src/api/ai-gems.ts:128` | `const marketCap = Number(s.market_cap) || 0;` |
| `backend/src/api/ai-gems.ts:160` | `price: Number(s.price) || 0,` |
| `backend/src/api/ai-investment-note.ts:73` | `const change = Number(s.change_percent) || 0;` |
| `backend/src/api/ai-investment-note.ts:74` | `const cap = Number(s.market_cap) || 0;` |
| `backend/src/api/ai-investment-note.ts:111` | `avgChange: (withQuote.reduce((sum: number, s: any) => sum + (Number(s.change_percent) || 0), 0) / withQuote.length).toFi…` |
| `backend/src/api/ai-market-pulse.ts:281` | `const rising = hasMarketData ? Number(summary.risingStocks) || 0 : null;` |
| `backend/src/api/ai-market-pulse.ts:282` | `const falling = hasMarketData ? Number(summary.fallingStocks) || 0 : null;` |
| `backend/src/api/ai-market-pulse.ts:283` | `const limitUp = hasMarketData ? Number(summary.limitUpCount) || 0 : null;` |
| `backend/src/api/ai-strategy.ts:342` | `const totalStocks = parseInt(stats.total_stocks) || 0;` |
| `backend/src/api/alerts.ts:590` | `alert.triggerCount = (alert.triggerCount || 0) + 1;` |
| `backend/src/api/alerts.ts:694` | `const total = quotes.reduce((sum: number, q: DailyQuote) => sum + (q.volume || 0), 0);` |
| `backend/src/api/analytics.ts:87` | `eventCounts[event.name] = (eventCounts[event.name] || 0) + 1;` |
| `backend/src/api/analytics.ts:98` | `pageCounts[event.properties.path] = (pageCounts[event.properties.path] || 0) + 1;` |
| `backend/src/api/analytics.ts:238` | `return sorted[index] || 0;` |
| `backend/src/api/api-docs.ts:40` | `methodCounts[method.toUpperCase()] = (methodCounts[method.toUpperCase()] || 0) + 1;` |
| `backend/src/api/backtest-routes.ts:222` | `?? 0,` |
| `backend/src/api/backtest-routes.ts:355` | `(req.body as { initialCapital?: unknown }).initialCapital ?? 0,` |
| `backend/src/api/block-trades.ts:191` | `if (t.buyer) buyerCount[t.buyer] = (buyerCount[t.buyer] || 0) + 1;` |
| `backend/src/api/daily-briefing.ts:86` | `totalStocks: breadth?.total || 0,` |
| `backend/src/api/daily-briefing.ts:87` | `upCount: parseInt(breadth?.up_count) || 0,` |
| `backend/src/api/daily-briefing.ts:88` | `downCount: parseInt(breadth?.down_count) || 0,` |
| `backend/src/api/daily-briefing.ts:89` | `limitUp: parseInt(breadth?.limit_up) || 0,` |
| `backend/src/api/daily-briefing.ts:90` | `limitDown: parseInt(breadth?.limit_down) || 0,` |
| `backend/src/api/daily-briefing.ts:91` | `avgChange: parseFloat(breadth?.avg_change) || 0,` |
| `backend/src/api/daily-briefing.ts:92` | `maxChange: parseFloat(breadth?.max_change) || 0,` |
| `backend/src/api/daily-briefing.ts:93` | `minChange: parseFloat(breadth?.min_change) || 0,` |
| `backend/src/api/daily-briefing.ts:102` | `changePercent: parseFloat(s.change_percent) || 0,` |
| `backend/src/api/daily-briefing.ts:103` | `closePrice: parseFloat(s.close_price) || 0,` |
| `backend/src/api/daily-briefing.ts:108` | `changePercent: parseFloat(s.change_percent) || 0,` |
| `backend/src/api/daily-briefing.ts:109` | `closePrice: parseFloat(s.close_price) || 0,` |
| `backend/src/api/daily-briefing.ts:114` | `changePercent: parseFloat(s.change_percent) || 0,` |
| `backend/src/api/daily-briefing.ts:115` | `closePrice: parseFloat(s.close_price) || 0,` |
| `backend/src/api/daily-briefing.ts:116` | `turnover: parseFloat(s.turnover) || 0,` |
| `backend/src/api/daily-briefing.ts:136` | `const upCount = parseInt(breadth?.up_count) || 0;` |
| `backend/src/api/daily-briefing.ts:137` | `const downCount = parseInt(breadth?.down_count) || 0;` |
| `backend/src/api/daily-briefing.ts:139` | `const avgChange = parseFloat(breadth?.avg_change) || 0;` |
| `backend/src/api/daily-briefing.ts:140` | `const limitUp = parseInt(breadth?.limit_up) || 0;` |
| `backend/src/api/daily-briefing.ts:141` | `const limitDown = parseInt(breadth?.limit_down) || 0;` |
| `backend/src/api/etf.ts:95` | `const av = (a[sortKey] as number) ?? 0;` |
| `backend/src/api/etf.ts:96` | `const bv = (b[sortKey] as number) ?? 0;` |
| `backend/src/api/history.ts:21` | `const offset = parseInt(req.query.offset as string) || 0;` |
| `backend/src/api/history.ts:114` | `stocks_with_history = Number(result?.stocks_with_history || 0);` |
| `backend/src/api/history.ts:115` | `total_records = Number(result?.total_records || 0);` |
| `backend/src/api/industries.ts:153` | `parentChange: Number(s.avg_change_percent || 0),` |
| `backend/src/api/industry-alerts.ts:67` | `const changes = rows.map((r: any) => Number(r.change_percent) || 0);` |
| `backend/src/api/industry-alerts.ts:68` | `const turnovers = rows.map((r: any) => Number(r.turnover) || 0);` |
| `backend/src/api/industry-alerts.ts:81` | `const change = Number(row.change_percent) || 0;` |
| `backend/src/api/industry-alerts.ts:142` | `return (sev[b.severity] || 0) - (sev[a.severity] || 0);` |
| `backend/src/api/industry-alerts.ts:142` | `return (sev[b.severity] || 0) - (sev[a.severity] || 0);` |
| `backend/src/api/industryChain.ts:94` | `if ((filter.nameKeywords?.length ?? 0) > 0) {` |
| `backend/src/api/industryChain.ts:103` | `if ((filter.excludeKeywords?.length ?? 0) > 0) {` |
| `backend/src/api/industryChain.ts:1623` | `const aVal = (a as any)[sortBy as string] || 0;` |
| `backend/src/api/industryChain.ts:1624` | `const bVal = (b as any)[sortBy as string] || 0;` |
| `backend/src/api/macro.ts:189` | `const rising = Number(summary.risingStocks) || 0;` |
| `backend/src/api/macro.ts:190` | `const falling = Number(summary.fallingStocks) || 0;` |
| `backend/src/api/macro.ts:191` | `const unchanged = Number(summary.unchangedStocks) || 0;` |
| `backend/src/api/macro.ts:222` | `(s: number, x: any) => s + (Number(x.limit_up_count) || 0),` |
| `backend/src/api/macro.ts:226` | `sectors.reduce((s: number, x: any) => s + Number(x.avg_change_percent || 0), 0) /` |
| `backend/src/api/macro.ts:238` | `deltaText: `覆盖 ${sectors.filter((s: any) => (s.limit_up_count || 0) > 0).length} 板块`,` |
| `backend/src/api/macro.ts:275` | `const turnover = Number(summary.totalTurnover) || 0;` |
| `backend/src/api/news.ts:296` | `categories[n.category] = (categories[n.category] || 0) + 1;` |
| `backend/src/api/news.ts:303` | `tagCount.set(tag, (tagCount.get(tag) || 0) + 1);` |
| `backend/src/api/northBound.ts:274` | `out.sort((a, b) => (b.holdMarketCap ?? -1) - (a.holdMarketCap ?? -1));` |
| `backend/src/api/northBound.ts:274` | `out.sort((a, b) => (b.holdMarketCap ?? -1) - (a.holdMarketCap ?? -1));` |
| `backend/src/api/sector-analysis.ts:187` | `const cap = (r: any) => num(r.latestQuote?.marketCap) ?? 0;` |
| `backend/src/api/sector-analysis.ts:236` | `const stockCount = val?.stockCount ?? members.length ?? 0;` |
| `backend/src/api/sector-analysis.ts:404` | `peBuckets.set(key, (peBuckets.get(key) ?? 0) + 1);` |
| `backend/src/api/sector-analysis.ts:437` | `.filter((r) => (peBuckets.get(r) ?? 0) > 0)` |
| `backend/src/api/sector-multidim-v2.ts:631` | `const limitUpCount = parseInt(String(limitUpResult.rows[0]?.limit_up_count || 0), 10);` |
| `backend/src/api/sector-multidim-v3.ts:601` | `const limitUpCount = parseInt(String(limitUpResult.rows[0]?.limit_up_count || 0), 10);` |
| `backend/src/api/sectors.ts:73` | `const aVal = (a[sortBy] as number) ?? 0;` |
| `backend/src/api/sectors.ts:74` | `const bVal = (b[sortBy] as number) ?? 0;` |
| `backend/src/api/sectors.ts:136` | `? ((b.avg_change_percent as number) ?? 0) - ((a.avg_change_percent as number) ?? 0)` |
| `backend/src/api/sectors.ts:136` | `? ((b.avg_change_percent as number) ?? 0) - ((a.avg_change_percent as number) ?? 0)` |
| `backend/src/api/sectors.ts:137` | `: ((a.avg_change_percent as number) ?? 0) - ((b.avg_change_percent as number) ?? 0)` |
| `backend/src/api/sectors.ts:137` | `: ((a.avg_change_percent as number) ?? 0) - ((b.avg_change_percent as number) ?? 0)` |
| `backend/src/api/stock.ts:602` | `closePrice: parseFloat(parts[3]) || 0,` |
| `backend/src/api/stock.ts:603` | `openPrice: parseFloat(parts[5]) || 0,` |
| `backend/src/api/stock.ts:604` | `highPrice: parseFloat(parts[33]) || 0,` |
| `backend/src/api/stock.ts:605` | `lowPrice: parseFloat(parts[34]) || 0,` |
| `backend/src/api/stock.ts:606` | `changePercent: parseFloat(parts[32]) || 0,` |
| `backend/src/api/stock.ts:607` | `volume: parseInt(parts[6]) || 0,` |
| `backend/src/api/stock.ts:608` | `turnover: (parseInt(parts[37]) || 0) * WAN_TO_YUAN,` |
| `backend/src/api/stock.ts:750` | `const quotesToday = Number(todayRow?.cnt || 0);` |
| `backend/src/api/stock.ts:757` | `const stockCount = Number(stockRow?.cnt || 0);` |
| `clair-worker/worker.js:1221` | `const total = (d && d.data && d.data.total) || 0;` |
| `clair-worker/worker.js:1235` | `const up = Number(r.f104) || 0, down = Number(r.f105) || 0;` |
| `clair-worker/worker.js:1235` | `const up = Number(r.f104) || 0, down = Number(r.f105) || 0;` |
| `clair-worker/worker.js:1237` | `const avgChg = Number(r.f3) || 0;` |
| `clair-worker/worker.js:1238` | `const turnover = Number(r.f6) || 0;` |
| `clair-worker/worker.js:1299` | `.sort((a, b) => (b.latestQuote?.changePercent || 0) - (a.latestQuote?.changePercent || 0));` |
| `clair-worker/worker.js:1299` | `.sort((a, b) => (b.latestQuote?.changePercent || 0) - (a.latestQuote?.changePercent || 0));` |
| `clair-worker/worker.js:2514` | `openPrice: parseFloat(d[1]) || 0,` |
| `clair-worker/worker.js:2515` | `closePrice: parseFloat(d[2]) || 0,` |
| `clair-worker/worker.js:2516` | `highPrice: parseFloat(d[3]) || 0,` |
| `clair-worker/worker.js:2517` | `lowPrice: parseFloat(d[4]) || 0,` |
| `clair-worker/worker.js:2518` | `volume: parseFloat(d[5]) || 0,` |
| `clair-worker/worker.js:2545` | `openPrice: parseFloat(d.open) || 0,` |
| `clair-worker/worker.js:2546` | `highPrice: parseFloat(d.high) || 0,` |
| `clair-worker/worker.js:2547` | `lowPrice: parseFloat(d.low) || 0,` |
| `clair-worker/worker.js:2548` | `closePrice: parseFloat(d.close) || 0,` |
| `clair-worker/worker.js:2549` | `volume: parseFloat(d.volume) || 0,` |
| `clair-worker/worker.js:2579` | `openPrice: parseFloat(p[1]) || 0,` |
| `clair-worker/worker.js:2580` | `closePrice: parseFloat(p[2]) || 0,` |
| `clair-worker/worker.js:2581` | `highPrice: parseFloat(p[3]) || 0,` |
| `clair-worker/worker.js:2582` | `lowPrice: parseFloat(p[4]) || 0,` |
| `clair-worker/worker.js:2583` | `volume: parseFloat(p[5]) || 0,` |
| `clair-worker/worker.js:2584` | `turnover: parseFloat(p[6]) || 0,` |
| `clair-worker/worker.js:2652` | `turnover: r.turnover || 0,` |
| `clair-worker/worker.js:2744` | `volume: r.volume || 0,` |
| `clair-worker/worker.js:2981` | `closePrice = parseFloat(parts[3]) || 0;` |
| `clair-worker/worker.js:2982` | `changePercent = parseFloat(parts[32]) || 0;` |
| `clair-worker/worker.js:2983` | `volume = parseInt(parts[6]) || 0;` |
| `clair-worker/worker.js:2984` | `turnover = (parseFloat(parts[37]) || 0) * 10000; // 万元→元` |
| `clair-worker/worker.js:2985` | `highPrice = parseFloat(parts[33]) || 0;` |
| `clair-worker/worker.js:2986` | `lowPrice = parseFloat(parts[34]) || 0;` |
| `clair-worker/worker.js:2987` | `openPrice = parseFloat(parts[5]) || 0;` |
| `clair-worker/worker.js:3313` | `price = parseFloat(parts[3]) || 0;` |
| `clair-worker/worker.js:3314` | `changePercent = parseFloat(parts[32]) || 0;` |
| `clair-worker/worker.js:3786` | `items.forEach(i => { dist[i.sentiment] = (dist[i.sentiment] || 0) + 1; });` |
| `clair-worker/worker.js:3903` | `items.forEach(i => { dist[i.sentiment] = (dist[i.sentiment] || 0) + 1; });` |
| `clair-worker/worker.js:4027` | `const pct = Math.abs(q.changePercent || 0);` |
| `clair-worker/worker.js:5007` | `indAgg[ind].sum += Number(q.changePercent) || 0;` |
| `clair-worker/worker.js:5045` | `const price = Number(q.price) || 0;` |
| `clair-worker/worker.js:5047` | `const changePercent = Number(q.changePercent) || 0;` |
| `clair-worker/worker.js:5048` | `const turnoverRate = Number(q.turnoverRate) || 0;` |
| `clair-worker/worker.js:5049` | `const capYi = Number(q.marketCap) || 0; // 亿元` |
| `clair-worker/worker.js:5316` | `const price = Number(q.price) || 0;` |
| `clair-worker/worker.js:5318` | `const cp = Number(q.changePercent) || 0;` |
| `clair-worker/worker.js:5320` | `const cap = Number(q.marketCap) || 0;` |
| `clair-worker/worker.js:5321` | `const tr = Number(q.turnoverRate) || 0;` |
| `clair-worker/worker.js:5343` | `volume: q.volume || 0, marketCap: capR, market_cap: capR,` |
| `clair-worker/worker.js:5391` | `const fmtPerf = (p) => p ? `${p.name || ''}(${p.symbol || ''}) ${Number(p.changePct) >= 0 ? '+' : ''}${Number(p.changePc…` |
| `clair-worker/worker.js:5397` | `return `- ${s.name || ''}(${s.symbol || ''}) 现价${price} 涨跌${Number(cp) >= 0 ? '+' : ''}${Number(cp || 0).toFixed(2)}% 行业…` |
| `clair-worker/worker.js:5404` | `- 持仓数量: ${stats.totalStocks || 0}` |
| `clair-worker/worker.js:5405` | `- 平均涨跌幅: ${Number(stats.avgChangePct || 0).toFixed(2)}%` |
| `clair-worker/worker.js:5406` | `- 上涨家数: ${stats.upCount || 0} 下跌家数: ${stats.downCount || 0}` |
| `clair-worker/worker.js:5406` | `- 上涨家数: ${stats.upCount || 0} 下跌家数: ${stats.downCount || 0}` |
| `clair-worker/worker.js:5481` | `const cp = Number(q.changePercent || 0);` |
| `clair-worker/worker.js:5483` | `return `- ${sym}: 价格${price}, 涨跌幅${cp >= 0 ? '+' : ''}${cp.toFixed(2)}%, 换手率${Number(q.turnoverRate || 0).toFixed(2)}%`;` |
| `clair-worker/worker.js:6045` | `return [p[0], parseFloat(p[2]) || 0, parseFloat(p[6]) || parseFloat(p[5]) || 0];` |
| `clair-worker/worker.js:6045` | `return [p[0], parseFloat(p[2]) || 0, parseFloat(p[6]) || parseFloat(p[5]) || 0];` |
| `clair-worker/worker.js:6127` | `const tos = qs.map(q => q.turnover || 0).sort((a, b) => b - a);` |
| `clair-worker/worker.js:6839` | `const gross = ['r0', 'r1', 'r2', 'r3'].reduce((s, k) => s + (num(d[k + '_in']) || 0) + (num(d[k + '_out']) || 0), 0);` |
| `clair-worker/worker.js:6839` | `const gross = ['r0', 'r1', 'r2', 'r3'].reduce((s, k) => s + (num(d[k + '_in']) || 0) + (num(d[k + '_out']) || 0), 0);` |
| `clair-worker/worker.js:7113` | `changeSum += Number(chg) || 0;` |
| `clair-worker/worker.js:7459` | `changePercent: q ? +Number(q.changePercent || 0).toFixed(2) : 0,` |
| `clair-worker/worker.js:7591` | `sectors.reduce((sum, s) => sum + Number(s.avg_change_percent || 0), 0) / sectors.length;` |
| `clair-worker/worker.js:7595` | `: sectors.reduce((sum, s) => sum + (Number(s.limit_up_count) || 0), 0);` |
| `clair-worker/worker.js:7704` | `volume: numOrNull(r.DEAL_VOLUME) || 0,` |
| `clair-worker/worker.js:7705` | `amount: numOrNull(r.DEAL_AMT) || 0,` |
| `clair-worker/worker.js:7885` | `cur.buy += Number(r?.BILLBOARD_BUY_AMT) || 0;` |
| `clair-worker/worker.js:7886` | `cur.sell += Number(r?.BILLBOARD_SELL_AMT) || 0;` |
| `clair-worker/worker.js:7887` | `cur.net += Number(r?.BILLBOARD_NET_AMT) || 0;` |
| `clair-worker/worker.js:7900` | `totalBuyAmount: rows.reduce((s, r) => s + (Number(r?.BILLBOARD_BUY_AMT) || 0), 0),` |
| `clair-worker/worker.js:7901` | `totalSellAmount: rows.reduce((s, r) => s + (Number(r?.BILLBOARD_SELL_AMT) || 0), 0),` |
| `clair-worker/worker.js:7902` | `totalNetAmount: rows.reduce((s, r) => s + (Number(r?.BILLBOARD_NET_AMT) || 0), 0),` |
| `clair-worker/worker.js:7966` | `if (side === 'buy') cur.buy += Number(r?.BUY) || 0;` |
| `clair-worker/worker.js:7967` | `else cur.sell += Number(r?.SELL) || 0;` |
| `clair-worker/worker.js:8016` | `const currentFree = Number(r?.CURRENT_FREE_SHARES) || 0;` |
| `clair-worker/worker.js:8017` | `const freeAfter = Number(r?.FREE_SHARES) || 0;` |
| `clair-worker/worker.js:8029` | `unlockRatio: Math.round((Number(r?.FREE_RATIO) || 0) * 100 * 10000) / 10000,` |
| `clair-worker/worker.js:8030` | `marketValue: (Number(r?.LIFT_MARKET_CAP) || 0) * WAN_UNIT,` |
| `clair-worker/worker.js:8596` | `.map((d) => ({ tradeDate: d.day, closePrice: parseFloat(d.close) || 0 }))` |
| `clair-worker/worker.js:9111` | `const gPct = Math.max(-5, Math.min(15, growth ?? 0));` |
| `clair-worker/worker.js:9115` | `growthBasis: `净利同比 ${growth ?? 0}% 夹取于 [-5%, 15%]（${gPct}%）`,` |

---

**门禁模式**：脚本默认非阻断（exit 0）；传 `--strict` 时，存在未豁免 RED、过期豁免、规则 C 新增或规则 C 基线失效则 exit 1。
