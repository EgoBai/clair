# L4 研究闭环计时演练（三家公司夹具）

> 日期：2026-12-19
> 版本：工作区当前版本（`frontend/package.json` `1.0.0`；L4 观点卡能力对应任务单所记 commit `3b710d7b1`，本次未执行任何 git 命令）
> 状态：**夹具演练通过（mock 数据；非真实账户、非真实次日复查——真实次日复查待做）**
> 演练脚本：`frontend/e2e/l4-research-drill.spec.ts`
> 运行命令：`cd frontend && npx playwright test e2e/l4-research-drill.spec.ts --project=chromium --reporter=line`（也可随全量 `npx playwright test --project=chromium --reporter=line` 一起跑，本次全量 76/76 通过）
> 结果：3/3 通过（`[L4-DRILL]` 每次运行每家输出一行 JSON；本表取恢复源码后全量 chromium 运行的那次；单独跑本文件的一次为 4445 / 4579 / 3919 ms，量级一致，说明耗时受并行 worker 数影响，仅作记录）

---

## 一、演练口径（先看这里）

- 每家公司一个**独立 browser context**，全部 `/api/**` 由 `context.route` 接管：仅 `/api/screener/evidence/<symbol>` 返回预设快照，其余接口（行情、AI、研报等）一律 502，页面走既有的「取不到」降级，不影响观点卡。
- 流程：打开个股 → 写观点卡（资料充分/部分缺失时引用一个真实字段；资料不足时不引用）→ 保存 → `page.reload()` → **同 context 重开一个 page** 找回旧依据 → 站内跳到 `/knowledge?tab=theses` 找到这张卡。
- 跳转次数 = `page.goto` + `reload` + 同 context 重开 page + 站内 SPA 跳转（点「查看全部」），四家固定为 4；总耗时 = 该用例从计时起点到观点列表断言完成的墙钟时间（本机 dev server + mock，不含服务启动）。
- **「重载/同 context 重开 page 后找回旧依据」只证明同浏览器 localStorage 里观点卡、引用字段与证据链接仍在，不是真实次日复查**：没有真实账户、没有真实跨日、没有后端写入。
- 计时不做硬性耗时上限断言（用例只留 `< 120s` 的宽松防挂死上限），耗时数字仅作本机演练记录，不是产品性能承诺。

## 二、三家公司结果表

| 公司 | 资料档位（mock 证据） | 首个阻塞 | 跳转次数 | 总耗时 | 重载/同 context 重开后可找回旧依据 |
|---|---|---|---|---|---|
| `600380.SH` 健康元 | 资料充分：`200 real`，`dividend_yield=4.2` 等可引用 | 无 | 4（goto 1 / reload 1 / 重开 page 1 / 站内 1） | 2949 ms | 是：引用字段「近一年税前股息率 4.2%」与证据链接 `/stocks/600380.SH?evidence=1111…1111#stock-thesis` 仍在，缺项提示为空 |
| `000061.SZ` 农产品 | 部分缺失：`200 partial`，缺 `dividend_yield / roa / ps_ratio`，可引用 `roe=8.1` | 无（缺字段选项禁用不可选，但不阻塞引用已可用字段 `roe`） | 4（同上） | 3726 ms | 是：引用字段「加权净资产收益率 8.1%」与证据链接 `/stocks/000061.SZ?evidence=2222…2222#stock-thesis` 仍在；缺失字段仍不显示值 |
| `002717.SZ` 岭南股份 | 资料不足：`404 unavailable`，无快照 | **证据不可用（`/api/screener/evidence` 返回 404），无法引用字段，仅能保存文字观点** | 4（同上） | 3392 ms | 是（降级）：无引用可找回；观点文字可读回，缺项提示「证据」与「尚未引用可复查字段」仍在 |

补充观察：

- 三家 `pageErrors` 均为 0；资料不足时写观点卡弹窗如实显示「快照不可用，仍可保存自己的判断。」且字段下拉禁用，不出现伪造的「行情日」。
- 资料充分/部分缺失时保存后卡上「版本 1」、无 `thesis-missing` 缺项提示；资料不足时 `thesis-missing` 只含「证据」（核心逻辑/证伪条件/复查日已填），不误报其他缺项。
- 观点保存后同 context 重开 page 仍能读回（localStorage 分区 key `clair-thesis-cards-v1`，登录态为 `…:user:<id>`），说明「同浏览器重开不丢」；但**跨设备、跨浏览器、次日真实披露后的复查链路未在本演练中验证**。

## 三、结论与未覆盖（诚实边界）

- **夹具演练通过（mock 数据；非真实账户、非真实次日复查——真实次日复查待做）**。本次只证明：在本机浏览器 + mock 证据下，三档资料（充分/部分/不足）都能走完「写观点 → 保存 → 重载/重开找回 → 知识库可见」，不足档诚实降级不造假。
- 未覆盖 / 待做：
  1. 真实账户（`fixture-A/B` 之外的真实登录、跨设备同步）与真实后端 `stock_fundamental_history` 归档版本；
  2. 真实次日（或真实新披露后）快照 id 变化时，旧观点与新快照的对比复盘链路（本演练仅在同一次运行内 mock 版本）；
  3. 多公司并行真实浏览器的体感耗时与移动端（`mobile-chrome` project）表现。
