# 无生产源影子测试 · 规格摘要（2026-12-08 清理归档）
> **本文件记录 600 个被删除的影子测试曾断言过什么**，供未来重新实现这些模块时参考。
> 原始测试文件已删除（147,391 行 / 13,064 条断言）。
> 这些测试断言的是**生产代码中根本不存在的模块**——它们在测试文件内部自抄了一份实现，
> 因此无论产品代码如何改动都不会变红。保留它们会让「测试全绿」这类结论持续失真。

## 一、为什么删除
| 问题 | 实测 |
|---|---|
| 断言的模块在生产代码中不存在 | 600 / 600 |
| 覆盖的代码行数 | 147,391 行（占清理前测试代码 40%） |
| 断言条数 | 13,064 条（全部无法捕获真实回归） |

判定口径来自 `scripts/guard/shadow-test-census.mjs`：
- **no-source**：测试内自抄的函数名在生产代码中找不到同名导出 → 本文件记录的对象
- **bindable**：有同名生产导出，可迁移为真实 import → **保留**，见 S1 迁移队列

## 二、曾被设计过的模块（按领域归类）
若未来要实现这些能力，本表说明曾有过的设计意图与断言规格。

### other（282 个文件 / 63815 行 / 5673 条断言）
| 文件 | 行数 | 断言 | 主要 describe |
|---|---|---|---|
| `tradeSimulator.test.ts` | 540 | 23 | TradeSimulator 交易模拟引擎; 账户管理 |
| `keyboardNavAdvanced.test.ts` | 507 | 40 | Advanced Keyboard Navigation; Key Combination Parser |
| `realtimeProcessing.test.ts` | 489 | 47 | 实时数据处理引擎; 数据流缓冲 |
| `stockModelOperations.test.ts` | 479 | 47 | Stock Model Operations; Stock Code Validation |
| `dashboard.test.ts` | 471 | 29 | calculateMarketSummary; calculateChangeDistribution |
| `abTesting.test.ts` | 461 | 14 | A/B Testing Engine |
| `naturalLanguageQuery.test.ts` | 457 | 23 | NaturalLanguageQueryEngine 自然语言选股; 查询解析 |
| `orderBook.test.ts` | 449 | 12 | Order Book Engine |
| `candlestickPatterns.test.ts` | 443 | 21 | K线形态识别; 锤子线/上吊线 |
| `pwa.test.ts` | 443 | 32 | 缓存策略; 缓存版本管理 |
| `stateMachineInteraction.test.ts` | 424 | 33 | 状态机与用户交互; 搜索状态机 |
| `frontendConfig.test.ts` | 416 | 32 | Route Configuration; Sidebar Menu Structure |

*（另有 270 个同领域文件未列出）*

### engine（133 个文件 / 32377 行 / 2863 条断言）
| 文件 | 行数 | 断言 | 主要 describe |
|---|---|---|---|
| `tradingEngineDeep.test.ts` | 594 | 63 | Order Matching Engine; VWAP Calculation |
| `dataStorageEngine.test.ts` | 471 | 46 | 数据存储引擎; B+树索引 |
| `aiRecommendationEngine.test.ts` | 468 | 19 | AIRecommendationEngine AI评分推荐引擎; 单股票推荐 |
| `tradingEngine.test.ts` | 464 | 49 | 交易系统引擎; 订单管理 |
| `componentRenderEngine.test.ts` | 463 | 45 | 组件渲染引擎; 虚拟DOM差异算法 |
| `notification-email-template-engine.test.ts` | 436 | 38 | EmailTemplateEngine; Initialization |
| `notification-rate-limit-engine.test.ts` | 403 | 23 | RateLimitEngine; Rule Management |
| `wsMessageEngine.test.ts` | 389 | 31 | WebSocket消息处理引擎; WSMessageHandler |
| `themeEngineAdvanced.test.ts` | 389 | 35 | 前端主题引擎; 主题配置 |
| `dataVisualizationEngine.test.ts` | 387 | 38 | 数据可视化引擎; 坐标轴刻度计算 |
| `complianceEngine.test.ts` | 386 | 15 | Compliance Engine |
| `stockScreenerEngine.test.ts` | 384 | 27 | 股票筛选器引擎; filterStocks |

*（另有 121 个同领域文件未列出）*

### data（43 个文件 / 11610 行 / 1090 条断言）
| 文件 | 行数 | 断言 | 主要 describe |
|---|---|---|---|
| `inMemoryDatabase.test.ts` | 464 | 34 | InMemoryDatabase |
| `realtimeDataStream.test.ts` | 461 | 32 | Real-time Data Stream Processing; Quote Message Parsing |
| `dataSyncDeep.test.ts` | 458 | 36 | 同步时间计算; validateDataRecord 数据记录验证 |
| `dataProcessingUtil.test.ts` | 451 | 60 | Pagination Utility; Sorting Utility |
| `dataQualityAndUtils.test.ts` | 437 | 38 | 数据质量检查; 数据映射与转换 |
| `financialDataAnalysis.test.ts` | 390 | 33 | 财务数据分析引擎; 基本财务比率 |
| `dataEnrichment.test.ts` | 378 | 25 | Data Enrichment Pipeline; Batch Processing |
| `dataQualityETL.test.ts` | 371 | 46 | 数据质量与ETL管道; 数据清洗 |
| `databaseOperations.test.ts` | 370 | 32 | 数据库操作引擎; SQL查询构建器 |
| `dataQualityValidator.test.ts` | 354 | 32 | 数据质量验证引擎; 股票代码验证 |
| `databaseQuery.test.ts` | 352 | 29 | 数据库查询构建器测试; SELECT 构建 |
| `marketDataTransform.test.ts` | 348 | 34 | Market Data Transformation; processKLine |

*（另有 31 个同领域文件未列出）*

### api（25 个文件 / 7117 行 / 660 条断言）
| 文件 | 行数 | 断言 | 主要 describe |
|---|---|---|---|
| `apiGateway.test.ts` | 491 | 14 | API Gateway |
| `dataPipelineDeep.test.ts` | 470 | 38 | Data Pipeline Validation; Schema Validation |
| `dataPipeline.test.ts` | 463 | 47 | 数据管道与ETL; 数据验证 |
| `apiResponseFormatting.test.ts` | 456 | 29 | API Response Formatting; Stock Data Transforms |
| `apiQuota.test.ts` | 369 | 25 | API配额系统; 套餐配置 |
| `apiResponseFormatLogic.test.ts` | 352 | 27 | API响应格式化逻辑; successResponse |
| `marketDataPipeline.test.ts` | 350 | 53 | 市场数据处理管道; K线数据标准化 |
| `apiEndpointComprehensive.test.ts` | 339 | 31 | API Response Format; Stock Search API Logic |
| `apiComprehensiveB.test.ts` | 331 | 33 | API Comprehensive B - Stock Detail & Multi-dimensional |
| `apiEndpointsExtended.test.ts` | 283 | 25 | API 端点扩展测试; 股票搜索 API 逻辑 |
| `advancedDataPipeline.test.ts` | 272 | 29 | 高级数据管道引擎; 数据清洗管道 |
| `klineApi.test.ts` | 264 | 36 | K-Line API Logic; KLine Data Structure |

*（另有 13 个同领域文件未列出）*

### chart（16 个文件 / 3778 行 / 346 条断言）
| 文件 | 行数 | 断言 | 主要 describe |
|---|---|---|---|
| `chartInteractionsDeep.test.ts` | 431 | 38 | Chart Data Processing; Tooltip Positioning |
| `chartComponents.test.ts` | 415 | 41 | 图表组件; CandlestickWithVolume |
| `chartAnnotations.test.ts` | 316 | 27 | Chart Annotations & Drawing Tools; Fibonacci Retracement |
| `chartAnnotationLogic2.test.ts` | 292 | 16 | 图表标注逻辑; filterVisibleAnnotations |
| `chartRenderLogic.test.ts` | 279 | 29 | Chart Render Logic; Candlestick Rendering |
| `chartRenderingOptimization.test.ts` | 269 | 28 | Chart Rendering Optimization; LTTB降采样 |
| `chartAxisLogic.test.ts` | 239 | 30 | Chart Axis and Scale Logic; Y-Axis Scale |
| `chartSkeletonLogic.test.ts` | 229 | 21 | 图表骨架屏逻辑; calcSkeletonRows |
| `chartPerformanceUtil.test.ts` | 216 | 20 | Chart Performance Utils; Data Downsampling |
| `newChartComponents.test.ts` | 214 | 16 | 新图表组件逻辑; 河流图数据处理 |
| `chartAnnotationLogic.test.ts` | 174 | 8 | 图表标注逻辑; 趋势线计算 |
| `chartsMisc.test.ts` | 169 | 20 | VolumeChart; 成交量数据 |

*（另有 4 个同领域文件未列出）*

