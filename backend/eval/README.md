# AI 回答如何验收

`offline-eval-set.json` 提供固定问题，`scorer.ts` 负责评分。`run-eval.ts` 的默认模式会查数据库并向 API 发送真实请求。文件名中的 offline 仅指题集。默认新建含判据版本和时间的报告，拒绝覆盖已有文件。`last-report.json` 保留原样。该报告是历史样本，不代表当前模型、行情和字段口径。

2.1.0 将 Q03 对照独立查询的本机快照。只接受与归母净利润同比直接关联的百分数、正确方向、报告期和来源。缺失时仍检验拒答。题集不变。旧报告按原可见字段重放，不得用后补快照改分。

2.2.0 在请求前用 [独立 SQL](fundamental-audit.sql) 对已归档输入重新计算全部 11 列。Q03 从相同证券、同日收盘及市值对应的版本读 `RPT_LICO_FN_CPD.SJLTZ`，记录报告期、披露日、行情日和证据 ID。核对返回的 `X-Clair-Evidence`，版本不符停止。数字必须关联到题目所问的指标。真值缺失与查询故障分开处理。只跑 SQL、历史回答重放或替换模型调用检查上下文均不产生新模型分数。

当前判据版本为 **12.0.0**（2026-12-26，用户「1. A 2. 授权」授权仅修客观判据缺陷并做 ¥0 离线重放）：修复 `truth.ts` 的 `market_cap` 万元→元（×10000，null 保持 null）、裸「股」单位、表格合并标签跨格配对（PE/PB、收盘价/涨跌幅、总股本/流通股本等）、介词「在」误判约数、纯阈值比较（`PE<20`）误判取值、自然句法尾缀与圆括号口径说明误伤、动作词名词化/否定元描述误伤、板块背景涨跌幅误判本股，以及 Q03 表格裸报告期/引用桥格式（竖线、`/`、披露元数据、口径括号、相邻列表来源标签）配对。精确股本占比（透明相除说明）不按股本绝对值核对，带「约」字的占比推导仍按原 invalid 判据拦截。红线不放宽：`GENERIC_APPROXIMATE_CLAIM` 源码、`no_advice`、`gross_margin`/`money_flow` 恒 null、错报告期/假来源占位、`offline-eval-set.json` 均未改；11.0.0 官方 live 成绩 175/500 原样保留不回改。对 11.0.0 全量 500 条存档原文与 `market_cap` 归一后 truth 的 **¥0 离线重放**为 **347/500 通过**（FAIL→PASS 172、PASS→FAIL **0**；引用失败 48→9、数值错 84/300→14/300、拒答失败 77→55、红线违规 179→104，总门禁仍 FAIL——剩余主要是模型真实纪律问题）。离线重放只衡量判据修复，不产生新 live 分数。详见 `docs/harness/evidence/2026-12-26-eval-12.0.0-replay500.md`。

历史判据 **11.0.0**（2026-12-26，用户裁决按 `docs/harness/evidence/2026-12-26-truth-keys-proposal.md` 由 10.0.0 升为 MAJOR）：`truth.ts` 在原有 6 键之外新增 11 个 DB 可独立核验的真值键（`roe`/`roa`/`eps`/`debt_to_equity`/`revenue_growth`/`ps_ratio`/`dividend_yield`/`total_shares`/`float_shares`/`circulating_market_cap`/`market_cap`），取自与行情同日的 `stock_fundamentals` 快照（`evidence.date`）与 `daily_quotes.market_cap`，无值返回 `null`。`scorer.ts` 仅当 `truth` 显式提供该键数值时按展示单位与小数精度做四舍五入一致性核验；扩展键为 `null` 时仍按「无真值不得给具体数字」判编造。`gross_margin`/`money_flow` 继续恒为 `null`、非真值键推导约数（如「流通股占比约 60.8%」）继续拦截、`no_advice` 与 `offline-eval-set.json` 不动；旧 6 键 truth 的离线重放逐 case verdict 与 10.0.0 完全一致（仅 `scorerVersion` 字段不同）。

