import { useState } from 'react';
import { useLocation, useNavigationType } from 'react-router-dom';
import { accountId, AUTH_CHANGED } from '../utils/authToken';

export interface SectorPosition {
  industry: string;
  symbol: string;
  top: number;
  sectorType: 'industry' | 'concept';
  industryLevel: 1 | 2;
  displayMode: 'list' | 'heatmap';
  sortBy: 'default' | 'boom' | 'crowding' | 'change';
}

// 以首页的历史项为单位。只在当前文档保留定位信息，不把行情、身份或返回 URL 写入历史。
const positions = new Map<string, SectorPosition & { index: number }>();
let owner = accountId();
function syncOwner() {
  const current = accountId();
  if (current !== owner || current === '') positions.clear();
  owner = current;
}
if (typeof window !== 'undefined') {
  window.addEventListener(AUTH_CHANGED, syncOwner);
  window.addEventListener('storage', syncOwner);
}

export function rememberSector(key: string, position: SectorPosition) {
  syncOwner();
  const index = window.history.state?.idx;
  if (owner === '' || !Number.isSafeInteger(index) || index < 0) return;
  // 从较早的首页重新进入个股时，浏览器也会丢弃其后的前进历史。
  for (const [id, previous] of positions) {
    if (previous.index >= index) positions.delete(id);
  }
  positions.set(key, { ...position, index });
}

export function useSectorPosition() {
  const { key } = useLocation();
  const action = useNavigationType();
  const [initial] = useState(() => {
    syncOwner();
    const saved = positions.get(key);
    return action === 'POP' && saved && saved.index === window.history.state?.idx ? saved : undefined;
  });
  return { key, initial };
}

// 只有本页发出的相邻一次跳转才可以退一项。新标签、直接访问、刷新或换号均走全市场。
export function sectorOrigin(state: unknown, symbol?: string) {
  if (!state || typeof state !== 'object' || !('sectorFrom' in state) || typeof state.sectorFrom !== 'string') return;
  syncOwner();
  const saved = positions.get(state.sectorFrom);
  return saved && saved.symbol === symbol && saved.index + 1 === window.history.state?.idx
    ? saved.industry : undefined;
}

export function keepSectorFocusVisible(el: HTMLElement) {
  const r = el.getBoundingClientRect();
  // Tab 可能只将控件滚到视口边缘，仍会被吸顶栏、底栏或横向表格裁住。
  const x = r.left + r.width / 2;
  const covered = [r.top + 1, r.top + r.height / 2, r.bottom - 1]
    .some(y => !el.contains(document.elementFromPoint(x, y)));
  if (covered || r.left < 0 || r.right > innerWidth) {
    el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  }
}

export function restoreSectorFocus(el: HTMLElement, top?: number) {
  // 指针进入个股后浏览器可能抑制默认焦点环；不识别 focusVisible 的浏览器仍有局部 :focus 样式。
  const options = { preventScroll: true, focusVisible: true };
  el.focus(options);
  el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' });
  if (top !== undefined) {
    window.scrollBy({ top: el.getBoundingClientRect().top - top, behavior: 'instant' });
    keepSectorFocusVisible(el);
  }
}
