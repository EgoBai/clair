/**
 * 自选股云端同步 Hook（本地单用户版）
 * 页面加载时将 localStorage 自选与后端自选做双向衔接：
 *   1) 读回：本地为空（无任何自选）且从未同步/恢复过 → GET /api/watchlist，
 *      服务端有自选则恢复为本地分组格式（单组「默认分组」，id=default）；
 *   2) 上传：本地非空 → 本地为真源，POST /api/watchlist/sync 备份到后端。
 *
 * 合并策略（本地为真源）：
 *   - 本地非空：不 GET、不覆盖本地，只做 POST 备份；
 *   - 本地为空 + 服务端有数据：写回本地（不再立即 POST 回去）；
 *   - 本地为空 + 服务端为空/不可用/请求失败：不写本地，失败仅 console.warn；
 *   - 已同步或已恢复过（RESTORE_MARKER_KEY 置位）后再变空：视为用户主动清空，
 *     不再从云端“复活”旧备份（后端同步是幂等 upsert，不会删云端行）。
 *
 * 诚实红线（2026-12-13 修复，保留）：
 *   旧实现 fetch 后不检查 resp.ok / body.success，连 401 都当成功，
 *   随即设 lastSyncTime + synced.current，导致「云同步失败」被永久记为已同步、
 *   后续再也不重试。现改为：只有 HTTP 与业务层都成功才记为已同步并节流；
 *   失败只在 console.warn 留痕（不打扰用户，数据仍在本地），允许下次挂载重试。
 */
import { useEffect, useRef } from 'react';

const STORAGE_KEY = 'astock_watchlist_v2';
/**
 * 「已同步/已恢复过」标记（本地单用户版读回链路）。
 * 防止：用户把本地自选删空后再次挂载 → 本地为空被误判为新设备 →
 * 从云端把已删自选复活。localStorage 整体被清空（新设备/重装）时标记一并消失，仍可恢复。
 */
const RESTORE_MARKER_KEY = 'astock_watchlist_restore_marker_v1';
let lastSyncTime = 0;
const SYNC_INTERVAL = 5 * 60 * 1000; // 5分钟

/** 同步失败诊断统一出口：不弹 toast，仅在控制台可查 */
function warnNotSynced(reason: string): void {
  console.warn(`[WatchlistSync] 云同步未启用或失败（${reason}），数据仍保存在本地`);
}

/** 读回失败诊断统一出口：仅控制台留痕，不影响本地使用 */
function warnRestoreFailed(reason: string): void {
  console.warn(`[WatchlistSync] 云端自选股读取失败（${reason}），继续使用本地数据`);
}

/** 解析本地存储为分组数组（兼容 [group] 与 { groups: [group] } 两种历史格式；非法值返回 []） */
function parseStoredGroups(raw: string | null): any[] {
  if (!raw) return [];
  try {
    const data = JSON.parse(raw);
    if (Array.isArray(data)) return data;
    if (data && Array.isArray(data.groups)) return data.groups;
    return [];
  } catch {
    return [];
  }
}

function countStocks(groups: any[]): number {
  return groups.reduce(
    (sum: number, g: any) => sum + (Array.isArray(g?.stocks) ? g.stocks.length : 0),
    0,
  );
}

interface CloudWatchRow {
  symbol?: string;
  name?: string;
  market?: string;
}

/**
 * 服务端 GET /api/watchlist 的 watchlist 行 → 本地分组格式（单组）。
 * 结构与 useWatchlistStore / useWatchlistData 读写的 astock_watchlist_v2 一致：
 * 分组数组，股项含 symbol/name/market/sortIndex/groupId；分组 id 固定 default，
 * 保证 useWatchlistStore.add() 的默认 groupId='default' 能命中该组。
 * （后端未落地分组能力，不伪造多分组。）
 * @returns 实际写入的股票数（0 表示无可恢复数据，未写本地）
 */
