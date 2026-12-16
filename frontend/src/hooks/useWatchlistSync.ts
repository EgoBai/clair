/**
 * 自选股云端同步 Hook（完整版：多分组 + 完整快照上传 + 未登录跳过）
 *
 * 页面加载 3 秒后与后端做双向衔接（本地为真源）：
 *   0) 未登录（无 access token）→ 直接 no-op：不发请求、不写 localStorage、不写 marker。
 *      （S4 起 /api/watchlist* 全部强制鉴权：未登录去请求只会 401，触发全局 401
 *      handler 清 token/跳登录页；未登录时更不该把本地自选写进标记或覆盖。）
 *   1) 读回：本地为空（无任何自选）且从未同步/恢复过 → GET /api/watchlist，
 *      按 data.groups（sortIndex 升序）+ 行上的 groupId/sortIndex 重建**多分组**到
 *      astock_watchlist_v2（组内按 sortIndex 排序后重编号 0 起；id='default' 组带
 *      isDefault:true；行归属的孤儿 groupId → 追加虚拟组；缺 default 组 → 前置补空组，
 *      保证 useWatchlistStore.add() 的默认 groupId='default' 能命中）；
 *   2) 上传：本地非空 → 本地为真源，POST /api/watchlist/sync 上传**完整快照**
 *      { groups: [{ id, name, isDefault, stocks: [{ symbol, name, market, groupId, sortIndex }] }] }；
 *      服务端按「完整快照」原子替换该用户云端自选（含分组与组内排序；本地没有的云端旧行会被删）。
 *
 * 合并策略（本地为真源）：
 *   - 本地非空：不 GET、不覆盖本地，只做 POST 快照备份；
 *   - 本地为空 + 服务端有数据：写回本地（不再立即 POST 回去）；
 *   - 本地为空 + 服务端为空/不可用/请求失败：不写本地，失败仅 console.warn；
 *   - 已同步或已恢复过（RESTORE_MARKER_KEY 置位）后再变空：视为用户主动清空，
 *     不再从云端“复活”旧快照（localStorage 整体被清空时 marker 一并消失，仍可恢复）。
 *
 * 诚实红线（2026-12-13 修复，保留）：
 *   旧实现 fetch 后不检查 resp.ok / body.success，连 401 都当成功，
 *   随即设 lastSyncTime + synced.current，导致「云同步失败」被永久记为已同步、
 *   后续再也不重试。现改为：只有 HTTP 与业务层都成功才记为已同步并节流；
 *   失败只在 console.warn 留痕（不打扰用户，数据仍在本地），允许下次挂载重试。
 */
import { useEffect, useRef } from 'react';
import { getAuthToken } from '../utils/authToken';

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
  /** 完整版 GET /api/watchlist 的行字段：所属分组（旧行缺省 default） */
  groupId?: string;
  /** 完整版 GET /api/watchlist 的行字段：组内排序（旧行缺省 0） */
  sortIndex?: number;
}

interface CloudGroup {
  id?: string;
  name?: string;
  sortIndex?: number;
}

interface LocalWatchStock {
  symbol: string;
  name: string;
  market: string;
  sortIndex: number;
  groupId: string;
}

interface LocalWatchGroup {
  id: string;
  name: string;
  stocks: LocalWatchStock[];
  isDefault: boolean;
}

/**
 * 服务端 GET /api/watchlist 的 rows + groups → 本地多分组格式（完整版）。
 *
 * 归组规则：
 *   - 分组顺序：data.groups 按 sortIndex 升序（等值保原顺序）；
 *   - 行归属：row.groupId（缺省视作 'default'）；行上的 groupId 不在 groups 里时，
 *     按行首次出现顺序追加虚拟组（name=groupId，default 显示「默认分组」）——不丢股票；
 *   - 组内排序：按 row.sortIndex 升序（等值保原顺序），写回时重编号 0 起；
 *   - 同 symbol 去重（只保留第一条）；
 *   - 若最终没有 id='default' 的分组，前置补一个空默认组（保证 useWatchlistStore.add() 默认组可用）。
 * @returns 实际写入的股票数（0 表示无可恢复数据，未写本地）
 */
