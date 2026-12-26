/**
 * W1-2 验收 E2E：375px 手机端 FloatingChat 无溢出 + 断网诚实降级（无假演示）+ KnowledgeBase 唤起对话与关联股票笔记
 *
 * 所有 /api/** 一律由 context.route 接管，不依赖后端、数据库或真实 AI。
 */

import { expect, test } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

test('375px 下 KnowledgeBase 唤起 AI 面板无溢出、502 诚实降级无假演示、手动笔记可关联股票并重载持久化', async ({
  context,
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));

  await context.route('**/api/**', (route) => {
    const url = route.request().url();
    if (url.includes('/api/ai/chat')) {
      return route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ error: 'bad gateway' }) });
    }
    return route.fulfill({ status: 502, body: '' });
  });

  await page.setViewportSize({ width: 375, height: 844 });
  await page.goto('/knowledge');

  // 1. 空态点击「去 AI 对话中提问」：停留在 /knowledge 且打开 .floating-chat-panel
  await page.getByRole('button', { name: /去 AI 对话中提问/ }).click();
  await expect(page).toHaveURL(/\/knowledge$/);
  const panel = page.locator('.floating-chat-panel');
  await expect(panel).toBeVisible();

  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(overflow, '375px floating chat panel should not overflow horizontally').toBeLessThanOrEqual(1);

  // 2. 模拟 /api/ai/chat 返回 502：出现诚实「服务不可用」，不得出现「降级·演示」或假大盘点位
  const chatInput = panel.getByPlaceholder(/输入|提问/);
  await chatInput.fill('今天大盘怎么样');
  await chatInput.press('Enter');
  await expect(panel.getByText('服务不可用')).toBeVisible({ timeout: 10000 });
  await expect(panel.getByText('降级·演示')).toHaveCount(0);
  await expect(panel).toContainText('AI 服务暂时不可用');
  await expect(panel).not.toContainText('上证指数');
  await expect(panel).not.toContainText('演示数据');

  // 3. 关闭 AI 面板，手动创建带关联股票代码的笔记，重载后持久化
  await panel.getByRole('button', { name: '关闭 AI 助手' }).click();
  await expect(panel).toBeHidden();

  await page.getByRole('button', { name: /手动写第一条笔记/ }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByPlaceholder(/半导体产业链投资逻辑梳理/).fill('茅台批价观察');
  await dialog.getByPlaceholder(/600519\.SH/).fill('600519.sh');
  await dialog.getByPlaceholder(/记录你的投资思考/).fill('关注飞天批价与渠道库存。');
  await dialog.getByRole('button', { name: '保存笔记' }).click();
  await expect(dialog).toBeHidden();

  await page.reload();
  await expect(page.getByText('茅台批价观察')).toBeVisible();
  await expect(page.getByText('600519.SH')).toBeVisible();
  expect(errors).toEqual([]);
});
