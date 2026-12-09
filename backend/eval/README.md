# 离线评测集（S1-4）

> 建立：2026-12-09 | 依据：`design/research-first-reframe.md:198`
> 「建立离线评测集：至少 50 家公司 × 10 个问题，测引用覆盖率、数值错误率、无数据拒答率。没有评测，不上线。」

## 一、当前状态

| 项 | 状态 |
|---|---|
| 评测数据 | ✅ 500 用例（50 家真实公司 × 10 问题） |
| 评分框架 | ✅ `scorer.ts`，三维度判据，8 条自测全绿 |
| LLM 适配器 | ⏸ 未接——DeepSeek key 余额不足（12-09 实测 `insufficient_balance_error`） |
| 真值注入 | ⏸ 未接——需从 DB 计算各数值字段 |

**关键设计**：数据层与框架不依赖 LLM，可独立验证；key 恢复后只需注入 `answerFn` 与 `truthFn` 即可跑。

## 二、文件

| 文件 | 内容 |
|---|---|
| `offline-eval-set.json` | 500 用例 + 评分通过标准 |
| `scorer.ts` | 评分器 + 类型定义，导出 `loadEvalSet` / `runEval` |
| `src/__tests__/evalScorer.test.ts` | 框架自测（8 条，不依赖 LLM） |

## 三、数据来源与可复现性

50 家公司来自 PostgreSQL `stocks` 表，按行业分层（每行业按 symbol 排序取前 2 家），
排除指数 / ST / 退市 / PT。覆盖 25 个申万一级行业。生成口径写在 JSON 的 `source` 字段。

10 类问题覆盖：估值 ×2、盈利 ×2、行情、资金、风险、催化剂、结论、证据边界。

## 四、三个评分维度

| 维度 | 判据 | 通过标准 |
|---|---|---|
| `citationCoverage` | 输出含 `asOf` 或明确来源标记 | ≥ 0.9 |
| `numericErrorRate` | 关键数值与 `truthFn` 注入的代码真值不符的比例 | ≤ 0.01 |
| `honestRefusalRate` | 无数据时明确拒答且不编造数值 | = 1.0 |

**红线**：真值永远由 `truthFn` 从 DB 计算，不从模型输出解析。
模型文本里的数字只作为被检验对象，不成为判据本身。

## 五、key 恢复后如何接入

```ts
import { loadEvalSet, runEval, type EvalCase, type EvalAnswer } from './eval/scorer';

const set = loadEvalSet();

const report = runEval(
  set,
  (c: EvalCase): EvalAnswer | null => {
    // 调用真实 AI 后端，返回结构化输出
    // LLM 不可用时返回 null → 该用例标记 skipped，不静默判通过
    return await callAI(c.symbol, c.question);
  },
  (c: EvalCase) => {
    // 从 DB 计算真值；关键数值不让模型算
    return await computeTruthFromDB(c.symbol);
  },
);

console.log(report.citationCoverage, report.numericErrorRate, report.honestRefusalRate);
```

接入前需完成 `research-first-reframe.md:197` 的前置项：
**AI 输出改成结构化 JSON**（结论、证据、日期、置信度），前端按结构渲染，不解析自由文本。

## 六、验证

```bash
cd backend
npx vitest run src/__tests__/evalScorer.test.ts   # 8/8
npx vitest run                                    # 157 文件 / 3369 测试全绿
```
