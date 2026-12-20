# scripts/guard —— 跨端「诚实红线」门禁

> 本目录承载**后端供数路径的伪数据门禁**，与前端静态门禁 `frontend/scripts/ui-guard/**` 互补，不替代。

## 1. 这门禁要解决什么问题（背景）

项目此前只有前端静态门禁 `frontend/scripts/ui-guard/{ast-scan.mts,baseline-scan.mts}`。核验其 `lib.mts` 可知：`ROOT = frontend/`、`TSCONFIG = frontend/tsconfig.json`，**作用域硬绑在 `frontend/`**，只扫 `frontend/src` 的静态 AST / 正则（死 `useState`、未声明标识符、路由环路、NaN 渲染、维度键数量）。

它**覆盖不到**两类真实缺陷：

1. **后端供数路径的伪数据** —— 典型是 `backend/src/api/lockup-shares.ts` 曾用 `Math.random` 编造解禁日期 / 股数 / 市值 / 比例 / 股东，并经 `/lockup/calendar`、`/lockup/rank` 直接对外供数（登记为 **IP-12，P0**）。接口能通、返回结构也对，**但数值是编的** —— 前端静态门禁对此完全无感。
2. **`dataSource` 诚实降级契约缺失** —— 项目既有范式：供数端点响应必须含 `dataSource`；非 `real` 时必须带 `notes` 显性标注降级原因（参考实现 `backend/src/api/margin.ts`、`backend/src/api/screener.ts`）。缺失该契约的端点无法被机器识别为「诚实降级」，容易演化成「悄悄造假」。

本门禁就是为捕获「**接口通、数据假**」这类缺陷而装上的机器闸门。

## 2. 三条规则的判据

### 规则 A —— 分域伪数据扫描（`Math.random`）

- 扫描范围：`backend/src/**` 与 `frontend/src/**` 下的 `*.ts` / `*.tsx`。
- 检测模式：`Math.random`。
- **按路径分域**（关键：这不是"零容忍全局禁止" —— 蒙特卡洛 / 相关性 / 风险预算等计算引擎**本体就需要随机**，只是应可播种）：

| 域 | 路径判据 | 等级 |
|---|---|---|
| 豁免域 | 路径含 `_archived` / `.dead-code` / `.bak` / `.test.` / `.spec.` / `__tests__` / `seeds/` | 不报（仅计数） |
| **供数路径** | 路径含 `backend/src/api/` 或 `backend/src/services/` 或 `backend/src/db/` | **RED** |
| 其它 | 其余（前端 utils 引擎、组件等） | YELLOW |

输出每条例：`相对路径:行号` + 该行内容（截断 120 字符）。

**分域理由**：`api/`、`services/`、`db/` 是**对外供数的最近层**，此处的随机数几乎必然表现为「编造的业务数值」，是红线；而前端 `utils/` 下的引擎即便用了随机，也多为算法本体（如蒙特卡洛路径模拟），属**改进项（应可播种）而非红线**，故降为 YELLOW 待评估。

> `backend/src/db/` 于 R0′-1 A.1 依主理人裁决升为 RED：`InMemoryDatabase` 在 PG 不可用时（`dbFactory` 默认 `memory`）会为 5000+ 只股票生成**伪 K 线 + 伪估值**，且 `isMemoryMode()` 从不用于设置 `dataSource` —— 与 IP-12 同类且影响面更大。

**非代码提及感知（本实现的一个明确取舍）**：位于**注释内**或**字符串文本内**的 `Math.random` 提及（如 `* 红线：原实现全量 Math.random 伪数据，已移除`、`console.warn('...Math.random 伪造...')`）不产生任何运行期伪数据，若判为红线即为假阳性、会击穿门禁可信度。脚本用一个小状态机（`honesty-scan.mjs` 的 `computeNonCodeMask`）为每字符打掩码（0=代码 / 1=注释 / 2=字符串文本），把「非代码提及」单列一表、**不计入 RED/YELLOW 违规数**，但仍透明列出。这也是 `lockup-shares.ts:4` 归入提及表而非 RED 表的原因。

> 该掩码正确处理 **模板字符串 `${}` 插值按代码计**（否则 `` `user_${Math.random()}` `` 这类真实调用会漏报），并识别**正则字面量**（否则 `.replace(/"/g, ...)` 会让状态机失步、把后续真实调用误判为字符串文本而漏报）。

### 规则 B —— `dataSource` 契约缺失扫描