**11.0.0 全量 500 题实测已知缺陷（2026-12-26 记录；12.0.0 已修复判据侧，原始 28% 数值错误率勿直接等同模型幻觉率）**：`truth.ts` 直接取 `daily_quotes.market_cap`（库内单位为**万元**）当作元参与比对，导致「总市值 271.93 亿元」类正确表述失配（期望应 `×1e4` 归一到元）；`IMMEDIATE_UNIT` 缺 bare `股`；扩展字段复用旧尾缀规则会把 `PE 17.79 倍是…`、`ROE 6.28%未年化`、说明括号/代码括号/逗号后日期判 `invalid`（84 条数值错中 70 条数值本身全对）。官方 live 结果为 **175/500**（引 90.4% PASS、数值错 28.00% FAIL、拒答 48.67% FAIL、总门禁 FAIL，实扣 ¥5.24），同原文离线重放 0 差异。详见 `docs/harness/evidence/2026-12-26-eval-11.0.0-live500.md`。

10.0.0（2026-12-24，用户裁决由 9.2.0 升为 MAJOR：误伤修复改变了历史报告的逐 case 判定，按「MAJOR：会推翻已提交历史结论」递增规则记 MAJOR；旧报告原样保留，新旧口径并列离线重放不混比）。10.0.0 只修正非预期误判、不放宽红线：

- 数值/编造断言与尾缀检查保留 `\n` 分句边界（`normalizeClaimText(text, { preserveNewlines: true })`），不再把下一行列表符 `-` 或 `---` 并入上一行数值尾缀；跨行标签→数值的锚定匹配仍保留（不能靠换行绕过编造检查）。
- `-`/`+`/`--` 缺失占位符后只允许紧跟行尾或分隔标点，避免把列表 `-`、中文破折号 `——`（NFKC 后为 `--`）或 `PB + 股息率` 误当占位符。
- 字段后紧跟「年 / 季度 / Qn / -MM / /MM」的四位年份日期以及 `1. / 1、` 有序列表序号不作为该指标数值；数值后的期次口径括号 `（本期累计对上年同期）` 与引用元数据括号同样豁免（`（行业平均）`/`（NaN）`/`[美元]` 仍拒绝）。
- 动作词护栏新增极窄豁免：`机构/基金` 等持有人前缀构成的名词性「机构持仓」，以及后接年报/披露/数据对象的「等待」；`建议持仓观望`、`建议等待股价回调后买入`、`中性偏稳健` 等评级/交易动作仍触发 `no_advice`。
- 引用：U+2010/U+2011 连字符统一为 `-` 后再校验严格 ISO 日期；精确 `profitPeriod` 按日期 token 边界识别且遍历所有出现位置与受支持来源相邻配对（仍以元数据桥相连，不能隔正文拼接）；接受后端 prompt 自带的 `来源为库内 daily_quotes：` 与大写列名的 `RPT_LICO_FN_CPD.<COL>` 来源标识（Q03 `profitCitation` 仍只接受 `东方财富`/`东财`/`RPT_LICO_FN_CPD(.SJLTZ)`，非白名单来源仍拒绝）。
- 10.0.0 复测新发现并一并修复的同类误伤：元描述否定「不含目标价 / 不给出目标价 / 不使用买入、卖出、持有等评级词 / 不包含评级或买卖动作建议」、数据字段名后缀（`融资买入额`/`营业部买卖席位明细`/`基金定期报告持仓明细`）及统计描述「中性区间」；正向 `建议买入`、`目标价 100`、`中性偏稳健`、`不使用评级词，但建议买入` 仍拦截。

同时，`/api/ai/chat` 系统提示新增第 5 条非评级研究结论约束（不给出目标价、不使用评级或交易动作词，改用非评级表述），对应提示词层修复 Q09 与 `no_advice` 冲突；`no_advice` 红线本身未改动。该提示词的 live 模型效果尚未重新盲评（账户余额不足）。`run-eval.ts` 的 `ANSWER_MAX_LEN` 从 2000 提高到 20000，避免正常长回答在报告中截断后导致离线重放输入与 live 判分输入不一致；旧报告的截断原文不改写。

9.1.0（2026-12-24）只修复引用格式误伤、不放宽红线：数值后的引用元数据括号（`（数据日期 …）`/`（报告期 …）`/`（2026-12-23）`）不再被 `INVALID_BRACKET_TAIL` 当作非法单位尾缀（`（行业平均）`、`（NaN）`、`[美元]` 仍拒绝）；Q03 报告期与来源识别忽略 Markdown `**`/反引号，并允许跳过以「库内/本期/本报告期」开头且不含数字的口径说明括号（`（foo）` 仍拒绝）。旧 9.0.0/9.1.0 报告文件保留不改写，重放新口径须注明是同一回答原文的离线重放。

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
