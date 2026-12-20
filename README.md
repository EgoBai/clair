# 澄观 Clair

面向个人投资者的 A 股研究工作台。用市场与公司数据发现问题，从研报和资料中核实，写下带反证条件的观点，回到档案持续复查。AI 的回答应能回到证据，观点和最终判断归用户。部分能力仍在本地验证。

[开发计划](PLAN.md) · [设计基线](DESIGN.md) · [产品方向](design/research-first-reframe.md) · [协作入口](AGENTS.md) · [历史决策](DECISION_LOG.md)

## 本地运行

- `frontend/` 为 React、Vite 与 TypeScript 前端，`backend/` 为本地 Express API，持久数据用 PostgreSQL。`shared/` 存放共享契约。`clair-worker/` 有独立路由和数据源。Pages 构建为展示模式，不能验证本地后台或个人数据同步。
- 使用与 CI 一致且符合各包 engines 的 Node.js 与 npm，准备本机 PostgreSQL、`psql` 和隔离的开发库。分别在根目录、`backend`、`frontend` 执行 `npm ci`。参考 [.env.example](.env.example) 仅把必要变量填入各自应用目录的本地环境，尤其是 `backend/.env` 的 `DATABASE_URL` 和随机 `JWT_SECRET`。不要将占位值当作有效配置。Vite 客户端变量均可被查看。
- **启动后端可能写库并启动周期采集。** 只读检查跳过启动。完整联调须先核实目标库、身份、来源和外部调用权限。无数据库或无模型时仅验证相应的降级路径。浏览器本地记录需要另行备份。

```bash
bash scripts/dev/up.sh
# 默认前端 http://127.0.0.1:5173 ，后端 http://127.0.0.1:3001/health
bash scripts/dev/down.sh
```

自定义端口时在两个命令前都提供 `CLAIR_BACKEND_PORT=3471 CLAIR_FRONTEND_PORT=5271`，Vite 的 API、WebSocket 和健康代理会跟随后端端口。停止脚本无参数时只处理默认组，单独指定一个端口时只处理该端口。使用其他启动入口时显式设置 `HOST=127.0.0.1`，避免监听所有网卡。

## 本机行情采集

`CLAIR_SYNC_MODE=off bash scripts/dev/up.sh` 可在不采集行情的情况下浏览，其他功能仍可写库。默认本机启动脚本以 `full` 模式运行，连接 PostgreSQL 后沿用原来的 10 秒首轮、5 分钟轮询。进程停止期间没有后台作业。再次启动时核对近 12 个应到日，完整则跳过日线请求，缺失才从最早未核验日查到最近收盘。正常复查至少间隔 15 分钟，失败后间隔 1 小时。直接启动后端请显式设置 `CLAIR_SYNC_MODE=full` 以启用这一行为。`realtime` 只刷新实时行情。以上都不创建系统定时任务。

先用只读命令确认库名和缺口。采集、追补和回放会访问行情源或写库，正式库操作须事先授权。以下以本机 `clair` 为例。

