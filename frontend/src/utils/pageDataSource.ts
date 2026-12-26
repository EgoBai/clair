import { useEffect } from 'react';
import type { ApiStatus } from './apiStatus';

/**
 * 页面数据可用性广播 —— 单一真源
 *
 * 页面（如个股详情）拿到接口自报的 dataSource 后写入这里；
 * AI 浮窗读取它，把可用性边界注入 system prompt。
 * 只保存“当前这一页”的状态，离开页面必须清空，避免把上一页的可用性带到下一页。
 */

type Listener = () => void;

let current: string | null = null;
const listeners = new Set<Listener>();

export function setPageDataSource(value: string | null): void {
  if (current === value) return;
  current = value;
  listeners.forEach((fn) => fn());
}

export function getPageDataSource(): string | null {
  return current;
}

export function subscribePageDataSource(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 将 ApiStatus 归一为 AI 浮窗可消费的 dataSource 字符串。 */
export function statusToDataSource(
  status: Pick<ApiStatus, 'kind'> | null | undefined,
): string | null {
  if (!status) return null;
  return status.kind === 'ok' ? 'real' : 'unavailable';
}

/** 在页面组件生命周期内自动同步并卸载清理 dataSource 广播；传 undefined 时不干预（供父容器让位于子面板）。 */
export function useSyncPageDataSource(source: string | null | undefined): void {
  useEffect(() => {
    if (source === undefined) return;
    setPageDataSource(source);
    return () => setPageDataSource(null);
  }, [source]);
}