function restoreGroupsFromCloud(watchlist: CloudWatchRow[], serverGroupsRaw: unknown): number {
  // 1) 行去重（缺 symbol 的行忽略）
  const uniqueRows: CloudWatchRow[] = [];
  const seenSymbols = new Set<string>();
  for (const row of Array.isArray(watchlist) ? watchlist : []) {
    const symbol = typeof row?.symbol === 'string' ? row.symbol : '';
    if (!symbol || seenSymbols.has(symbol)) continue;
    seenSymbols.add(symbol);
    uniqueRows.push(row);
  }
  if (uniqueRows.length === 0) return 0;

  // 2) 分组元数据：服务端 groups 按 sortIndex 升序，再追加行上出现的孤儿 groupId
  const groupMeta: Array<{ id: string; name: string }> = [];
  const seenGroupIds = new Set<string>();
  if (Array.isArray(serverGroupsRaw)) {
    const ordered = (serverGroupsRaw as CloudGroup[])
      .map((g, index) => ({ g, index }))
      .filter(({ g }) => g && typeof g.id === 'string' && g.id.length > 0)
      .map(({ g, index }) => {
        const rawSort = Number(g.sortIndex);
        return {
          id: String(g.id),
          name: typeof g.name === 'string' && g.name ? g.name : String(g.id),
          sortIndex: Number.isFinite(rawSort) ? rawSort : index,
          index,
        };
      })
      .sort((a, b) => a.sortIndex - b.sortIndex || a.index - b.index);
    for (const item of ordered) {
      if (seenGroupIds.has(item.id)) continue;
      seenGroupIds.add(item.id);
      groupMeta.push({ id: item.id, name: item.name });
    }
  }
  for (const row of uniqueRows) {
    const gid = typeof row.groupId === 'string' && row.groupId ? row.groupId : 'default';
    if (seenGroupIds.has(gid)) continue;
    seenGroupIds.add(gid);
    groupMeta.push({ id: gid, name: gid === 'default' ? '默认分组' : gid });
  }
  if (!groupMeta.some((g) => g.id === 'default')) {
    groupMeta.unshift({ id: 'default', name: '默认分组' });
  }

  // 3) 组装分组 + 组内排序（按 sortIndex，等值按原行顺序）并重编号 0 起
  const groups: LocalWatchGroup[] = groupMeta.map((meta) => {
    const groupRows = uniqueRows
      .map((row, rowIndex) => ({ row, rowIndex }))
      .filter(({ row }) => (typeof row.groupId === 'string' && row.groupId ? row.groupId : 'default') === meta.id)
      .map(({ row, rowIndex }) => {
        const rawSort = Number(row.sortIndex);
        return { row, rowIndex, sortIndex: Number.isFinite(rawSort) ? rawSort : rowIndex };
      })
      .sort((a, b) => a.sortIndex - b.sortIndex || a.rowIndex - b.rowIndex);
    const stocks: LocalWatchStock[] = groupRows.map(({ row }, index) => ({
      symbol: String(row.symbol),
      name: typeof row.name === 'string' && row.name ? row.name : String(row.symbol),
      market: typeof row.market === 'string' ? row.market : '',
      sortIndex: index,
      groupId: meta.id,
    }));
    return {
      id: meta.id,
      name: meta.name,
      stocks,
      isDefault: meta.id === 'default',
    };
  });

  const total = groups.reduce((sum, g) => sum + g.stocks.length, 0);
  if (total === 0) return 0;

  localStorage.setItem(STORAGE_KEY, JSON.stringify(groups));
  try {
    localStorage.setItem(RESTORE_MARKER_KEY, '1');
  } catch { /* quota / privacy mode：写标记失败不影响已恢复的本地数据 */ }
  return total;
}

/**
 * 本地分组数组 → POST /api/watchlist/sync 的完整快照 payload。
 * 保留本地分组顺序（=服务端分组 sortIndex）与组内股票顺序（=服务端组内 sortIndex）；
 * 缺 id/name 的历史脏数据补稳定缺省值；无 symbol 的脏项跳过。
 */
function buildSyncPayload(rawGroups: any[]): Array<{
  id: string;
  name: string;
  isDefault: boolean;
  stocks: Array<{ symbol: string; name: string; market: string; groupId: string; sortIndex: number }>;
}> {
  const groups = Array.isArray(rawGroups) ? rawGroups : [];
  return groups.map((g: any, gi: number) => {
    const id = typeof g?.id === 'string' && g.id.trim()
      ? g.id.trim()
      : (gi === 0 ? 'default' : `group_${gi + 1}`);
    const stocks = (Array.isArray(g?.stocks) ? g.stocks : [])
      .filter((s: any) => typeof s?.symbol === 'string' && s.symbol.trim())
      .map((s: any, si: number) => ({
        symbol: s.symbol.trim(),
        name: typeof s.name === 'string' ? s.name : s.symbol.trim(),
        market: typeof s.market === 'string' ? s.market : '',
        groupId: id,
        sortIndex: si,
      }));
    return {
      id,
      name: typeof g?.name === 'string' && g.name.trim()
        ? g.name.trim()
        : (id === 'default' ? '默认分组' : id),
      isDefault: id === 'default',
      stocks,
    };
  });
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
    return restoreGroupsFromCloud(data.watchlist, data.groups) > 0;
  } catch (e) {
    warnRestoreFailed((e as Error)?.message || '写入本地失败');
    return false;
  }
}

export function useWatchlistSync() {
  const synced = useRef(false);

  useEffect(() => {
    if (synced.current) return;
    // 未登录：强制鉴权端点一律 401（全局 401 handler 会清 token 并跳登录页）→ 直接 no-op。
    // 不请求、不写 localStorage、不写 marker。
    if (!getAuthToken()) return;

    const syncToBackend = async () => {
      // 3 秒等待期间可能已登出/清 token：再守一道，避免无谓的 401
      if (!getAuthToken()) return;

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

      // 2) 本地非空 → 本地为真源，上传完整快照到云端
      try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return;

        const groups = parseStoredGroups(raw);
        if (countStocks(groups) === 0) return;

        const resp = await fetch('/api/watchlist/sync', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ groups: buildSyncPayload(groups) }),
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
