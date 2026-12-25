/**
 * N2-1 验收 E2E：首页 30 秒看懂 + N0-6 快照契约 + N2-2/M2 待复查队列联动 + 三档宽度无溢出。
 *
 * 所有 /api/** 由 context.route 接管，不依赖后端、真实数据库或 AI；
 * 仅操作本浏览器 localStorage。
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

test('首页展示新鲜度/错期提示、带出处资讯、本地待复查直链 ?review=1 及三档宽度无溢出', async ({
  context,
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));

  const today = shanghaiToday();
  const yesterday = addDays(today, -1);
  const overdueDate = addDays(today, -2);
  let freshnessMode: 'aligned' | 'mismatch' = 'mismatch';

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
            fundamentalsAsOf: freshnessMode === 'aligned' ? today : yesterday,
            fundamentalsStatus: freshnessMode,
            fundamentalsUniverse: 5178,
            fundamentalsMatched: freshnessMode === 'aligned' ? 5178 : 0,
            clockSkewDays: freshnessMode === 'aligned' ? 0 : 1,
            verdict: 'PASS',
            reason: 'lagTradingDays=0 <= maxLag=0',
          },
        }),
      });
    }
    if (url.includes('/api/news')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          dataSource: 'real',
          data: {
            items: [
              { title: '市场成交额变化观察一', publishTime: `${today}T09:00:00+08:00`, url: 'https://example.com/n1', sentiment: 'neutral' },
              { title: '行业景气追踪公告二', publishTime: `${today}T08:30:00+08:00`, url: 'https://example.com/n2', sentiment: 'positive' },
              { title: '宏观利率窗口提示三', publishTime: `${today}T08:00:00+08:00`, url: 'https://example.com/n3', sentiment: 'negative' },
            ],
          },
        }),
      });
    }
    if (url.includes('/api/market/indices')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, dataSource: 'real', data: { indices: [] } }),
      });
    }
    if (url.includes('/api/sectors/momentum')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, dataSource: 'real', data: { sectors: [] } }),
      });
    }
    if (url.includes('/api/ai/market-pulse')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          success: true,
          dataSource: 'unavailable',
          data: {
            dataSource: 'unavailable',
            llmUsed: false,
            temperature: { score: null, label: '未知' },
            breadth: null,
            limitUp: null,
            themes: [],
            risks: [],
            candidates: [],
            narrative: '数据源暂不可用',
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
    return route.fulfill({ status: 502, body: '' });
  });

  // 1) 空观点 + N0-6 基本面错期状态
  await page.goto('/');
  const statusEmpty = page.getByTestId('home-thesis-status');
  await expect(statusEmpty).toContainText('本机暂无观点卡');
  await expect(page.getByRole('link', { name: /建立或导入本机档案/ })).toHaveAttribute('href', '/knowledge?tab=theses');
  await expect(page.getByTestId('data-freshness-banner')).toContainText(today);
  await expect(page.getByTestId('data-freshness-banner')).toContainText(yesterday);
  await expect(page.getByText('市场成交额变化观察一')).toBeVisible();
  await expect(page.getByText('行业景气追踪公告二')).toBeVisible();
  await expect(page.getByText('宏观利率窗口提示三')).toBeVisible();
  await expect(page.getByText('东方财富')).toBeVisible();
  await expect(page.locator('.ant-tag', { hasText: '数据源不可得' })).toBeVisible();

  // 2) 对齐态 + 预置逾期观点 → 直链 ?review=1 激活待复查队列
  freshnessMode = 'aligned';
  const recentIso = new Date(Date.now() - 5 * 86400000).toISOString();
  await page.evaluate(({ overdueDate, iso }) => {
    localStorage.setItem('clair-thesis-cards-v1', JSON.stringify({
      version: 2,
      state: {
        cards: [
          {
            id: 'n21_overdue',
            symbol: '600519',
            name: '贵州茅台',
            stance: 'bullish',
            thesis: '高端酒需求稳定。',
            catalysts: '动销',
            risks: '批价波动',
            invalidation: '收入转负',
            valuation: { buy: 1200, fair: 1500, sell: 1800 },
            confidence: 'medium',
            reviewOn: overdueDate,
            evidence: [{ type: 'data', label: '估值快照', url: '/stocks/600519' }],
            research: [],
            revisions: [{ at: iso, note: '创建观点卡' }],
            createdAt: iso,
            updatedAt: iso,
          },
          {
            id: 'n21_future',
            symbol: '000002',
            name: '万科A',
            stance: 'watch',
            thesis: '等待企稳。',
            catalysts: '政策',
            risks: '销售',
            invalidation: '现金流恶化',
            valuation: { buy: null, fair: null, sell: null },
            confidence: 'low',
            reviewOn: '2099-12-31',
            evidence: [{ type: 'data', label: '公告', url: '/stocks/000002' }],
            research: [],
            revisions: [{ at: iso, note: '创建观点卡' }],
            createdAt: iso,
            updatedAt: iso,
          },
        ],
      },
    }));
  }, { overdueDate, iso: recentIso });

  await page.reload();
  await expect(page.getByTestId('data-freshness-chip')).toContainText(today);
  const statusFilled = page.getByTestId('home-thesis-status');
  await expect(statusFilled).toContainText('本机观点 2 条');
  await expect(statusFilled).toContainText('待复查 1 条');
  await expect(statusFilled).toContainText('价格越界请在观点页核对');

  // 三档宽度无横向溢出（含 AI 行情诊脉折叠验证）
  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `首页 viewport ${width}px 出现横向溢出 ${overflow}px`).toBeLessThanOrEqual(1);
  }

  // 点击直达待复查队列，仅展示逾期卡
  await page.getByRole('link', { name: /去复查 1 条/ }).click();
  await expect(page).toHaveURL(/\/knowledge\?tab=theses&review=1/);
  await expect(page.getByRole('button', { name: /待复查\s*1/ })).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('thesis-card')).toHaveCount(1);
  await expect(page.getByTestId('thesis-card').first()).toContainText('贵州茅台');

  expect(errors, `页面出现未捕获错误: ${errors.join('; ')}`).toEqual([]);
});
