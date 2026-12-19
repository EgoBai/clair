/**
 * L4 验收 e2e：我的观点卡（旧观点遇到新披露 / 缺证据 / 原文段落 / 草稿 / 换号 / 无 AI）
 *
 * 与 research-notes.spec.ts 同目录、同一套路：所有 /api/** 一律由 context.route 接管，
 * 不依赖后端 / 真实账户 / 真实 AI；数据只写本机 localStorage，每例独立 browser context。
 *
 * 用例清单：
 *  1. 成功（带证据引用）：mock 基本面快照 → 选字段 → 保存 → 卡含值与证据链接 → 重载可读。
 *  2. 缺证据：全 502 → 只写核心逻辑 + 证伪条件也能存 → 缺项提示含「证据」，重载仍在。
 *  3. 来源修订 / 旧版对比：两张旧版各带 previous，旧证据链接回旧快照，对比弹窗含旧/当前，
 *     第二条也能对比，并在 ?evidence=旧 id 时提示「正在查看历史证据版本」。
 *  4. 无 AI：全部接口（含 /api/ai/**）502 仍能写观点、重载可读、无 pageerror。
 *  5. 跨账号：A 的观点/草稿与 B 隔离，切回 A 读回 A 的观点，B 看不到 A 的草稿。
 *  6. 回到原始段落：关联多段笔记选第 2 段 → 档案区 para=1 链接 → 知识库定位并高亮该段。
 *  7. 断网不丢输入：未保存草稿 reload 后可恢复，保存成功后清除草稿。
 */

import { expect, test, type Page } from '@playwright/test';

test.use({ serviceWorkers: 'block' });

const OLD_ID = 'a'.repeat(64);
const NEW_ID = 'b'.repeat(64);

const FUNDAMENTAL_KEYS = [
  'roe', 'roa', 'eps', 'debt_to_equity', 'revenue_growth', 'profit_growth',
  'ps_ratio', 'dividend_yield', 'circulating_market_cap', 'float_shares', 'total_shares',
] as const;

type EvidenceValues = Record<(typeof FUNDAMENTAL_KEYS)[number], number | null>;

/** 构造一份与 shared/fundamentals.ts FundamentalEvidence 同形的可核验快照。 */
function makeEvidence(
  id: string,
  filled: Partial<Record<(typeof FUNDAMENTAL_KEYS)[number], number>> = {},
  symbol = '600519.SH',
) {
  const values = Object.fromEntries(
    FUNDAMENTAL_KEYS.map((key) => [key, typeof filled[key] === 'number' ? filled[key] : null]),
  ) as EvidenceValues;
  return {
    symbol,
    id,
    tradeDate: '2026-12-16',
    close: 1450,
    capWan: 1820000,
    reportDate: '2026-09-30',
    balanceDate: '2026-09-30',
    disclosedOn: '2026-10-27',
    balanceDisclosedOn: '2026-10-27',
    revisedOn: '2026-10-27',
    quotedAt: '20261216161450',
    fetchedAt: '2026-12-16T17:38:07.354Z',
    values,
    inputs: { dividend_yield: '43.5 元 ÷ 10 ÷ 1450 元 × 100' },
    missing: {},
    revenuePeriods: [
      { date: '2026-09-30', sales: 9670754227.72, notice: '2026-10-27', revision: '2026-10-27' },
    ],
    distributions: [{ date: '2026-12-01', notice: '2026-11-25', cashPerTen: 43.5 }],
  };
}

const evidenceOk = (evidence: unknown) => ({
  json: { success: true, dataSource: 'real', data: { symbol: '600519.SH', evidence } },
});

/** 等页面进入「取不到」降级态（全 502 时个股页的既有文案）。 */
async function gotoStockDegraded(page: Page, path: string): Promise<void> {
  await page.goto(path);
  await expect(page.getByTestId('stock-data-error')).toContainText('取不到', { timeout: 20000 });
}