- `npm run data:validate -- --db clair --json` 只读验收。`--db` 断言实际连接的库名，不能切换连接。上海时间 19 时前按上一交易日，之后计入当日收盘。核对近 12 个应到日、异常日期及逐日证券 ID 集合与最近成功收盘回执的摘要。核验范围为本机股票池内的沪深 A 股。行情 `PASS` 只证明日期和覆盖通过，基本面另看 `fundamentalsStatus` 和匹配数。
- `npm run data:collect -- --dry-run` 只验证本机 PostgreSQL 接线。`npm run data:collect` 默认执行实时和收盘两路。实时上游或审计失败仍会尝试核对收盘，任一路失败退出 1，全部完成退出 0。对照 `realtimeError`、`auditWritten`、`quotesSaved`、`close`、`closeError` 和 `collection_logs`。实时审计失败可能已有写入，收盘成功回执与差量同事务提交。
- `npm run data:catchup -- --database clair` **只追补收盘，可能直接写库**。必须恰好传一次 `--database` 并与本机连接一致。核验通过退出 0，完整重放新增 0。休市伪行、未来日期、锁冲突或核验失败退出 1。跨上海 19 时重新核验应到窗口，若提交后复核失败，`inserted: null` 表示新增量未知。先查回执并重跑只读验收，再决定是否重放。
- 单标的 `POST /api/sync/kline/:symbol` 未全部完成返回 503。批量 `POST /api/history/backfill` 按标的汇总，检查 `dataSource`、`failed`、`totalQuotes`、`unchanged` 和 `errors`。同日重复、价格无法无损入库或原有收盘价冲突会拒收，有可用行时报 `partial`。重放只在同日收盘价核对一致后计作未变更。前收缺失时不计算涨跌。该接口不生成收盘覆盖回执。
- 手工排障优先预演。根目录运行下例，核实本机目标库、应到区间、原始来源、预计条数和备份后再用原始目录及输出的 `sourceSha256` 回放。日线以腾讯不复权 `day` 为准，成交量存手，成交额存元。跨停复牌不假设前收，估值只取同日同证券同价同量的收盘快照。已有行情冲突、空档缺证、未确认日历会阻止提交。首次提交会按需增加 `collection_logs.details jsonb`。云端 KV、`daily_quotes_hist` 与本地日线独立。

```bash
batch="$(mktemp -d)/source"
npm run data:close -- --database clair --cache "$batch" --fetch
# 预演后保留同一截止日期，以下两个值分别来自已核实的窗口和回执
npm run data:close -- --database clair --cache "$batch" --to "$end_date" --apply --sha "$source_sha256"
npm run data:validate -- --json
```

原始回执只留本机。日期参数须为已收盘的交易日，默认 12 日，`--window` 支持 1 至 60。上游不返回目标区间会阻断写入。自动核验仅长期保留批次摘要和逐日例外清单，需要保留全量原件时使用手工预演。已核验日期不被实时刷新和旧 K 线回补覆盖。遇到价格冲突时核对原始数据、停牌和除权口径，不自动覆盖。

### 工作日收盘追补（可选 LaunchAgent）

默认不安装任何系统定时任务。需要时在仓库根目录显式安装本机用户 LaunchAgent：

```bash
bash scripts/dev/install-launchd.sh              # 安装并加载 com.clair.local.catchup
bash scripts/dev/install-launchd.sh --uninstall  # 卸载并移除 plist
```

- 触发：周一至周五 19:05（本机时区），执行 `scripts/dev/launchd-catchup.sh` → `npm run data:catchup -- --database clair`。只做收盘核验与缺口追补，不启动常驻后端、不抓实时行情、不访问云端。
- 日志：`~/Library/Logs/Clair/clair-catchup-YYYYMMDD.log`（launchd 自身输出在 `launchd-catchup.log`）。失败不自动重试，下一次触发或手工 `data:catchup`/`data:collect` 再补。
- 休市日或窗口无缺口时不写库；追补成功后在根目录运行 `npm run data:validate -- --db clair --json` 应为 PASS。plist 写入 `~/Library/LaunchAgents/com.clair.local.catchup.plist`，仅当前用户会话生效，不需要时用 `--uninstall` 撤销。

## 个人资料与自选

浏览器里的自选、观点、研究关联、笔记、复盘、搜索历史和本机偏好按稳定账号 ID 分区。匿名资料留在原浏览器，登录不会自动归入账号。切换登录身份后重新加载对应资料。观点和笔记只保存在本机。浏览器存储分区不能防止有权限操作同一浏览器配置文件的人直接查看存储内容。

自选页匿名状态可导出旧清单。登录后手动选择文件，核对新增与重复项，确认后仅追加到本机新分组。取消不写入，匿名原件不删除。登录后，仅首次进入且当前分区没有本地记录时自动读回。已有本地清单、明确删空或存储格式异常均不自动覆盖。点击“对比自选”可查看本机和账号清单，必要时导出两份分组及股票。确认后才用本机清单替换账号数据。清空时另有复选确认。替换会删除未列入的账号股票、分组和相应备注，导出清单不含备注。发生冲突先重新比较，两端原件均保留。