- 扫描范围：`backend/src/api/*.ts`（**仅该目录一层**）。
- 对每个文件统计：`router.(get|post|put|delete)(` 出现次数 **N**（正则），`dataSource` 出现次数 **M**。
- 判据：`N > 0 && M === 0` → 标记 **`CONTRACT-MISSING`**（列文件 + N + 说明「该文件有 N 个路由但全文无 `dataSource` 字样，疑似未遵守诚实降级契约」）。

**这条规则必有误报** —— 纯鉴权 / 健康检查 / meta / docs 端点本就不供数（如 `health.ts`）。因此第一版**只列出、不判死**，供主理人建白名单。

### 规则 C —— 数值兜底扫描（观察项，2026-11-04 新增）

- 扫描范围：`backend/src/api/**`（递归）。
- 检测模式：代码位置出现 `?? 0` / `?? -1`（注释、字符串示例不算，复用 `computeNonCodeMask` 掩码）。
- 判据来源：RSI 设计 §8（数据及时性/诚实供数）与仓库红线「禁零值顶替空态」——`?? 0` 会把「取不到」伪装成「是 0」。
- **当前状态：观察项，不阻断**。存量 35 处（2026-11-04 首次扫描）尚未分类：排序比较器/计数器/累加器属良性，响应字段默认值（如 `marketCap: q.marketCap ?? 0`）属待修。分类完成并清存量后再把规则 C 接入 `--strict` 阻断。
- 输出：报告「规则 C 明细」表 + stdout 明细；`--strict` 不会因规则 C 失败。

## 3. 为什么默认是 NON-BLOCKING（非阻断）

RED/YELLOW 的命中里混有大量**合法随机**（`requestId` 生成、`auditId` 生成等），规则 B 的 31 个命中里也难免混有非供数端点。**在白名单定稿之前直接判死，只会制造噪声、逼迫开发者用 `// eslint-disable` 式的方式绕过门禁**，反而降低真实性。因此默认**产证据**：把全部命中如实输出到 **stdout**（需要留档时才用 `--update-baseline` 落盘基线报告），退出码恒为 **0**；阻断行为由 `--strict` 显式开启。

## 4. allowlist 机制（已落地）

### 4.1 文件与 schema

`scripts/guard/allowlist.json`：

```json
{
  "version": 1,
  "updatedAt": "2026-09-21",
  "entries": [
    {
      "id": "AL-001",
      "path": "backend/src/api/user.ts",
      "match": "user_${Date.now()}_",
      "category": "id-generation",
      "reason": "请求追踪/实体 ID 生成，非供数数值",
      "clearingTicket": null,
      "expiresAt": "2027-03-20"
    }
  ]
}
```

`category` **仅允许**枚举：`id-generation` / `stochastic-algorithm` / `behavioral-random` / `unwired-module` / `acknowledged-debt`。出现枚举外类别时，该条**判为未豁免**并计入失败。

### 4.2 匹配策略（防门禁脆断）

以 **`path` + `match`（源行片段）** 为主判据，**行号只作提示、不作判据**。理由：行号随代码移动必然漂移，若按行号严格匹配，每次无关编辑都会把门禁打红，后人只会绕过它。

### 4.3 到期机制（防白名单腐烂，本机制的核心价值）

每条豁免**必须**有 `expiresAt`；**到期未清偿则该条自动转计为 RED 违规**，并在报告中单列「过期豁免」。

- `id-generation` / `stochastic-algorithm` / `behavioral-random` / `unwired-module`：给远期到期。
- `acknowledged-debt`：给 **14 天后**到期（承认欠账 + 挂倒计时，到期自动翻红逼清偿）。

### 4.4 转阻断

```bash
node scripts/guard/honesty-scan.mjs --strict   # 存在未豁免 RED 或过期豁免 → exit 1
```

默认（无参）维持 exit 0 非阻断。CI 的 `honesty-guard` job **已挂 `--strict`**，且**已转真阻断**（R0′-2.2 起摘除了 job 级 `continue-on-error`）—— 违规或过期豁免会真正拦截合并。`unit-tests` job 亦同批转为阻断级。

> ⚠️ **请勿给本 job 加回 `continue-on-error`（已核实的坑，留此记录以防后人重蹈）**：`continue-on-error: true` 会让该 job 在分支保护看来**始终是绿勾**——GitHub 认可的通过态只有 `success` / `skipped` / `neutral`，而 `continue-on-error` 正是把失败归入 `success`。因此**把本 job 设为 required check 却带着 `continue-on-error`，等于零保护**（看似有门禁、实则拦不住）。
> 本项目已于 R0′-2.2 **摘除**该字段转为真阻断。**将来若有人为"让 CI 变绿"而把它加回，等于拆掉门禁**；确需临时降级，必须写明期限与恢复工单，并在恢复时**实测一次「故意失败能否真的挡住 PR」**。

