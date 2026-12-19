/**
 * 全局数据新鲜度提示 e2e（N0-3 页面可见 / N1-5 前端可读）
 *
 * 守的是什么：`/api/data/freshness` 的三种真实响应形态在真实页面上必须各说各话——
 *   - 有缺口（verdict=FAIL）：页面明确显示最新有效交易日、应到日与缺几日/缺哪些日，
 *     且**不出现**正常态「行情数据截至 …」；
 *   - 完整（verdict=PASS）：只显示一行「行情数据截至 2026-12-18」，不出现缺口横幅；
 *   - 接口不可达（HTTP 503）：如实显示「无法确认行情数据新鲜度」，不冒充正常。
 *
 * 做法：用 context.route 接管取数（与 honest-empty-states 相同，不依赖后端是否启动），
 * 断言真实 AppLayout 渲染结果。
 */

import { test, expect, type Page } from '@playwright/test';

const FRESHNESS_API = /\/api\/data\/freshness(\?|$)/;

async function stubFreshness(
  page: Page,
  response: { status: number; body: string },
): Promise<void> {
  await page.context().route(FRESHNESS_API, (route) =>
    route.fulfill({
      status: response.status,
      contentType: 'application/json',
      body: response.body,
    }),
  );
}

const GAP_BODY = JSON.stringify({
  success: true,
  dataSource: 'real',
  data: {
    dataSource: 'real',
    latestTradeDate: '2026-12-16',
    expectedTradeDate: '2026-12-18',
    lagTradingDays: 2,
    windowTradingDays: 12,
    maxLag: 0,
    missingTradingDays: ['2026-12-17', '2026-12-18'],
    gapTradingDays: 2,
    coverageMismatch: [],
    unverifiedDays: [],
    verdict: 'FAIL',
    reason: '最近 12 个应到交易日缺 2026-12-17, 2026-12-18',
  },
});

const PASS_BODY = JSON.stringify({
  success: true,
  dataSource: 'real',
  data: {
    dataSource: 'real',
    latestTradeDate: '2026-12-18',
    expectedTradeDate: '2026-12-18',
    lagTradingDays: 0,
    windowTradingDays: 12,
    maxLag: 0,
    missingTradingDays: [],
    gapTradingDays: 0,
    coverageMismatch: [],
    unverifiedDays: [],
    verdict: 'PASS',
    reason: 'lagTradingDays=0 <= maxLag=0',
  },
});

test.describe('数据新鲜度：缺口在页面上始终可见', () => {
  test('有缺口 → 提示最新有效交易日/应到日/缺 2 个交易日，且不显示正常态', async ({ page }) => {
    await stubFreshness(page, { status: 200, body: GAP_BODY });
    await page.goto('/');

    const banner = page.locator('[data-testid="data-freshness-banner"]');
    await expect(banner).toBeVisible();
    await expect(banner).toHaveAttribute('data-state', 'gap');
    await expect(banner).toContainText('最新有效交易日 2026-12-16');
    await expect(banner).toContainText('应到 2026-12-18');
    await expect(banner).toContainText('缺 2 个交易日（2026-12-17、2026-12-18）');
    await expect(banner).toContainText('缺口期间不得计算跨缺口连续收益与多日指标');
    // 反证：不得同时出现正常态文案
    await expect(page.locator('[data-testid="data-freshness-chip"]')).toHaveCount(0);
    await expect(banner).not.toContainText('行情数据截至');

    // 换页后仍持续可见（AppLayout 级全局提示）
    await page.goto('/screener');
    await expect(page.locator('[data-testid="data-freshness-banner"]')).toContainText(
      '最新有效交易日 2026-12-16',
    );
  });

  test('数据完整核验通过 → 显示行情数据截至 2026-12-18，不出现缺口横幅', async ({ page }) => {
    await stubFreshness(page, { status: 200, body: PASS_BODY });
    await page.goto('/');

    const chip = page.locator('[data-testid="data-freshness-chip"]');
    await expect(chip).toBeVisible();
    await expect(chip).toHaveText('行情数据截至 2026-12-18');
    await expect(page.locator('[data-testid="data-freshness-banner"]')).toHaveCount(0);
  });

  test('接口不可达（503）→ 如实显示无法确认，不冒充正常', async ({ page }) => {
    await stubFreshness(page, { status: 503, body: JSON.stringify({ success: false }) });
    await page.goto('/');

    const banner = page.locator('[data-testid="data-freshness-banner"]');
    await expect(banner).toBeVisible();
    await expect(banner).toHaveAttribute('data-state', 'unavailable');
    await expect(banner).toContainText('无法确认行情数据新鲜度');
    await expect(banner).toContainText('不代表行情数据正常或最新');
    await expect(banner).not.toContainText('行情数据截至');
    await expect(page.locator('[data-testid="data-freshness-chip"]')).toHaveCount(0);
  });
});
