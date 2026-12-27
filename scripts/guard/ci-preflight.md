# 推送前核对 Clair CI

使用可信的本地提交。在仓库根目录以普通用户执行。需要 Git、tar、Node 20、npm、PG15 的 `initdb`、`pg_ctl`、`psql`，以及根目录、前端和后端三份锁文件的 npm 离线缓存和对应平台的 Playwright Chromium headless shell。非默认浏览器缓存可指定 `PLAYWRIGHT_BROWSERS_PATH`。缺依赖会阻断，脚本不会下载浏览器或借用开发目录的依赖。

```sh
node --test scripts/guard/ci-preflight.test.mjs
target=refs/heads/main
run="$HOME/clair-preflight-$(date +%Y%m%d-%H%M%S)"
node scripts/guard/ci-preflight.mjs full "$target" "$run"
node scripts/guard/ci-preflight.mjs verify "$target" "$run"
```

- `node scripts/guard/ci-preflight.mjs quick "$target" "$run-quick"` 可单独执行，只诊断两份 PG 契约和 375、768 双指缩放。它总是返回非零，不能替代 `full`。
- `full` 运行质量与两种构建、前后端单测、诚实性、影子测试、离线 Worker 契约、Chromium 全项目和 PG 集成。Vitest 与 Playwright 关闭重试，首错保留。仅允许 `fabricatedEndpointsRemoved.test.ts` 已知的 11 项真实行情依赖跳过，其他跳过阻断。后端单测也用全新私有 PG15。`full` 另在仓库根按根锁执行 `npm ci --omit=dev`，为 M2 管道脚本提供 `decimal.js` 等生产依赖并留存 `ci-root.log` 与根锁摘要。
- `verify` 在推送前重读**实际要推的本地引用**，并核对提交、树、预检程序和逐项证据。换提交即重跑，即使树相同。每轮用新目录，保留 `report.json`、摘要、逐项 JSON 和日志。只有同一提交的完整检查和复核均退出 0 才具备本地通过结论。脚本没有推送、发布、重跑云端或修改通知的步骤。

## 判断边界

净副本来自 Git 对象，逐文件比对内容和执行位。PG 仅用本轮新建的临时集群，核对数据目录、监听、服务端和客户端回环，两个文件至少 5 + 11 个不同用例且全部通过，结束时查库与连接。浏览器按锁安装，核实实际版本，独占回环端口，后端代理避开 3001。两档均须真实经过 1→2→1、视口和焦点检查。首页快捷键等待唯一搜索输入框可见、可编辑且尚未聚焦，只按一次 Ctrl+K 并核对焦点。

托管 Vitest 和 Playwright 同样关闭测试重试。托管 Chromium 在首轮失败时保留 trace，随原有 Playwright 失败报告上传。PG 步骤与预检共用文件下限和逐项校验，子进程异常与报告判定分别记录。日志只列退出状态、信号、白名单故障类别、文件计数和首个未通过用例的序号，原始错误正文不进入日志。

预检逐条核对用例。行情跳过按后端相对路径、分组和标题匹配，11 项各至多一次，可以恢复执行。Vitest 在同一文件中按完整名称判重，只有 `evalScorer.test.ts` 已核对的 4 组同名参数化用例各允许两次。Chromium 按项目、相对文件名和完整标题层级判重，允许新增用例。旧浏览器记录只提供文件名和末级标题，限于历史对照。测试改名或增加同名参数时，先核对源码和逐项报告，再调整 `ci-preflight-checks.mjs`。

本机 macOS 或 Linux ARM64 结果仅用于定位。完整放行需要 Linux x64，仍不能替代托管 runner、容器启动和 Actions 实跑。工作流、Playwright 配置、双指和首页用例均已记录摘要。修改其中一项时，先核对七项命令、PG 拓扑和交互断言，再更新入口的 `reviewed` 摘要并运行预检专测。

## 最近 30 次 main 推送

只读抽样覆盖上海时间 2026-12-16 01:54 至 12-26 21:40 的 CI push 事件。25 次首跑通过，5 次首跑失败，最终 26 次通过、4 次失败。下表区分同一运行重试与新提交。

| 首跑 | 现象与后续 |
|---|---|
| [12-16 · 256ad35c](https://github.com/EgoBai/clair/actions/runs/49608340691/attempts/1) | 前端 Vitest 关闭 RPC 时出错。[同一运行第 2 次](https://github.com/EgoBai/clair/actions/runs/49608340691/attempts/2)通过。 |
| [12-19 · 4b532fd2](https://github.com/EgoBai/clair/actions/runs/50441526731) | Worker 年报数据状态断言失败。[后续提交](https://github.com/EgoBai/clair/actions/runs/50442983326)通过。 |
| [12-26 · ddd29f07](https://github.com/EgoBai/clair/actions/runs/51822076520) 和 [fa31e03e](https://github.com/EgoBai/clair/actions/runs/51822482857) | 研究档案二次写入失败注入未按预期拒绝。[65b8f9e5](https://github.com/EgoBai/clair/actions/runs/51823708203) 修正 Node 20 存储测试后通过。 |
| [12-26 · fe80db0e](https://github.com/EgoBai/clair/actions/runs/51955746368) | 5/7。[PG](https://github.com/EgoBai/clair/actions/runs/51955746368/job/160637575811) 7/8，服务端地址检查拒绝，日志未记录地址。本机直连回环无法覆盖容器端口映射。[Chromium](https://github.com/EgoBai/clair/actions/runs/51955746368/job/160637575555) 90/92，双宽触点到达但缩放仍为 1。macOS 的 149 和 153 均未复现，隔离 Linux ARM64 的 153 复现。[Pages 成功](https://github.com/EgoBai/clair/actions/runs/51955746302)单列。 |