test('1 成功：引用基本面字段保存观点卡，卡含字段值与证据链接，重载可读', async ({ context, page }) => {
  const evidence = makeEvidence(NEW_ID, { dividend_yield: 3.5 });
  await context.route('**/api/**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/screener/evidence/600519') {
      const version = url.searchParams.get('version');
      if (!version || version === NEW_ID) return route.fulfill(evidenceOk(evidence));
      return route.fulfill({ status: 404, json: { success: false, data: { evidence: null } } });
    }
    return route.fulfill({ status: 502, body: '' });
  });

  await gotoStockDegraded(page, '/stocks/600519');
  const panel = page.locator('#stock-thesis');
  await panel.getByRole('button', { name: '写观点卡' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('行情日 2026-12-16');
  await expect(dialog.getByRole('combobox')).toBeEnabled();

  await dialog.getByRole('combobox').click();
  await page.locator('.ant-select-item-option').filter({ hasText: '近一年税前股息率 3.5%' }).click();
  await dialog.getByLabel('复查日').fill('2027-01-15');
  await dialog.getByLabel(/核心逻辑/).fill('分红可持续，等待年报再次确认');
  await dialog.getByLabel(/证伪条件/).fill('分红方案被下调或取消');
  await dialog.getByRole('button', { name: '保存观点' }).click();

  await expect(panel).toContainText('分红可持续，等待年报再次确认');
  await expect(panel).toContainText('近一年税前股息率 3.5%');
  await expect(panel).toContainText('版本 1');
  await expect(panel).toContainText('证据');
  await expect(panel.getByTestId('thesis-missing')).toHaveCount(0);
  const linkPattern = `/stocks/600519?evidence=${NEW_ID}#stock-thesis`;
  const link = panel.getByRole('link', { name: /近一年税前股息率 3\.5%/ });
  await expect(link).toHaveAttribute('href', linkPattern);

  await page.reload();
  await expect(panel).toContainText('分红可持续，等待年报再次确认');
  await expect(panel).toContainText('近一年税前股息率 3.5%');
  await expect(panel).toContainText('版本 1');
  await expect(panel.getByRole('link', { name: /近一年税前股息率 3\.5%/ }))
    .toHaveAttribute('href', linkPattern);
});

