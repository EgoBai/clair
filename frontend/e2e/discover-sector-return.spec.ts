import { expect, test, type Locator, type Page, type Route } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

const symbol = '600519.SH';
const industry = '样本板块甲';
const member = (page: Page) => page.locator(`tr[data-row-key="${symbol}"]`);

// 与 L4 走查相同，目标股起初在第 21 行。第二次请求可重排、移出或失败。
async function mockMarket(page: Page, onReturn: 'same' | 'move' | 'missing' | 'error' = 'same') {
  const sector = {
    industry, score: 78, stock_count: 30, avg_change_percent: 1.4, total_turnover: 1000000,
    changeScore: 25, volumeScore: 23, breadthScore: 16, momentumScore: 14,
  };
  const stocks = Array.from({ length: 30 }, (_, i) => ({
    symbol: i === 20 ? symbol : `${601000 + i}.SH`,
    name: i === 20 ? '合成样本甲' : `样本${i}`, industry, market: 'SH',
    latestQuote: { closePrice: 10, changePercent: (20 - i) / 10, tradeDate: '2026-12-25' },
  }));
  let reads = 0;
  await page.route('**/api/**', async route => {
    const path = decodeURIComponent(new URL(route.request().url()).pathname);
    const reply = (data: unknown) => route.fulfill({ json: { success: true, dataSource: 'real', data } });
    if (path === '/api/sectors/momentum') return reply({ sectors: [sector, {
      ...sector, industry: '样本板块乙', avg_change_percent: 1,
    }] });
    if (path === '/api/stocks/600519') return reply(stocks[20]);
    if (path === `/api/sectors/${industry}/stocks`) {
      if (++reads === 1 || onReturn === 'same') return reply({ items: stocks });
      if (onReturn === 'move') return reply({ items: stocks.map(s => ({
        ...s, latestQuote: { ...s.latestQuote, changePercent: -s.latestQuote.changePercent },
      })) });
      if (onReturn === 'missing') return reply({ items: stocks.filter(s => s.symbol !== symbol) });
      return route.fulfill({ status: 503, json: { success: false, dataSource: 'unavailable' } });
    }
    return route.fulfill({ json: { success: false, dataSource: 'unavailable', data: null } });
  });
  await page.route('**/health', route => route.fulfill({ json: { degraded: false } }));
}

async function openSector(page: Page) {
  await page.goto('/');
  await page.getByText('涨跌幅', { exact: true }).first().click();
  await page.getByText(industry, { exact: true }).first().click();
  await expect(member(page)).toBeVisible();
  await member(page).evaluate(row => row.scrollIntoView({ block: 'center', behavior: 'instant' }));
}

async function visibleFocus(target: Locator) {
  await expect(target).toBeFocused();
  await expect.poll(() => target.evaluate(el => {
    const rect = el.getBoundingClientRect();
    const center = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    const style = getComputedStyle(el);
    return rect.top >= 0 && rect.bottom <= innerHeight && rect.left >= 0 && rect.right <= innerWidth
      && el.contains(center) && el.matches(':focus-visible')
      && style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) >= 2;
  })).toBe(true);
}

async function tabTo(page: Page, target: Locator) {
  await expect(target).toBeVisible();
  for (let i = 0; i < 150; i++) {
    await page.keyboard.press('Tab');
    if (await target.evaluate(el => el === document.activeElement)) return visibleFocus(target);
  }
  throw new Error(`Tab 未到达 ${target}`);
}

for (const part of ['代码', '名称', '行'] as const) {
  test(`板块${part}单击只入栈一次，后退与前进再退回到原排序、原行和阅读位置`, async ({ page }) => {
    await mockMarket(page);
    await openSector(page);
    const row = member(page);
    const before = await row.evaluate(el => ({
      key: history.state.key, length: history.length, top: el.getBoundingClientRect().top,
    }));
    const target = part === '代码' ? row.locator('a') : part === '名称' ? row.getByText('合成样本甲') : row.locator('td').first();
    await target.click();
    await expect(page).toHaveURL(/\/stocks\/600519\.SH$/);
    await expect(page.getByText('返回列表', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => history.length)).toBe(before.length + 1);
    for (const pass of [1, 2]) {
      if (pass === 2) {
        await page.goForward();
        await expect(page.getByText('返回列表', { exact: true })).toBeVisible();
      }
      await page.goBack();
      await expect(page).toHaveURL('/');
      expect(await page.evaluate(() => history.state.key)).toBe(before.key);
      await visibleFocus(row.getByRole('link'));
      await expect(page.getByRole('button', { name: '涨跌幅', pressed: true })).toBeVisible();
      expect(Math.abs(await row.evaluate(el => el.getBoundingClientRect().top) - before.top)).toBeLessThan(3);
    }
  });
}

