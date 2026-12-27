import { expect, test, type CDPSession, type ElementHandle, type Locator, type Page } from '@playwright/test';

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

async function pinch(page: Page, cdp: CDPSession, direction: 'in' | 'out') {
  // 仅收到两个 touchstart 不能证明两指移动过。用屏幕坐标核对间距，避免页面缩放影响读数。
  const gesture = await page.evaluateHandle(() => {
    const record = { starts: [] as boolean[], first: 0, last: 0 };
    const controller = new AbortController();
    const options = { capture: true, passive: true, signal: controller.signal };
    const span = (e: TouchEvent) => Math.abs(e.touches[1].screenY - e.touches[0].screenY);
    document.addEventListener('touchstart', event => {
      if (event.touches.length !== 2) return;
      for (const t of event.touches) {
        record.starts.push(event.isTrusted && t.screenX >= 0 && t.screenX < innerWidth &&
          t.screenY >= 0 && t.screenY < innerHeight &&
          !(t.target as Element).closest('button, a, input, textarea, [role="tab"], canvas'));
      }
      record.first = span(event);
    }, options);
    document.addEventListener('touchmove', event => {
      if (event.isTrusted && event.touches.length === 2) record.last = span(event);
    }, options);
    // CDP 的回执可能早于页面收到最后一次 touchend。先订阅，再等待页面确认结束或取消。
    const finished = new Promise<boolean>(resolve => {
      document.addEventListener('touchend', event => {
        if (event.touches.length === 0) resolve(event.isTrusted);
      }, options);
      document.addEventListener('touchcancel', () => resolve(false), options);
    }).then(ended => {
      controller.abort();
      return { ...record, ended };
    });
    return { finished };
  });

  // Linux 上 synthesizePinchGesture 能派发移动事件却不缩放。逐帧发送两指，间距 150 → 360px，再反向合拢。
  // 只把固定的屏幕轨迹换算为 CDP 的可视区 CSS 坐标，缩放由浏览器处理。
  const [from, to] = direction === 'in' ? [75, 180] : [180, 75];
  const steps = 16;
  try {
    for (let i = 0; i <= steps; i++) {
      const radius = from + (to - from) * i / steps;
      const touchPoints = await page.evaluate(async r => {
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        const { width, height, scale } = visualViewport!;
        return [-1, 1].map((side, id) => ({ id, x: width / 2, y: height / 2 + side * r / scale }));
      }, radius);
      await cdp.send('Input.dispatchTouchEvent', { type: i === 0 ? 'touchStart' : 'touchMove', touchPoints });
    }
  } finally {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  }

  const result = await gesture.evaluate(({ finished }) => finished);
  await gesture.dispose();
  expect(result.starts).toEqual([true, true]);
  expect(result.ended).toBe(true);
  expect(result.last).toBeGreaterThan(0);
  if (direction === 'in') expect(result.last).toBeGreaterThan(result.first);
  else expect(result.last).toBeLessThan(result.first);
}

async function readZoomedFocus(button: Locator, cover?: ElementHandle<HTMLDivElement>) {
  return button.evaluate((el, cover) => {
    const v = visualViewport!;
    // 整行菜单会宽于放大后的屏幕，应能看清菜单文字。
    const r = (el.querySelector('.more-sheet-item-label') ?? el).getBoundingClientRect();
    if (v.scale < 1.9 || !el.matches(':focus-visible') ||
        r.left < v.offsetLeft - 1 || r.right > v.offsetLeft + v.width + 1 ||
        r.top < v.offsetTop - 1 || r.bottom > v.offsetTop + v.height + 1) return null;
    const x = r.left + r.width / 2;
    const y = r.top + r.height / 2;
    const hit = document.elementFromPoint(x, y);
    return {
      position: el.contains(hit) ? [v.offsetLeft, v.offsetTop, x, y].join() : null,
      hitCover: hit === cover,
    };
  }, cover);
}

async function expectZoomedFocus(button: Locator) {
  await expect(button).toBeFocused();
  await expect(button).toHaveCSS('outline-style', 'solid');
  // 弹层挂载后仍可能滚动。连续两次可视区稳定、控件在屏内且中心没被遮挡才通过。
  let previous: string | null = null;
  await expect.poll(async () => {
    const position = (await readZoomedFocus(button))?.position ?? null;
    const stable = position !== null && previous === position;
    previous = position;
    return stable;
  }, { message: '缩放后应能看到获焦控件 ' + button }).toBe(true);
}

async function expectCenterObstruction(button: Locator) {
  // 仅遮住中心，保留按钮的键盘焦点、轮廓和可视区位置。
  const cover = await button.evaluateHandle(el => {
    const r = el.getBoundingClientRect();
    const layer = document.createElement('div');
    Object.assign(layer.style, {
      position: 'fixed', zIndex: '2147483647', background: 'crimson',
      left: `${r.left + r.width / 4}px`, top: `${r.top + r.height / 4}px`,
      width: `${r.width / 2}px`, height: `${r.height / 2}px`,
    });
    document.body.append(layer);
    return layer;
  });
  try {
    await expect(button).toBeFocused();
    await expect(button).toHaveCSS('outline-style', 'solid');
    const state = await readZoomedFocus(button, cover);
    expect(state?.hitCover, '获焦按钮仍在放大视口内，中心应命中测试遮挡层').toBe(true);
    expect(state?.position, '中心被遮挡的 AI 入口不能判为可操作').toBeNull();
  } finally {
    await cover.evaluate(layer => layer.remove());
    await cover.dispose();
  }
  await expectZoomedFocus(button);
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
    await pinch(page, cdp, 'in');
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
      if (label === '关闭 AI 助手') await expectCenterObstruction(trigger);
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

    await pinch(page, cdp, 'out');
    await expect.poll(scale).toBeCloseTo(1, 2);
    expect(await page.evaluate(() => visualViewport!.width)).toBeCloseTo(width, 0);
    await expect(page).toHaveURL(/\/macro$/);
  });
}
