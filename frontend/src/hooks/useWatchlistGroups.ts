import { useCallback, useMemo, useSyncExternalStore, type SetStateAction } from 'react';
import { accountId, accountStorageKey } from '../utils/authToken';
import { safeGetItem } from '../utils/safeStorage';

export const watchlistKey = () => accountStorageKey('astock_watchlist_v2');
export const restoreMarker = () => accountStorageKey('astock_watchlist_restore_marker_v1');
const changed = 'clair-watchlist-changed';
function subscribe(change: () => void) {
  window.addEventListener(changed, change);
  window.addEventListener('storage', change);
  return () => {
    window.removeEventListener(changed, change);
    window.removeEventListener('storage', change);
  };
}
export function parseGroups<T>(raw: string | null): T[] | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw);
    const rows = Array.isArray(parsed) ? parsed : parsed?.groups;
    if (!Array.isArray(rows) || rows.some((g) => !Array.isArray(g?.stocks))) return null;
    return rows;
  } catch {
    return null;
  }
}
export function saveGroups(key: string, groups: unknown[], previous: string | null) {
  if (key !== watchlistKey() || accountId() === '' || localStorage.getItem(key) !== previous)
    throw Error('账号或本地自选已变化，请重新查看');
  localStorage.setItem(key, JSON.stringify(groups));
  if (accountId()) localStorage.setItem(restoreMarker(), '1');
  window.dispatchEvent(new Event(changed));
}

// 不在初次挂载时写空默认组。每次编辑基于最新存储，避免旧组件卸载时反写。
export function useWatchlistGroups<T>(defaults: () => T[]) {
  const key = watchlistKey();
  const raw = useSyncExternalStore(
    subscribe,
    () => safeGetItem(key),
    () => null,
  );
  const groups = useMemo(() => parseGroups<T>(raw) ?? defaults(), [raw, defaults]);
  const update = useCallback(
    (action: SetStateAction<T[]>) => {
      const previous = localStorage.getItem(key);
      const latest = parseGroups<T>(previous);
      if (previous !== null && !latest) throw Error('本地自选格式异常，已保留原始记录');
      if (typeof action !== 'function' && previous !== raw)
        throw Error('另一标签页已更新自选，请重新查看');
      const next = typeof action === 'function' ? action(latest ?? defaults()) : action;
      saveGroups(key, next, previous);
    },
    [key, raw, defaults],
  );
  return [groups, update] as const;
}
