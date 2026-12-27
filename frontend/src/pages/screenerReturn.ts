import { accountId, AUTH_CHANGED } from '../utils/authToken';

// 只在当前标签页的原历史项上保留定位信息，不缓存股票、行情或可引用的快照内容。
export interface ScreenPosition {
  template: string;
  batch?: string;
  conditions: string;
  symbol: string;
  version?: string;
  tradeDate?: string;
  search: string;
  showProof: boolean;
  expanded: boolean;
  entry: 'cite' | 'detail';
  top: number;
  left: number;
}

const positions = new Map<string, ScreenPosition & { index: number }>();
let owner = accountId();
function syncOwner() {
  const current = accountId();
  if (owner !== current || current === '') positions.clear();
  owner = current;
}
if (typeof window !== 'undefined') {
  window.addEventListener(AUTH_CHANGED, syncOwner);
  window.addEventListener('storage', syncOwner);
}

export function rememberScreen(key: string, position: ScreenPosition) {
  syncOwner();
  const index = window.history.state?.idx;
  if (owner === '' || !Number.isSafeInteger(index) || index < 0) return;
  for (const [id, previous] of positions) {
    if (previous.index >= index) positions.delete(id);
  }
  positions.set(key, { ...position, index });
}

export function screenPosition(key: string, template: string) {
  syncOwner();
  const saved = positions.get(key);
  return saved && saved.template === template && saved.index === window.history.state?.idx ? saved : undefined;
}

const tableSelector = '.ant-table-body, .ant-table-content';
export function screenTable(root: HTMLElement) {
  return root.querySelector<HTMLElement>(tableSelector);
}

export function restoreScreenFocus(root: HTMLElement, saved: ScreenPosition) {
  const proof = root.querySelector('section[aria-label="命中证据"]');
  const details = proof?.querySelector('details');
  if (details) details.open = saved.expanded;
  const table = screenTable(root);
  if (table) table.scrollLeft = saved.left;
  const entry = saved.entry === 'cite'
    ? proof?.querySelector('a')
    : Array.from(root.querySelectorAll<HTMLButtonElement>('button[data-stock-detail]'))
      .find(button => button.dataset.stockDetail === saved.symbol);
  if (!entry) return;
  const options = { preventScroll: true, focusVisible: true };
  entry.focus(options);
  // 指针进入时部分浏览器会抑制默认焦点环，明确标记返回的控件，失焦即恢复。
  if (getComputedStyle(entry).outlineStyle === 'none') {
    const original = entry.style.outline;
    entry.style.outline = '2px solid var(--accent)';
    entry.addEventListener('blur', () => { entry.style.outline = original; }, { once: true });
  }
  alignScreenEntry(entry, saved.top);
  return entry;
}

export function alignScreenEntry(entry: HTMLElement, top: number) {
  window.scrollBy({ top: entry.getBoundingClientRect().top - top, behavior: 'instant' });
  const r = entry.getBoundingClientRect();
  const x = r.left + r.width / 2;
  if ([r.top + 1, r.top + r.height / 2, r.bottom - 1].some(y => !entry.contains(document.elementFromPoint(x, y)))) {
    entry.scrollIntoView({ behavior: 'instant', block: 'center', inline: 'nearest' });
  }
}
