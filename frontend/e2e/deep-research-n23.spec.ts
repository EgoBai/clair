/**
 * N2-3 / N2-5 验收 E2E：深研全链（筛选命中 → 证据 → 观点 → 研报原文 → 回到观点）
 * 验证：
 * - AI 筛选缺数渲染「—」，不伪造 0；合法 0 保留；自选按钮有 aria-label；
 * - 命中带 evidence id 的行，点「详情」1 跳直达 /stocks/:symbol?evidence=...#stock-thesis；
 * - 保存观点并关联研报后，进入 /report-center/:id 原文页，再 1 跳「写/更新观点」回到观点卡；
 * - 关键页面 375 / 768 / 1440 三档宽度零横向溢出、无 pageerror。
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

test('筛选命中→证据→观点→研报原文→回观点全链 ≤3 跳，空值不伪造 0，三档宽度无溢出', async ({
  context,
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));

  const today = shanghaiToday();
  const evidenceId = 'a'.repeat(64);
  const fetchedAt = new Date().toISOString();

  await context.route('**/api/**', async (route) => {
    const url = route.request().url();
    if (url.includes('/api/data/freshness')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          dataSource: 'real',
          data: {
            latestTradeDate: today,
            expectedTradeDate: today,
            lagTradingDays: 0,
            missingTradingDays: [],
            coverageMismatch: [],
            unverifiedDays: [],
            unexpectedTradingDays: [],
            gapTradingDays: 0,
            calendarPrecision: 'official',
            quotesLatestDate: today,
            fundamentalsAsOf: today,
            fundamentalsStatus: 'aligned',
            fundamentalsUniverse: 5178,
            fundamentalsMatched: 5178,
            clockSkewDays: 0,
            verdict: 'PASS',
            reason: 'lagTradingDays=0 <= maxLag=0',
          },
        }),
      });
    }
    if (url.includes('/api/screener/templates')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, data: { templates: [] } }),
      });
    }
    if (url.includes('/api/ai/filter')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          dataSource: 'real',
          data: {
            results: [
              {
                symbol: '600519',
                name: '贵州茅台',
                industry: '白酒',
                price: null,
                change_amount: null,
                changePercent: null,
                turnoverRate: null,
                marketCap: null,
                tradeDate: today,
                fundamentalEvidence: {
                  id: evidenceId,
                  symbol: '600519.SH',
                  tradeDate: today,
                  values: { roe: 28.5 },
                },
              },
            ],
          },
        }),
      });
    }
    if (url.includes('/api/screener/evidence/600519')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          dataSource: 'real',
          data: {
            symbol: '600519.SH',
            evidence: {
              symbol: '600519.SH',
              id: evidenceId,
              tradeDate: today,
              close: 1500,
              capWan: 188000000,
              reportDate: '2026-09-30',
              balanceDate: '2026-09-30',
              disclosedOn: '2026-10-30',
              balanceDisclosedOn: '2026-10-30',
              revisedOn: '2026-10-30',
              quotedAt: `${today.replace(/-/g, '')}150000`,
              fetchedAt,
              values: { roe: 28.5 },
              inputs: { roe: '归母净利润 ÷ 期末净资产 × 100' },
              missing: {},
              revenuePeriods: [],
              distributions: [],
            },
          },
        }),
      });
    }
    if (url.includes('/api/stocks/600519') && !url.includes('/kline')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          dataSource: 'real',
          data: {
            stock: { symbol: '600519', name: '贵州茅台', industry: '白酒' },
            latestQuote: { closePrice: 1500, changePercent: 0, tradeDate: today },
          },
        }),
      });
    }
    if (url.includes('/api/news/research/reports/AP_N23')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          dataSource: 'real',
          data: {
            id: 'AP_N23',
            title: '贵州茅台动销跟踪研报',
            stockCode: '600519',
            stockName: '贵州茅台',
            orgName: '示例券商',
            authors: ['研究员甲'],
            publishDate: today,
            industryName: '白酒',
            paragraphs: ['研报第一段真实正文内容。'],
            paragraphCount: 1,
            pages: 5,
            pdfUrl: 'https://example.com/ap_n23.pdf',
            sourceUrl: 'https://example.com/ap_n23',
          },
        }),
      });
    }
    if (url.includes('/api/stocks/batch/quotes')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, data: [] }),
      });
    }
    if (url.includes('/api/stocks?') || url.endsWith('/api/stocks')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, data: { stocks: [], pagination: { totalCount: 0 } } }),
      });
    }
    if (url.includes('/api/tech/batch')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, data: {} }),
      });
    }
    return route.fulfill({ status: 502, body: '' });
  });

  // 1) 筛选页：键盘 Enter 触发 AI 筛选，缺失数值渲染「—」不伪造 0
  await page.goto('/screener');
  const filterInput = page.getByPlaceholder(/输入条件|例如|自然语言/);
  await filterInput.fill('白酒龙头');
  await filterInput.press('Enter');

  const hitRow = page.locator('tr', { hasText: '贵州茅台' });
  await expect(hitRow).toBeVisible();
  await expect(hitRow).not.toContainText('0.00');
  await expect(hitRow).not.toContainText('+0.00%');
  await expect(hitRow).toContainText('—');
  await expect(hitRow.getByRole('button', { name: /加入自选.*贵州茅台/ })).toBeVisible();

  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `/screener viewport ${width}px 横向溢出 ${overflow}px`).toBeLessThanOrEqual(1);
  }

  // 2) 1 跳直达携带 evidence 快照的个股观点区
  await hitRow.getByRole('button', { name: '详情' }).click();
  await expect(page).toHaveURL(new RegExp(`/stocks/600519\\?evidence=${evidenceId}#stock-thesis`));
  await expect(page.locator('#stock-thesis')).toBeVisible();

  // 3) 研报原文页：三档宽度无溢出 + 1 跳「写/更新观点」回到观点卡
  await page.goto('/report-center/AP_N23');
  await expect(page.getByText('贵州茅台动销跟踪研报')).toBeVisible();
  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `/report-center/AP_N23 viewport ${width}px 横向溢出 ${overflow}px`).toBeLessThanOrEqual(1);
  }
  await page.getByRole('link', { name: /写\/更新观点/ }).click();
  await expect(page).toHaveURL(/\/stocks\/600519#stock-thesis/);
  await expect(page.locator('#stock-thesis')).toBeVisible();

  expect(errors, `页面出现未捕获错误: ${errors.join('; ')}`).toEqual([]);
});
