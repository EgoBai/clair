# AI 回答如何验收

`offline-eval-set.json` 提供固定问题，`scorer.ts` 负责评分。`run-eval.ts` 的默认模式会查数据库并向 API 发送真实请求。文件名中的 offline 仅指题集。默认新建含判据版本和时间的报告，拒绝覆盖已有文件。`last-report.json` 保留原样。该报告是历史样本，不代表当前模型、行情和字段口径。

2.1.0 将 Q03 对照独立查询的本机快照。只接受与归母净利润同比直接关联的百分数、正确方向、报告期和来源。缺失时仍检验拒答。题集不变。旧报告按原可见字段重放，不得用后补快照改分。

2.2.0 在请求前用 [独立 SQL](fundamental-audit.sql) 对已归档输入重新计算全部 11 列。Q03 从相同证券、同日收盘及市值对应的版本读 `RPT_LICO_FN_CPD.SJLTZ`，记录报告期、披露日、行情日和证据 ID。核对返回的 `X-Clair-Evidence`，版本不符停止。数字必须关联到题目所问的指标。真值缺失与查询故障分开处理。只跑 SQL、历史回答重放或替换模型调用检查上下文均不产生新模型分数。

## 不调用模型的起点

在无密钥和无真实 `.env` 的隔离副本中，先运行不接触数据库、网络和报告文件的预检。

```bash
cd backend
EVAL_DRY_RUN=1 EVAL_LIMIT=20 EVAL_OUT="$(mktemp -d)/preflight.json" \
  ./node_modules/.bin/tsx eval/run-eval.ts
```

预检只输出评测集版本、样本边界、输出路径，并明确 `databaseAccess:false`、`modelRequests:0`、`reportWritten:false`。输出路径已存在或父目录不存在时会在任何数据库初始化前失败。随后运行 `./node_modules/.bin/vitest run src/__tests__/evalScorer.test.ts src/__tests__/evalRunnerPreflight.test.ts`，核对 `computeTruth`、评分器、API 可见的字段和历史失败样本。原始数据、回答内容、人工标签三者独立，禁止用模型自己的回答生成真值。

## 有预算及外发授权后

固定本地快照、题集、提示与评分版本，核对实际提供方、模型标识、访问权限和脱敏范围。使用一次性测试服务和独立输出目录，避免覆盖历史记录。当前 runner 从环境变量取样本数和输出路径。

```bash
EVAL_LIMIT=20 EVAL_API_BASE=http://127.0.0.1:3001 EVAL_OUT="$(mktemp -d)/sample.json" ./node_modules/.bin/tsx eval/run-eval.ts
```

按题型核查分母、失败、跳过、误拒、编造、数值误差、来源可追溯性、延迟与成本。完整跑时解除样本限制并另设输出。模型失败、真值缺失、评分规则错误各自归因。新字段改变可答性时先更新独立真值与正反样例，旧结果留作同口径对照。原始回答可能含敏感内容，评审后仅保留必要的脱敏证据。