function restoreGroupsFromCloud(watchlist: CloudWatchRow[]): number {
  const seen = new Set<string>();
  const stocks: Array<{ symbol: string; name: string; market: string; sortIndex: number; groupId: string }> = [];
  for (const row of watchlist) {
    const symbol = typeof row?.symbol === 'string' ? row.symbol : '';
    if (!symbol || seen.has(symbol)) continue;
    seen.add(symbol);
    stocks.push({
      symbol,
      name: row.name || symbol,
      market: row.market || '',
      sortIndex: stocks.length,
      groupId: 'default',
    });
  }
  if (stocks.length === 0) return 0;

  const groups = [{ id: 'default', name: '默认分组', stocks, isDefault: true }];
  localStorage.setItem(STORAGE_KEY, JSON.stringify(groups));
  try {
    localStorage.setItem(RESTORE_MARKER_KEY, '1');
  } catch { /* quota / privacy mode：写标记失败不影响已恢复的本地数据 */ }
  return stocks.length;
}

/**
 * 本地为空时从云端读回自选（读回链路）。
 * @returns true 表示已把服务端自选恢复到本地（调用方无需再 POST 上传）
 */
async function restoreFromCloudIfLocalEmpty(): Promise<boolean> {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(STORAGE_KEY);
  } catch {
    return false;
  }
  // 本地非空 → 本地为真源：不发请求、不覆盖
  if (countStocks(parseStoredGroups(raw)) > 0) return false;

  try {
    // 已同步/已恢复过：本地为空视为用户主动清空，不复活云端旧备份
    if (localStorage.getItem(RESTORE_MARKER_KEY) === '1') return false;
  } catch { /* ignore */ }

  const resp = await fetch('/api/watchlist');
  if (!resp.ok) {
    warnRestoreFailed(`HTTP ${resp.status}`);
    return false;
  }

  let body: any = null;
  try {
    body = await resp.json();
  } catch {
    warnRestoreFailed('响应不是合法 JSON');
    return false;
  }
  if (!body || body.success !== true) {
    warnRestoreFailed(body?.message ? String(body.message) : '响应 success 非 true');
    return false;
  }

  const data = body.data;
  if (data?.dataSource === 'unavailable') {
    warnRestoreFailed(String(data.message || '云端自选存储不可用'));
    return false;
  }
  if (!data || !Array.isArray(data.watchlist)) {
    warnRestoreFailed('响应结构不符合 /api/watchlist 契约（缺少 data.watchlist 数组）');
    return false;
  }
  if (data.watchlist.length === 0) return false; // 服务端为空：无数据可恢复，静默

  // await 期间本地可能已被写入：再检一次，保证「本地非空绝不覆盖」
  let rawNow: string | null = null;
  try {
    rawNow = localStorage.getItem(STORAGE_KEY);
  } catch {
    return false;
  }
  if (countStocks(parseStoredGroups(rawNow)) > 0) return false;

  try {
    return restoreGroupsFromCloud(data.watchlist) > 0;
  } catch (e) {
    warnRestoreFailed((e as Error)?.message || '写入本地失败');
    return false;
  }
}

export function useWatchlistSync() {
  const synced = useRef(false);

  useEffect(() => {
    if (synced.current) return;

    const syncToBackend = async () => {
      const now = Date.now();
      if (now - lastSyncTime < SYNC_INTERVAL) return;

      // 1) 本地为空 → 尝试从云端读回（本地非空时此函数直接返回 false，不发请求）
      try {
        const restored = await restoreFromCloudIfLocalEmpty();
        if (restored) {
          // 数据本就来自服务端，无需再 POST 回去；只节流，避免短时间重复 GET
          lastSyncTime = now;
          synced.current = true;
          return;
        }
      } catch (e) {
        warnRestoreFailed((e as Error)?.message || '网络异常');
      }

      // 2) 本地 → 云端（原有上传逻辑）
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
        // 记「已同步过」：此后本地若被清空，视为用户主动删除，不再从云端复活
        try {
          localStorage.setItem(RESTORE_MARKER_KEY, '1');
        } catch { /* ignore */ }
      } catch (e) {
        warnNotSynced((e as Error)?.message || '网络异常');
      }
    };

    // 延迟3秒执行，避免阻塞首屏渲染
    const timer = setTimeout(syncToBackend, 3000);
    return () => clearTimeout(timer);
  }, []);
}
