/**
 * L4 研究闭环计时演练（三家公司：资料充分 / 部分缺失 / 资料不足）
 *
 * 用 mock 快照在本机浏览器里走完整流程：打开个股 → 写观点卡（能引用就引用字段）→ 保存
 * → reload → 同 context 重开 page 找回旧依据 → 跳到 /knowledge?tab=theses 找到。
 * 每家公司输出一行 `[L4-DRILL] {json}` 供 docs/harness/L4-RESEARCH-DRILL.md 记录指标：
 *   首个阻塞、跳转次数、总耗时、重载/同 context 重开后能否找回旧依据。
 *
 * 重要：这里的「找回」只证明同浏览器 localStorage 重载/重开页面后仍可读，
 * **不是真实次日复查**（无真实账户、无真实跨日、无后端）。
 */

import { expect, test, type Route } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

const KEY_LIST = [
  'roe', 'roa', 'eps', 'debt_to_equity', 'revenue_growth', 'profit_growth',
  'ps_ratio', 'dividend_yield', 'circulating_market_cap', 'float_shares', 'total_shares',
] as const;

function makeEvidence(
  symbol: string,
  id: string,
  filled: Partial<Record<(typeof KEY_LIST)[number], number>>,
  missing: Partial<Record<(typeof KEY_LIST)[number], string>> = {},
) {
  const values = Object.fromEntries(
    KEY_LIST.map((key) => [key, typeof filled[key] === 'number' ? filled[key] : null]),
  ) as Record<(typeof KEY_LIST)[number], number | null>;
  return {
    symbol,
    id,
    tradeDate: '2026-12-16',
    close: 10.2,
    capWan: 1866000,
    reportDate: '2026-09-30',
    balanceDate: '2026-09-30',
    disclosedOn: '2026-10-27',
    balanceDisclosedOn: '2026-10-27',
    revisedOn: '2026-10-27',
    quotedAt: '20261216161450',
    fetchedAt: '2026-12-16T17:38:07.354Z',
    values,
    inputs: { roe: '归母净利润 ÷ 期末净资产 × 100' },
    missing,
    revenuePeriods: [
      { date: '2026-09-30', sales: 9670754227.72, notice: '2026-10-27', revision: '2026-10-27' },
    ],
    distributions: [{ date: '2026-12-01', notice: '2026-11-25', cashPerTen: 5.5 }],
  };
}

interface Company {
  symbol: string;
  name: string;
  profile: '资料充分' | '部分缺失' | '资料不足';
  thesis: string;
  invalidation: string;
  /** 可引用的字段（选项文案 / 卡上值 / 链接名）与证据 id；资料不足为 null */
  cite: { id: string; optionText: string; cardValue: string; linkName: RegExp } | null;
  /** mock 证据的响应；null 表示证据接口 404（资料不足） */
  evidenceResponse: () => { status?: number; json: unknown } | null;
  firstBlocker: string;
  reopenBasis: string;
}

