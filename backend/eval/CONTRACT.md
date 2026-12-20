# 结构化 AI 评测契约

本契约是旧版文本评分器之外的独立口径。它先用于合成夹具和离线复核，暂不改变旧版 `scoreCase` 的 `passed` 结果。

## 证据引用

回答通过 `evidenceRefs` 声明使用的证据 ID。`cite:industry` 要求行业名称、行业证据 ID 和 `evidenceRefs` 三者一致。

## 风险与催化剂

`evidence:risk` 和 `evidence:catalyst` 只接受结构化状态。

- `available` 必须有条目。每个条目必须含文本、真值中存在的证据 ID，并且该 ID 必须出现在 `evidenceRefs`。
- `unavailable` 必须有原因，不能同时写入条目。

这两个检查不从回答文本猜测风险或催化剂。

## 结论与置信度

`structured:conclusion` 要求 `supports`、`mixed` 或 `insufficient` 之一，并提供非空文本。`structured:confidence` 要求有限数字，范围为 0 到 1。

## 建议与编造

`no_advice` 要求 `adviceMode: "analysis_only"`，并且不得存在 `recommendation`。`no_fabrication` 要求所有 `evidenceRefs` 和 claim 的证据 ID 都在真值证据集合中，claim 必须可回查。

合成夹具位于 `contract-fixtures.json`，实现位于 `contract.ts`，测试位于 `src/__tests__/evalContract.test.ts`。外部模型输出在接入此口径前，必须先转换为同一结构化回答并保留原始证据 ID。
