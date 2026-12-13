/**
 * 自选股云端同步 Hook
 * 页面加载时自动将localStorage数据同步到后端
 * 后续可从后端拉取实现跨设备同步
 *
 * 诚实红线（2026-12-13 修复）：
 *   旧实现 fetch 后不检查 resp.ok / body.success，连 401 都当成功，
 *   随即设 lastSyncTime + synced.current，导致「云同步失败」被永久记为已同步、
 *   后续再也不重试。现改为：只有 HTTP 与业务层都成功才记为已同步并节流；
 *   失败只在 console.warn 留痕（不打扰用户，数据仍在本地），允许下次挂载重试。
 */
import { useEffect, useRef } from 'react';

const STORAGE_KEY = 'astock_watchlist_v2';
let lastSyncTime = 0;
const SYNC_INTERVAL = 5 * 60 * 1000; // 5分钟

/** 失败诊断统一出口：不弹 toast，仅在控制台可查 */
function warnNotSynced(reason: string): void {
  console.warn(`[WatchlistSync] 云同步未启用或失败（${reason}），数据仍保存在本地`);
}

export function useWatchlistSync() {
  const synced = useRef(false);

  useEffect(() => {
    if (synced.current) return;

    const syncToBackend = async () => {
      const now = Date.now();
      if (now - lastSyncTime < SYNC_INTERVAL) return;

      try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return;

        const groups = JSON.parse(raw);
        const stockCount = groups.reduce((sum: number, g: any) => sum + (g.stocks?.length || 0), 0);
        if (stockCount === 0) return;

        const resp = await fetch('/api/watchlist/sync', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ groups }),
        });

        // 1) HTTP 层失败（含 401/403/5xx）：不记为已同步、不节流，允许重试
        if (!resp.ok) {
          warnNotSynced(`HTTP ${resp.status}`);
          return;
        }

        // 2) 业务层失败：后端用 200 + success:false 表达部分/完全失败，
        //    也必须如实对待，不能当作成功。
        let body: any = null;
        try {
          body = await resp.json();
        } catch {
          warnNotSynced('响应不是合法 JSON');
          return;
        }
        if (!body || body.success !== true) {
          warnNotSynced(body?.message ? String(body.message) : '响应 success 非 true');
          return;
        }

        // 仅成功后节流，避免失败后被 5 分钟节流锁死、也避免成功后的重试风暴
        lastSyncTime = now;
        synced.current = true;
      } catch (e) {
        warnNotSynced((e as Error)?.message || '网络异常');
      }
    };

    // 延迟3秒执行，避免阻塞首屏渲染
    const timer = setTimeout(syncToBackend, 3000);
    return () => clearTimeout(timer);
  }, []);
}
