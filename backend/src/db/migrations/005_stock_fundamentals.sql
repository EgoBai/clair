-- ============================================
-- 005：基本面指标表 stock_fundamentals
-- 以下为初建时口径。008 起按同日证据关联，股本直接取股数，定义见 shared/fundamentals.ts。
-- ============================================
-- 背景（2026-12-15）：
--   选股器此前下架了 11 个 daily_quotes 没有列的字段（roe/roa/ps_ratio/eps/
--   dividend_yield/circulating_market_cap/debt_to_equity/revenue_growth/
--   profit_growth/float_shares/total_shares）。现新建独立表每只股票一行承载它们，
--   选股查询 LEFT JOIN stock_fundamentals f ON f.stock_id = s.id。
--
-- 为什么独立表而不是 ALTER daily_quotes：
--   daily_quotes 每日 sync 会 INSERT 新行，若把基本面列挂在日线上，新一天的行这些列
--   会是 NULL，筛选立刻失效/需要每天重复回填；基本面按股票一行、按报告期更新，
--   与日线粒度不同，独立表更干净，也不影响 DataSyncService。
--
-- 单位口径（与 screener.ts FIELD_META 一致，务必看清）：
--   roe/roa/revenue_growth/profit_growth/dividend_yield/debt_to_equity : 百分数（%），
--     例如 ROE 24.47 表示 24.47%；debt_to_equity 为资产负债率 = 总负债/总资产×100。
--   ps_ratio : 倍（总市值(元) / 最近报告期 TTM 营业总收入(元)）
--   eps : 元/股（最新报告期基本每股收益）
--   circulating_market_cap : 元（注意：daily_quotes.market_cap 历史落库是万元，本表明确用元）
--   float_shares / total_shares : 股（流通市值(元)/收盘价、总市值(元)/收盘价）
--
-- 诚实红线：取不到/上游无披露一律 NULL，绝不用 0 顶替（0 是有效值会误导筛选）。
-- 写入脚本：scripts/data/backfill-fundamentals.cjs（幂等 upsert）。

CREATE TABLE IF NOT EXISTS stock_fundamentals (
    stock_id                INTEGER PRIMARY KEY REFERENCES stocks(id) ON DELETE CASCADE,
    roe                     DECIMAL(14,4),      -- 加权净资产收益率 %（东财 WEIGHTAVG_ROE，最新报告期累计）
    roa                     DECIMAL(14,4),      -- 总资产收益率 %（归母净利润/总资产×100，同报告期）
    ps_ratio                DECIMAL(16,4),      -- 市销率 倍（总市值 / TTM 营业总收入）
    eps                     DECIMAL(16,4),      -- 每股收益 元（东财 BASIC_EPS）
    dividend_yield          DECIMAL(14,4),      -- 股息率 %（东财 ZXGXL，最近一次非空披露）
    circulating_market_cap  DECIMAL(24,2),      -- 流通市值 元（腾讯行情 parts[44] 亿×1e8）
    debt_to_equity          DECIMAL(14,4),      -- 资产负债率 %（总负债/总资产×100）
    revenue_growth          DECIMAL(16,4),      -- 营业总收入同比 %（东财 YSTZ）
    profit_growth           DECIMAL(16,4),      -- 归母净利润同比 %（东财 SJLTZ）
    float_shares            DECIMAL(24,4),      -- 流通股本 股（流通市值/收盘价）
    total_shares            DECIMAL(24,4),      -- 总股本 股（总市值/收盘价）
    report_date             DATE,               -- 财务指标报告期（主要指标行 REPORTDATE）
    balance_date            DATE,               -- 资产负债表报告期（RPT_DMSK_FN_BALANCE）
    source                  VARCHAR(160),       -- 数据来源标识
    updated_at              TIMESTAMP DEFAULT NOW()
);

-- 选股常用排序/筛选列索引（NULL 不参与排序优先，见 screener.ts NULLS LAST）
CREATE INDEX IF NOT EXISTS idx_stock_fundamentals_roe ON stock_fundamentals(roe);
CREATE INDEX IF NOT EXISTS idx_stock_fundamentals_ps_ratio ON stock_fundamentals(ps_ratio);
CREATE INDEX IF NOT EXISTS idx_stock_fundamentals_dividend_yield ON stock_fundamentals(dividend_yield);
CREATE INDEX IF NOT EXISTS idx_stock_fundamentals_circulating_market_cap ON stock_fundamentals(circulating_market_cap);
