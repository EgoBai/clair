import { expect, test, type Locator, type Page } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

async function openTemplate(page: Page, baseURL: string | undefined, coverage: number, hits: number) {
  const dataSource = coverage === 1 ? 'partial' : 'real';
  const date = '2026-12-18';
  const symbol = '000102.SZ';
  await page.route('**/*', route => {
    const { origin, pathname } = new URL(route.request().url());
    if (origin !== baseURL) return route.abort();
    if (pathname === '/api/screener/templates/small_cap_growth/run') {
      return route.fulfill({ json: { success: true, dataSource, data: {
        coverage: { universe: 3, valid: { circulating_market_cap: coverage } },
        fundamentalFreshness: { quotesLatestDate: date },
        stocks: hits ? [{ symbol, name: '合成样本', price: 11, tradeDate: date }] : [],
      } } });
    }
    if (pathname === '/api/tech/batch') {
      return route.fulfill({ json: { success: true, data: {
        expectedDays: [date], data: { [symbol]: { change5d: 0, change20d: 0, maDeviation: 0, rsi14: 0 } },
      } } });
    }
    if (pathname === '/health') return route.fulfill({ json: { degraded: false } });
    if (pathname.startsWith('/api/')) return route.fulfill({ json: { dataSource: 'unavailable', data: null } });
    return route.continue();
  });
  await page.goto('/screener?template=small_cap_growth');
}

async function checkControls(page: Page, coverage: number, hits: number) {
  const query = page.getByPlaceholder(/^自然语言筛选/);
  const search = page.getByPlaceholder('搜索代码/名称');
  const submit = page.getByRole('button', { name: 'AI筛选' });
  const count = page.getByText(/^共\s*\d+\s*只$/).first();
  const status = page.getByText(coverage === 1 ? '部分缺失' : '真实数据', { exact: true });
  const refresh = page.getByRole('button', { name: /刷\s*新$/ });
  const controls = [query, submit, count, status, search, refresh];

  await expect(page.getByText(`流通市值 ${coverage} / 3`)).toBeVisible();
  await expect(count).toHaveText(`共 ${hits} 只`);
  if (hits) await expect(page.getByTestId('screener-tech-clock')).toBeVisible();

  await query.evaluate(async el => {
    await document.fonts.ready;
    el.scrollIntoView({ block: 'center', behavior: 'instant' });
  });
  // 用实际坐标点击。locator.click() 会自动滚动和重试，不能用它证明中心未被挡住。
  const rect = (control: Locator) => control.evaluate(el => {
    const { left, top, right, bottom } = el.getBoundingClientRect();
    const x = (left + right) / 2;
    const y = (top + bottom) / 2;
    return { left, top, right, bottom, x, y, hit: el.contains(document.elementFromPoint(x, y)) };
  });
  const boxes = await Promise.all(controls.map(rect));
  for (const [i, control] of controls.entries()) {
    await expect(control).toBeVisible();
    const a = boxes[i];
    if (control === query || control === search) {
      await page.mouse.click(a.x, a.y);
      expect(await control.evaluate(el => document.activeElement === el), String(control)).toBe(true);
    }
    expect(a.hit, String(control)).toBe(true);
    expect(a.left).toBeGreaterThanOrEqual(0);
    expect(a.right).toBeLessThanOrEqual(page.viewportSize()!.width);
    for (const b of boxes.slice(i + 1)) {
      const overlap = Math.min(a.right, b.right) > Math.max(a.left, b.left)
        && Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top);
      expect(overlap, `控件相交 ${JSON.stringify([a, b])}`).toBe(false);
    }
  }
  await page.keyboard.press('Shift+Tab');
  await expect(submit).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(query).toBeFocused();
  await expect(query).toHaveCSS('outline-style', 'solid');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(search).toBeFocused();
  await expect(search).toHaveCSS('outline-style', 'solid');
}

for (const width of [375, 1440]) {
  for (const coverage of [1, 3]) {
    for (const hits of [0, 1]) {
      test(`小盘成长控制栏 · ${width}px · 覆盖 ${coverage}/3 · 命中 ${hits} 只 · 首载与重载`, async ({ page, baseURL }) => {
        await page.setViewportSize({ width, height: width === 375 ? 844 : 960 });
        await openTemplate(page, baseURL, coverage, hits);
        await checkControls(page, coverage, hits);
        await page.reload();
        await checkControls(page, coverage, hits);
      });
    }
  }
}

test('320px 窄屏提示完整，Tab 聚焦刷新时右下角不被悬浮助手遮挡', async ({ page, baseURL }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await openTemplate(page, baseURL, 1, 1);
  await expect(page.getByTestId('screener-tech-clock')).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  const query = page.getByPlaceholder(/^自然语言筛选/);
  const search = page.getByPlaceholder('搜索代码/名称');
  const refresh = page.getByRole('button', { name: /刷\s*新$/ });

  // 从页首交给浏览器自动滚动，手动居中会掩盖悬浮按钮挡住刷新键的问题。
  await query.focus();
  for (const control of [page.getByRole('button', { name: 'AI筛选' }), search, refresh]) {
    await page.keyboard.press('Tab');
    await expect(control).toBeFocused();
    await expect(control).toHaveCSS('outline-style', 'solid');
  }
  expect(await refresh.evaluate(el => {
    const { right, bottom } = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(right - 10, bottom - 8));
  })).toBe(true);

  await expect(query).toHaveAccessibleDescription(/涨幅.*市盈率/);
  for (const input of [query, search]) {
    const fits = await input.evaluate((el: HTMLInputElement) => {
      const ctx = document.createElement('canvas').getContext('2d')!;
      ctx.font = getComputedStyle(el, '::placeholder').font;
      const { paddingLeft, paddingRight } = getComputedStyle(el);
      return ctx.measureText(el.placeholder).width <= el.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight);
    });
    expect(fits, String(input)).toBe(true);
  }
});
