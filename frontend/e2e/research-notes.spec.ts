import { expect, test } from '@playwright/test';

test('行情失败仍能记录个人观点，重开个股和研究档案能读回', async ({ page }) => {
  // 浏览器独立上下文，所有 API 均拦截。只证明本机记录，不能推导实时行情或跨设备同步。
  await page.route('**/api/**', route => route.fulfill({ status: 502, body: '' }));
  await page.goto('/stocks/600519');
  const panel = page.locator('#stock-thesis');
  const thesis = '等待正式披露后再核实原始假设';
  const condition = '若所引公告撤回，重新检查判断';
  await expect(page.getByTestId('stock-data-error')).toContainText('取不到', { timeout: 20000 });
  await panel.getByRole('button', { name: '写观点卡' }).click();
  const form = page.getByRole('dialog');
  await form.getByLabel(/核心逻辑/).fill(thesis);
  await form.getByLabel(/证伪条件/).fill(condition);
  await form.getByRole('button', { name: '保存观点' }).click();
  await expect(panel).toContainText(thesis);
  await page.reload();
  await expect(panel).toContainText(condition);
  await expect(panel).toContainText(thesis);
  await page.goto('/knowledge?tab=theses');
  await expect(page.locator('.app-content')).toContainText(thesis, { timeout: 15000 });
});
