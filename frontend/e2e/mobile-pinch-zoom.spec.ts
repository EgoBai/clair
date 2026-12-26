import { expect, test, type CDPSession, type Locator, type Page } from '@playwright/test';

test.use({ isMobile: true, hasTouch: true, deviceScaleFactor: 2, serviceWorkers: 'block' });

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

async function pinch(page: Page, cdp: CDPSession, factor: number) {
  // 让 Chromium 发送触屏手势。另查实际到达文档的两个触点，不用强制设置页面比例代替手势。
  const starts = await page.evaluateHandle(() => {
    const touches: boolean[] = [];
    const record = (event: TouchEvent) => {
      if (event.touches.length !== 2) return;
      document.removeEventListener('touchstart', record, true);
      for (const t of event.touches) {
        touches.push(event.isTrusted && t.screenX >= 0 && t.screenX < innerWidth &&
          t.screenY >= 0 && t.screenY < innerHeight &&
          !(t.target as Element).closest('button, a, input, textarea, [role="tab"], canvas'));
      }
    };
    document.addEventListener('touchstart', record, { capture: true, passive: true });
    return touches;
  });
  const center = await page.evaluate(() => ({
    x: visualViewport!.width / 2, y: visualViewport!.height / 2,
  }));
  await cdp.send('Input.synthesizePinchGesture', {
    ...center, gestureSourceType: 'touch', scaleFactor: factor, relativeSpeed: 660,
  });
  expect(await starts.jsonValue()).toEqual([true, true]);
  await starts.dispose();
}

async function expectZoomedFocus(button: Locator) {
  await expect(button).toBeFocused();
  await expect(button).toHaveCSS('outline-style', 'solid');
  // 弹层挂载后仍可能滚动。连续两次可视区稳定、控件在屏内且中心没被遮挡才通过。
  let previous: string | null = null;
  await expect.poll(async () => {
    const position = await button.evaluate(el => {
      const v = visualViewport!;
      // 整行菜单会宽于放大后的屏幕，应能看清菜单文字。
      const r = (el.querySelector('.more-sheet-item-label') ?? el).getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      if (v.scale < 1.9 || !el.matches(':focus-visible') ||
          r.left < v.offsetLeft - 1 || r.right > v.offsetLeft + v.width + 1 ||
          r.top < v.offsetTop - 1 || r.bottom > v.offsetTop + v.height + 1 ||
          !el.contains(document.elementFromPoint(x, y))) return null;
      return [v.offsetLeft, v.offsetTop, x, y].join();
    });
    const stable = position !== null && previous === position;
    previous = position;
    return stable;
  }, { message: '缩放后应能看到获焦控件 ' + button }).toBe(true);
}

for (const [width, height] of [[375, 844], [768, 1024]]) {
  test('双指放大后能看见导航及弹层焦点并缩回（' + width + '）', async ({ page, context }) => {
    await page.setViewportSize({ width, height });
    await page.goto('/macro');
    await expect(page.getByRole('heading', { name: /宏观仪表盘/ })).toBeVisible();
    await expect(page.getByTestId('api-status-notice').first()).toBeVisible();
    const cdp = await context.newCDPSession(page);
    const scale = () => page.evaluate(() => visualViewport!.scale);
    expect(await scale()).toBeCloseTo(1, 2);
    await pinch(page, cdp, 2);
    await expect.poll(scale).toBeCloseTo(2, 1);
    expect(await page.evaluate(() => visualViewport!.width)).toBeCloseTo(width / 2, 0);

    for (const [trigger, label] of [
      [page.getByRole('button', { name: '关于澄观' }), '关闭关于澄观'],
      [page.getByRole('button', { name: '打开 AI 助手' }), '关闭 AI 助手'],
      [page.getByRole('tab', { name: '更多' }), '关闭更多导航'],
    ] as const) {
      for (let i = 0; i < 16 && !await trigger.evaluate(el => el === document.activeElement); i++) {
        await page.keyboard.press('Tab');
      }
      await expectZoomedFocus(trigger);
      await page.keyboard.press('Enter');
      const close = page.getByRole('button', { name: label });
      await expectZoomedFocus(close);
      if (label === '关闭更多导航') {
        await page.keyboard.press('Tab');
        await expectZoomedFocus(page.locator('.more-sheet-item').first());
      }
      await page.keyboard.press('Escape');
      await expect(close).toBeHidden();
      await expectZoomedFocus(trigger);
      if (label === '关闭 AI 助手') {
        // 立即关闭并切回登录，面板中仍在结束的平滑滚动不应带走新焦点。
        await page.keyboard.press('Enter');
        await expect(close).toBeFocused();
        await page.keyboard.press('Escape');
        await expect(trigger).toBeFocused();
        await page.keyboard.press('Shift+Tab');
        await expectZoomedFocus(page.getByTestId('auth-login-entry'));
      }
    }

    await pinch(page, cdp, 0.45);
    await expect.poll(scale).toBeCloseTo(1, 2);
    expect(await page.evaluate(() => visualViewport!.width)).toBeCloseTo(width, 0);
    await expect(page).toHaveURL(/\/macro$/);
  });
}