### 4.5 台账同步校验（R0′-11b，`--strict` 下生效）

**问题（已真实发生）**：本项目曾出现「只改源 `allowlist.json`、未同步派生基线 `honesty-baseline.md`」的缺陷 —— `commit 224695142` 把 db/ 十条豁免的清偿凭证由 `R0'-1b` 改为 `R0'-9`，但**已提交的基线报告里 `R0'-1b` 假凭证仍在 10 处**，直到 `commit 00bd31579` 才补齐派生产物。这类「改源忘派生」缺陷人工极易漏。

**做法（窄口径）**：`--strict` 下，把 `allowlist.json` 每条 `AL-*` 的 `expiresAt` / `clearingTicket` **渲染值**与已提交基线台账中的对应行比对，并核对**条目集合**（源有派生无 / 派生有源无），任一不一致即 **exit 1** 并打印逐条差异。

**为何不做宽口径（R0′-11c 已否决）**：曾提议「CI 断言『提交的基线 == 当前源码全量产物』（`git diff --exit-code`）」。**否决理由**：那会把一个**派生文件**升格为 CI 阻断不变量，而本项目同时确立「基线不得在源码在途时定稿」—— 两者叠加成死循环：源码未提交 → 基线不能定稿 → 基线不匹配 → CI 红 → 迫使在源码在途时定稿基线。故只做上述窄口径（也只查台账字段，不查描述性文案）。

## 5. 运行方式

```bash
# 必须从仓库根执行
node scripts/guard/honesty-scan.mjs                     # 非阻断，exit 0；**只写 stdout，不写任何文件**
node scripts/guard/honesty-scan.mjs --strict            # 未豁免 RED / 过期豁免 / 台账不同步 → exit 1
node scripts/guard/honesty-scan.mjs --update-baseline   # 额外把报告覆盖写入受控基线文件（显式 opt-in）
# 或
npm run guard:honesty                                   # 等价于无参调用
```

- 产物：默认**不写任何文件**；仅 `--update-baseline` 时写 `scripts/guard/honesty-baseline.md`（**幂等覆盖写，不追加**）。
  —— R0′-11a 起写入改为 opt-in：此前每次运行都重写该受控文件，导致工作树频繁变脏、且并发运行会互相覆盖。
- 依赖：**零外部依赖**，纯 Node ESM，仅用内置 `node:fs` / `node:path` / `node:url`。
- CI（`--strict`）**不写任何受控文件**，因此不会污染 runner 工作区。

## 6. 与既有门禁的关系

| | 前端静态门禁 `frontend/scripts/ui-guard` | 本门禁 `scripts/guard/honesty-scan.mjs` |
|---|---|---|
| 作用域 | `frontend/`（硬绑） | 跨端：`backend/src` + `frontend/src` |
| 手段 | 静态 AST / 正则 | 分域正则 + 契约计数 |
| 关注点 | 死代码、未声明标识符、路由环、NaN 渲染 | **伪数据（`Math.random` 供数）**、**`dataSource` 契约缺失** |
| 关系 | —— | **互补，不替代**；两者应并行接入 CI |

> 注：仓库根 `scripts/ui-quality-scan.ts` 为**死脚本**（扫描不存在的 `<repo>/src`，且未接入任何 npm script 或 CI），本门禁**未复用、未修改、未删除**它。

## 7. 红绿对照工具 `redgreen.mjs`（E3，2026-11-04 新增）

**解决的问题**：新增的防复发断言若"生来就是绿的"，无法证明它真的挂着被修的缺陷（影子断言）。E3 要求每条断言提交两次运行证据：投毒后必红、还原后必绿。

**用法**：

```bash
# 从仓库根执行
node scripts/guard/redgreen.mjs \
  --spec frontend/src/__tests__/noRootAbsoluteAnchor.test.ts \
  --poison frontend/src/pages/LockupCalendarPage.tsx:383 \
  --to '<a href={`/stocks/${record.symbol}`} style={{ fontWeight: 600 }}>{record.name}</a>'
```