test('2 缺证据：全 502 时仍可只写文字观点保存，缺项提示含证据，重载仍在', async ({ context, page }) => {
  await context.route('**/api/**', (route) => route.fulfill({ status: 502, body: '' }));

  await gotoStockDegraded(page, '/stocks/600519');
  const panel = page.locator('#stock-thesis');
  await panel.getByRole('button', { name: '写观点卡' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('快照不可用，仍可保存自己的判断。');
  await expect(dialog.getByRole('combobox')).toBeDisabled();

  await dialog.getByLabel(/核心逻辑/).fill('证据取不到时仍先记录自己的判断');
  await dialog.getByLabel(/证伪条件/).fill('若正式公告显示分红取消则重查');
  await dialog.getByRole('button', { name: '保存观点' }).click();

  await expect(panel).toContainText('证据取不到时仍先记录自己的判断');
  const missing = panel.getByTestId('thesis-missing');
  await expect(missing).toContainText('证据');
  await expect(missing).toContainText('复查日');
  await expect(missing).not.toContainText('核心逻辑');
  await expect(missing).not.toContainText('证伪条件');
  await expect(panel).toContainText('尚未引用可复查字段');
  await expect(panel).toContainText('版本 1');

  await page.reload();
  await expect(panel).toContainText('证据取不到时仍先记录自己的判断');
  await expect(panel).toContainText('若正式公告显示分红取消则重查');
  await expect(panel.getByTestId('thesis-missing')).toContainText('证据');
  await expect(panel.getByTestId('thesis-missing')).toContainText('复查日');
});

test('3 来源修订 / 旧版对比：两条历次判断各自对比当前，旧证据可回旧快照并提示历史版本', async ({
  context,
  page,
}) => {
  const seededCard = {
    id: 'thesis_seed_l4_revision',
    symbol: '600519',
    name: '贵州茅台',
    stance: 'bearish',
    thesis: '当前逻辑：毛利承压',
    catalysts: '',
    risks: '',
    invalidation: '毛利转负',
    valuation: { buy: null, fair: null, sell: null },
    confidence: 'medium',
    reviewOn: '2027-03-01',
    evidence: [
      {
        type: 'data',
        field: 'dividend_yield',
        evidenceId: NEW_ID,
        rawValue: 3.5,
        unit: '%',
        label: '近一年税前股息率 3.5% · 2026-12-16 · bbbbbbbbbb',
        url: `/stocks/600519?evidence=${NEW_ID}#stock-thesis`,
      },
    ],
    research: [],
    createdAt: '2026-12-01T08:00:00.000Z',
    updatedAt: '2026-12-16T08:00:00.000Z',
    revisions: [
      {
        at: '2026-12-05T08:00:00.000Z',
        note: '更新了核心逻辑',
        previous: {
          thesis: '第一版逻辑：高端酒量价齐升',
          invalidation: '营收转负',
          stance: 'bullish',
          reviewOn: '2027-01-15',
          evidence: [
            {
              type: 'data',
              evidenceId: OLD_ID,
              label: '旧证据快照',
              url: `/stocks/600519?evidence=${OLD_ID}#stock-thesis`,
            },
          ],
        },
      },
      {
        at: '2026-12-10T08:00:00.000Z',
        note: '更新了核心逻辑',
        previous: {
          thesis: '第二版逻辑：渠道库存待去化',
          invalidation: '营收转负',
          stance: 'neutral',
          reviewOn: '2027-02-15',
          evidence: [],
        },
      },
    ],
  };

  await context.addInitScript((seed: string) => {
    if (localStorage.getItem('clair-thesis-cards-v1:user:A')) return;
    localStorage.setItem('clair_auth_user', JSON.stringify({ id: 'A', nickname: '甲' }));
    localStorage.setItem('clair_auth_token', 'fixture-A');
    localStorage.setItem('clair-thesis-cards-v1:user:A', seed);
  }, JSON.stringify({ state: { cards: [seededCard] }, version: 2 }));

  await context.route('**/api/**', (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/screener/evidence/600519') {
      const version = url.searchParams.get('version');
      if (!version) return route.fulfill(evidenceOk(makeEvidence(NEW_ID, { dividend_yield: 3.5 })));
      if (version === OLD_ID) return route.fulfill(evidenceOk(makeEvidence(OLD_ID, { dividend_yield: 2.1 })));
      if (version === NEW_ID) return route.fulfill(evidenceOk(makeEvidence(NEW_ID, { dividend_yield: 3.5 })));
      return route.fulfill({ status: 404, json: { success: false, data: { evidence: null } } });
    }
    return route.fulfill({ status: 502, body: '' });
  });

  await page.goto(`/stocks/600519?evidence=${OLD_ID}#stock-thesis`);
  const panel = page.locator('#stock-thesis');
  await expect(panel).toContainText('当前逻辑：毛利承压');
  // 最新快照 id 与 URL 指定的旧版本不同 → 明确提示正在看历史版本，不冒充当前。
  await expect(panel.getByTestId('thesis-history-version')).toContainText('正在查看历史证据版本');

  await panel.locator('summary').filter({ hasText: '历次判断' }).click();
  const revisions = panel.getByTestId('thesis-revision');
  await expect(revisions).toHaveCount(2);
  const oldHref = `/stocks/600519?evidence=${OLD_ID}#stock-thesis`;
  await expect(revisions.nth(0)).toContainText('第一版逻辑：高端酒量价齐升');
  await expect(revisions.nth(0).getByRole('link', { name: '旧证据快照' })).toHaveAttribute('href', oldHref);
  await expect(revisions.nth(1)).toContainText('第二版逻辑：渠道库存待去化');
  await expect(revisions.nth(1).getByRole('link', { name: '旧证据快照' })).toHaveCount(0);

  // 第一条旧版对比当前
  await revisions.nth(0).getByRole('button', { name: '对比当前' }).click();
  const compare = page.getByTestId('thesis-compare');
  await expect(compare).toBeVisible();
  await expect(compare.getByTestId('thesis-compare-before')).toContainText('修改前');
  await expect(compare.getByTestId('thesis-compare-current')).toContainText('当前');
  await expect(compare).toContainText('第一版逻辑：高端酒量价齐升');
  await expect(compare).toContainText('当前逻辑：毛利承压');
  await expect(compare).not.toContainText('第二版逻辑：渠道库存待去化');
  await expect(compare.getByRole('link', { name: '旧证据快照' })).toHaveAttribute('href', oldHref);
  const compareDialog = page.getByRole('dialog').filter({ has: compare });
  await compareDialog.getByRole('button', { name: /关\s*闭/ }).click();
  await expect(compare).toBeHidden();

  // 第二条旧版也能单独对比当前，且弹窗内同样提示历史版本
  await revisions.nth(1).getByRole('button', { name: '对比当前' }).click();
  const compare2 = page.getByTestId('thesis-compare');
  await expect(compare2).toBeVisible();
  await expect(compare2).toContainText('第二版逻辑：渠道库存待去化');
  await expect(compare2).toContainText('当前逻辑：毛利承压');
  await expect(compare2).not.toContainText('第一版逻辑：高端酒量价齐升');
  await expect(page.getByTestId('thesis-history-version-modal').first())
    .toContainText('正在查看历史证据版本');
});

test('4 无 AI：含 /api/ai/** 在内全部 502 仍能写观点并重载可读，无 pageerror', async ({
  context,
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await context.route('**/api/**', (route) => route.fulfill({ status: 502, body: '' }));

  await gotoStockDegraded(page, '/stocks/600519');
  const panel = page.locator('#stock-thesis');
  await panel.getByRole('button', { name: '写观点卡' }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel(/核心逻辑/).fill('不用 AI 也能写下自己的观点');
  await dialog.getByLabel(/证伪条件/).fill('若下季营收转负则重查');
  await dialog.getByRole('button', { name: '保存观点' }).click();
  await expect(panel).toContainText('不用 AI 也能写下自己的观点');

  await page.reload();
  await expect(panel).toContainText('不用 AI 也能写下自己的观点');
  await expect(panel).toContainText('若下季营收转负则重查');

  await page.goto('/knowledge?tab=theses');
  await expect(page.locator('.app-content')).toContainText('不用 AI 也能写下自己的观点', {
    timeout: 15000,
  });
  expect(errors).toEqual([]);
});

test('5 跨账号：观点卡与未保存草稿按账号分区，B 看不到 A 的观点和草稿', async ({
  context,
  page,
}) => {
  await context.route('**/api/**', (route) => route.fulfill({ status: 502, body: '' }));
  await context.addInitScript(() => {
    if (localStorage.getItem('clair_auth_token')) return;
    localStorage.setItem('clair_auth_user', JSON.stringify({ id: 'A', nickname: '甲' }));
    localStorage.setItem('clair_auth_token', 'fixture-A');
  });

  const panel = page.locator('#stock-thesis');
  const cardKeyA = 'clair-thesis-cards-v1:user:A';
  const cardKeyB = 'clair-thesis-cards-v1:user:B';
  const draftKeyA = 'clair_thesis_draft_v1:user:A:600519';
  const draftKeyB = 'clair_thesis_draft_v1:user:B:600519';
  const switchAccount = async (id: 'A' | 'B') => {
    await page.evaluate(
      ({ id: who, nickname }) => {
        localStorage.setItem('clair_auth_token', `fixture-${who}`);
        localStorage.setItem('clair_auth_user', JSON.stringify({ id: who, nickname }));
      },
      { id, nickname: id === 'A' ? '甲' : '乙' },
    );
    await page.reload();
  };

  // A 登录：保存自己的观点
  await gotoStockDegraded(page, '/stocks/600519');
  await panel.getByRole('button', { name: '写观点卡' }).click();
  let dialog = page.getByRole('dialog');
  await dialog.getByLabel(/核心逻辑/).fill('甲的独家观点');
  await dialog.getByLabel(/证伪条件/).fill('甲的条件');
  await dialog.getByRole('button', { name: '保存观点' }).click();
  await expect(panel).toContainText('甲的独家观点');
  expect(await page.evaluate((key) => localStorage.getItem(key), cardKeyA)).toContain('甲的独家观点');
  expect(await page.evaluate(() => localStorage.getItem('clair-thesis-cards-v1'))).toBeNull();

  // A 输入后取消：草稿留在 A 的分区
  await panel.getByRole('button', { name: '更新观点' }).click();
  dialog = page.getByRole('dialog');
  await dialog.getByLabel(/核心逻辑/).fill('甲的未保存草稿');
  await dialog.getByRole('button', { name: /取\s*消/ }).click();
  await expect(dialog).toBeHidden();
  expect(await page.evaluate((key) => localStorage.getItem(key), draftKeyA)).toContain('甲的未保存草稿');
  expect(await page.evaluate((key) => localStorage.getItem(key), draftKeyB)).toBeNull();

  // 切到 B：看不到 A 的观点与草稿
  await switchAccount('B');
  await expect(panel.getByRole('button', { name: '写观点卡' })).toBeVisible();
  await expect(panel).not.toContainText('甲的独家观点');
  await expect(panel).toContainText('未建立');
  await panel.getByRole('button', { name: '写观点卡' }).click();
  dialog = page.getByRole('dialog');
  await expect(dialog.getByTestId('thesis-draft-hint')).toHaveCount(0);
  await expect(dialog.getByLabel(/核心逻辑/)).toHaveValue('');
  await dialog.getByLabel(/核心逻辑/).fill('乙的独家观点');
  await dialog.getByLabel(/证伪条件/).fill('乙的条件');
  await dialog.getByRole('button', { name: '保存观点' }).click();
  await expect(panel).toContainText('乙的独家观点');
  await expect(panel).not.toContainText('甲的独家观点');
  expect(await page.evaluate((key) => localStorage.getItem(key), cardKeyB)).toContain('乙的独家观点');
  expect(await page.evaluate((key) => localStorage.getItem(key), cardKeyA)).toContain('甲的独家观点');
  expect(await page.evaluate((key) => localStorage.getItem(key), draftKeyB)).toBeNull();
  expect(await page.evaluate((key) => localStorage.getItem(key), draftKeyA)).toContain('甲的未保存草稿');

  // 切回 A：A 的观点回来，B 的看不到
  await switchAccount('A');
  await expect(panel).toContainText('甲的独家观点');
  await expect(panel).not.toContainText('乙的独家观点');
});

test('6 回到原始段落：关联多段笔记第 2 段，档案区 para=1 链接定位并高亮该段', async ({
  context,
  page,
}) => {
  const note = {
    id: 'note_l4_1',
    question: '渠道库存多段复盘',
    answer: '第一段。\n\n第二段重点：合同负债改善。\n\n第三段。',
    category: '学习笔记',
    tags: ['渠道'],
    page: '手动笔记',
    createdAt: '2026-12-18T08:00:00.000Z',
  };
  await context.route('**/api/**', (route) => route.fulfill({ status: 502, body: '' }));
  await context.addInitScript((seed: string) => {
    if (localStorage.getItem('clair_knowledge_base')) return;
    localStorage.setItem('clair_knowledge_base', seed);
  }, JSON.stringify([note]));

  await gotoStockDegraded(page, '/stocks/600519');
  const panel = page.locator('#stock-thesis');
  await panel.getByRole('button', { name: '写观点卡' }).click();
  let dialog = page.getByRole('dialog');
  await dialog.getByLabel(/核心逻辑/).fill('渠道库存去化后合同负债改善');
  await dialog.getByLabel(/证伪条件/).fill('合同负债环比转负');
  await dialog.getByRole('button', { name: '保存观点' }).click();
  await expect(panel).toContainText('渠道库存去化后合同负债改善');

  await panel.getByRole('button', { name: '关联笔记' }).click();
  const picker = page.getByRole('dialog').filter({ hasText: '关联投资笔记' });
  await expect(picker).toContainText('渠道库存多段复盘');
  await picker.getByRole('checkbox').first().check();
  const paraSelect = picker.getByRole('combobox');
  await expect(paraSelect).toHaveAttribute('aria-label', '渠道库存多段复盘 定位段落');
  // antd Select 的选中值文案层会拦住内部 input，点外层选择器展开下拉。
  await picker.locator('.ant-select').click();
  await page.locator('.ant-select-item-option').filter({ hasText: '第 2 段' }).click();
  await expect(picker.locator('.ant-select-selection-item')).toContainText('第二段重点：合同负债改善。');
  await picker.getByRole('button', { name: /关联选中/ }).click();
  await expect(picker).toBeHidden();

  const noteLink = panel.getByRole('link', { name: '渠道库存多段复盘' });
  await expect(noteLink).toHaveAttribute('href', '/knowledge?note=note_l4_1&para=1');
  await expect(panel.locator('[data-note-excerpt="true"]')).toContainText('第二段重点：合同负债改善。');
  await expect(panel.locator('[data-note-source-missing="true"]')).toHaveCount(0);
  await noteLink.click();

  await expect(page).toHaveURL(/\/knowledge\?note=note_l4_1&para=1/);
  const para = page.locator('#note-note_l4_1-p1');
  await expect(para).toBeVisible();
  await expect(para).toHaveAttribute('data-highlight', 'true');
  await expect(para).toContainText('第二段重点：合同负债改善。');
  await expect(page.locator('#note-note_l4_1-p0')).not.toHaveAttribute('data-highlight', 'true');
  await expect(page.locator('#note-note_l4_1-p2')).not.toHaveAttribute('data-highlight', 'true');
});

test('7 断网不丢输入：未保存草稿 reload 后恢复，保存成功清除草稿', async ({ context, page }) => {
  await context.route('**/api/**', (route) => route.fulfill({ status: 502, body: '' }));
  const draftKey = 'clair_thesis_draft_v1:600519';

  await gotoStockDegraded(page, '/stocks/600519');
  const panel = page.locator('#stock-thesis');
  await panel.getByRole('button', { name: '写观点卡' }).click();
  let dialog = page.getByRole('dialog');
  await dialog.getByLabel(/核心逻辑/).fill('断网草稿不应丢');
  expect(await page.evaluate((key) => localStorage.getItem(key), draftKey)).toContain('断网草稿不应丢');

  // 未保存直接重载：观点未建立，草稿仍在分区里
  await page.reload();
  await expect(panel.getByRole('button', { name: '写观点卡' })).toBeVisible();
  await expect(panel).toContainText('还没有观点卡');
  await panel.getByRole('button', { name: '写观点卡' }).click();
  dialog = page.getByRole('dialog');
  await expect(dialog.getByTestId('thesis-draft-hint')).toContainText('已恢复未保存草稿');
  await expect(dialog.getByLabel(/核心逻辑/)).toHaveValue('断网草稿不应丢');

  await dialog.getByLabel(/证伪条件/).fill('恢复草稿后补填并保存');
  await dialog.getByRole('button', { name: '保存观点' }).click();
  await expect(panel).toContainText('断网草稿不应丢');
  await expect(panel).toContainText('恢复草稿后补填并保存');
  await expect(panel).toContainText('版本 1');
  expect(await page.evaluate((key) => localStorage.getItem(key), draftKey)).toBeNull();
  await expect(dialog).toBeHidden();
});
