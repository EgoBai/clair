/**
 * 选股字段元数据（GET /api/screener/fields）诚实契约
 *
 * 背景（2026-12-15）：
 *   第一阶段：daily_quotes 只有 12 个可筛选列，FIELD_META 曾公布 23 个字段，其中
 *   roe / roa / ps_ratio / eps / dividend_yield / circulating_market_cap /
 *   debt_to_equity / revenue_growth / profit_growth / float_shares / total_shares
 *   11 个库内没有列 → 用户选到必空（unavailable），故当时下架为 12 个。
 *   第二阶段（本次）：新建 stock_fundamentals 表承载这 11 个字段，并由
 *   scripts/data/backfill-fundamentals.cjs 从东财/腾讯真实源回填，选股查询
 *   LEFT JOIN 该表（screenerFundamentalFields.test.ts 锁定其真实生效）。
 *   → 11 个字段已有真实数据源，重新上架，FIELD_META 恢复 23 个字段。
 *
 * 本测试断言「元数据公布的每个字段都有真实数据源」这一契约：
 *   - 23 个字段全部公布（12 个 daily_quotes 列 + 11 个 stock_fundamentals 列）；
 *   - 11 个新上架字段的元信息（name/unit/category）正确且不重复；
 *   - 仍保持 unavailable 静态目录口径与去重分类。
 */
import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import request from './helpers/localRequest';

vi.mock('../db/dbFactory', () => ({
  db: {},
  isMemoryMode: () => true,
}));

import screenerRouter from '../api/screener';

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api', screenerRouter);
  return app;
}

// 来自 daily_quotes 真实列的 12 个字段
const QUOTE_COLUMNS = [
  'price', 'change_percent', 'volume', 'turnover', 'turnover_rate', 'amplitude',
  'high_price', 'low_price', 'open_price', 'pe_ratio', 'pb_ratio', 'market_cap',
];
// 来自 stock_fundamentals 新表的 11 个基本面字段（2026-12-15 补上数据源后重新上架）
const FUNDAMENTAL_FIELDS = [
  'ps_ratio', 'roe', 'roa', 'circulating_market_cap', 'dividend_yield',
  'debt_to_equity', 'revenue_growth', 'profit_growth', 'float_shares', 'total_shares', 'eps',
];

describe('GET /api/screener/fields 字段元数据诚实契约', () => {
  it('11 个基本面字段已补上数据源（stock_fundamentals）→ 必须全部重新公布', async () => {
    const res = await request(makeApp()).get('/api/screener/fields');
    expect(res.status).toBe(200);
    const names = res.body.data.fields.map((f: any) => f.field);
    for (const f of FUNDAMENTAL_FIELDS) {
      expect(names).toContain(f);
    }
    expect(names.length).toBe(QUOTE_COLUMNS.length + FUNDAMENTAL_FIELDS.length);
  });

  it('原有 12 个行情/估值字段必须继续公布（不误删）', async () => {
    const res = await request(makeApp()).get('/api/screener/fields');
    const names = res.body.data.fields.map((f: any) => f.field);
    for (const f of QUOTE_COLUMNS) {
      expect(names).toContain(f);
    }
  });

  it('新上架字段的元信息口径（单位/分类）明确且字段名不重复', async () => {
    const res = await request(makeApp()).get('/api/screener/fields');
    const fields: any[] = res.body.data.fields;
    expect(new Set(fields.map((f) => f.field)).size).toBe(fields.length);
    const byField = Object.fromEntries(fields.map((f) => [f.field, f]));
    expect(byField.roe).toMatchObject({ name: '加权净资产收益率', unit: '%' });
    expect(byField.roa).toMatchObject({ name: '归母净利润/期末总资产（未年化）', unit: '%' });
    expect(byField.eps).toMatchObject({ name: '基本每股收益', unit: '元/股' });
    expect(byField.ps_ratio).toMatchObject({ name: '市销率（TTM）', unit: '倍' });
    expect(byField.dividend_yield).toMatchObject({ name: '近一年税前股息率', unit: '%' });
    expect(byField.circulating_market_cap).toMatchObject({ name: '流通市值', unit: '元' });
    expect(byField.debt_to_equity).toMatchObject({ name: '资产负债率', unit: '%' });
    expect(byField.revenue_growth).toMatchObject({ name: '营业总收入同比', unit: '%' });
    expect(byField.profit_growth).toMatchObject({ name: '归母净利润同比', unit: '%' });
    expect(byField.float_shares).toMatchObject({ name: '流通股本', unit: '股' });
    expect(byField.total_shares).toMatchObject({ name: '总股本', unit: '股' });
    for (const f of fields) {
      expect(f.nameEn).toBeTruthy();
      expect(f.category).toBeTruthy();
      expect(f.type).toBe('number');
    }
  });

  it('数据库列定义不可探测时，目录逐字段说明不可用原因，不伪装成正常目录', async () => {
    const res = await request(makeApp()).get('/api/screener/fields');
    expect(res.body.dataSource).toBe('unavailable');
    const cats = res.body.data.categories;
    expect(new Set(cats).size).toBe(cats.length);
    expect(res.body.data.fields.every((field: any) => field.available === false)).toBe(true);
    expect(res.body.data.fields.every((field: any) => String(field.unavailableReason).length > 0)).toBe(true);
    expect(res.body.unavailableReason).toContain('列定义');
  });
});