- `--spec`：测试文件（frontend/ 或 backend/ 下，脚本自动选对工作目录跑 `npx vitest run`）。
- `--poison <file:line>`：投毒位置；脚本先打印该行当前内容并校验文件 git 干净。
- `--to "<替换后的整行>"`：投毒形态。
- `--json`：额外输出结构化结果。

**与设计稿的差异（有意，需留档）**：设计稿写的是 `--poison <file:line>` 即可，但不同断言需要不同形态的投毒，工具无法凭空推断，静默造一个通用变异只会产生假红/假绿。故实现增加必填 `--to`，由操作者显式给出"缺陷复现形态"；`file:line` 仍负责定位与前置校验。

**纪律**：

- 内部**不传** `--retry`：红就是红，不用重试掩盖。
- 目标文件必须 git 干净；运行前后各取一次 `git status --short -- <file>`，非空即 exit 2，不继续。
- 还原用 `try/finally` + 原始字节写回；即使投毒运行抛错也会还原。
- 退出码：0=PASS（poisoned=FAIL, restored=PASS）；1=断言无效（投毒后仍绿）或还原后仍红；2=参数/环境/工作树错误。

**实测（2026-11-04）**：上面命令输出 `poisoned=FAIL restored=PASS`，投毒跑 1.2s、还原跑 0.7s，工作树最终干净。

## 8. 本地行情日期

在根目录运行 `npm run data:validate -- --db clair --json`。每次查询都在同一个 PostgreSQL 只读会话中先核实本机地址和库名。`--db` 可省略，提供时须唯一并与实际连接匹配。连接、身份、参数或空表错误返回 2。检查不写库、不追补，也不自动发布。

根命令核对近 12 个应到交易日，容忍滞后 0 天，上海时间 19 时前按上一交易日。`--require-coverage` 逐日比对最近成功收盘回执与实际证券 ID 集合。滞后、缺日 `missingTradingDays`、未来或休市等异常日 `unexpectedTradingDays`、证券集合不符 `coverageMismatch`、缺回执 `unverifiedDays` 均返回 1。日历暂定或缺失时的 `WARN` 需要人工复核。

`PASS` 只涵盖行情日期和覆盖。另查 `quotesLatestDate`、`fundamentalsAsOf` 和 `clockSkewDays`，并以 `fundamentalsMatched` / `fundamentalsUniverse` 核对逐只匹配。`fundamentalsStatus` 可为 `aligned`、`partial`、`mismatch` 或 `unavailable`。同日匹配仍需核对字段实际披露。追补命令使用 `--database` 并可能写库，见[本机采集](../../README.md#本机行情采集)。

无真实数据库时，从 backend 执行 `node --test ../scripts/guard/data-freshness.test.mjs`。用固定时钟和模拟 psql 验证 CLI 的失败与通过路径。Worker 观测与本地库分开报告。

## 9. 证据门禁 `evidence-check.mjs`（E2，2026-11-04 新增）

```bash
node scripts/guard/evidence-check.mjs --ticket T-2611-01          # 解析 docs/rsi/T-2611-01.md
node scripts/guard/evidence-check.mjs --file docs/rsi/T-2611-01.md
node scripts/guard/evidence-check.mjs --ticket T-2611-01 --json
```

- **只认两类运行时证据**（设计稿 §2-E2）：
  - `curl <URL> | HTTP <状态码> | <响应体片段>`：必须 2xx，片段含 `dataSource` 且 ≥3 个业务字段；
  - `playwright <frontend/e2e/*.spec.ts> :: <测试标题>`：spec 必须存在，标题用 `npx playwright test --list` 校验（可选 `--no-list` 跳过，仅调试）。
- **证据区块**：工单里标题为「证据」的 Markdown 区块（`## 证据` 或 `## 5. 证据`）；「证据要求」区块不计。
- **grep、读文件、「我检查过」一律 FAIL**；页面改动（工单提到 `frontend/src/pages|components/`）必须至少 1 条 playwright 证据；无证据条目 FAIL。
- **退出码**：0=PASS；1=有 FAIL；2=参数/工单不存在。失败行格式：`E2 FAIL <file>:<line> <code> observed=... expected=curl|playwright ticket=<编号>`。
- **实测（2026-11-04）**：T-2611-01 解析 1 条 playwright 证据 → PASS exit 0；同文件删掉证据区块 → `missing-evidence` FAIL exit 1；证据块只写 grep → `evidence-grep-only` FAIL exit 1。
- **约束**：不真跑 playwright（只 `--list`），不进 CI（工单格式尚未全面落地）；新收口单须先按本格式写证据区块。