### trading（13 个文件 / 3460 行 / 350 条断言）
| 文件 | 行数 | 断言 | 主要 describe |
|---|---|---|---|
| `tradingAndAlerts.test.ts` | 453 | 29 | Trading System Logic; Alert System |
| `tradingStrategies.test.ts` | 418 | 37 | 网格交易策略; 止盈止损计算 |
| `tradingSimulation.test.ts` | 351 | 23 | 交易策略模拟引擎; K线数据生成 |
| `tradingRulesAStock.test.ts` | 343 | 46 | A-Share Trading Rules; Price Limit Rules |
| `blockTradingAnalysis.test.ts` | 316 | 26 | 大宗交易与机构行为分析引擎; 大宗交易分析 |
| `tradingRules.test.ts` | 265 | 39 | A-Share Trading Rules; Limit Prices |
| `tradingStrategiesDeep.test.ts` | 259 | 21 | Trading Strategies Deep; 信号生成 |
| `tradingAlgorithms.test.ts` | 258 | 35 | 交易算法与执行引擎; TWAP执行 |
| `tradingSystem.test.ts` | 191 | 26 | Trading System Logic; T+1 交易规则 |
| `gridTradingStrategy.test.ts` | 174 | 20 | 网格交易策略引擎; 等差网格 |
| `tradingCostAnalysis.test.ts` | 151 | 20 | 交易成本分析引擎; 佣金计算 |
| `tradingCostModel.test.ts` | 145 | 20 | 交易成本模型 |

*（另有 1 个同领域文件未列出）*

### websocket（12 个文件 / 3714 行 / 297 条断言）
| 文件 | 行数 | 断言 | 主要 describe |
|---|---|---|---|
| `websocketPool.test.ts` | 495 | 15 | WebSocket Pool Manager |
| `websocketDeep.test.ts` | 467 | 33 | WebSocket 连接管理; WebSocket 订阅管理 |
| `websocketSystemDeep.test.ts` | 446 | 38 | WebSocket系统; 消息格式验证 |
| `websocketLogic.test.ts` | 367 | 31 | WebSocket 消息处理逻辑; createMessage |
| `websocketProtocolV2.test.ts` | 302 | 23 | WebSocket协议层; 消息创建 |
| `websocketProtocol.test.ts` | 290 | 27 | WebSocket协议测试; 消息构造 |
| `websocketMessageHandler.test.ts` | 256 | 30 | WebSocket Message Handler Logic; Message Types |
| `websocketIntegration.test.ts` | 252 | 28 | WebSocket Integration Logic; Reconnection Strategy |
| `websocketProtocol2.test.ts` | 236 | 20 | WebSocket协议; 消息验证 |
| `websocketServer.test.ts` | 218 | 18 | WebSocket Server Logic; Room Management |
| `websocketLogic.test.ts` | 209 | 15 | WebSocket逻辑; WSMessageQueue |
| `webSocketProtocol3.test.ts` | 176 | 19 | WebSocket协议引擎 v3; 消息编解码 |

### notification（12 个文件 / 3439 行 / 282 条断言）
| 文件 | 行数 | 断言 | 主要 describe |
|---|---|---|---|
| `notification-types.test.ts` | 396 | 40 | Notification Types; NotificationType enum |
| `notification-channels.test.ts` | 380 | 28 | WebSocket Channel Handler; Email Channel Handler |
| `notificationDeep.test.ts` | 370 | 26 | renderTemplate 模板渲染; createNotification 创建通知 |
| `notification-coordinator.test.ts` | 361 | 20 | NotificationCoordinator; Channel Registration |
| `notificationBellLogic.test.ts` | 340 | 28 | 通知铃铛组件逻辑; formatUnreadBadge |
| `notificationsDeep.test.ts` | 313 | 27 | 通知与消息系统; 创建通知 |
| `notificationsAlerts.test.ts` | 309 | 30 | 通知与告警系统; 告警评估 |
| `notificationSystem.test.ts` | 256 | 24 | Notification & Alerting System; Notification Builder |
| `notifications.test.ts` | 223 | 30 | 通知系统API; 通知类型 |
| `notificationLogic.test.ts` | 196 | 10 | 通知逻辑; groupByType |
| `notificationComponents.test.tsx` | 159 | 8 | NotificationBell 组件逻辑; NotificationSettings 组件逻辑 |
| `notificationSystem.test.ts` | 136 | 11 | NotificationSystem |

### cache（7 个文件 / 2250 行 / 166 条断言）
| 文件 | 行数 | 断言 | 主要 describe |
|---|---|---|---|
| `multiTierCache.test.ts` | 409 | 15 | Multi-Tier Cache |
| `cacheDeep.test.ts` | 348 | 35 | cacheStrategy - TTL based cache; cacheStrategy - LRU eviction |
| `queryCacheAdvanced.test.ts` | 343 | 25 | AdvancedQueryCache; 基本操作 |
| `cacheSystemDeep.test.ts` | 335 | 31 | 缓存系统; LRU缓存实现 |
| `cachePrefetch.test.ts` | 312 | 18 | 数据缓存与预加载; DataCache基本操作 |
| `cacheStrategies.test.ts` | 280 | 19 | 缓存策略与性能优化; LRU缓存 |
| `cacheSerializationDeep.test.ts` | 223 | 23 | 缓存与序列化深度; LRU缓存 |

### manager（6 个文件 / 2502 行 / 120 条断言）
| 文件 | 行数 | 断言 | 主要 describe |
|---|---|---|---|
| `dataManager.test.ts` | 532 | 21 | DataManager 回测数据管理器; 数据获取 |
| `dataSourceManager.test.ts` | 479 | 18 | Data Source Manager |
| `portfolioStrategyManager.test.ts` | 447 | 21 | PortfolioStrategyManager 组合策略管理器; 策略CRUD |
| `riskManager.test.ts` | 387 | 12 | Risk Manager |
| `wsManagers.test.ts` | 340 | 27 | WebSocket管理器; 消息队列 |
| `notificationManager.test.ts` | 317 | 21 | 通知系统管理器; 通知管理 |

### backtest（6 个文件 / 1562 行 / 120 条断言）
| 文件 | 行数 | 断言 | 主要 describe |
|---|---|---|---|
| `backtestReport.test.ts` | 411 | 24 | BacktestReportGenerator 回测报告生成器; Markdown报告 |
| `selectionBacktest.test.ts` | 341 | 8 | SelectionBacktestEngine 选股回测集成; 回测执行 |
| `strategyBacktestDeep.test.ts` | 272 | 38 | 深度策略回测; 均线交叉策略 |
| `backtestRoutes.test.ts` | 187 | 20 | 回测系统API; 回测参数验证 |
| `eventDrivenBacktest.test.ts` | 185 | 12 | 事件驱动回测引擎; Bar事件处理 |
| `eventDrivenBacktest2.test.ts` | 166 | 18 | EventDrivenBacktest; 事件类型 |

### performance（6 个文件 / 1404 行 / 132 条断言）
| 文件 | 行数 | 断言 | 主要 describe |
|---|---|---|---|
| `performanceAnalyzer.test.ts` | 384 | 40 | PerformanceAnalyzer 绩效分析引擎; 基础初始化 |
| `performanceMonitorDeep.test.ts` | 303 | 41 | performanceMonitor - path normalization; performanceMonitor - percenti |
| `renderToolsPerformance.test.ts` | 296 | 28 | 前端渲染工具与性能; 虚拟滚动 |
| `performanceAttributionLogic.test.ts` | 154 | 5 | 性能归因分析; 收益归因计算 |
| `performanceDashboardLogic.test.ts` | 148 | 7 | 性能仪表盘逻辑; Web Vitals 评分 |
| `performanceMonitor.test.ts` | 119 | 11 | 性能监控; 健康评分 |

### portfolio（6 个文件 / 1270 行 / 130 条断言）
| 文件 | 行数 | 断言 | 主要 describe |
|---|---|---|---|
| `portfolioAnalysis.test.ts` | 300 | 38 | Portfolio Analysis; 组合收益率 |
| `portfolioOptimizer.test.ts` | 274 | 30 | 投资组合优化引擎; 最小方差权重 |
| `portfolioOptimization.test.ts` | 243 | 28 | 投资组合优化引擎; 协方差矩阵 |
| `portfolioPageLogic.test.ts` | 190 | 13 | 投资组合页面逻辑; 持仓市值计算 |
| `portfolioVisualization.test.ts` | 144 | 14 | 组合可视化引擎; 组合指标计算 |
| `portfolio.test.ts` | 119 | 7 | 投资组合管理; 持仓计算 |

### service（5 个文件 / 1548 行 / 125 条断言）
| 文件 | 行数 | 断言 | 主要 describe |
|---|---|---|---|
| `serviceWorkerEnhanced.test.ts` | 627 | 36 | Service Worker 增强功能; 缓存版本管理 |
| `apiService.test.ts` | 299 | 23 | API 服务层; 请求参数构建 |
| `enhancedWebsocketService.test.ts` | 285 | 41 | 增强WebSocket服务; 消息类型 |
| `dataSyncService.test.ts` | 209 | 20 | Data Sync Service; Sync Scheduler |
| `sectorServiceLogic.test.ts` | 128 | 5 | 板块服务逻辑; summarizeSector |

### ui（5 个文件 / 1436 行 / 116 条断言）
| 文件 | 行数 | 断言 | 主要 describe |
|---|---|---|---|
| `dashboardBuilder.test.ts` | 465 | 18 | Dashboard Builder |
| `uiLogicExtended.test.ts` | 314 | 37 | Component State Management Logic; Table Sort Logic |
| `uiPatterns.test.ts` | 265 | 26 | UI 模式测试; 空状态组件模式 |
| `circuitBreaker.test.ts` | 212 | 19 | Circuit Breaker Pattern; Basic States |
| `marketSentimentUI.test.ts` | 180 | 16 | 市场情绪UI; 情绪等级 |

