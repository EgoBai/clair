/**
 * N1-2 · 字段目录与旧模板诚实解释（缺列时逐字段说明原因）
 *
 * 背景：
 *   - 普通/高级筛选器、/screener/fields、/screener/indicator-conditions、/screener/templates
 *     都探测真实库列定义，而不是静态公布「可选字段」。
 *   - stock_fundamentals 不可用时，f.* 基本面字段必须逐项标注 available=false 与原因，
 *     模板目录必须提前标出会因缺列失败的条件字段；
 *   - 可探测的行情字段仍保持 available=true，不误伤正常目录。
 */

import { describe, expect, it, vi } from 'vitest';
import express from 'express';
import request from './helpers/localRequest';

const h = vi.hoisted(() => ({
  dqColumns: [
    'id', 'stock_id', 'trade_date', 'open_price', 'high_price', 'low_price', 'close_price',
    'change_percent', 'volume', 'turnover', 'turnover_rate', 'amplitude',
    'pe_ratio', 'pb_ratio', 'market_cap',
  ],
}));

vi.mock('../db/dbFactory', () => {
  const connection = Object.assign(
    (table: string) => ({
      columnInfo: async () => {
        if (table === 'daily_quotes') {
          return Object.fromEntries(h.dqColumns.map((column) => [column, {}]));
        }
        // stock_fundamentals / technical_indicators 在本夹具中不存在
        throw new Error(`relation "${table}" does not exist`);
      },
    }),
    {
      schema: { hasTable: async () => false },
    },
  );
  return { db: { connection }, isMemoryMode: () => false };
});

import screenerRouter from '../api/screener';
import advancedScreenerRouter from '../api/advanced-screener';

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api', screenerRouter);
  app.use('/api', advancedScreenerRouter);
  return app;
}

describe('N1-2 · 字段目录与旧模板缺列诚实解释', () => {
  it('普通字段目录：行情字段 available，基本面字段逐项给出不可用原因', async () => {
    const response = await request(makeApp()).get('/api/screener/fields');

    expect(response.status).toBe(200);
    expect(response.body.dataSource).toBe('partial');
    expect(response.body.data.dataSource).toBe('partial');
    expect(response.body.data.unsupportedFields).toContain('dividend_yield');

    const fields: Array<Record<string, unknown>> = response.body.data.fields;
    const price = fields.find((field) => field.field === 'price');
    expect(price).toMatchObject({ available: true });
    expect(price?.unavailableReason).toBeUndefined();

    const dividend = fields.find((field) => field.field === 'dividend_yield');
    expect(dividend).toMatchObject({ available: false });
    expect(String(dividend?.unavailableReason)).toContain('不存在');
    expect(response.body.unavailableReason).toContain('dividend_yield');
  });

  it('旧模板目录：提前标出缺列模板和字段，可评估模板保持 available', async () => {
    const response = await request(makeApp()).get('/api/screener/templates');

    expect(response.status).toBe(200);
    // 模板目录本身仍是静态配置定义，不伪装成行情结果
    expect(response.body.dataSource).toBe('unavailable');

    const presets: Array<Record<string, any>> = response.body.data.presets;
    const valueStocks = presets.find((template) => template.id === 'value_stocks');
    expect(valueStocks).toMatchObject({ availability: 'available', unsupportedFields: [] });
    expect(valueStocks?.unavailableReason).toBeUndefined();

    const highDividend = presets.find((template) => template.id === 'high_dividend');
    expect(highDividend).toMatchObject({
      availability: 'unavailable',
      unsupportedFields: ['dividend_yield'],
    });
    expect(String(highDividend?.unavailableReason)).toContain('dividend_yield');
  });

  it('高级指标条件目录：缺列字段标注 available=false 与原因，行情字段保持可用', async () => {
    const response = await request(makeApp()).get('/api/screener/indicator-conditions');

    expect(response.status).toBe(200);
    expect(response.body.dataSource).toBe('partial');
    expect(response.body.data.unsupportedFields).toContain('roe');

    const fields: Array<Record<string, unknown>> = response.body.data.fields;
    expect(fields.find((field) => field.field === 'pe_ratio')).toMatchObject({ available: true });
    const roe = fields.find((field) => field.field === 'roe');
    expect(roe).toMatchObject({ dbColumn: 'f.roe', available: false });
    expect(String(roe?.unavailableReason)).toContain('不存在');
  });
});