完整读取 `GET /api/watchlist` 返回 `ownerId` 和 `revision`。整份替换 `POST /api/watchlist/sync` 必须带 `If-Match: "<revision>"`。缺少版本返回 428，账号或快照不匹配返回 412，无法核对的证券阻断整批，缺少事务能力拒绝写入。身份来自服务端验证过的 JWT。旧客户端直接上传的行为已停用。浏览器的旧 Service Worker 需更新到 v4，接口与带认证的请求不进入共享离线缓存。

### 账号保存和冲突恢复

- 正常本地服务从 `backend/src/index.ts` 启动。连接确认是本地 PostgreSQL 后，以 `CREATE TABLE IF NOT EXISTS` 初始化 `clair_account_assets`，按完整账号 ID 和集合保存组合与持仓、预警与历史、站内通知与偏好、操作历史、普通及高级筛选模板。设置、自选和策略仍使用原表。不要自动认领旧全局内存、数字属主或来源不明的数据。旧进程里的临时数据不会自动迁入。没有配置数据库的临时模式随进程结束丢失，连接故障时上述持久存储拒写。关闭行情采集不会关闭用户资料写入。
- 编辑和删除先读原件。组合及持仓用组合 `revision`，预警、策略和自定义筛选模板用对象的 `revision`，批量删除预警用清单版本。设置从个人资料、通知从单条详情或清单、通知偏好从偏好接口取 `ETag`。把带引号的版本放进 `If-Match`。新增操作不自动重试。无版本 428，冲突 412，先保留草稿、重读并比较。未登录 401，不属于自己的私有资源可以返回 404。不要拿另一个账号的版本替代。
- 未登录可查看公共筛选预设。组合页可设置首个组合和初始现金，风控读同账号首个持久化组合。当天无价格时保留持仓和成本，暂停相关汇总。收益使用各标的共同有报价的日期，可能跨多日。通知保存不代表外部渠道送达。浏览器不支持 Web Locks 时仅有写前复核，同账号不要同时编辑同一记录。若网页提示另一标签页已有修改，复制草稿后刷新，确认原文再提交。
## 本机基本面快照

先核对 `npm run data:validate -- --db clair --json` 中的 `quotesLatestDate`、`fundamentalsAsOf`、`clockSkewDays` 以及 `fundamentalsMatched` / `fundamentalsUniverse`。交易日差为正表示快照滞后，无法核实时为 `null`。收盘日更新后，在下一交易日盘口滚动前手工取同日快照。此流程未加入轮询。缺少同日证据时筛选停用相应字段，AI 不得推算，原引用按版本查看。行情、基本面、年度财务报表的时间粒度不同。

- 普通和高级筛选入参及结果的总市值、流通市值用元。`daily_quotes.market_cap` 和沿用行情契约的自然语言筛选总市值用万元，腾讯原始市值用亿元。股本按股直接取报值，以收盘价和市值校验。百分数 5 表示 5%，0 和负数有效，未披露留空。
- [11 项字段](shared/fundamentals.ts)包括累积基本每股收益、加权 ROE、两项报表同比。`debt_to_equity` 仅为旧键，含义为总负债除以总资产。`roa` 是累计归母净利润除以同期期末总资产，未年化。市销率用当日总市值除以近十二个月营业总收入，非年末按本期累计加上年全年减上年同期。近一年股息率用左开右闭除权日区间的已实施每十股税前现金之和除以 10 再除以收盘价，送转或无法核实留空。来源列与计算见[采集计算](scripts/data/fundamental-values.cjs)。
- 首次建库先有 `005` 的表。已在使用的库先备份 `stock_fundamentals` 和已存在的 `stock_fundamental_history`，在独立库试恢复。下列命令从根目录运行，按实际情况设置已确认的本地套接字、端口和库名，目录须为私有新目录。`--limit 0` 全量，默认干跑只选 20 个目标，但仍会请求公共报表批次。不要把来源文件加入版本库。