const COMPANIES: Company[] = [
  {
    symbol: '600380.SH',
    name: '健康元',
    profile: '资料充分',
    thesis: '现金流稳定，分红可持续',
    invalidation: '分红方案下调',
    cite: {
      id: '1'.repeat(64),
      optionText: '近一年税前股息率 4.2%',
      cardValue: '近一年税前股息率 4.2%',
      linkName: /近一年税前股息率 4\.2%/,
    },
    evidenceResponse: () => ({
      json: {
        success: true,
        dataSource: 'real',
        data: {
          symbol: '600380.SH',
          evidence: makeEvidence('600380.SH', '1'.repeat(64), {
            roe: 12.3,
            eps: 0.48,
            dividend_yield: 4.2,
            debt_to_equity: 34.97,
          }),
        },
      },
    }),
    firstBlocker: '无',
    reopenBasis: '可找回（引用字段 + 证据链接随观点卡保留）',
  },
  {
    symbol: '000061.SZ',
    name: '农产品',
    profile: '部分缺失',
    thesis: '净资产收益率改善，先小仓观察',
    invalidation: 'ROE 环比转负',
    cite: {
      id: '2'.repeat(64),
      optionText: '加权净资产收益率 8.1%',
      cardValue: '加权净资产收益率 8.1%',
      linkName: /加权净资产收益率 8\.1%/,
    },
    evidenceResponse: () => ({
      json: {
        success: true,
        dataSource: 'partial',
        message: '部分字段缺失，详见各字段说明',
        data: {
          symbol: '000061.SZ',
          evidence: makeEvidence(
            '000061.SZ',
            '2'.repeat(64),
            { roe: 8.1, eps: 0.31, debt_to_equity: 41.2 },
            {
              dividend_yield: '近一年无实施除权的现金分红记录',
              roa: '缺归母净利润明细',
              ps_ratio: '缺营收期次',
            },
          ),
        },
      },
    }),
    firstBlocker: '无（缺字段不可选，但可引用已可用字段 roe）',
    reopenBasis: '可找回（引用字段 + 证据链接随观点卡保留；缺失字段仍不显示值）',
  },
  {
    symbol: '002717.SZ',
    name: '岭南股份',
    profile: '资料不足',
    thesis: '资料不足，只记录观察不引用数据',
    invalidation: '若披露年报后仍无可用快照则维持观察',
    cite: null,
    evidenceResponse: () => null,
    firstBlocker: '证据不可用（/api/screener/evidence 返回 404），无法引用字段，仅能保存文字观点',
    reopenBasis: '无引用可找回（观点文字可读回，缺证据提示「证据」与「尚未引用可复查字段」仍在）',
  },
];

const fulfillEvidenceOrGap = (route: Route, company: Company) => {
  const response = company.evidenceResponse();
  if (!response) {
    return route.fulfill({
      status: 404,
      json: { success: false, error: '无对应快照或与行情日不符', data: { evidence: null } },
    });
  }
  return route.fulfill(response);
};

