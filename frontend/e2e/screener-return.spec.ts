import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';

const sample = JSON.parse(readFileSync('e2e/fundamental-sample.json', 'utf8'));
const target = sample.data.stocks[0];
const entry = '/screener?template=high_dividend';

async function openResult(page: Page, mode: 'page' | 'search' | 'changed' | 'version' | 'owner', holdTech?: Promise<void>) {
  let run = 0;
  await page.route('**/api/**', route => {
    const req = route.request();
    if (holdTech && run > 1 && req.url().endsWith('/tech/batch')) {
      return holdTech.then(() => route.fulfill({ status: 503 }));
    }
    if (!req.url().endsWith('/templates/high_dividend/run')) return route.fulfill({ status: 503 });
    const n = req.postDataJSON().page;
    if (n === 1) run++;
    const response = structuredClone(sample);
    const data = response.data;
    if (mode === 'changed' && run > 1) data.coverage.batch = 'b'.repeat(32);
    if (mode === 'version' && run > 1) data.stocks[0].fundamentalEvidence.id = 'c'.repeat(64);
    if (mode === 'page') {
      Object.assign(data.pagination, { page: n, totalPages: 2, totalCount: 101 });
      if (n === 1) data.stocks = Array.from({ length: 100 }, (_, i) => ({
        ...target, symbol: (990100 + i) + '.SZ', name: '样本' + i, fundamentalEvidence: null,
      }));
    }
    return route.fulfill({ json: response });
  });
  await page.goto(entry);
  const search = page.getByPlaceholder('搜索代码/名称');
  const row = page.locator('tr[data-row-key="' + target.symbol + '"]');
  if (mode === 'page') {
    await page.locator('.ant-pagination-item-2').click();
  } else {
    await expect(row).toBeVisible();
    await search.fill(target.symbol.slice(0, 6));
  }
  await row.getByRole('button', { name: '命中依据' }).click();
  const proof = page.getByRole('region', { name: '命中证据' });
  await proof.locator('summary').click();
  const button = mode === 'search' ? row.getByRole('button', { name: /详\s*情/ }) : proof.getByRole('link');
  await button.evaluate(el => el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' }));
  const top = await button.evaluate(el => el.getBoundingClientRect().top);
  const history = await page.evaluate(() => window.history.state.idx);
  await button.click();
  await expect(page).toHaveURL('/stocks/' + target.symbol + '?evidence=' + target.fundamentalEvidence.id + '#stock-thesis');
  expect(await page.evaluate(() => window.history.state.idx)).toBe(history + 1);
  // 等待真实个股页挂载。只等 URL 会在路由切换前退回，旧表格仍在，造成假通过。
  await expect(page.locator('#stock-thesis').getByRole('button', { name: '写观点卡' })).toBeVisible();
  await expect(row).toHaveCount(0);
  if (mode === 'owner') {
    await page.evaluate(() => {
      localStorage.setItem('clair_auth_user', JSON.stringify({ id: 'local-fixture' }));
      localStorage.setItem('clair_auth_token', 'local-fixture');
      dispatchEvent(new Event('clair-session-change'));
      localStorage.removeItem('clair_auth_token');
      localStorage.removeItem('clair_auth_user');
      dispatchEvent(new Event('clair-session-change'));
    });
  }
  await page.goBack();
  await expect(page).toHaveURL(entry);
  expect(await page.evaluate(() => window.history.state.idx)).toBe(history);
  return { button, row, search, proof, top };
}

for (const width of [375, 768, 1440]) {
  test(`第 101 只股票退一次回到第二页原证据 · ${width}`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const { button, row, proof, top } = await openResult(page, 'page');
    await expect(page.locator('.ant-pagination-item-active')).toHaveText('2');
    await expect(row).toBeVisible();
    await expect(proof.locator('details')).toHaveJSProperty('open', true);
    await expect(button).toBeFocused();
    await expect.poll(() => button.evaluate((el, y) => {
      const r = el.getBoundingClientRect();
      return Math.abs(y - r.top) <= 2 && el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    }, top)).toBe(true);
  });
}

test('从详情后退恢复搜索词、展开依据和表格横向位置', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 844 });
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const { search, proof, button } = await openResult(page, 'search', hold);
  await expect(search).toHaveValue(target.symbol.slice(0, 6));
  await expect(proof.locator('details')).toHaveJSProperty('open', true);
  await expect(button).toBeFocused();
  await expect.poll(() => button.evaluate(el => {
    const r = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
  })).toBe(true);
  await search.focus();
  release();
  await expect(page.getByTestId('screener-tech-failed')).toBeVisible();
  await expect(search).toBeFocused();
});

for (const mode of ['changed', 'version'] as const) {
  test(`同一股票返回后批次或版本已变，不重新打开旧依据 · ${mode}`, async ({ page }) => {
    const { search, proof, row } = await openResult(page, mode);
    await expect(row).toBeVisible();
    await expect(page.getByText(/筛选结果已变化/)).toBeVisible();
    await expect(proof).toHaveCount(0);
    await expect(search).toBeFocused();
  });
}

test('在个股页切过账号再切回，不能复用先前的查询和展开项', async ({ page }) => {
  const { search, proof, row } = await openResult(page, 'owner');
  await expect(row).toBeVisible();
  await expect(search).toHaveValue('');
  await expect(proof).toHaveCount(0);
});
