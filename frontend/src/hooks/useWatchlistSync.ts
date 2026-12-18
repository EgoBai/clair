import { useEffect } from 'react';
import { accountId, getAuthToken } from '../utils/authToken';
import { watchlistKey, parseGroups, restoreMarker, saveGroups } from './useWatchlistGroups';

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
 * 不在转换函数里读写本地存储。
 */
function groupsFromCloud(watchlist: CloudWatchRow[], serverGroupsRaw: unknown): LocalWatchGroup[] {
  // 1) 行去重（缺 symbol 的行忽略）
  const uniqueRows: CloudWatchRow[] = [];
  const seenSymbols = new Set<string>();
  for (const row of Array.isArray(watchlist) ? watchlist : []) {
    const symbol = typeof row?.symbol === 'string' ? row.symbol : '';
    if (!symbol || seenSymbols.has(symbol)) continue;
    seenSymbols.add(symbol);
    uniqueRows.push(row);
  }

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
      .filter(
        ({ row }) =>
          (typeof row.groupId === 'string' && row.groupId ? row.groupId : 'default') === meta.id,
      )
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

  return groups;
}

/**
 * 本地分组数组 → POST /api/watchlist/sync 的完整快照 payload。
 * 保留本地分组顺序（=服务端分组 sortIndex）与组内股票顺序（=服务端组内 sortIndex）；
 * 缺 id/name 的历史脏数据补稳定缺省值；无 symbol 的脏项跳过。
 */
export function buildSyncPayload(rawGroups: any[]): Array<{
  id: string;
  name: string;
  isDefault: boolean;
  stocks: Array<{
    symbol: string;
    name: string;
    market: string;
    groupId: string;
    sortIndex: number;
  }>;
}> {
  const groups = Array.isArray(rawGroups) ? rawGroups : [];
  return groups.map((g: any, gi: number) => {
    const id =
      typeof g?.id === 'string' && g.id.trim()
        ? g.id.trim()
        : gi === 0
          ? 'default'
          : `group_${gi + 1}`;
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
      name:
        typeof g?.name === 'string' && g.name.trim()
          ? g.name.trim()
          : id === 'default'
            ? '默认分组'
            : id,
      isDefault: id === 'default',
      stocks,
    };
  });
}

type Snapshot = ReturnType<typeof buildSyncPayload>;
export type WatchlistPreview = {
  key: string;
  owner: string;
  raw: string | null;
  revision: string;
  local: Snapshot;
  remote: Snapshot;
  remoteNoteCount: number;
};
export async function previewWatchlist(signal?: AbortSignal): Promise<WatchlistPreview> {
  const owner = accountId();
  if (!owner) throw Error('请先登录并确认账号');
  const key = watchlistKey();
  const raw = localStorage.getItem(key);
  const parsed = parseGroups<LocalWatchGroup>(raw);
  if (raw !== null && !parsed) throw Error('本机自选格式异常，保留原始记录');
  const response = await fetch('/api/watchlist', { signal, cache: 'no-store' });
  if (!response.ok) throw Error('读取自选失败，HTTP ' + response.status);
  const body = await response.json();
  const data = body?.data;
  if (
    signal?.aborted ||
    accountId() !== owner ||
    data?.ownerId !== owner ||
    localStorage.getItem(key) !== raw
  )
    throw Error('账号或本地自选已变化，请重新比较');
  if (
    !body.success ||
    data.groupsUnavailable ||
    data.dataSource === 'unavailable' ||
    !Array.isArray(data.watchlist) ||
    !/^[0-9a-f]{64}$/.test(data.revision)
  )
    throw Error('云端自选不完整或未提供版本，已保留本地资料');
  const remote = groupsFromCloud(data.watchlist, data.groups);
  if (remote.reduce((n, g) => n + g.stocks.length, 0) !== data.watchlist.length)
    throw Error('云端自选含重复或缺失代码');
  const local = buildSyncPayload(parsed ?? []);
  if (local.some((g, i) => g.stocks.length !== parsed?.[i].stocks.length))
    throw Error('本地自选有无效记录，不能覆盖云端');
  return {
    owner,
    key,
    raw,
    revision: data.revision,
    local,
    remote,
    remoteNoteCount: data.watchlist.filter((row: { notes?: string }) => row.notes?.trim()).length,
  };
}

// 只能提交用户亲自预览过的本地数据，空列表要单独确认。
export async function confirmWatchlist(preview: WatchlistPreview, confirmEmpty = false) {
  const { key, owner, raw, revision, local } = preview;
  function assertCurrent() {
    if (owner !== accountId() || key !== watchlistKey() || localStorage.getItem(key) !== raw)
      throw Error('账号或自选已变更，请重新比较');
  }
  assertCurrent();
  if (raw === null) throw Error('当前账号还没有本地自选，不能清空云端');
  if (!local.some((g) => g.stocks.length) && !confirmEmpty) throw Error('清空自选需要单独确认');
  const response = await fetch('/api/watchlist/sync', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'If-Match': '"' + revision + '"' },
    body: JSON.stringify({ groups: local }),
  });
  if (response.status === 409 || response.status === 412)
    throw Error('云端有更新，两份自选均已保留，请重新比较');
  if (!response.ok) throw Error('未能同步，HTTP ' + response.status);
  const body = await response.json();
  if (
    !body?.success ||
    body.failed !== 0 ||
    body.synced !== local.reduce((n, g) => n + g.stocks.length, 0)
  )
    throw Error('同步未完整确认，请比较两端记录');
  assertCurrent();
  localStorage.setItem(restoreMarker(), '1');
}

export function useWatchlistSync() {
  const owner = accountId();
  useEffect(() => {
    if (!owner) return;
    const controller = new AbortController();
    const restore = async () => {
      try {
        if (
          owner !== accountId() ||
          !getAuthToken() ||
          controller.signal.aborted ||
          localStorage.getItem(watchlistKey()) !== null ||
          localStorage.getItem(restoreMarker()) === '1'
        )
          return;
        const view = await previewWatchlist(controller.signal);
        if (
          controller.signal.aborted ||
          view.owner !== accountId() ||
          view.raw !== null ||
          localStorage.getItem(restoreMarker()) === '1'
        )
          return;
        if (view.remote.some((g) => g.stocks.length || g.id !== 'default'))
          saveGroups(view.key, view.remote, null);
      } catch (e) {
        if (!controller.signal.aborted && accountId() === owner)
          console.warn(
            '[WatchlistSync] 云端自选股读取失败，数据仍保存在本地',
            e instanceof Error ? e.message : '',
          );
      }
    };
    const timer = setTimeout(restore, 3000);
    window.addEventListener('online', restore);
    return () => {
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener('online', restore);
    };
  }, [owner]);
}