```bash
export PGHOST=/tmp PGPORT=5432 DB_NAME=clair PSQL_BIN="$(command -v psql)"
batch="$(mktemp -d)"
node scripts/data/backfill-fundamentals.cjs --limit 0 --save-source "$batch/source.json"
shasum -a 256 "$batch/source.json"
```

将输出和原件摘要对比，核对起止时间、上游分页、缺失和样本。在备份时用上海时区查询 `SELECT md5(string_agg(to_jsonb(f)::text,',' ORDER BY stock_id)) FROM stock_fundamentals f`，记作 `BEFORE`。确认目标、备份与重放后再设置 `SHA256` 和 `BEFORE`。首次空表没有摘要，省去该项。`--migrate` 在同一事务安装 008，已安装可省。只读复验只需最后一行。

```bash
node scripts/data/backfill-fundamentals.cjs --source "$batch/source.json" --source-sha256 "${SHA256:?}" --expected-before "${BEFORE:?}" --migrate --apply
psql -X -v ON_ERROR_STOP=1 -d "$DB_NAME" -f backend/eval/fundamental-audit.sql
```

版本与当前值一起提交，相同内容重放不另写。任一审计行 `mismatch`、`incoherent`、`reasons_wrong` 非零或样本为空时暂停依赖这些数据的验证。比较原件和备份，在新库验证恢复并保留新增历史。筛选结果可展开命中依据，`GET /api/screener/evidence/:symbol?version=<快照摘要>` 固定原版本。多页批次变化须重新查询。通过固定版本的个股页追问，浮动聊天只传所选证券、版本号和本页问答，服务端版本不符返回 409，客户端还会核对响应头。年度规则评分单列 `annualEvidence` 的年末报告期、公告日、修订日及报价日。年报不可用或晚于报价日时不计入，现行筛选仍采用已披露的最近一期累计指标。公开来源有修订，披露日精度为日，采集时间不代表历史可见时刻。不得用此表倒填历史回测。

## 本地检查

从根目录运行。各命令独立，记录每一步的退出码。做纯单测时用无真实 .env 的隔离副本。部分接口依赖网络或真实数据库，跳过的项要单独复验。

```bash
node --test scripts/data/backfill-fundamentals.test.cjs
node scripts/guard/honesty-scan.mjs --strict
node scripts/guard/shadow-test-census.mjs --check
node scripts/guard/reachability.mjs
(cd backend && node --test ../scripts/guard/data-freshness.test.mjs)
(cd backend && ./node_modules/.bin/tsc --noEmit && npm test && npm run build:prod)
(cd frontend && ./node_modules/.bin/tsc --noEmit && npm test && npm run guard)
npm run lint
node --require ./clair-worker/test/block-network.cjs clair-worker/test/worker-contract.test.mjs
(cd frontend && npm run typecheck:e2e && ./node_modules/.bin/playwright test --project=chromium --retries=0)
```

准备好 Playwright Chromium 后运行浏览器测试。只读核对本机行情使用 `npm run data:validate -- --json`，需 `psql` 和已确认的本机连接。交易日存在性、整日覆盖与数值正确性是三种检查。参见 [门禁说明](scripts/guard/README.md) 与 [AI 评测](backend/eval/README.md)。

## 分开验收两种构建

```bash
(cd frontend && VITE_API_BASE=http://127.0.0.1:3001 ./node_modules/.bin/vite build --outDir "$(mktemp -d)")
(cd frontend && VITE_SHOWCASE=1 ./node_modules/.bin/vite build --mode github --outDir "$(mktemp -d)")
```

推送 main 会触发 CI 与 Pages，Worker 的路径触发条件见 `.github/workflows/deploy-worker.yml`。既有远端板块历史任务写入的目标与本地日线库不同。未获授权时不做发布或线上写入。

许可沿用根包元数据中的 MIT。第三方数据、研报及接口适用各自的使用条件。