for (const company of COMPANIES) {
  test(`L4 计时演练 · ${company.symbol} ${company.name}（${company.profile}）`, async ({
    context,
    page,
  }) => {
    const t0 = Date.now();
    const nav = { goto: 0, reload: 0, newPage: 0, inApp: 0 };
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));

    await context.route('**/api/**', (route) => {
      const url = new URL(route.request().url());
      if (url.pathname === `/api/screener/evidence/${company.symbol}`) {
        return fulfillEvidenceOrGap(route, company);
      }
      return route.fulfill({ status: 502, body: '' });
    });

    // 1) 打开个股页（个股行情等接口 502 诚实降级，不影响观点卡）
    nav.goto += 1;
    await page.goto(`/stocks/${company.symbol}`);
    const panel = page.locator('#stock-thesis');
    await expect(panel).toBeVisible({ timeout: 20000 });
    await expect(page.getByTestId('stock-data-error')).toContainText('取不到', { timeout: 20000 });

    // 2) 写观点卡：充分/部分时引用一个真实字段；不足时接受不可用并只写文字
    await panel.getByRole('button', { name: '写观点卡' }).click();
    const dialog = page.getByRole('dialog');
    if (company.cite) {
      await expect(dialog).toContainText('行情日 2026-12-16', { timeout: 15000 });
      // 弹窗缩放过程中就打开浮层可能令首个选项短暂移出视口。等实际动画结束再点击。
      await dialog.evaluate(async el => {
        await Promise.allSettled(el.getAnimations().map(animation => animation.finished));
      });
      const field = dialog.getByRole('combobox', { name: '引用基本面字段' });
      await field.click();
      await expect(field).toHaveAttribute('aria-expanded', 'true');
      const option = page.getByTitle(company.cite.optionText, { exact: true });
      await expect(option).toBeInViewport();
      await option.click();
      await expect(dialog).toContainText(company.cite.cardValue);
    } else {
      await expect(dialog).toContainText('快照不可用，仍可保存自己的判断。', { timeout: 15000 });
      await expect(dialog.getByRole('combobox')).toBeDisabled();
      await expect(dialog).not.toContainText('行情日 2026-12-16');
    }
    await dialog.getByLabel(/核心逻辑/).fill(company.thesis);
    await dialog.getByLabel(/证伪条件/).fill(company.invalidation);
    await dialog.getByLabel('复查日').fill('2027-01-20');
    await dialog.getByRole('button', { name: '保存观点' }).click();

    await expect(panel).toContainText(company.thesis);
    if (company.cite) {
      const href = `/stocks/${company.symbol}?evidence=${company.cite.id}#stock-thesis`;
      await expect(panel.getByRole('link', { name: company.cite.linkName })).toHaveAttribute('href', href);
      await expect(panel).toContainText('版本 1');
      await expect(panel.getByTestId('thesis-missing')).toHaveCount(0);
    } else {
      const missing = panel.getByTestId('thesis-missing');
      await expect(missing).toContainText('证据');
      await expect(missing).not.toContainText('核心逻辑');
      await expect(missing).not.toContainText('证伪条件');
      await expect(panel).toContainText('尚未引用可复查字段');
      await expect(panel).toContainText('版本 1');
    }

    // 3) 重载同一页：旧依据/缺口提示是否还在
    nav.reload += 1;
    await page.reload();
    await expect(panel).toContainText(company.thesis);
    if (company.cite) {
      const link = panel.getByRole('link', { name: company.cite.linkName });
      await expect(link).toBeVisible();
      const href = await link.getAttribute('href');
      expect(href).toBe(`/stocks/${company.symbol}?evidence=${company.cite.id}#stock-thesis`);
      await expect(panel).toContainText(company.cite.cardValue);
      expect(await panel.getByTestId('thesis-missing').count()).toBe(0);
    } else {
      await expect(panel.getByTestId('thesis-missing')).toContainText('证据');
      await expect(panel).toContainText('尚未引用可复查字段');
      await expect(panel.getByRole('link', { name: /近一年税前股息率/ })).toHaveCount(0);
    }

    // 4) 同一 context 重开一个 page：本机记录是否仍能找回（不是真实次日复查）
    nav.newPage += 1;
    const reopened = await context.newPage();
    try {
      await reopened.goto(`/stocks/${company.symbol}`);
      const reopenedPanel = reopened.locator('#stock-thesis');
      await expect(reopenedPanel).toBeVisible({ timeout: 20000 });
      await expect(reopenedPanel).toContainText(company.thesis, { timeout: 20000 });
      if (company.cite) {
        await expect(reopenedPanel.getByRole('link', { name: company.cite.linkName }))
          .toHaveAttribute('href', `/stocks/${company.symbol}?evidence=${company.cite.id}#stock-thesis`);
        await expect(reopenedPanel).toContainText(company.cite.cardValue);
      } else {
        await expect(reopenedPanel.getByTestId('thesis-missing')).toContainText('证据');
      }
    } finally {
      await reopened.close();
    }

    // 5) 站内跳到观点列表，确认能找到这张卡
    nav.inApp += 1;
    await panel.getByRole('link', { name: '查看全部' }).click();
    await expect(page).toHaveURL(/\/knowledge\?tab=theses/);
    await expect(page.locator('.app-content')).toContainText(company.thesis, { timeout: 15000 });

    const elapsedMs = Date.now() - t0;
    const navigations = nav.goto + nav.reload + nav.newPage + nav.inApp;
    const row = {
      symbol: company.symbol,
      name: company.name,
      profile: company.profile,
      evidenceMock: company.cite ? (company.profile === '资料充分' ? '200 real' : '200 partial') : '404 unavailable',
      firstBlocker: company.firstBlocker,
      navigations,
      navigationDetail: `goto ${nav.goto} / reload ${nav.reload} / 同 context 重开 page ${nav.newPage} / 站内跳转 ${nav.inApp}`,
      elapsedMs,
      reloadRecall: '是',
      reopenSameContextRecall: '是',
      basis: company.reopenBasis,
      pageErrors: errors.length,
      note: '重载/同 context 重开仅验证本机 localStorage 可找回，不是真实次日复查',
    };
    console.log('[L4-DRILL] ' + JSON.stringify(row));

    expect(errors).toEqual([]);
    expect(navigations).toBe(4);
    // 只做宽松上限，不把本机耗时当产品承诺。
    expect(elapsedMs).toBeLessThan(120000);
  });
}
