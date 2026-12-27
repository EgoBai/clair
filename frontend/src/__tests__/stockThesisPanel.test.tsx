import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import StockThesisPanel from '../components/Stock/StockThesisPanel';
import { useThesisStore } from '../store/useThesisStore';
import { clearAuthTokens, setAuthTokens, setStoredUser } from '../utils/authToken';
import { fundamentalKeys, type FundamentalEvidence } from '@shared/fundamentals';

const renderPanel = () => render(
  <MemoryRouter>
    <StockThesisPanel symbol="600519" name="贵州茅台" />
  </MemoryRouter>,
);

describe('我的观点卡', () => {
  beforeEach(() => {
    localStorage.clear();
    useThesisStore.setState({ cards: [] });
  });

  it('未建立时如实空态，未引用字段时不把页面入口算作证据', async () => {
    renderPanel();
    expect(screen.getByText(/还没有观点卡/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /写观点卡/ }));

    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByText('看多'));
    fireEvent.change(
      within(dialog).getByPlaceholderText(/高端酒需求稳定/),
      { target: { value: '高端酒需求稳定，直营占比提升带动利润率。' } },
    );
    fireEvent.click(within(dialog).getByRole('button', { name: '保存观点' }));

    await waitFor(() => {
      expect(screen.getByText('高端酒需求稳定，直营占比提升带动利润率。')).toBeTruthy();
    });
    expect(screen.getAllByText('看多').length).toBeGreaterThan(0);
    expect(screen.getByText(/版本 1/)).toBeTruthy();
    expect(screen.getByText('尚未引用可复查字段')).toBeTruthy();
    expect(useThesisStore.getState().cards[0].evidence).toEqual([]);
  });

  it('更新观点会写回复盘记录，不新建第二张卡', async () => {
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: /写观点卡/ }));
    let dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByText('观察'));
    fireEvent.change(
      within(dialog).getByPlaceholderText(/高端酒需求稳定/),
      { target: { value: '先观察批价。' } },
    );
    fireEvent.click(within(dialog).getByRole('button', { name: '保存观点' }));
    await waitFor(() => expect(screen.getByText('先观察批价。')).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: /更新观点/ }));
    dialog = await screen.findByRole('dialog');
    fireEvent.change(
      within(dialog).getByPlaceholderText(/高端酒需求稳定/),
      { target: { value: '批价企稳，逻辑加强。' } },
    );
    fireEvent.click(within(dialog).getByRole('button', { name: '保存观点' }));

    await waitFor(() => expect(screen.getByText('批价企稳，逻辑加强。')).toBeTruthy());
    expect(screen.getByText(/版本 2/)).toBeTruthy();
    expect(useThesisStore.getState().cards).toHaveLength(1);
    expect(useThesisStore.getState().cards[0].revisions[1].note).toContain('核心逻辑');
  }, 30_000);
});

const DRAFT_KEY = 'clair_thesis_draft_v1:600519';
const thesisInput = (overrides: Partial<Parameters<ReturnType<typeof useThesisStore.getState>['upsert']>[0]> = {}) => ({
  symbol: '600519',
  name: '贵州茅台',
  stance: 'bullish' as const,
  thesis: '',
  catalysts: '',
  risks: '',
  invalidation: '',
  valuation: { buy: null, fair: null, sell: null },
  confidence: 'medium' as const,
  evidence: [],
  ...overrides,
});

const tick = async () => {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
};

