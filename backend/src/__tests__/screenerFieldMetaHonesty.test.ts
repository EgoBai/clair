/**
 * 选股字段元数据（GET /api/screener/fields）诚实契约
 *
 * 背景（2026-12-15）：
 *   daily_quotes 真实列只有 12 个可筛选列（price→close_price / change_percent / volume /
 *   turnover / turnover_rate / amplitude / high_price / low_price / open_price /
 *   pe_ratio / pb_ratio / market_cap），而 FIELD_META 公布了 23 个字段——
 *   roe / roa / ps_ratio / eps / dividend_yield / ... 11 个库内根本没有这一列。
 *   用户从元数据里选到这些字段 → 必然拿到 unavailable（缺列诚实标注），
 *   属于「可选到必空字段」的困惑。本测试断言元数据只公布真实存在的列。
 */
import { describe, it, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';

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

// 库内不存在的 11 个字段（实测 daily_quotes 列集）
const MISSING_COLUMNS = [
  'ps_ratio', 'roe', 'roa', 'circulating_market_cap', 'dividend_yield',
  'debt_to_equity', 'revenue_growth', 'profit_growth', 'float_shares', 'total_shares', 'eps',
];
// 库内真实存在、必须继续公布的 12 个字段
const EXISTING_COLUMNS = [
  'price', 'change_percent', 'volume', 'turnover', 'turnover_rate', 'amplitude',
  'high_price', 'low_price', 'open_price', 'pe_ratio', 'pb_ratio', 'market_cap',
];

describe('GET /api/screener/fields 字段元数据诚实契约', () => {
  it('不得公布 daily_quotes 中不存在的字段（否则用户选到必空）', async () => {
    const res = await request(makeApp()).get('/api/screener/fields');
    expect(res.status).toBe(200);
    const names = res.body.data.fields.map((f: any) => f.field);
    for (const f of MISSING_COLUMNS) {
      expect(names).not.toContain(f);
    }
  });

  it('库内真实存在的 12 个筛选字段必须继续公布（不误删）', async () => {
    const res = await request(makeApp()).get('/api/screener/fields');
    const names = res.body.data.fields.map((f: any) => f.field);
    for (const f of EXISTING_COLUMNS) {
      expect(names).toContain(f);
    }
    expect(names.length).toBe(EXISTING_COLUMNS.length);
  });

  it('仍保持 unavailable 静态目录口径与去重分类', async () => {
    const res = await request(makeApp()).get('/api/screener/fields');
    expect(res.body.dataSource).toBe('unavailable');
    const cats = res.body.data.categories;
    expect(new Set(cats).size).toBe(cats.length);
  });
});
