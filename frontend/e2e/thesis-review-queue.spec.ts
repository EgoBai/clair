/**
 * N2-2 验收 E2E：观点卡待复查队列（到期 / 逾期 / 价格越界 / 一键回看证据 / 去复核改判持久化）
 *
 * 所有 /api/** 一律由 context.route 接管，不依赖后端、真实数据库或 AI；
 * 仅写入本浏览器 localStorage。日期相对上海当日计算，避免随日历推进失效。
 */

import { expect, test } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

function shanghaiToday(): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}

function addDays(dateKey: string, delta: number): string {
  const [y, m, d] = dateKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`;
}

test('待复查队列筛选排序、缺证据逾期仍提示、回看证据/对比/改判重载持久化，三档宽度无溢出', async ({
  context,
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));

  const today = shanghaiToday();
  const overdueDate = addDays(today, -3);
  const futureDate = addDays(today, 21);
  const nextReviewDate = addDays(today, 45);
  const recentIso = new Date(Date.now() - 5 * 86400000).toISOString();
  const prevIso = new Date(Date.now() - 15 * 86400000).toISOString();

  await context.route('**/api/**', async (route) => {
    const url = route.request().url();
    if (url.includes('/api/stocks/batch/quotes')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          data: [
            { symbol: '600519', latestQuote: { closePrice: 1850 } },
            { symbol: '000333', latestQuote: { closePrice: 60 } },
            { symbol: '000858', latestQuote: { closePrice: 130 } },
            { symbol: '000001', latestQuote: null },
          ],
        }),
      });
    }
    if (url.includes('/api/screener/evidence/000858')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          dataSource: 'real',
          data: {
            symbol: '000858.SZ',
            evidence: {
              symbol: '000858.SZ',
              id: 'ev2',
              tradeDate: today,
              close: 130,
              capWan: 50460000,
              reportDate: '2026-09-30',
              balanceDate: '2026-09-30',
              disclosedOn: '2026-10-30',
              balanceDisclosedOn: '2026-10-30',
              revisedOn: '2026-10-30',
              quotedAt: `${today.replace(/-/g, '')}150000`,
              fetchedAt: recentIso,
              values: { roe: 18.2 },
              inputs: {},
              missing: {},
              revenuePeriods: [],
              distributions: [],
            },
          },
        }),
      });
    }
    if (url.includes('/api/data/freshness')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          dataSource: 'real',
          data: {
            verdict: 'PASS',
            observedMax: today,
            expectedTradeDate: today,
            lagTradingDays: 0,
            missingTradingDays: [],
            fundamentalsAsOf: today,
            fundamentalsStatus: 'aligned',
          },
        }),
      });
    }
    return route.fulfill({ status: 502, body: '' });
  });

  const seededCards = [
    {
      id: 'future_ok',
      symbol: '000333',
      name: '美的集团',
      stance: 'bullish',
      thesis: '家电出口订单平稳。',
      catalysts: '海外补库',
      risks: '汇率波动',
      invalidation: '毛利率大幅回落',
      valuation: { buy: 55, fair: 70, sell: 85 },
      confidence: 'medium',
      reviewOn: futureDate,
      evidence: [{ type: 'data', label: '美的估值快照', url: '/stocks/000333' }],
      research: [],
      revisions: [{ at: recentIso, note: '创建观点卡' }],
      createdAt: recentIso,
      updatedAt: recentIso,
    },
    {
      id: 'price_hit',
      symbol: '600519',
      name: '贵州茅台',
      stance: 'bullish',
      thesis: '高端酒需求稳定。',
      catalysts: '春节动销',
      risks: '批价下行',
      invalidation: '营收转负',
      valuation: { buy: 1200, fair: 1500, sell: 1800 },
      confidence: 'medium',
      reviewOn: futureDate,
      evidence: [{ type: 'data', label: '茅台估值快照', url: '/stocks/600519?evidence=ev1#stock-thesis' }],
      research: [],
      revisions: [
        {
          at: prevIso,
          note: '调整逻辑',
          previous: {
            stance: 'watch',
            thesis: '旧版观察逻辑：等待批价确认。',
            invalidation: '批价持续下跌',
            reviewOn: overdueDate,
            evidence: [],
          },
        },
        { at: recentIso, note: '补充当前估值' },
      ],
      createdAt: prevIso,
      updatedAt: recentIso,
    },
    {
      id: 'overdue_no_evidence',
      symbol: '000001',
      name: '平安银行',
      stance: 'watch',
      thesis: '等待息差企稳。',
      catalysts: '零售需求修复',
      risks: '资产质量波动',
      invalidation: '不良率跳升',
      valuation: { buy: null, fair: null, sell: null },
      confidence: 'low',
      reviewOn: overdueDate,
      evidence: [],
      research: [],
      revisions: [{ at: recentIso, note: '创建草稿观点' }],
      createdAt: recentIso,
      updatedAt: recentIso,
    },
    {
      id: 'due_today',
      symbol: '000858',
      name: '五粮液',
      stance: 'bullish',
      thesis: '核心大单品价格稳定。',
      catalysts: '渠道库存改善',
      risks: '动销弱于预期',
      invalidation: '收入增速转负',
      valuation: { buy: 110, fair: 150, sell: 190 },
      confidence: 'medium',
      reviewOn: today,
      evidence: [{ type: 'data', label: '五粮液历史证据', url: '/stocks/000858?evidence=ev2#stock-thesis' }],
      research: [],
      revisions: [{ at: recentIso, note: '创建观点卡' }],
      createdAt: recentIso,
      updatedAt: recentIso,
    },
  ];

  await context.addInitScript((cards) => {
    if (localStorage.getItem('clair-thesis-cards-v1')) return;
    localStorage.setItem('clair-thesis-cards-v1', JSON.stringify({ state: { cards }, version: 2 }));
  }, seededCards);

  const waitQuotes = () => page.waitForResponse(
    (resp) => resp.url().includes('/api/stocks/batch/quotes') && resp.status() === 200,
  );
  const initialQuotes = waitQuotes();
  await page.goto('/knowledge?tab=theses');
  await initialQuotes;
  await expect(page.getByTestId('thesis-review-bar')).toContainText('不自动修改立场或结论');

  const toggle = page.getByRole('button', { name: /待复查\s*3/ });
  await expect(toggle).toBeVisible();
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-pressed', 'true');

  // 未到期且未越界的美的集团不进入待复查列表
  await expect(page.getByText('美的集团')).toHaveCount(0);
  const cards = page.getByTestId('thesis-card');
  await expect(cards).toHaveCount(3);
  await expect(cards.nth(0)).toContainText('平安银行');
  await expect(cards.nth(0)).toContainText('已逾期 3 天');
  await expect(cards.nth(0)).not.toContainText('观点检查');

  await expect(cards.nth(1)).toContainText('五粮液');
  await expect(cards.nth(1)).toContainText('今日到期');

  await expect(cards.nth(2)).toContainText('贵州茅台');
  await expect(cards.nth(2)).toContainText('价格越界待复核');
  await expect(cards.nth(2)).toContainText('看多');

  // 三档宽度无横向溢出
  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    expect(overflow, `width=${width} should not overflow horizontally`).toBeLessThanOrEqual(1);
  }
  await page.setViewportSize({ width: 1280, height: 800 });

  // 一键回看证据：对齐真实 #stock-thesis 锚点并验证目标页实际渲染
  await cards.nth(1).getByRole('link', { name: '回看证据' }).click();
  await expect(page).toHaveURL(/\/stocks\/000858\?evidence=ev2#stock-thesis/);
  await expect(page.locator('#stock-thesis')).toBeVisible();
  await expect(page.locator('#stock-thesis')).toContainText('五粮液');

  // 回到待复查并进入 600519 对比历史与人工改判
  const q2 = waitQuotes();
  await page.goto('/knowledge?tab=theses');
  await q2;
  await page.getByRole('button', { name: /待复查\s*3/ }).click();
  await page.getByTestId('thesis-card').nth(2).getByRole('link', { name: '去复核' }).click();
  await expect(page).toHaveURL(/\/stocks\/600519#stock-thesis/);

  const panel = page.locator('#stock-thesis');
  await expect(panel).toContainText('看多');
  await panel.getByText('历次判断').click();
  await panel.getByRole('button', { name: '对比当前' }).first().click();
  const compare = page.getByTestId('thesis-compare');
  await expect(compare).toContainText('旧版观察逻辑：等待批价确认。');
  await expect(compare).toContainText('高端酒需求稳定。');
  await page.getByRole('dialog').getByRole('button', { name: /关闭|取\s*消|Close/ }).first().click();
  await expect(compare).toBeHidden();

  // 第一步：仅改立场为「观察」且未提高卖出价（1800 < 1850），行情返回后仍应触发价格越界（待复查仍为 3）
  await panel.getByRole('button', { name: '更新观点' }).click();
  let dialog = page.getByRole('dialog');
  await dialog.locator('label.ant-radio-button-wrapper', { hasText: '观察' }).click();
  await dialog.getByLabel(/复查日/).fill(nextReviewDate);
  await dialog.getByRole('button', { name: '保存观点' }).click();
  await expect(dialog).toBeHidden();
  await expect(panel).toContainText('版本 3');
  await expect(panel).toContainText('观察');

  const q3 = waitQuotes();
  await page.goto('/knowledge?tab=theses');
  await q3;
  const q3Reload = waitQuotes();
  await page.reload();
  await q3Reload;
  await expect(page.getByRole('button', { name: /待复查\s*3/ })).toBeVisible();
  await page.getByRole('button', { name: /待复查\s*3/ }).click();
  const maoCard = page.getByTestId('thesis-card').nth(2);
  await expect(maoCard).toContainText('600519');
  await expect(maoCard).toContainText('观察');
  await expect(maoCard).toContainText('价格越界待复核');

  // 第二步：人工上调卖出区间到 2000（高于现价 1850），重载且行情返回后待复查真正从 3 降为 2
  await maoCard.getByRole('link', { name: '去复核' }).click();
  await expect(panel).toContainText('观察');
  await panel.getByRole('button', { name: '更新观点' }).click();
  dialog = page.getByRole('dialog');
  await dialog.getByLabel(/卖出区间/).fill('2000');
  await dialog.getByRole('button', { name: '保存观点' }).click();
  await expect(dialog).toBeHidden();
  await expect(panel).toContainText('版本 4');
  await expect(panel).toContainText('2000');

  const q4 = waitQuotes();
  await page.goto('/knowledge?tab=theses');
  await q4;
  const q4Reload = waitQuotes();
  await page.reload();
  await q4Reload;
  await expect(page.getByRole('button', { name: /待复查\s*2/ })).toBeVisible();
  await expect(page.getByText('600519').first()).toBeVisible();
  await page.getByRole('button', { name: /待复查\s*2/ }).click();
  await expect(page.getByTestId('thesis-card')).toHaveCount(2);
  await expect(page.getByTestId('thesis-card').filter({ hasText: '600519' })).toHaveCount(0);
  expect(errors).toEqual([]);
});