### analytics（5 个文件 / 1328 行 / 149 条断言）
| 文件 | 行数 | 断言 | 主要 describe |
|---|---|---|---|
| `portfolioAnalytics.test.ts` | 418 | 47 | 投资组合分析; 组合收益计算 |
| `portfolioAnalytics.test.ts` | 268 | 42 | Portfolio Analytics Engine; 收益率计算 |
| `riskAnalyticsV2.test.ts` | 226 | 24 | 风险分析与度量V2; 历史VaR |
| `orderBookAnalytics.test.ts` | 221 | 15 | 盘口分析; 加权中间价 |
| `marketAnalytics.test.ts` | 195 | 21 | 市场分析引擎; 涨跌幅计算 |

### risk（5 个文件 / 1192 行 / 131 条断言）
| 文件 | 行数 | 断言 | 主要 describe |
|---|---|---|---|
| `riskMetrics.test.ts` | 372 | 49 | 风险度量引擎; VaR (风险价值) |
| `portfolioRisk.test.ts` | 285 | 24 | 投资组合风险分析; 持仓计算 |
| `portfolioRiskDeep.test.ts` | 222 | 27 | 投资组合风险分析; Beta系数 |
| `portfolioRisk.test.ts` | 179 | 17 | Portfolio Risk Analysis; Portfolio Valuation |
| `portfolioRiskMetrics.test.ts` | 134 | 14 | 投资组合风险指标 |

### factor（4 个文件 / 1225 行 / 93 条断言）
| 文件 | 行数 | 断言 | 主要 describe |
|---|---|---|---|
| `multiFactorModel.test.ts` | 449 | 20 | MultiFactorModel 多因子选股模型; 因子注册 |
| `quantFactorModels.test.ts` | 295 | 28 | 量化因子模型; Fama-French三因子 |
| `factorModeling.test.ts` | 252 | 26 | 因子模型; 综合因子评分 |
| `factorModel.test.ts` | 229 | 19 | 因子模型引擎; 因子收益计算 |

