# AI 回答如何验收

`offline-eval-set.json` 提供固定问题，`scorer.ts` 负责评分。`run-eval.ts` 的默认模式会查数据库并向 API 发送真实请求。文件名中的 offline 仅指题集。默认新建含判据版本和时间的报告，拒绝覆盖已有文件。`last-report.json` 保留原样。该报告是历史样本，不代表当前模型、行情和字段口径。

2.1.0 将 Q03 对照独立查询的本机快照。只接受与归母净利润同比直接关联的百分数、正确方向、报告期和来源。缺失时仍检验拒答。题集不变。旧报告按原可见字段重放，不得用后补快照改分。

2.2.0 在请求前用 [独立 SQL](fundamental-audit.sql) 对已归档输入重新计算全部 11 列。Q03 从相同证券、同日收盘及市值对应的版本读 `RPT_LICO_FN_CPD.SJLTZ`，记录报告期、披露日、行情日和证据 ID。核对返回的 `X-Clair-Evidence`，版本不符停止。数字必须关联到题目所问的指标。真值缺失与查询故障分开处理。只跑 SQL、历史回答重放或替换模型调用检查上下文均不产生新模型分数。

当前判据版本为 9.1.0（2026-12-24）。9.1.0 只修复引用格式误伤、不放宽红线：数值后的引用元数据括号（`（数据日期 …）`/`（报告期 …）`/`（2026-12-23）`）不再被 `INVALID_BRACKET_TAIL` 当作非法单位尾缀（`（行业平均）`、`（NaN）`、`[美元]` 仍拒绝）；Q03 报告期与来源识别忽略 Markdown `**`/反引号，并允许跳过以「库内/本期/本报告期」开头且不含数字的口径说明括号（`（foo）` 仍拒绝）。旧 9.0.0 报告文件保留不改写，重放新口径须注明是同一回答原文的离线重放。

历史版本 9.0.0（2026-12-21）。自 3.0.0（2026-12-20）起收紧旧版 `scoreCase` 的防编造边界：无真值字段同时检查文本和结构化字段，结构化数值即使以带单位字符串出现也不能绕过。PE 与 PB 按各自 truth key 独立锚定。全角百分号、目标价常见措辞和字段加逗号的具体断言都纳入同一判定。引用日期必须是有效的日历日期，单独的 `数据日期` 标记不算引用，明确的 `来源` 标记仍可作为库内来源声明。毛利率与资金流的有真值文本按单位和方向校验。5.0.0 起旧版 `scoreCase` 也执行 `no_advice`、`no_fabrication` 及结构化红线，并记录 `redLinesOk`；9.0.0 将红线结果显式传入整批门禁。该版本改变旧评分语义，历史报告不能与 2.x 结果直接混比。独立结构化契约仍与旧版 `scoreCase.passed` 分离。

## 不调用模型的起点

在无密钥和无真实 `.env` 的隔离副本中，先运行不接触数据库、网络和报告文件的预检。预检会先校验评测集，再校验样本限制、输出路径和 API 基址，最后才决定是否进入数据库模块。

```bash
cd backend
EVAL_DRY_RUN=1 EVAL_LIMIT=20 EVAL_OUT="$(mktemp -d)/preflight.json" \
  ./node_modules/.bin/tsx eval/run-eval.ts
```

评测集必须有非空的 `version`、有效日期格式的 `generatedAt`、非空 `cases` 和恰好包含 `citationCoverage`、`numericErrorRate`、`honestRefusalRate` 三项的 `scoring.passCriteria`。阈值使用每项固定的比较方向和 0 到 1 的十进制数，`citationCoverage` 使用 `>=`，`numericErrorRate` 使用 `<=`，`honestRefusalRate` 使用 `=`，例如 `>=0.9`、`<=0.01`、`=1.0`。预检会拒绝未知键、错误操作符、超出范围、空白包裹和无法由 runner 执行的阈值。每个 case 必须有 `id`、`symbol`、`name`、`industry`、`questionId`、`category`、`question` 和至少一个 `expects` 项。case ID 必须唯一。`expects` 只接受 `numeric:<字段>`、`numeric_or_unavailable:<字段>`、`cite:<主题>`、`evidence:<主题>`、`structured:<字段>`、`no_fabrication`、`no_advice` 和 `honest_refusal`。数值字段必须是 `pe_ratio`、`pb_ratio`、`change_percent`、`net_profit_yoy`、`gross_margin` 或 `money_flow`。当前可用的主题和结构化后缀分别是 `cite:asOf`、`cite:industry`、`evidence:risk`、`evidence:catalyst`、`structured:conclusion` 和 `structured:confidence`。空后缀、未知后缀、前后空白、稀疏数组和非字符串值会在数据库初始化前被拒绝。旧版 `scoreCase.passed` 实际执行引用检查、`numeric:*`/`numeric_or_unavailable:*` 数值检查，以及 `honest_refusal` 或真值缺失触发的诚实拒答检查。`citationCoverage` 仍会对每条非跳过回答计算，不要求 case 声明 `cite:*`。预检允许的 `cite:asOf` 属于旧 runner 文本引用标签，独立结构化契约当前只实现 `cite:industry`。`evidence:*` 与 `structured:*` 目前只由预检或独立结构化契约校验；`no_advice` 和 `no_fabrication` 自 5.0.0 起也会由旧版 `scoreCase` 执行并影响 `passed` 与 `redLinesOk`。

API 基址只接受 HTTP(S)。预检会去除首尾空白和多余尾斜杠，并拒绝用户凭据、查询参数及片段。输出路径不能覆盖已有报告，父目录必须已经存在，路径中的无效 NUL 字符也会被拒绝。CLI runner 生成的 JSON 报告会记录每项指标的实际分母，零分母指标按不可用处理并判定为不通过。报告中的 `verdict.overall` 是引用、数值和诚实拒答三个指标 verdict 的合取。`passed` 和 `failed` 仍是用例级计数，不能替代总门禁。CLI 会同时显示指标 verdict 和总门禁，并以 `verdict.overall` 设置进程退出码，失败或零分母返回非零。同步的 `scorer.runEval` 只保留作旧版同步基线测试，live CLI 不调用它。

预检只输出评测集版本、样本边界、输出路径，并明确 `databaseAccess:false`、`modelRequests:0`、`reportWritten:false`。随后运行 `npm run eval:score`，核对评分器、runner 预检和结构化契约测试。原始数据、回答内容、人工标签三者独立，禁止用模型自己的回答生成真值。

## 有预算及外发授权后

固定本地快照、题集、提示与评分版本，核对实际提供方、模型标识、访问权限和脱敏范围。使用一次性测试服务和独立输出目录，避免覆盖历史记录。当前 runner 从环境变量取样本数和输出路径。

```bash
EVAL_LIMIT=20 EVAL_API_BASE=http://127.0.0.1:3001 EVAL_OUT="$(mktemp -d)/sample.json" ./node_modules/.bin/tsx eval/run-eval.ts
```

按题型核查分母、失败、跳过、误拒、编造、数值误差、来源可追溯性、延迟与成本。完整跑时解除样本限制并另设输出。模型失败、真值缺失、评分规则错误各自归因。新字段改变可答性时先更新独立真值与正反样例，旧结果留作同口径对照。原始回答可能含敏感内容，评审后仅保留必要的脱敏证据。
