import { AUTH_CHANGED, accountId, accountStorageKey } from './authToken';

export function requireOwner(owner: string | null) {
  if (owner === '' || owner !== accountId()) throw Error('账号已切换，操作已取消');
}

// Zustand 的持久键在创建实例时确定，换号时丢弃旧实例和其中的异步状态。
export function bindAccountStore<T>(base: string, make: (key: string) => T, replace: (store: T) => void) {
  let active = accountStorageKey(base);
  const initial = make(active);
  if (typeof window !== 'undefined') {
    const sync = () => {
      const key = accountStorageKey(base);
      if (key === active) return;
      active = key;
      replace(make(key));
    };
    window.addEventListener(AUTH_CHANGED, sync);
    window.addEventListener('storage', sync);
  }
  return initial;
}

// 跨标签页的读改写在同一把浏览器锁中进行，进入临界区后再次核对身份和磁盘原件。
export async function withLocalWrite<T>(owner: string | null, write: () => T) {
  const run = () => { requireOwner(owner); return write(); };
  if (typeof navigator !== 'undefined' && navigator.locks?.request)
    return navigator.locks.request('clair-local-assets', run);
  return run();
}