describe('观点卡草稿 · 缺项 · 旧版对比', () => {
  beforeEach(() => {
    localStorage.clear();
    clearAuthTokens();
    useThesisStore.setState({ cards: [] });
  });

  afterEach(async () => {
    clearAuthTokens();
    await tick();
    vi.unstubAllGlobals();
  });

  it('草稿恢复：未保存关闭后重开输入原样恢复并提示，保存成功后清空草稿', async () => {
    const first = renderPanel();
    fireEvent.click(screen.getByRole('button', { name: /写观点卡/ }));
    let dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByPlaceholderText(/高端酒需求稳定/), {
      target: { value: '断网时写下的草稿逻辑' },
    });
    const stored = JSON.parse(localStorage.getItem(DRAFT_KEY) ?? 'null');
    expect(stored?.values?.thesis).toBe('断网时写下的草稿逻辑');
    expect(typeof stored?.at).toBe('number');
    // 未保存：不产生观点卡
    expect(useThesisStore.getState().cards).toHaveLength(0);

    fireEvent.click(within(dialog).getByRole('button', { name: /取\s*消/ }));
    first.unmount();
    // 取消不丢草稿
    expect(localStorage.getItem(DRAFT_KEY)).not.toBeNull();

    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: /写观点卡/ }));
    dialog = await screen.findByRole('dialog');
    expect(screen.getByTestId('thesis-draft-hint').textContent).toContain('已恢复未保存草稿');
    expect((within(dialog).getByPlaceholderText(/高端酒需求稳定/) as HTMLTextAreaElement).value)
      .toBe('断网时写下的草稿逻辑');

    fireEvent.click(within(dialog).getByRole('button', { name: '保存观点' }));
    await waitFor(() => expect(useThesisStore.getState().cards).toHaveLength(1));
    await waitFor(() => expect(localStorage.getItem(DRAFT_KEY)).toBeNull());
    expect(useThesisStore.getState().cards[0].thesis).toBe('断网时写下的草稿逻辑');
  });

  it('放弃草稿：清空草稿并回到卡里已保存的值', async () => {
    useThesisStore.getState().upsert(thesisInput({ thesis: '已保存的逻辑' }));
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: /更新观点/ }));
    let dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByPlaceholderText(/高端酒需求稳定/), {
      target: { value: '未保存的改动' },
    });
    expect(localStorage.getItem(DRAFT_KEY)).not.toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: /取\s*消/ }));

    fireEvent.click(screen.getByRole('button', { name: /更新观点/ }));
    dialog = await screen.findByRole('dialog');
    expect(screen.getByTestId('thesis-draft-hint')).toBeTruthy();
    expect((within(dialog).getByPlaceholderText(/高端酒需求稳定/) as HTMLTextAreaElement).value)
      .toBe('未保存的改动');

    fireEvent.click(screen.getByTestId('thesis-draft-discard'));
    expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
    expect(screen.queryByTestId('thesis-draft-hint')).toBeNull();
    expect((within(dialog).getByPlaceholderText(/高端酒需求稳定/) as HTMLTextAreaElement).value)
      .toBe('已保存的逻辑');
    // 卡本身未被改动
    expect(useThesisStore.getState().cards[0].thesis).toBe('已保存的逻辑');
  });

  it('保存失败（账号切换）时保留草稿并保持提示', async () => {
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: /写观点卡/ }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByPlaceholderText(/高端酒需求稳定/), {
      target: { value: '写入前账号切走的逻辑' },
    });
    // 未登录匿名态打开，保存前切换账号（token 无匹配用户 → accountId 为 ''，与打开时 owner=null 不一致）
    setAuthTokens('session-switched');
    fireEvent.click(within(dialog).getByRole('button', { name: '保存观点' }));
    await waitFor(() => expect(screen.getByText(/请先复制草稿再刷新比较/)).toBeTruthy());
    expect(useThesisStore.getState().cards).toHaveLength(0);
    expect(localStorage.getItem(DRAFT_KEY)).not.toBeNull();
    expect((within(dialog).getByPlaceholderText(/高端酒需求稳定/) as HTMLTextAreaElement).value)
      .toBe('写入前账号切走的逻辑');
  });

  it('草稿按账号分区：B 看不到 A 的草稿', async () => {
    setAuthTokens('session-A', 'refresh-A');
    setStoredUser({ id: 'A' });
    await tick();
    const viewA = renderPanel();
    fireEvent.click(screen.getByRole('button', { name: /写观点卡/ }));
    let dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByPlaceholderText(/高端酒需求稳定/), {
      target: { value: 'A 账号的草稿' },
    });
    const keyA = 'clair_thesis_draft_v1:user:A:600519';
    expect(JSON.parse(localStorage.getItem(keyA) ?? 'null')?.values?.thesis).toBe('A 账号的草稿');
    expect(localStorage.getItem(DRAFT_KEY)).toBeNull();
    viewA.unmount();

    clearAuthTokens();
    setAuthTokens('session-B', 'refresh-B');
    setStoredUser({ id: 'B' });
    await tick();
    renderPanel();
    fireEvent.click(screen.getByRole('button', { name: /写观点卡/ }));
    dialog = await screen.findByRole('dialog');
    expect(screen.queryByTestId('thesis-draft-hint')).toBeNull();
    expect((within(dialog).getByPlaceholderText(/高端酒需求稳定/) as HTMLTextAreaElement).value).toBe('');
    expect(localStorage.getItem('clair_thesis_draft_v1:user:B:600519')).toBeNull();
    expect(localStorage.getItem(keyA)).not.toBeNull();
  });

  it('缺项显示：缺证伪条件/复查日/证据时列出，齐全时不显示', () => {
    useThesisStore.getState().upsert(thesisInput({ thesis: '只有逻辑' }));
    const onlyThesis = renderPanel();
    const missing = screen.getByTestId('thesis-missing');
    expect(missing.textContent).toContain('证伪条件');
    expect(missing.textContent).toContain('复查日');
    expect(missing.textContent).toContain('证据');
    expect(missing.textContent).not.toContain('核心逻辑');
    onlyThesis.unmount();

    useThesisStore.getState().upsert(thesisInput({
      thesis: '完整逻辑',
      invalidation: '营收转负',
      reviewOn: '2027-01-15',
      evidence: [{ type: 'data', label: '引用证据', url: '/stocks/600519' }],
    }));
    renderPanel();
    expect(screen.queryByTestId('thesis-missing')).toBeNull();
  });

  it('两条旧版本各自对比当前，旧证据可点回旧快照', async () => {
    const oldId = 'a'.repeat(64);
    useThesisStore.getState().upsert(thesisInput({
      thesis: '第一版逻辑',
      invalidation: '营收转负',
      evidence: [{
        type: 'data', evidenceId: oldId, label: '旧证据快照',
        url: `/stocks/600519?evidence=${oldId}#stock-thesis`,
      }],
    }));
    useThesisStore.getState().upsert(thesisInput({ thesis: '第二版逻辑', invalidation: '营收转负' }));
    useThesisStore.getState().upsert(thesisInput({ thesis: '当前逻辑', stance: 'bearish', invalidation: '毛利转负' }));

    const view = renderPanel();
    const summary = screen.getByText('历次判断');
    const details = summary.closest('details') as HTMLDetailsElement;
    fireEvent.click(summary);
    details.open = true;

    const revisions = screen.getAllByTestId('thesis-revision');
    expect(revisions).toHaveLength(2);
    expect(revisions[0].textContent).toContain('第一版逻辑');
    expect(revisions[1].textContent).toContain('第二版逻辑');

    const oldLink = within(revisions[0]).getByRole('link', { name: '旧证据快照' });
    expect(oldLink.getAttribute('href')).toBe(`/stocks/600519?evidence=${oldId}#stock-thesis`);

    fireEvent.click(within(revisions[0]).getByRole('button', { name: /对比当前/ }));
    const compare = await screen.findByTestId('thesis-compare');
    expect(compare.textContent).toContain('修改前');
    expect(compare.textContent).toContain('当前');
    expect(compare.textContent).toContain('第一版逻辑');
    expect(compare.textContent).toContain('当前逻辑');
    expect(compare.textContent).toContain('看多');
    expect(compare.textContent).toContain('看空');
    expect(within(compare).getByRole('link', { name: '旧证据快照' }).getAttribute('href'))
      .toBe(`/stocks/600519?evidence=${oldId}#stock-thesis`);

    // 第二条旧版本也能对比当前（展示的是第二版，不是第一版）。
    // jsdom 下 antd Modal 的离场动画不会触发 transitionend，destroyOnHidden 不会卸载内容，
    // 因此这里只确认「关闭」让弹窗进入 leave 状态，再卸载重挂载做第二次对比。
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /关\s*闭/ }));
    await waitFor(() => expect(screen.getByRole('dialog').className).toMatch(/leave/));
    view.unmount();
    renderPanel();
    const summary2 = screen.getByText('历次判断');
    fireEvent.click(summary2);
    (summary2.closest('details') as HTMLDetailsElement).open = true;
    const revisions2 = screen.getAllByTestId('thesis-revision');
    expect(revisions2).toHaveLength(2);
    fireEvent.click(within(revisions2[1]).getByRole('button', { name: /对比当前/ }));
    const compare2 = await screen.findByTestId('thesis-compare');
    expect(compare2.textContent).toContain('第二版逻辑');
    expect(compare2.textContent).not.toContain('第一版逻辑');
  });

  it('URL 指定旧证据版本时提示正在查看历史版本', async () => {
    const oldId = 'a'.repeat(64);
    const latestId = 'b'.repeat(64);
    const makeEvidence = (id: string): FundamentalEvidence => ({
      symbol: '600519.SH',
      id,
      tradeDate: '2026-12-18',
      fetchedAt: '2026-12-18T08:00:00.000Z',
      close: 1500,
      distributions: [],
      values: Object.fromEntries(fundamentalKeys.map((k) => [k, null])) as FundamentalEvidence['values'],
      inputs: {},
      missing: {},
    } as unknown as FundamentalEvidence);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const evidence = url.includes('version=' + oldId) ? makeEvidence(oldId) : makeEvidence(latestId);
      return { ok: true, json: async () => ({ success: true, data: { symbol: '600519.SH', evidence } }) } as unknown as Response;
    });
    vi.stubGlobal('fetch', fetchMock);
    render(
      <MemoryRouter initialEntries={[`/stocks/600519?evidence=${oldId}#stock-thesis`]}>
        <StockThesisPanel symbol="600519" name="贵州茅台" />
      </MemoryRouter>,
    );
    const hint = await screen.findByTestId('thesis-history-version');
    expect(hint.textContent).toContain(`正在查看历史证据版本 ${oldId.slice(0, 12)}`);
  });

  const makeRoeEvidence = (id: string, tradeDate: string, roe: number): FundamentalEvidence => ({
    symbol: '600519.SH',
    id,
    tradeDate,
    fetchedAt: `${tradeDate}T08:00:00.000Z`,
    close: 1500,
    distributions: [],
    values: { ...Object.fromEntries(fundamentalKeys.map((k) => [k, null])), roe } as FundamentalEvidence['values'],
    inputs: {},
    missing: {},
  } as unknown as FundamentalEvidence);

  it('已确认存在更新的快照时，历史版本页仅供对照、不可再引用旧字段建新卡', async () => {
    const oldId = 'c'.repeat(64);
    const latestId = 'd'.repeat(64);
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const evidence = url.includes('version=' + oldId)
        ? makeRoeEvidence(oldId, '2026-12-23', 4.01)
        : makeRoeEvidence(latestId, '2026-12-24', 4.25);
      return { ok: true, json: async () => ({ success: true, data: { symbol: '600519.SH', evidence } }) } as unknown as Response;
    });
    vi.stubGlobal('fetch', fetchMock);
    render(
      <MemoryRouter initialEntries={[`/stocks/600519?evidence=${oldId}#stock-thesis`]}>
        <StockThesisPanel symbol="600519" name="贵州茅台" />
      </MemoryRouter>,
    );
    await screen.findByTestId('thesis-history-version');
    fireEvent.click(screen.getByRole('button', { name: /写观点卡/ }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByTestId('thesis-history-version-modal');
    // 等 proof 拉取完成（提示里带旧快照版本号）
    await waitFor(() => expect(dialog.textContent).toContain(oldId.slice(0, 12)));

    const formItem = Array.from(dialog.querySelectorAll('.ant-form-item'))
      .find((el) => el.textContent?.includes('引用基本面字段')) as HTMLElement;
    const selectEl = formItem.querySelector('.ant-select') as HTMLElement;
    expect(selectEl.className).toContain('ant-select-disabled');
    expect(formItem.textContent).toContain('历史证据版本仅供对照，不可引用');

    fireEvent.change(
      within(dialog).getByPlaceholderText(/高端酒需求稳定/),
      { target: { value: '仅保留文字判断，不夹带旧快照引用。' } },
    );
    fireEvent.click(within(dialog).getByRole('button', { name: '保存观点' }));
    await waitFor(() => expect(useThesisStore.getState().cards).toHaveLength(1));
    expect(useThesisStore.getState().cards[0].evidence).toEqual([]);
  });

  it('URL 指定的就是当前最新快照时，不冒充历史版本且保持字段可引用', async () => {
    const latestId = 'e'.repeat(64);
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ success: true, data: { symbol: '600519.SH', evidence: makeRoeEvidence(latestId, '2026-12-24', 4.25) } }),
    } as unknown as Response));
    vi.stubGlobal('fetch', fetchMock);
    render(
      <MemoryRouter initialEntries={[`/stocks/600519?evidence=${latestId}#stock-thesis`]}>
        <StockThesisPanel symbol="600519" name="贵州茅台" />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: /写观点卡/ }));
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(dialog.textContent).toContain(latestId.slice(0, 12)));

    expect(screen.queryByTestId('thesis-history-version')).toBeNull();
    expect(within(dialog).queryByTestId('thesis-history-version-modal')).toBeNull();
    const formItem = Array.from(dialog.querySelectorAll('.ant-form-item'))
      .find((el) => el.textContent?.includes('引用基本面字段')) as HTMLElement;
    expect((formItem.querySelector('.ant-select') as HTMLElement).className).not.toContain('ant-select-disabled');
  });

  it('复查引用新快照同字段时替换旧引用，其他字段与历史修订保留', async () => {
    const oldId = 'c'.repeat(64);
    const latestId = 'd'.repeat(64);
    const otherId = 'f'.repeat(64);
    useThesisStore.getState().upsert(thesisInput({
      thesis: '12-23 建的旧观点',
      evidence: [
        { type: 'data', field: 'roe', evidenceId: oldId, rawValue: 4.01, unit: '%', tradeDate: '2026-12-23',
          label: `加权净资产收益率 4.01% · 2026-12-23 · ${oldId.slice(0, 10)}`,
          url: `/stocks/600519?evidence=${oldId}#stock-thesis` },
        { type: 'data', field: 'debt_to_equity', evidenceId: otherId, rawValue: 1.2, unit: '倍', tradeDate: '2026-12-23',
          label: `资产负债率 1.2倍 · 2026-12-23 · ${otherId.slice(0, 10)}`,
          url: `/stocks/600519?evidence=${otherId}#stock-thesis` },
      ],
    }));
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ success: true, data: { symbol: '600519.SH', evidence: makeRoeEvidence(latestId, '2026-12-24', 4.25) } }),
    } as unknown as Response));
    vi.stubGlobal('fetch', fetchMock);
    // 用草稿直接带入 field，绕开 jsdom 下 antd Select 弹层交互，仍走真实 handleSave 校验。
    localStorage.setItem(DRAFT_KEY, JSON.stringify({
      values: { stance: 'bullish', confidence: 'medium', field: 'roe', thesis: '复查后更新至12-24' }, at: Date.now(),
    }));
    render(
      <MemoryRouter initialEntries={[`/stocks/600519?evidence=${latestId}#stock-thesis`]}>
        <StockThesisPanel symbol="600519" name="贵州茅台" />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole('button', { name: /更新观点/ }));
    const dialog = await screen.findByRole('dialog');
    await waitFor(() => expect(dialog.textContent).toContain(latestId.slice(0, 12)));
    fireEvent.click(within(dialog).getByRole('button', { name: '保存观点' }));
    await waitFor(() => expect(useThesisStore.getState().cards[0].thesis).toBe('复查后更新至12-24'));

    const card = useThesisStore.getState().cards[0];
    const roeItems = card.evidence.filter((x) => x.field === 'roe');
    expect(roeItems).toHaveLength(1);
    expect(roeItems[0].evidenceId).toBe(latestId);
    expect(roeItems[0].rawValue).toBe(4.25);
    expect(roeItems[0].tradeDate).toBe('2026-12-24');
    expect(card.evidence).toHaveLength(2);
    expect(card.evidence.find((x) => x.field === 'debt_to_equity')?.evidenceId).toBe(otherId);
    // 旧引用没有消失：完整留在上一次修订的 previous 中，可用于「对比当前」回查。
    expect(card.revisions.at(-1)?.previous?.evidence.some((x) => x.field === 'roe' && x.evidenceId === oldId)).toBe(true);

    // 纯文字更新（未选字段）不得清掉现有证据。
    fireEvent.click(screen.getByRole('button', { name: /更新观点/ }));
    const dialog2 = await screen.findByRole('dialog');
    fireEvent.change(within(dialog2).getByPlaceholderText(/高端酒需求稳定/), { target: { value: '仅补充文字判断' } });
    fireEvent.click(within(dialog2).getByRole('button', { name: '保存观点' }));
    await waitFor(() => expect(useThesisStore.getState().cards[0].thesis).toBe('仅补充文字判断'));
    expect(useThesisStore.getState().cards[0].evidence).toEqual(card.evidence);
  });
});
