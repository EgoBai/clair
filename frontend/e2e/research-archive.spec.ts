/**
 * M2 验收 E2E：个人研究档案本机导出/导入、冲突保留/覆盖、标签增删筛选与三档宽度布局冒烟。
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

test('空态导入档案、标签增删不改复盘时间、冲突默认跳过/覆盖及三档宽度无溢出', async ({
  context,
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));

  const today = shanghaiToday();
  const futureDate = addDays(today, 30);
  const createdAt = '2026-12-20T08:00:00.000Z';

  await context.route('**/api/**', async (route) => {
    const url = route.request().url();
    if (url.includes('/api/stocks/batch/quotes')) {
      return route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ success: true, data: [] }),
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

  const archivePayload = {
    format: 'clair-research-archive',
    formatVersion: 1,
    exportedAt: '2026-12-25T10:00:00.000Z',
    localOnly: true,
    cards: [
      {
        id: 'm2_card_1',
        symbol: '600519',
        name: '贵州茅台',
        stance: 'bullish',
        thesis: '原始高端酒需求稳定。',
        catalysts: '春节动销',
        risks: '批价波动',
        invalidation: '收入转负',
        valuation: { buy: 1200, fair: 1500, sell: 1800 },
        confidence: 'medium',
        reviewOn: futureDate,
        tags: ['白酒'],
        evidence: [{ type: 'data', label: '茅台估值快照', url: '/stocks/600519' }],
        research: [{
          kind: 'note',
          id: 'm2_note_1',
          title: '批价周度观察',
          meta: '学习笔记 · 600519',
          addedAt: createdAt,
        }],
        revisions: [{ at: createdAt, note: '创建观点卡' }],
        createdAt,
        updatedAt: createdAt,
      },
      {
        id: 'm2_card_2',
        symbol: '000002',
        name: '万科A',
        stance: 'watch',
        thesis: '观察销售面积企稳。',
        catalysts: '政策边际改善',
        risks: '融资压力',
        invalidation: '现金流恶化',
        valuation: { buy: null, fair: null, sell: null },
        confidence: 'low',
        reviewOn: futureDate,
        tags: ['地产'],
        evidence: [{ type: 'data', label: '万科跟踪数据', url: '/stocks/000002' }],
        research: [],
        revisions: [{ at: createdAt, note: '创建观点卡' }],
        createdAt,
        updatedAt: createdAt,
      },
    ],
    notes: [
      {
        id: 'm2_note_1',
        question: '批价周度观察',
        answer: '散瓶批价保持平稳，库存健康。',
        category: '学习笔记',
        tags: ['白酒'],
        page: '手动笔记',
        createdAt,
      },
    ],
  };

  await page.goto('/knowledge?tab=theses');
  await expect(page.getByText('还没有观点卡')).toBeVisible();
  await expect(page.getByText(/不等于云端备份/)).toBeVisible();

  // 1) 空态导入研究档案（含观点卡 + 关联笔记 + 标签）
  const fileInput = page.getByLabel('选择研究档案文件');
  await fileInput.setInputFiles({
    name: 'clair-research-archive.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(archivePayload), 'utf-8'),
  });

  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('核对研究档案导入');
  await expect(dialog).toContainText('观点卡：新增 2');
  await expect(dialog).toContainText('笔记：新增 1');
  await dialog.getByRole('button', { name: '确认导入本机' }).click();

  await expect(dialog).toBeHidden();
  await expect(page.getByTestId('thesis-card')).toHaveCount(2);
  await expect(page.getByText('已失效')).toHaveCount(0);
  await expect(page.getByRole('link', { name: '批价周度观察' })).toHaveAttribute('href', '/knowledge?note=m2_note_1');

  // 2) 内联新增标签，确认不改动 updatedAt 与版本号
  const maoCard = page.getByTestId('thesis-card').filter({ hasText: '600519' });
  await maoCard.getByRole('button', { name: /标签/ }).click();
  const tagInput = maoCard.getByPlaceholder('输入标签后回车');
  await tagInput.fill('核心持仓');
  await tagInput.press('Enter');
  await expect(maoCard).toContainText('核心持仓');

  const storedAfterTag = await page.evaluate(() => {
    const raw = localStorage.getItem('clair-thesis-cards-v1');
    const parsed = raw ? JSON.parse(raw) : { state: { cards: [] } };
    return parsed.state.cards.find((c: { id: string }) => c.id === 'm2_card_1');
  });
  expect(storedAfterTag.tags).toEqual(['白酒', '核心持仓']);
  expect(storedAfterTag.updatedAt).toBe(createdAt);
  expect(storedAfterTag.revisions).toHaveLength(1);

  // 3) 标签按钮与搜索框筛选
  await page.getByRole('button', { name: '地产 (1)' }).click();
  await expect(page.getByTestId('thesis-card')).toHaveCount(1);
  await expect(page.getByTestId('thesis-card').first()).toContainText('万科A');

  await page.getByRole('button', { name: '全部标签' }).click();
  const search = page.getByPlaceholder('搜索公司、论点、标签、风险或证伪条件');
  await search.fill('核心持仓');
  await expect(page.getByTestId('thesis-card')).toHaveCount(1);
  await expect(page.getByTestId('thesis-card').first()).toContainText('贵州茅台');
  await search.fill('');

  // 4) 冲突导入：默认保留本机（按钮禁用），显式选择「用导入覆盖」后生效且重载持久化
  const conflictPayload = {
    ...archivePayload,
    cards: [
      {
        ...archivePayload.cards[0],
        thesis: '导入覆盖后的最新论点。',
        revisions: [
          ...archivePayload.cards[0].revisions,
          { at: '2026-12-24T08:00:00.000Z', note: '外部复盘更新' },
        ],
      },
    ],
    notes: [],
  };
  await fileInput.setInputFiles({
    name: 'clair-research-conflict.json',
    mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify(conflictPayload), 'utf-8'),
  });
  await expect(dialog).toContainText('冲突 1');
  const confirmBtn = dialog.getByRole('button', { name: '确认导入本机' });
  await expect(confirmBtn).toBeDisabled();
  await dialog.getByLabel('用导入覆盖').check();
  await expect(confirmBtn).toBeEnabled();
  await confirmBtn.click();
  await expect(dialog).toBeHidden();

  await page.reload();
  await expect(page.getByTestId('thesis-card').filter({ hasText: '600519' })).toContainText('导入覆盖后的最新论点。');

  // 5) 三档宽度（375 / 768 / 1440）无横向溢出
  for (const width of [375, 768, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `viewport ${width}px 出现横向溢出 ${overflow}px`).toBeLessThanOrEqual(1);
  }

  expect(errors, `页面出现未捕获错误: ${errors.join('; ')}`).toEqual([]);
});