## 三、完整文件清单
| 文件 | 行数 | 断言数 |
|---|---|---|
| `backend/src/__tests__/abTesting.test.ts` | 461 | 14 |
| `backend/src/__tests__/adaptiveMAEngine.test.ts` | 197 | 14 |
| `backend/src/__tests__/advanced-screener.test.ts` | 153 | 13 |
| `backend/src/__tests__/advanced-screener3.test.ts` | 137 | 10 |
| `backend/src/__tests__/advancedFinancialCalc.test.ts` | 221 | 25 |
| `backend/src/__tests__/advancedFinancialEngine.test.ts` | 270 | 28 |
| `backend/src/__tests__/advancedIndicators.test.ts` | 193 | 15 |
| `backend/src/__tests__/advancedScreener.test.ts` | 360 | 32 |
| `backend/src/__tests__/aiStockSelection.test.ts` | 278 | 28 |
| `backend/src/__tests__/alertEngineAdvanced.test.ts` | 378 | 31 |
| `backend/src/__tests__/alertRulesEngine.test.ts` | 186 | 16 |
| `backend/src/__tests__/alerts.test.ts` | 221 | 16 |
| `backend/src/__tests__/alertsAndSectors.test.ts` | 306 | 26 |
| `backend/src/__tests__/alternativeDataEngine.test.ts` | 163 | 11 |
| `backend/src/__tests__/apiCacheLogic.test.ts` | 199 | 13 |
| `backend/src/__tests__/apiComprehensiveB.test.ts` | 331 | 33 |
| `backend/src/__tests__/apiDataModels.test.ts` | 180 | 19 |
| `backend/src/__tests__/apiDocs.test.ts` | 139 | 18 |
| `backend/src/__tests__/apiEndpointComprehensive.test.ts` | 339 | 31 |
| `backend/src/__tests__/apiEndpointsExtended.test.ts` | 283 | 25 |
| `backend/src/__tests__/apiErrorHandlingDeep.test.ts` | 228 | 34 |
| `backend/src/__tests__/apiGateway.test.ts` | 491 | 14 |
| `backend/src/__tests__/apiGatewayEngine.test.ts` | 354 | 25 |
| `backend/src/__tests__/apiGatewayEngineDeep.test.ts` | 352 | 33 |
| `backend/src/__tests__/apiGatewayV2.test.ts` | 262 | 35 |
| `backend/src/__tests__/apiQuota.test.ts` | 369 | 25 |
| `backend/src/__tests__/apiResponseFormatLogic.test.ts` | 352 | 27 |
| `backend/src/__tests__/apiResponseFormatting.test.ts` | 456 | 29 |
| `backend/src/__tests__/apiRouteMiddlewareEngine.test.ts` | 314 | 37 |
| `backend/src/__tests__/apiVersioning.test.ts` | 220 | 22 |
| `backend/src/__tests__/architecture.test.ts` | 178 | 11 |
| `backend/src/__tests__/assetAllocation.test.ts` | 239 | 15 |
| `backend/src/__tests__/auctionMechanism.test.ts` | 169 | 16 |
| `backend/src/__tests__/authEnhanced.test.ts` | 256 | 14 |
| `backend/src/__tests__/backtestEngineV2.test.ts` | 241 | 23 |
| `backend/src/__tests__/backtestRoutes.test.ts` | 187 | 20 |
| `backend/src/__tests__/backupRecovery.test.ts` | 209 | 12 |
| `backend/src/__tests__/batchOperations2.test.ts` | 163 | 7 |
| `backend/src/__tests__/benchmark.test.ts` | 356 | 15 |
| `backend/src/__tests__/block-trades.test.ts` | 194 | 20 |
| `backend/src/__tests__/blockTradeEngine.test.ts` | 154 | 14 |
| `backend/src/__tests__/blockTradesAndAI.test.ts` | 385 | 37 |
| `backend/src/__tests__/breadth.test.ts` | 164 | 15 |
| `backend/src/__tests__/businessLogicExtended.test.ts` | 278 | 25 |
| `backend/src/__tests__/cacheDeep.test.ts` | 348 | 35 |
| `backend/src/__tests__/cacheLayerEngine.test.ts` | 343 | 19 |
| `backend/src/__tests__/cachePerformanceEngine.test.ts` | 345 | 30 |
| `backend/src/__tests__/cachePolicyEngine.test.ts` | 158 | 14 |
| `backend/src/__tests__/cacheSerializationDeep.test.ts` | 223 | 23 |
| `backend/src/__tests__/cacheStrategies.test.ts` | 280 | 19 |
| `backend/src/__tests__/cacheSystemDeep.test.ts` | 335 | 31 |
| `backend/src/__tests__/candlestickAdvanced.test.ts` | 269 | 30 |
| `backend/src/__tests__/candlestickDeep.test.ts` | 337 | 44 |
| `backend/src/__tests__/candlestickPatterns.test.ts` | 443 | 21 |
| `backend/src/__tests__/candlestickPatternsDeep.test.ts` | 270 | 26 |
| `backend/src/__tests__/capital-flow-tracker.test.ts` | 168 | 6 |
| `backend/src/__tests__/circuitBreaker.test.ts` | 212 | 19 |
| `backend/src/__tests__/complianceEngine.test.ts` | 386 | 15 |
| `backend/src/__tests__/corporateActions.test.ts` | 183 | 19 |
| `backend/src/__tests__/corsMiddleware.test.ts` | 181 | 18 |
| `backend/src/__tests__/csvJsonExport.test.ts` | 162 | 19 |
| `backend/src/__tests__/darkPoolEngine.test.ts` | 187 | 11 |
| `backend/src/__tests__/dashboard.test.ts` | 471 | 29 |
| `backend/src/__tests__/dataAggregationPipeline.test.ts` | 276 | 20 |
| `backend/src/__tests__/dataEnrichment.test.ts` | 378 | 25 |
| `backend/src/__tests__/dataExportFormats.test.ts` | 155 | 19 |
| `backend/src/__tests__/dataModelIntegrity.test.ts` | 309 | 25 |
| `backend/src/__tests__/dataNormalization2.test.ts` | 182 | 22 |
| `backend/src/__tests__/dataPipeline.test.ts` | 463 | 47 |
| `backend/src/__tests__/dataPipelineDeep.test.ts` | 470 | 38 |
| `backend/src/__tests__/dataPipelineUtils.test.ts` | 204 | 18 |
| `backend/src/__tests__/dataProcessingUtil.test.ts` | 451 | 60 |
| `backend/src/__tests__/dataQualityAndUtils.test.ts` | 437 | 38 |
| `backend/src/__tests__/dataQualityChecks.test.ts` | 209 | 23 |
| `backend/src/__tests__/dataQualityETL.test.ts` | 371 | 46 |
| `backend/src/__tests__/dataQualityEngine.test.ts` | 275 | 36 |
| `backend/src/__tests__/dataQualityMetrics.test.ts` | 139 | 18 |
| `backend/src/__tests__/dataQualityScoring.test.ts` | 166 | 16 |
| `backend/src/__tests__/dataQualityValidator.test.ts` | 354 | 32 |
| `backend/src/__tests__/dataSource.test.ts` | 111 | 13 |
| `backend/src/__tests__/dataSourceManager.test.ts` | 479 | 18 |
| `backend/src/__tests__/dataSourcesHealth.test.ts` | 197 | 18 |
| `backend/src/__tests__/dataStorageEngine.test.ts` | 471 | 46 |
| `backend/src/__tests__/dataStreaming.test.ts` | 218 | 19 |
| `backend/src/__tests__/dataSync.test.ts` | 180 | 12 |
| `backend/src/__tests__/dataSyncDeep.test.ts` | 458 | 36 |
| `backend/src/__tests__/dataSyncLogic.test.ts` | 150 | 7 |
| `backend/src/__tests__/dataSyncService.test.ts` | 209 | 20 |
| `backend/src/__tests__/dataTransformPipeline.test.ts` | 334 | 28 |
| `backend/src/__tests__/dataValidationEngine.test.ts` | 351 | 32 |
| `backend/src/__tests__/dataValidationEngine2.test.ts` | 159 | 15 |
| `backend/src/__tests__/databaseDeepOperations.test.ts` | 212 | 21 |
| `backend/src/__tests__/databaseExtended.test.ts` | 293 | 23 |
| `backend/src/__tests__/databaseModels.test.ts` | 140 | 11 |
| `backend/src/__tests__/databaseOperations.test.ts` | 370 | 32 |
| `backend/src/__tests__/databaseOptimization.test.ts` | 226 | 20 |
| `backend/src/__tests__/databaseQuery.test.ts` | 352 | 29 |
| `backend/src/__tests__/dbConnectionPool.test.ts` | 304 | 33 |
| `backend/src/__tests__/deadHealthChainRemoved.test.ts` | 82 | 3 |
| `backend/src/__tests__/dependencyVulnScan.test.ts` | 183 | 15 |
| `backend/src/__tests__/deployOrchestrator2.test.ts` | 154 | 9 |
| `backend/src/__tests__/divergence.test.ts` | 177 | 7 |
| `backend/src/__tests__/earningsAnalysis.test.ts` | 160 | 18 |
| `backend/src/__tests__/encryption.test.ts` | 281 | 29 |
| `backend/src/__tests__/errorHandlingChain.test.ts` | 246 | 17 |
| `backend/src/__tests__/errorHandlingLogic.test.ts` | 194 | 12 |
| `backend/src/__tests__/etfRouting.test.ts` | 91 | 8 |
| `backend/src/__tests__/eventBusEngine.test.ts` | 339 | 19 |
| `backend/src/__tests__/eventDrivenArchitecture.test.ts` | 323 | 28 |
| `backend/src/__tests__/eventDrivenBacktest.test.ts` | 185 | 12 |
| `backend/src/__tests__/eventSystem.test.ts` | 360 | 29 |
| `backend/src/__tests__/exportLimits.test.ts` | 336 | 16 |
| `backend/src/__tests__/factorModel.test.ts` | 229 | 19 |
| `backend/src/__tests__/factorModeling.test.ts` | 252 | 26 |
| `backend/src/__tests__/featureFlagsEngine.test.ts` | 141 | 8 |
| `backend/src/__tests__/featureFlagsLogic.test.ts` | 310 | 20 |
| `backend/src/__tests__/fibonacciEngine.test.ts` | 165 | 11 |
| `backend/src/__tests__/financialCalculations.test.ts` | 253 | 31 |
| `backend/src/__tests__/financialDataAnalysis.test.ts` | 390 | 33 |
| `backend/src/__tests__/financialDataProcessor.test.ts` | 231 | 40 |
| `backend/src/__tests__/financialMetrics.test.ts` | 316 | 47 |
| `backend/src/__tests__/financialMetricsDeep.test.ts` | 257 | 39 |
| `backend/src/__tests__/financialModels.test.ts` | 331 | 42 |
| `backend/src/__tests__/financialRatios.test.ts` | 237 | 27 |
| `backend/src/__tests__/financialReportEngine.test.ts` | 302 | 29 |
| `backend/src/__tests__/financialStatementAnalysis.test.ts` | 367 | 48 |
| `backend/src/__tests__/financials.test.ts` | 225 | 14 |
| `backend/src/__tests__/fund-flow.test.ts` | 170 | 8 |
| `backend/src/__tests__/fundFlow.test.ts` | 173 | 10 |
| `backend/src/__tests__/fundFlowAnalysis.test.ts` | 293 | 32 |
| `backend/src/__tests__/fundFlowApi.test.ts` | 259 | 24 |
| `backend/src/__tests__/fundValuation.test.ts` | 197 | 27 |
| `backend/src/__tests__/garchEngine.test.ts` | 195 | 16 |
| `backend/src/__tests__/health.test.ts` | 136 | 16 |
| `backend/src/__tests__/healthCheckDeep.test.ts` | 182 | 17 |
| `backend/src/__tests__/healthCheckLogic.test.ts` | 288 | 27 |
| `backend/src/__tests__/hftSignalEngine.test.ts` | 173 | 11 |
| `backend/src/__tests__/hmmRegimeEngine.test.ts` | 181 | 11 |
| `backend/src/__tests__/httpValidationEngine.test.ts` | 383 | 37 |
| `backend/src/__tests__/ichimokuEngine.test.ts` | 174 | 9 |
| `backend/src/__tests__/inMemoryDatabase.test.ts` | 464 | 34 |
| `backend/src/__tests__/indexCalculation.test.ts` | 154 | 17 |
| `backend/src/__tests__/indexCalculationEngine.test.ts` | 220 | 21 |
| `backend/src/__tests__/indexWeightEngine.test.ts` | 165 | 13 |
| `backend/src/__tests__/industrySentimentEngine.test.ts` | 151 | 12 |
| `backend/src/__tests__/integrationFlow.test.ts` | 321 | 25 |
| `backend/src/__tests__/integrationLogic.test.ts` | 215 | 14 |
| `backend/src/__tests__/klineAndOrderBook.test.ts` | 288 | 23 |
| `backend/src/__tests__/klineApi.test.ts` | 264 | 36 |
| `backend/src/__tests__/liquidityEngine.test.ts` | 154 | 10 |
| `backend/src/__tests__/lockup-shares.test.ts` | 146 | 10 |
| `backend/src/__tests__/lockupShares.test.ts` | 406 | 39 |
| `backend/src/__tests__/logAnalyzer2.test.ts` | 122 | 6 |
| `backend/src/__tests__/macroEconomicAnalysis.test.ts` | 305 | 41 |
| `backend/src/__tests__/margin.test.ts` | 168 | 8 |
| `backend/src/__tests__/marginTradingEngine.test.ts` | 156 | 16 |
| `backend/src/__tests__/market-stats.test.ts` | 126 | 10 |
| `backend/src/__tests__/marketAggregation.test.ts` | 161 | 14 |
| `backend/src/__tests__/marketAnalytics.test.ts` | 195 | 21 |
| `backend/src/__tests__/marketDataPipeline.test.ts` | 350 | 53 |
| `backend/src/__tests__/marketDataProcessing.test.ts` | 237 | 22 |
| `backend/src/__tests__/marketDataProcessingEngine.test.ts` | 303 | 28 |
| `backend/src/__tests__/marketDepth.test.ts` | 248 | 14 |
| `backend/src/__tests__/marketImpactDecompositionEngine.test.ts` | 145 | 13 |
| `backend/src/__tests__/marketIndexCalculation.test.ts` | 315 | 30 |
| `backend/src/__tests__/marketMicrostructure.test.ts` | 294 | 28 |
| `backend/src/__tests__/marketRegimeDetection.test.ts` | 228 | 21 |
| `backend/src/__tests__/marketRegimeV2.test.ts` | 152 | 15 |
| `backend/src/__tests__/marketSentimentCalc.test.ts` | 137 | 12 |
| `backend/src/__tests__/marketSentimentEngine.test.ts` | 245 | 42 |
| `backend/src/__tests__/marketStats.test.ts` | 236 | 22 |
| `backend/src/__tests__/matchingEngine.test.ts` | 280 | 23 |
| `backend/src/__tests__/messageQueue.test.ts` | 253 | 18 |
| `backend/src/__tests__/microstructureEngine.test.ts` | 219 | 14 |
| `backend/src/__tests__/middlewareComprehensive.test.ts` | 161 | 14 |
| `backend/src/__tests__/middlewareDeep.test.ts` | 350 | 25 |
| `backend/src/__tests__/middlewarePatterns.test.ts` | 235 | 18 |
| `backend/src/__tests__/migration.test.ts` | 349 | 17 |
| `backend/src/__tests__/multiAssetAllocationEngine.test.ts` | 150 | 12 |
| `backend/src/__tests__/multiTierCache.test.ts` | 409 | 15 |
| `backend/src/__tests__/networkProtocol.test.ts` | 357 | 31 |
| `backend/src/__tests__/northboundFlow.test.ts` | 257 | 11 |
| `backend/src/__tests__/northboundFlowEngine.test.ts` | 168 | 12 |
| `backend/src/__tests__/notification-channels.test.ts` | 380 | 28 |
| `backend/src/__tests__/notification-coordinator.test.ts` | 361 | 20 |
| `backend/src/__tests__/notification-email-template-engine.test.ts` | 436 | 38 |
| `backend/src/__tests__/notification-rate-limit-engine.test.ts` | 403 | 23 |
| `backend/src/__tests__/notification-types.test.ts` | 396 | 40 |
| `backend/src/__tests__/notificationDeep.test.ts` | 370 | 26 |
| `backend/src/__tests__/notificationLogic.test.ts` | 196 | 10 |
| `backend/src/__tests__/notificationSystem.test.ts` | 256 | 24 |
| `backend/src/__tests__/notifications.test.ts` | 223 | 30 |
| `backend/src/__tests__/optionPricing.test.ts` | 167 | 17 |
| `backend/src/__tests__/optionsEngine.test.ts` | 193 | 23 |
| `backend/src/__tests__/optionsGreeks.test.ts` | 185 | 17 |
| `backend/src/__tests__/order-book.test.ts` | 188 | 11 |
| `backend/src/__tests__/orderBook.test.ts` | 449 | 12 |
| `backend/src/__tests__/orderBookAggregation.test.ts` | 149 | 18 |
| `backend/src/__tests__/orderBookAnalysis.test.ts` | 253 | 25 |
| `backend/src/__tests__/orderBookAnalytics.test.ts` | 221 | 15 |
| `backend/src/__tests__/orderBookDeep.test.ts` | 162 | 15 |
| `backend/src/__tests__/orderManagement.test.ts` | 366 | 42 |
| `backend/src/__tests__/orderMatching.test.ts` | 244 | 16 |
| `backend/src/__tests__/orderMatchingEngine.test.ts` | 190 | 21 |
| `backend/src/__tests__/patternAndBreadth.test.ts` | 256 | 24 |
| `backend/src/__tests__/patternRecognition.test.ts` | 332 | 40 |
| `backend/src/__tests__/paymentGateway.test.ts` | 196 | 15 |
| `backend/src/__tests__/performanceMonitor.test.ts` | 119 | 11 |
| `backend/src/__tests__/performanceMonitorDeep.test.ts` | 303 | 41 |
| `backend/src/__tests__/portfolio.test.ts` | 119 | 7 |
| `backend/src/__tests__/portfolioAnalysis.test.ts` | 300 | 38 |
| `backend/src/__tests__/portfolioAnalytics.test.ts` | 418 | 47 |
| `backend/src/__tests__/portfolioCalculationEngine.test.ts` | 253 | 19 |
| `backend/src/__tests__/portfolioEngine.test.ts` | 311 | 29 |
| `backend/src/__tests__/portfolioOptimizer.test.ts` | 274 | 30 |
| `backend/src/__tests__/portfolioRisk.test.ts` | 179 | 17 |
| `backend/src/__tests__/portfolioRiskDeep.test.ts` | 222 | 27 |
| `backend/src/__tests__/portfolioRiskMetrics.test.ts` | 134 | 14 |
| `backend/src/__tests__/positionManagement.test.ts` | 271 | 20 |
| `backend/src/__tests__/positionSizingEngine.test.ts` | 168 | 22 |
| `backend/src/__tests__/pricingComparison.test.ts` | 236 | 16 |
| `backend/src/__tests__/quantFactorModels.test.ts` | 295 | 28 |
| `backend/src/__tests__/quantitativeMetrics.test.ts` | 197 | 22 |
| `backend/src/__tests__/quantitativeModels.test.ts` | 399 | 47 |
| `backend/src/__tests__/queryCacheAdvanced.test.ts` | 343 | 25 |
| `backend/src/__tests__/queryOptimizerEngine.test.ts` | 165 | 7 |
| `backend/src/__tests__/rateLimit.test.ts` | 145 | 9 |
| `backend/src/__tests__/rateLimitEngine2.test.ts` | 155 | 10 |
| `backend/src/__tests__/rateLimiterDeep.test.ts` | 315 | 21 |
| `backend/src/__tests__/rateLimitingPatterns.test.ts` | 273 | 17 |
| `backend/src/__tests__/realOptionsEngine.test.ts` | 141 | 14 |
| `backend/src/__tests__/realtimeDataEngine.test.ts` | 257 | 27 |
| `backend/src/__tests__/realtimeProcessing.test.ts` | 489 | 47 |
| `backend/src/__tests__/realtimeQuoteProcessing.test.ts` | 223 | 25 |
| `backend/src/__tests__/referral.test.ts` | 199 | 13 |
| `backend/src/__tests__/reportEngine.test.ts` | 326 | 37 |
| `backend/src/__tests__/retryFaultTolerance.test.ts` | 218 | 15 |
| `backend/src/__tests__/returnAttributionEngine.test.ts` | 148 | 9 |
| `backend/src/__tests__/returnDistributionEngine.test.ts` | 145 | 12 |
| `backend/src/__tests__/riskAnalyticsV2.test.ts` | 226 | 24 |
| `backend/src/__tests__/riskManagementEngine.test.ts` | 298 | 33 |
| `backend/src/__tests__/riskManager.test.ts` | 387 | 12 |
| `backend/src/__tests__/riskMetrics.test.ts` | 372 | 49 |
| `backend/src/__tests__/screener.test.ts` | 168 | 16 |
| `backend/src/__tests__/screenerEngine.test.ts` | 207 | 18 |
| `backend/src/__tests__/screenerEngineDeep.test.ts` | 214 | 19 |
| `backend/src/__tests__/screeningEngine.test.ts` | 357 | 40 |
| `backend/src/__tests__/searchRecommendationEngine.test.ts` | 269 | 23 |
| `backend/src/__tests__/sectorAnalysis.test.ts` | 195 | 11 |
| `backend/src/__tests__/sectorAnalysisEngine.test.ts` | 308 | 36 |
| `backend/src/__tests__/sectorClassification.test.ts` | 208 | 27 |
| `backend/src/__tests__/sectorHeatmap.test.ts` | 152 | 15 |
| `backend/src/__tests__/sectorRotation.test.ts` | 293 | 28 |
| `backend/src/__tests__/sectorRotationAdvanced.test.ts` | 240 | 28 |
| `backend/src/__tests__/sectorServiceLogic.test.ts` | 128 | 5 |
| `backend/src/__tests__/sectors.test.ts` | 181 | 16 |
| `backend/src/__tests__/securityAuthSystem.test.ts` | 322 | 34 |
| `backend/src/__tests__/securityEnhanced.test.ts` | 176 | 19 |
| `backend/src/__tests__/securityHeadersDeep.test.ts` | 198 | 31 |
| `backend/src/__tests__/securityUtils.test.ts` | 245 | 28 |
| `backend/src/__tests__/serialization.test.ts` | 230 | 24 |
| `backend/src/__tests__/serviceDegradationEngine.test.ts` | 170 | 12 |
| `backend/src/__tests__/shareholder-changes.test.ts` | 161 | 12 |
| `backend/src/__tests__/smartMoneyEngine.test.ts` | 182 | 12 |
| `backend/src/__tests__/social.test.ts` | 199 | 19 |
| `backend/src/__tests__/sqlInjectionSim.test.ts` | 269 | 29 |
| `backend/src/__tests__/stock-compare.test.ts` | 162 | 10 |
| `backend/src/__tests__/stock.test.ts` | 199 | 18 |
| `backend/src/__tests__/stockAggregationEngine.test.ts` | 359 | 39 |
| `backend/src/__tests__/stockCompare.test.ts` | 240 | 19 |
| `backend/src/__tests__/stockListApi.test.ts` | 237 | 42 |
| `backend/src/__tests__/stockModelOperations.test.ts` | 479 | 47 |
| `backend/src/__tests__/stockScreenerEngine.test.ts` | 384 | 27 |
| `backend/src/__tests__/strategyBacktestDeep.test.ts` | 272 | 38 |
| `backend/src/__tests__/subscription.test.ts` | 355 | 26 |
| `backend/src/__tests__/subscriptionLogic.test.ts` | 164 | 9 |
| `backend/src/__tests__/taskScheduler2.test.ts` | 183 | 11 |
| `backend/src/__tests__/taskSchedulerLogic.test.ts` | 178 | 9 |
| `backend/src/__tests__/technicalIndicatorsExtended.test.ts` | 213 | 18 |
| `backend/src/__tests__/timeSeriesAnalysis.test.ts` | 324 | 23 |
| `backend/src/__tests__/timeSeriesEngineV2.test.ts` | 289 | 30 |
| `backend/src/__tests__/timeSeriesProcessing.test.ts` | 233 | 18 |
| `backend/src/__tests__/top-traders.test.ts` | 173 | 9 |
| `backend/src/__tests__/tradeCostModelV2.test.ts` | 147 | 16 |
| `backend/src/__tests__/tradeExecution.test.ts` | 287 | 36 |
| `backend/src/__tests__/tradingAlgorithms.test.ts` | 258 | 35 |
| `backend/src/__tests__/tradingAndAlerts.test.ts` | 453 | 29 |
| `backend/src/__tests__/tradingCostModel.test.ts` | 145 | 20 |
| `backend/src/__tests__/tradingEngine.test.ts` | 464 | 49 |
| `backend/src/__tests__/tradingEngineDeep.test.ts` | 594 | 63 |
| `backend/src/__tests__/tradingRules.test.ts` | 265 | 39 |
| `backend/src/__tests__/tradingRulesAStock.test.ts` | 343 | 46 |
| `backend/src/__tests__/tradingSimulation.test.ts` | 351 | 23 |
| `backend/src/__tests__/tradingStrategies.test.ts` | 418 | 37 |
| `backend/src/__tests__/tradingStrategiesDeep.test.ts` | 259 | 21 |
| `backend/src/__tests__/tradingSystem.test.ts` | 191 | 26 |
| `backend/src/__tests__/user.test.ts` | 133 | 13 |
| `backend/src/__tests__/validation.test.ts` | 171 | 23 |
| `backend/src/__tests__/volRiskPremiumEngine.test.ts` | 120 | 12 |
| `backend/src/__tests__/volatilityModeling.test.ts` | 315 | 35 |
| `backend/src/__tests__/watchlist.test.ts` | 92 | 9 |
| `backend/src/__tests__/websocketDeep.test.ts` | 467 | 33 |
| `backend/src/__tests__/websocketIntegration.test.ts` | 252 | 28 |
| `backend/src/__tests__/websocketLogic.test.ts` | 367 | 31 |
| `backend/src/__tests__/websocketMessageHandler.test.ts` | 256 | 30 |
| `backend/src/__tests__/websocketPool.test.ts` | 495 | 15 |
| `backend/src/__tests__/websocketProtocol.test.ts` | 290 | 27 |
| `backend/src/__tests__/websocketServer.test.ts` | 218 | 18 |
| `backend/src/__tests__/websocketSystemDeep.test.ts` | 446 | 38 |
| `backend/src/__tests__/wsMessageEngine.test.ts` | 389 | 31 |
| `backend/src/__tests__/wsMessageHandler.test.ts` | 160 | 12 |
| `backend/src/__tests__/wyckoffEngine.test.ts` | 169 | 11 |
| `frontend/src/__tests__/a11yCompliance.test.ts` | 211 | 18 |
| `frontend/src/__tests__/a11yCss.test.ts` | 132 | 19 |
| `frontend/src/__tests__/accessibilityDeep.test.ts` | 296 | 21 |
| `frontend/src/__tests__/accessibilityTools.test.ts` | 177 | 20 |
| `frontend/src/__tests__/advancedChartCalcEngine.test.ts` | 228 | 22 |
| `frontend/src/__tests__/advancedChartLogic.test.ts` | 143 | 10 |
| `frontend/src/__tests__/advancedDataPipeline.test.ts` | 272 | 29 |
| `frontend/src/__tests__/advancedFilters.test.ts` | 195 | 18 |
| `frontend/src/__tests__/aiRecommendationEngine.test.ts` | 468 | 19 |
| `frontend/src/__tests__/aiStockSelectionPageLogic.test.ts` | 233 | 23 |
| `frontend/src/__tests__/alertsPageLogic.test.ts` | 168 | 13 |
| `frontend/src/__tests__/algoExecutionEngine.test.ts` | 162 | 10 |
| `frontend/src/__tests__/alphaAttributionEngine.test.ts` | 153 | 10 |
| `frontend/src/__tests__/animationEngine.test.ts` | 307 | 30 |
| `frontend/src/__tests__/animationLogic.test.ts` | 199 | 27 |
| `frontend/src/__tests__/animationSystem.test.ts` | 267 | 37 |
| `frontend/src/__tests__/anomalyDetectionEngine2.test.ts` | 119 | 8 |
| `frontend/src/__tests__/apiCacheStrategy.test.ts` | 162 | 12 |
| `frontend/src/__tests__/apiService.test.ts` | 299 | 23 |
| `frontend/src/__tests__/apiUtils.test.ts` | 264 | 21 |
| `frontend/src/__tests__/appLayout.test.ts` | 243 | 33 |
| `frontend/src/__tests__/backtestEngineCore.test.ts` | 194 | 20 |
| `frontend/src/__tests__/backtestEngineCore2.test.ts` | 144 | 13 |
| `frontend/src/__tests__/backtestReport.test.ts` | 411 | 24 |
| `frontend/src/__tests__/backtestValidationEngine.test.ts` | 186 | 10 |
| `frontend/src/__tests__/blockTradeDeepEngine.test.ts` | 154 | 10 |
| `frontend/src/__tests__/blockTradingAnalysis.test.ts` | 316 | 26 |
| `frontend/src/__tests__/cachePrefetch.test.ts` | 312 | 18 |
| `frontend/src/__tests__/candlestickEngine.test.ts` | 281 | 33 |
| `frontend/src/__tests__/candlestickPatterns.test.ts` | 127 | 7 |
| `frontend/src/__tests__/capitalHeatmapEngine.test.ts` | 146 | 10 |
| `frontend/src/__tests__/chartAnnotationLogic.test.ts` | 174 | 8 |
| `frontend/src/__tests__/chartAnnotationLogic2.test.ts` | 292 | 16 |
| `frontend/src/__tests__/chartAnnotations.test.ts` | 316 | 27 |
| `frontend/src/__tests__/chartAxisLogic.test.ts` | 239 | 30 |
| `frontend/src/__tests__/chartComponents.test.ts` | 415 | 41 |
| `frontend/src/__tests__/chartDataEngine.test.ts` | 327 | 28 |
| `frontend/src/__tests__/chartDataEngineV2.test.ts` | 273 | 24 |
| `frontend/src/__tests__/chartInteractionsDeep.test.ts` | 431 | 38 |
| `frontend/src/__tests__/chartLogic.test.ts` | 156 | 9 |
| `frontend/src/__tests__/chartPerformanceUtil.test.ts` | 216 | 20 |
| `frontend/src/__tests__/chartRenderEngine.test.ts` | 261 | 27 |
| `frontend/src/__tests__/chartRenderLogic.test.ts` | 279 | 29 |
| `frontend/src/__tests__/chartRenderingOptimization.test.ts` | 269 | 28 |
| `frontend/src/__tests__/chartSkeleton.test.ts` | 105 | 13 |
| `frontend/src/__tests__/chartSkeletonLogic.test.ts` | 229 | 21 |
| `frontend/src/__tests__/chartThemeEngine.test.ts` | 145 | 14 |
| `frontend/src/__tests__/chartsMisc.test.ts` | 169 | 20 |
| `frontend/src/__tests__/chineseMarketRules.test.ts` | 296 | 46 |
| `frontend/src/__tests__/collapsibleSection.test.ts` | 127 | 15 |
| `frontend/src/__tests__/colorContrast.test.ts` | 270 | 29 |
| `frontend/src/__tests__/componentLogic.test.ts` | 183 | 17 |
| `frontend/src/__tests__/componentLogicDeep.test.ts` | 237 | 29 |
| `frontend/src/__tests__/componentRenderEngine.test.ts` | 463 | 45 |
| `frontend/src/__tests__/componentStateLogic.test.ts` | 382 | 31 |
| `frontend/src/__tests__/customDashboard.test.ts` | 183 | 18 |
| `frontend/src/__tests__/dashboardBuilder.test.ts` | 465 | 18 |
| `frontend/src/__tests__/dataExportEngine.test.ts` | 273 | 19 |
| `frontend/src/__tests__/dataExportLogic.test.ts` | 133 | 9 |
| `frontend/src/__tests__/dataExportReport.test.ts` | 250 | 21 |
| `frontend/src/__tests__/dataExportUtil.test.ts` | 280 | 38 |
| `frontend/src/__tests__/dataGridEngine.test.ts` | 315 | 39 |
| `frontend/src/__tests__/dataManager.test.ts` | 532 | 21 |
| `frontend/src/__tests__/dataPipeline.test.ts` | 155 | 9 |
| `frontend/src/__tests__/dataPrefetchEngine.test.ts` | 151 | 17 |
| `frontend/src/__tests__/dataProcessingEngine.test.ts` | 381 | 42 |
| `frontend/src/__tests__/dataStreamProcessing.test.ts` | 292 | 25 |
| `frontend/src/__tests__/dataTransformEngine.test.ts` | 363 | 43 |
| `frontend/src/__tests__/dataTransformLogic.test.ts` | 164 | 11 |
| `frontend/src/__tests__/dataTransformV2.test.ts` | 248 | 26 |
| `frontend/src/__tests__/dataTransformationPipeline.test.ts` | 244 | 28 |
| `frontend/src/__tests__/dataVisualization.test.ts` | 240 | 32 |
| `frontend/src/__tests__/dataVisualizationAdvanced.test.ts` | 292 | 32 |
| `frontend/src/__tests__/dataVisualizationEngine.test.ts` | 387 | 38 |
| `frontend/src/__tests__/dividendGrowthEngine.test.ts` | 155 | 10 |
| `frontend/src/__tests__/dragonTigerDeepEngine.test.ts` | 199 | 10 |
| `frontend/src/__tests__/dragonTigerPageLogic.test.ts` | 163 | 12 |
| `frontend/src/__tests__/earningsRevisionTracker2.test.ts` | 158 | 10 |
| `frontend/src/__tests__/emptyStates.test.ts` | 173 | 20 |
| `frontend/src/__tests__/enhancedWSLogic.test.ts` | 279 | 18 |
| `frontend/src/__tests__/enhancedWSTypes.test.ts` | 181 | 24 |
| `frontend/src/__tests__/enhancedWebsocketService.test.ts` | 285 | 41 |
| `frontend/src/__tests__/errorBoundaryLogic.test.ts` | 263 | 22 |
| `frontend/src/__tests__/errorResilience.test.ts` | 247 | 17 |
| `frontend/src/__tests__/etfArbMonitorEngine.test.ts` | 133 | 10 |
| `frontend/src/__tests__/etfDividendEngine.test.ts` | 291 | 30 |
| `frontend/src/__tests__/etfEnhancedLogic.test.ts` | 134 | 10 |
| `frontend/src/__tests__/etfPremiumMonitorV2.test.ts` | 142 | 10 |
| `frontend/src/__tests__/eventDrivenBacktest2.test.ts` | 166 | 18 |
| `frontend/src/__tests__/eventDrivenStrategyEngine2.test.ts` | 194 | 10 |
| `frontend/src/__tests__/eventSystem.test.ts` | 262 | 26 |
| `frontend/src/__tests__/exportButton.test.ts` | 134 | 17 |
| `frontend/src/__tests__/featureEngineering.test.ts` | 170 | 16 |
| `frontend/src/__tests__/financialCalcsAndPipelines.test.ts` | 363 | 45 |
| `frontend/src/__tests__/financialCalculationsEngine.test.ts` | 254 | 38 |
| `frontend/src/__tests__/financialRatioEngine.test.ts` | 374 | 57 |
| `frontend/src/__tests__/financialStatementCompare.test.ts` | 195 | 10 |
| `frontend/src/__tests__/financialsEtfMargin.test.ts` | 198 | 25 |
| `frontend/src/__tests__/focusRing.test.ts` | 90 | 11 |
| `frontend/src/__tests__/formAndFilterLogic.test.ts` | 265 | 35 |
| `frontend/src/__tests__/formValidationDeep.test.ts` | 153 | 14 |
| `frontend/src/__tests__/fraudWarningEngine2.test.ts` | 179 | 10 |
| `frontend/src/__tests__/frontendConfig.test.ts` | 416 | 32 |
| `frontend/src/__tests__/fundFlowAnalysis.test.ts` | 316 | 27 |
| `frontend/src/__tests__/fundFlowChart.test.ts` | 131 | 20 |
| `frontend/src/__tests__/fundManagementEngine.test.ts` | 171 | 24 |
| `frontend/src/__tests__/gestureHooks.test.ts` | 210 | 25 |
| `frontend/src/__tests__/globalSearch.test.ts` | 176 | 18 |
| `frontend/src/__tests__/globalSearchLogic.test.ts` | 310 | 28 |
| `frontend/src/__tests__/gridTradingStrategy.test.ts` | 174 | 20 |
| `frontend/src/__tests__/hookLogic.test.ts` | 211 | 17 |
| `frontend/src/__tests__/i18nMultiLocale.test.ts` | 368 | 34 |
| `frontend/src/__tests__/indexCalculationEngine.test.ts` | 283 | 40 |
| `frontend/src/__tests__/indexRebalanceImpact.test.ts` | 173 | 10 |
| `frontend/src/__tests__/industryComparisonLogic.test.ts` | 147 | 7 |
| `frontend/src/__tests__/industryCyclePrediction.test.ts` | 159 | 10 |
| `frontend/src/__tests__/industryHeatmap.test.ts` | 151 | 20 |
| `frontend/src/__tests__/industryProsperityTracker.test.ts` | 178 | 10 |
| `frontend/src/__tests__/intradaySessionEngine.test.ts` | 204 | 10 |
| `frontend/src/__tests__/keyboardNavAdvanced.test.ts` | 507 | 40 |
| `frontend/src/__tests__/keyboardShortcutEngine.test.ts` | 176 | 22 |
| `frontend/src/__tests__/languageSwitcher.test.ts` | 124 | 14 |
| `frontend/src/__tests__/layoutComponents.test.ts` | 363 | 32 |
| `frontend/src/__tests__/layoutEngine.test.ts` | 315 | 29 |
| `frontend/src/__tests__/lazyPage.test.ts` | 97 | 12 |
| `frontend/src/__tests__/lazyPageLogic.test.ts` | 202 | 19 |
| `frontend/src/__tests__/limitUpDownAnalysisLogic.test.ts` | 127 | 8 |
| `frontend/src/__tests__/listNavigation.test.ts` | 188 | 22 |
| `frontend/src/__tests__/lockupAnalysisLogic.test.ts` | 140 | 5 |
| `frontend/src/__tests__/lockupCalendarPageLogic.test.ts` | 127 | 9 |
| `frontend/src/__tests__/macroDashboardEngine.test.ts` | 164 | 10 |
| `frontend/src/__tests__/marginTradingPageLogic.test.ts` | 136 | 8 |
| `frontend/src/__tests__/marketDashboard.test.ts` | 172 | 21 |
| `frontend/src/__tests__/marketDataTransform.test.ts` | 348 | 34 |
| `frontend/src/__tests__/marketHeatDashboard.test.ts` | 116 | 11 |
| `frontend/src/__tests__/marketHeatDashboardLogic.test.ts` | 192 | 14 |
| `frontend/src/__tests__/marketHeatLogic.test.ts` | 221 | 17 |
| `frontend/src/__tests__/marketMicrostructure.test.ts` | 198 | 21 |
| `frontend/src/__tests__/marketRegimeDetection.test.ts` | 229 | 27 |
| `frontend/src/__tests__/marketSentimentAnalysis.test.ts` | 200 | 19 |
| `frontend/src/__tests__/marketSentimentUI.test.ts` | 180 | 16 |
| `frontend/src/__tests__/marketStatsPageLogic.test.ts` | 195 | 12 |
| `frontend/src/__tests__/microFeedback.test.ts` | 106 | 14 |
| `frontend/src/__tests__/mobileComponents.test.ts` | 152 | 20 |
| `frontend/src/__tests__/mobileGestures.test.ts` | 223 | 31 |
| `frontend/src/__tests__/monteCarloSimulation.test.ts` | 407 | 45 |
| `frontend/src/__tests__/motionTokens.test.ts` | 127 | 19 |
| `frontend/src/__tests__/multiFactorModel.test.ts` | 449 | 20 |
| `frontend/src/__tests__/naturalLanguageQuery.test.ts` | 457 | 23 |
| `frontend/src/__tests__/navMenuLogic.test.ts` | 234 | 24 |
| `frontend/src/__tests__/navigationState.test.ts` | 157 | 15 |
| `frontend/src/__tests__/newChartComponents.test.ts` | 214 | 16 |
| `frontend/src/__tests__/newsPageLogic.test.ts` | 152 | 12 |
| `frontend/src/__tests__/noRootAbsoluteAnchor.test.ts` | 246 | 5 |
| `frontend/src/__tests__/notificationBellLogic.test.ts` | 340 | 28 |
| `frontend/src/__tests__/notificationComponents.test.tsx` | 159 | 8 |
| `frontend/src/__tests__/notificationEngine.test.ts` | 321 | 20 |
| `frontend/src/__tests__/notificationEngine2.test.ts` | 186 | 13 |
| `frontend/src/__tests__/notificationManager.test.ts` | 317 | 21 |
| `frontend/src/__tests__/notificationSystem.test.ts` | 136 | 11 |
| `frontend/src/__tests__/notificationsAlerts.test.ts` | 309 | 30 |
| `frontend/src/__tests__/notificationsDeep.test.ts` | 313 | 27 |
| `frontend/src/__tests__/offline.test.ts` | 197 | 9 |
| `frontend/src/__tests__/offlineModeUtil.test.ts` | 209 | 20 |
| `frontend/src/__tests__/onboarding.test.ts` | 127 | 17 |
| `frontend/src/__tests__/optionsAnalysisLogic.test.ts` | 127 | 9 |
| `frontend/src/__tests__/optionsChainAnalysis.test.ts` | 384 | 43 |
| `frontend/src/__tests__/optionsVolSurface.test.ts` | 140 | 14 |
| `frontend/src/__tests__/orderBookAnalysis.test.ts` | 255 | 23 |
| `frontend/src/__tests__/orderBookAnalyzer.test.ts` | 163 | 15 |
| `frontend/src/__tests__/pageRoutingConfig.test.ts` | 120 | 12 |
| `frontend/src/__tests__/paginationDeep.test.ts` | 225 | 25 |
| `frontend/src/__tests__/performanceAnalyzer.test.ts` | 384 | 40 |
| `frontend/src/__tests__/performanceAttributionLogic.test.ts` | 154 | 5 |
| `frontend/src/__tests__/performanceDashboardLogic.test.ts` | 148 | 7 |
| `frontend/src/__tests__/portfolioAnalytics.test.ts` | 268 | 42 |
| `frontend/src/__tests__/portfolioEngine.test.ts` | 373 | 38 |
| `frontend/src/__tests__/portfolioOptimization.test.ts` | 243 | 28 |
| `frontend/src/__tests__/portfolioOptimizationEngine.test.ts` | 142 | 9 |
| `frontend/src/__tests__/portfolioPageLogic.test.ts` | 190 | 13 |
| `frontend/src/__tests__/portfolioRisk.test.ts` | 285 | 24 |
| `frontend/src/__tests__/portfolioStrategyManager.test.ts` | 447 | 21 |
| `frontend/src/__tests__/portfolioVisualization.test.ts` | 144 | 14 |
| `frontend/src/__tests__/pwa.test.ts` | 443 | 32 |
| `frontend/src/__tests__/pwaExtended.test.ts` | 206 | 17 |
| `frontend/src/__tests__/quantAttributionV2.test.ts` | 177 | 10 |
| `frontend/src/__tests__/quantFactorMiningEngine2.test.ts` | 154 | 10 |
| `frontend/src/__tests__/realTimeData.test.ts` | 239 | 28 |
| `frontend/src/__tests__/realtimeDataProcessing.test.ts` | 183 | 15 |
| `frontend/src/__tests__/realtimeDataStream.test.ts` | 461 | 32 |
| `frontend/src/__tests__/realtimeMarketEngine.test.ts` | 147 | 21 |
| `frontend/src/__tests__/realtimeQuoteAggregator.test.ts` | 195 | 11 |
| `frontend/src/__tests__/renderToolsPerformance.test.ts` | 296 | 28 |
| `frontend/src/__tests__/reportCenterRatingChangeCopy.test.ts` | 31 | 3 |
| `frontend/src/__tests__/responsiveLayout.test.ts` | 179 | 26 |
| `frontend/src/__tests__/responsiveLayoutDeep.test.ts` | 275 | 27 |
| `frontend/src/__tests__/responsiveLayoutEngine2.test.ts` | 274 | 18 |
| `frontend/src/__tests__/responsiveLayoutProper.test.ts` | 248 | 21 |
| `frontend/src/__tests__/responsiveUtilsLogic.test.ts` | 229 | 23 |
| `frontend/src/__tests__/riskAlertEngine.test.ts` | 231 | 10 |
| `frontend/src/__tests__/rotationEngine.test.ts` | 127 | 13 |
| `frontend/src/__tests__/routerNavigation.test.ts` | 209 | 25 |
| `frontend/src/__tests__/routingLogic.test.ts` | 229 | 20 |
| `frontend/src/__tests__/screenerLogic.test.ts` | 111 | 10 |
| `frontend/src/__tests__/screenerPageLogic.test.ts` | 173 | 8 |
| `frontend/src/__tests__/screeningEngineDeep.test.ts` | 203 | 19 |
| `frontend/src/__tests__/scrollReveal.test.ts` | 110 | 13 |
| `frontend/src/__tests__/searchEngine.test.ts` | 352 | 14 |
| `frontend/src/__tests__/searchHighlight.test.ts` | 95 | 10 |
| `frontend/src/__tests__/searchHighlightLogic.test.ts` | 292 | 27 |
| `frontend/src/__tests__/searchHistory.test.ts` | 219 | 25 |
| `frontend/src/__tests__/searchLogic.test.ts` | 172 | 12 |
| `frontend/src/__tests__/seasonalityEngine.test.ts` | 131 | 14 |
| `frontend/src/__tests__/sectorAnalysis.test.ts` | 227 | 23 |
| `frontend/src/__tests__/sectorFundFlowLogic.test.ts` | 151 | 6 |
| `frontend/src/__tests__/sectorHeatmap.test.ts` | 95 | 9 |
| `frontend/src/__tests__/sectorMedianValuation.test.ts` | 185 | 10 |
| `frontend/src/__tests__/sectorRotationAnalysis.test.ts` | 188 | 18 |
| `frontend/src/__tests__/selectionBacktest.test.ts` | 341 | 8 |
| `frontend/src/__tests__/sentimentAnalyzer.test.ts` | 378 | 22 |
| `frontend/src/__tests__/serviceWorkerEnhanced.test.ts` | 627 | 36 |
| `frontend/src/__tests__/shareholderBehaviorAnalysis.test.ts` | 160 | 10 |
| `frontend/src/__tests__/shareholderChangesLogic.test.ts` | 149 | 5 |
| `frontend/src/__tests__/shortcuts.test.ts` | 57 | 5 |
| `frontend/src/__tests__/shortcutsExt.test.ts` | 154 | 19 |
| `frontend/src/__tests__/signalProcessingEngine.test.ts` | 285 | 26 |
| `frontend/src/__tests__/skeletons.test.ts` | 114 | 16 |
| `frontend/src/__tests__/smartScreeningEngine2.test.ts` | 155 | 10 |
| `frontend/src/__tests__/socialTraderLockup.test.ts` | 158 | 21 |
| `frontend/src/__tests__/statArbitrage.test.ts` | 151 | 17 |
| `frontend/src/__tests__/stateMachineInteraction.test.ts` | 424 | 33 |
| `frontend/src/__tests__/stateMachines.test.ts` | 254 | 26 |
| `frontend/src/__tests__/stateManagementCore.test.ts` | 272 | 22 |
| `frontend/src/__tests__/stateManagementDeep.test.ts` | 410 | 30 |
| `frontend/src/__tests__/stateManagementDeep2.test.ts` | 296 | 20 |
| `frontend/src/__tests__/stateManagementDeepV2.test.ts` | 259 | 24 |
| `frontend/src/__tests__/stateManagementFlow.test.ts` | 329 | 21 |
| `frontend/src/__tests__/stateManagementLogic.test.ts` | 229 | 20 |
| `frontend/src/__tests__/statePersistence.test.ts` | 274 | 22 |
| `frontend/src/__tests__/stockComparePageLogic.test.ts` | 143 | 7 |
| `frontend/src/__tests__/stockComparison.test.ts` | 186 | 13 |
| `frontend/src/__tests__/stockDataProcessors.test.ts` | 246 | 17 |
| `frontend/src/__tests__/stockFilterLogic.test.ts` | 155 | 14 |
| `frontend/src/__tests__/stockScoringEngine.test.ts` | 239 | 19 |
| `frontend/src/__tests__/storeExtended.test.ts` | 150 | 13 |
| `frontend/src/__tests__/strategyComparator.test.ts` | 456 | 24 |
| `frontend/src/__tests__/stressTestEngine2.test.ts` | 164 | 10 |
| `frontend/src/__tests__/supplyChainRiskEngine2.test.ts` | 171 | 10 |
| `frontend/src/__tests__/tableInteractions.test.ts` | 238 | 23 |
| `frontend/src/__tests__/technicalPatternsEngine.test.ts` | 243 | 30 |
| `frontend/src/__tests__/themeAndStateMachines.test.ts` | 282 | 33 |
| `frontend/src/__tests__/themeConfig.test.ts` | 151 | 12 |
| `frontend/src/__tests__/themeEngineAdvanced.test.ts` | 389 | 35 |
| `frontend/src/__tests__/themeEngineDeepV2.test.ts` | 261 | 21 |
| `frontend/src/__tests__/themeEngineLogic.test.ts` | 260 | 22 |
| `frontend/src/__tests__/themeEngineV2.test.ts` | 164 | 18 |
| `frontend/src/__tests__/themeEngineV3.test.ts` | 135 | 14 |
| `frontend/src/__tests__/themeProvider.test.ts` | 135 | 17 |
| `frontend/src/__tests__/themeProviderLogic.test.ts` | 283 | 20 |
| `frontend/src/__tests__/timeSeriesAnalysis.test.ts` | 242 | 24 |
| `frontend/src/__tests__/tooltipPositioning.test.ts` | 227 | 17 |
| `frontend/src/__tests__/tradeSimulator.test.ts` | 540 | 23 |
| `frontend/src/__tests__/tradingCostAnalysis.test.ts` | 151 | 20 |
| `frontend/src/__tests__/uiLogicExtended.test.ts` | 314 | 37 |
| `frontend/src/__tests__/uiPatterns.test.ts` | 265 | 26 |
| `frontend/src/__tests__/userComponents.test.ts` | 229 | 33 |
| `frontend/src/__tests__/userPreferences.test.ts` | 261 | 26 |
| `frontend/src/__tests__/userSettingsPageLogic.test.ts` | 175 | 14 |
| `frontend/src/__tests__/userSystemEnhanced.test.ts` | 300 | 38 |
| `frontend/src/__tests__/virtualList.test.ts` | 108 | 12 |
| `frontend/src/__tests__/virtualScrollEngine2.test.ts` | 172 | 19 |
| `frontend/src/__tests__/virtualScrollLogic.test.ts` | 301 | 19 |
| `frontend/src/__tests__/vizAndRouting.test.ts` | 301 | 37 |
| `frontend/src/__tests__/volSurfaceEngineV2.test.ts` | 198 | 10 |
| `frontend/src/__tests__/volumeAnomalyDetector.test.ts` | 209 | 10 |
| `frontend/src/__tests__/watchlistAndDetail.test.ts` | 186 | 22 |
| `frontend/src/__tests__/watchlistLogic.test.ts` | 240 | 21 |
| `frontend/src/__tests__/watchlistPageLogic.test.ts` | 163 | 11 |
| `frontend/src/__tests__/webSocketProtocol3.test.ts` | 176 | 19 |
| `frontend/src/__tests__/webVitalsLogic.test.ts` | 238 | 41 |
| `frontend/src/__tests__/webVitalsProper.test.ts` | 166 | 19 |
| `frontend/src/__tests__/webVitalsWidget.test.ts` | 162 | 19 |
| `frontend/src/__tests__/websocketLogic.test.ts` | 209 | 15 |
| `frontend/src/__tests__/websocketProtocol2.test.ts` | 236 | 20 |
| `frontend/src/__tests__/websocketProtocolV2.test.ts` | 302 | 23 |
| `frontend/src/__tests__/widgetDashboard.test.ts` | 241 | 14 |
| `frontend/src/__tests__/wsManagers.test.ts` | 340 | 27 |
| `frontend/src/__tests__/wsReconnectionLogic.test.ts` | 253 | 30 |

## 四、重新实现时的注意事项
1. **不要照抄这些测试里的实现**——它们从未与真实生产代码对齐过，自抄实现可能本身就错了。
2. 优先参考 `docs/harness/DESIGN-KB.md` 与 `design/` 下的设计文档，而非本表。
3. 若确实要实现某模块，应先写生产代码，再写**真实 import** 的测试，而非恢复影子测试。
4. 迁移完成后运行 `node scripts/guard/shadow-test-census.mjs --check` 确认影子数未回升。
