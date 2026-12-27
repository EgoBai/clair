import { expect, test, type Locator, type Page } from '@playwright/test';

const pinKey = 'clair-nav-rail-pinned';

test.use({
  viewport: { width: 900, height: 1024 },
  deviceScaleFactor: 1,
  isMobile: true,
  hasTouch: true,
  serviceWorkers: 'block',
});

test.beforeEach(async ({ context, page, baseURL }) => {
  if (!baseURL) throw new Error('平板导航测试需要前端 baseURL');
  const origin = new URL(baseURL).origin;
  await context.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/version') return route.fulfill({ json: { appVersion: '0.0.0-test' } });
    if (url.pathname === '/health') return route.fulfill({ json: { degraded: false } });
    if (url.pathname.startsWith('/api/')) {
      return route.fulfill({ status: 503, json: { success: false, dataSource: 'unavailable' } });
    }
    if (url.origin !== origin) return route.abort();
    return route.continue();
  });
  // Linux 无头 Chromium 的指针默认停在 (0,0)，复现首载静止指针落在侧栏左上角。
  await page.mouse.move(0, 0);
  await page.goto('/');
  // 初始指针位于 (0,0) 的侧栏内，部分平台会在加载时触发悬停展开；先移出侧栏再断言收起态。
  await page.mouse.move(600, 400);
  await expect(page.locator('.nav-container')).toHaveCSS('width', '64px');
});

async function tapCenter(page: Page, target: Locator) {
  await expect(target).toBeVisible();
  const hit = await target.evaluate((element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    const center = { x: x + width / 2, y: y + height / 2 };
    return { ...center, matches: element.contains(document.elementFromPoint(center.x, center.y)) };
  });
  expect(hit.matches, '触摸前入口中心可命中').toBe(true);
  await page.touchscreen.tap(hit.x, hit.y);
}

for (const [title, path] of [['产业地图', '/industry-map'], ['潜力雷达', '/radar']]) {
  test(`收起侧栏第一次触摸进入${title}`, async ({ page }) => {
    const link = page.locator('.nav-link').and(page.getByTitle(title, { exact: true }));
    const historyLength = await page.evaluate(() => history.length);
    await tapCenter(page, link);
    await expect(page).toHaveURL(new RegExp(`${path}$`));
    await expect(link).toHaveAttribute('aria-current', 'page');
    expect(await page.evaluate(() => history.length)).toBe(historyLength + 1);
  });
}

test('首次触摸固定，重载后触摸取消固定', async ({ page }) => {
  const rail = page.locator('.nav-container');
  const toggle = page.getByRole('switch', { name: '固定导航栏' });
  await tapCenter(page, toggle);
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await expect(rail).toHaveCSS('width', '240px');
  expect(await page.evaluate((key) => localStorage.getItem(key), pinKey)).toBe('1');

  await page.reload();
  await expect(rail).toHaveCSS('width', '240px');
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await tapCenter(page, toggle);
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await expect(rail).toHaveCSS('width', '64px');
  expect(await page.evaluate((key) => localStorage.getItem(key), pinKey)).toBe('0');
  await expect(page).toHaveURL(/\/$/);
});

test('触摸后可用鼠标悬停展开，移出后一次触摸进入雷达', async ({ page }) => {
  const rail = page.locator('.nav-container');
  const link = rail.getByTitle('潜力雷达', { exact: true });
  await tapCenter(page, rail.getByTitle('产业地图', { exact: true }));
  await expect(page).toHaveURL(/\/industry-map$/);
  await expect(rail).toHaveCSS('width', '64px');

  await page.mouse.move(32, 75);
  await expect(rail).toHaveCSS('width', '240px');
  await page.mouse.move(400, 75);
  await expect(rail).toHaveCSS('width', '64px');

  await tapCenter(page, link);
  await expect(page).toHaveURL(/\/radar$/);
});

test('鼠标展开后可直接触摸入口，触摸侧栏外收起', async ({ page }) => {
  const rail = page.locator('.nav-container');
  await page.mouse.move(32, 75);
  await expect(rail).toHaveCSS('width', '240px');

  await tapCenter(page, rail.getByTitle('潜力雷达', { exact: true }));
  await expect(page).toHaveURL(/\/radar$/);
  await page.touchscreen.tap(400, 75);
  await expect(rail).toHaveCSS('width', '64px');
});

test('Tab 展开侧栏并保留可见焦点，Enter 激活链接', async ({ page }) => {
  const rail = page.locator('.nav-container');
  const toggle = rail.getByRole('switch', { name: '固定导航栏' });
  await page.keyboard.press('Tab');
  await expect(toggle).toBeFocused();
  await expect(toggle).toHaveCSS('outline-style', 'solid');
  await expect(rail).toHaveCSS('width', '240px');

  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(rail.getByTitle('事件日历', { exact: true })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/event-calendar$/);
});

test('键盘展开后直接触摸可见的固定开关', async ({ page }) => {
  const rail = page.locator('.nav-container');
  const toggle = rail.getByRole('switch', { name: '固定导航栏' });
  await page.keyboard.press('Tab');
  await page.keyboard.press('Tab');
  await expect(rail.getByRole('button', { name: '今日' })).toBeFocused();
  await expect(rail).toHaveCSS('width', '240px');
  await tapCenter(page, toggle);
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
});