test('键盘切排序、打开领涨和个股，页内返回按标识找回重排后的原股，星标不跳转', async ({ page }) => {
  await mockMarket(page, 'move');
  await page.goto('/');
  await tabTo(page, page.getByRole('button', { name: '涨跌幅' }));
  await page.keyboard.press('Enter');
  await page.keyboard.press('Tab');
  await visibleFocus(page.getByRole('button', { name: /^样本板块甲/ }).first());
  await page.keyboard.press('Enter');
  const row = member(page);
  await tabTo(page, row.getByRole('link'));
  await expect(row.locator('td').first()).toHaveText('21');
  await expect(row.getByText('+0.00%', { exact: true })).toBeVisible();
  await page.keyboard.press('Enter');
  await page.getByText('返回列表', { exact: true }).click();
  await expect(page).toHaveURL('/');
  await visibleFocus(row.getByRole('link'));
  await expect(row.locator('td').first()).toHaveText('10');
  const length = await page.evaluate(() => history.length);
  await page.keyboard.press('Tab');
  await visibleFocus(row.getByRole('button', { name: /加入自选/ }));
  await page.keyboard.press('Enter');
  await expect(page.getByText(/已将 合成样本甲 添加到自选股/)).toBeVisible();
  await expect(page).toHaveURL('/');
  expect(await page.evaluate(() => history.length)).toBe(length);
});

for (const reason of ['missing', 'error'] as const) {
  test(`板块回读${reason === 'missing' ? '已无原股' : '失败'}，明确提示并将焦点放在安全入口`, async ({ page }) => {
    await mockMarket(page, reason);
    await openSector(page);
    await member(page).getByText('合成样本甲').click();
    await page.getByText('返回列表', { exact: true }).click();
    await expect(page).toHaveURL('/');
    await expect(page.getByText(reason === 'missing' ? /未找到 600519.SH/ : /板块内个股加载失败/)).toBeVisible();
    await visibleFocus(page.getByRole('button', { name: '返回板块列表' }));
    await expect(member(page)).toHaveCount(0);
    await page.keyboard.press('Enter');
    await visibleFocus(page.getByRole('button', { name: '涨跌幅', pressed: true }));
  });
}

test('切个股页签保留板块来路，全市场仍可单独到达，换号后不借用前一账号的历史', async ({ page }) => {
  await mockMarket(page);
  await openSector(page);
  await member(page).getByRole('link').click();
  await page.getByRole('tab', { name: '财务' }).click();
  await expect(page).toHaveURL(/\?tab=financials$/);
  await page.getByRole('button', { name: '全市场列表' }).click();
  await expect(page).toHaveURL('/stocks');
  await page.goBack();
  await expect(page.getByRole('button', { name: '全市场列表' })).toBeVisible();
  await page.evaluate(() => {
    localStorage.setItem('clair_auth_token', 'offline-only');
    localStorage.setItem('clair_auth_user', JSON.stringify({ id: 'sample-b' }));
    window.dispatchEvent(new Event('clair-session-change'));
  });
  await expect(page.getByRole('button', { name: '全市场列表' })).toHaveCount(0);
  await page.getByText('返回列表', { exact: true }).click();
  await expect(page).toHaveURL('/stocks');
  await page.goBack();
  await page.goBack();
  await expect(page.getByRole('button', { name: '综合评分', pressed: true })).toBeVisible();
  await expect(member(page)).toHaveCount(0);
});

test('直接从证据链接进入，无板块来路时打开全市场，不盲退', async ({ page }) => {
  await mockMarket(page);
  await page.goto('/');
  await page.goto(`/stocks/${symbol}?evidence=${'a'.repeat(64)}#stock-thesis`);
  await page.getByText('返回列表', { exact: true }).click();
  await expect(page).toHaveURL('/stocks');
});

test('同一个标签页两次从不同首页历史项进入同股，各自找回原排序', async ({ page }) => {
  await mockMarket(page);
  await openSector(page);
  const link = member(page).getByRole('link');
  const key = () => page.evaluate(() => history.state.key ?? 'default');
  const first = await key();
  await link.click();
  const back = page.getByText('返回列表', { exact: true });
  await expect(back).toBeVisible();
  await page.locator('nav a[title="今日简报"]:visible, nav button[aria-label="今日简报"]:visible').click();
  await expect(page.getByRole('button', { name: '综合评分', pressed: true })).toBeVisible();
  const second = await key();
  expect(second).not.toBe(first);
  await page.getByRole('button', { name: /^样本板块甲/ }).first().click();
  await link.click();
  await back.click();
  await visibleFocus(link);
  expect(await key()).toBe(second);
  await expect(page.getByRole('button', { name: '综合评分', pressed: true })).toBeVisible();
  await page.goBack();
  await back.click();
  await visibleFocus(link);
  expect(await key()).toBe(first);
  await expect(page.getByRole('button', { name: '涨跌幅', pressed: true })).toBeVisible();
});

test('板块请求未完成时切换，迟到的旧响应不能替换新列表', async ({ page }) => {
  await mockMarket(page);
  let hold!: (route: Route) => void;
  const pending = new Promise<Route>(resolve => { hold = resolve; });
  await page.route('**/api/sectors/*/stocks?*', route => hold(route), { times: 1 });
  await page.goto('/');
  await page.getByRole('button', { name: /^样本板块乙/ }).first().click();
  const previous = await pending;
  const cancelled = page.waitForEvent('requestfailed', req => req === previous.request());
  await page.getByRole('button', { name: /^样本板块甲/ }).first().click();
  await cancelled;
  await expect(member(page)).toBeVisible();
  await previous.fulfill({ json: { success: true, data: { items: [] } } });
  await expect(member(page)).toBeVisible();
  await expect(page.getByText('样本板块甲', { exact: true }).and(page.locator('strong'))).toBeVisible();
});
