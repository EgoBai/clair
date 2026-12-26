import { expect, test, type Locator, type Page } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

test.beforeEach(async ({ context, baseURL }) => {
  await context.route('**/*', route => {
    const { origin, pathname } = new URL(route.request().url());
    if (pathname === '/health') return route.fulfill({ json: { degraded: false } });
    if (pathname.startsWith('/api/')) {
      return route.fulfill({ json: { success: true, data: null, dataSource: 'unavailable' } });
    }
    return origin === baseURL ? route.continue() : route.abort();
  });
});

// 自动寻找可点击点会绕过被挡住的中心。用实际坐标点击，另查四边，覆盖 767/768 的部分遮挡。
async function targetCenter(target: Locator) {
  await expect(target).toBeVisible();
  const { x, y, width, height, covered } = await target.evaluate(el => {
    const { x, y, width, height } = el.getBoundingClientRect();
    const points = [
      [width / 2, height / 2], [3, height / 2], [width - 3, height / 2],
      [width / 2, 3], [width / 2, height - 3],
    ];
    return {
      x, y, width, height,
      covered: points.filter(([dx, dy]) => !el.contains(document.elementFromPoint(x + dx, y + dy))),
    };
  });
  expect.soft(Math.min(width, height)).toBeGreaterThanOrEqual(44);
  expect.soft(covered).toEqual([]);
  return { x: x + width / 2, y: y + height / 2 };
}

async function clickTarget(page: Page, target: Locator) {
  const { x, y } = await targetCenter(target);
  if (test.info().project.use.hasTouch) await page.touchscreen.tap(x, y);
  else await page.mouse.click(x, y);
}

test('登录、主题、关于和更多分别响应自己的点击', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 844 });
  await page.goto('/macro');
  await clickTarget(page, page.getByTestId('auth-login-entry'));
  await expect(page).toHaveURL(/\/login$/);
  await page.goBack();

  const theme = page.getByRole('button', { name: '切换到浅色模式' });
  await clickTarget(page, theme);
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
  await expect(page).toHaveURL(/\/macro$/);
  const more = page.getByRole('tab', { name: '更多' });
  await expect(more).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await clickTarget(page, more);
  await expect(page.getByRole('dialog')).toContainText('全部功能');
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(more).toBeFocused();

  const about = page.getByRole('button', { name: '关于澄观' });
  await clickTarget(page, about);
  await expect(page.getByTestId('app-version')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(about).toBeFocused();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');

  // 独立检查键盘路径。Drawer 和 Modal 默认会把焦点留在无可见轮廓的容器上。
  for (const [button, closeLabel] of [[more, '关闭更多导航'], [about, '关闭关于澄观']] as const) {
    await button.press('Enter');
    const close = page.getByRole('button', { name: closeLabel });
    await expect(close).toBeFocused();
    await expect(close).toHaveCSS('outline-style', 'solid');
    await close.press('Enter');
    await expect(page.getByRole('dialog')).toBeHidden();
    await expect(button).toBeFocused();
  }
});

test('长昵称下退出和更多在小屏及平板边缘均可点击', async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('clair_auth_token', 'offline-test');
    localStorage.setItem('clair_auth_user', JSON.stringify({ id: 'local', nickname: '合成账号ABCD'.repeat(20) }));
  });
  await page.goto('/macro');
  const logout = page.getByTestId('auth-logout-entry');
  for (const width of [768, 767, 600, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await targetCenter(logout);
    const more = page.getByRole('tab', { name: '更多' });
    await clickTarget(page, more);
    await expect(more).toHaveAttribute('aria-expanded', 'true');
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).toBeHidden();
  }
  await expect(page.getByTestId('auth-entry-user')).toBeVisible();
  await expect(page.getByTestId('auth-entry-user')).toHaveCSS('text-overflow', 'ellipsis');
  await expect(page.locator('[data-search-input]')).toBeVisible();
  const logoutRequest = page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/api/user/logout'));
  await clickTarget(page, logout);
  await logoutRequest;
  await expect(page).toHaveURL(/\/$/);
  await expect(page.getByTestId('auth-login-entry')).toBeVisible();
});

test('AI 入口能用键盘开关并回到触发按钮，面板不挡住导航', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto('/macro');
  const trigger = page.getByRole('button', { name: '打开 AI 助手' });
  await trigger.press('Enter');
  const close = page.getByRole('button', { name: '关闭 AI 助手' });
  await expect(close).toBeFocused();
  const panel = await page.locator('.floating-chat-panel').boundingBox();
  const header = await page.locator('.global-search-header').boundingBox();
  const nav = await page.locator('.tab-bar').boundingBox();
  expect(panel!.y).toBeGreaterThanOrEqual(header!.y + header!.height);
  expect(panel!.y + panel!.height).toBeLessThanOrEqual(nav!.y);

  // 同一台小屏手机转横屏后，输入框也必须能点到。
  await page.setViewportSize({ width: 568, height: 320 });
  const input = page.locator('.floating-chat-panel input');
  await clickTarget(page, input);
  await expect(input).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await page.setViewportSize({ width: 769, height: 844 });
  await expect(page.locator('.tab-bar')).toBeHidden();
  await clickTarget(page, trigger);
  await clickTarget(page, close);
  await expect(trigger).toBeVisible();
});
