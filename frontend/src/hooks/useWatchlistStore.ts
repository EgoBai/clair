/**
 * 自选股管理 Store
 * 统一使用 astock_watchlist_v2 存储格式
 */

import { message } from 'antd';
import { toStockSymbol } from '../utils/symbolCode';
import { useCallback } from 'react';
import { useWatchlistGroups } from './useWatchlistGroups';

export interface WatchlistItem {
  symbol: string;
  name: string;
  market?: string;
  industry?: string;
  addedAt: number;
  groupId: string;
  note?: string;
  alertPrice?: number;
  alertType?: 'above' | 'below';
}

export interface WatchlistGroup {
  id: string;
  name: string;
  sortIndex: number;
}

function defaults():StoredGroup[] {
  return [{ id: 'default', name: '默认分组', stocks: [], isDefault: true }];
}

interface StoredStock {
  symbol: string;
  name: string;
  market: string;
  sortIndex: number;
  groupId: string;
}

interface StoredGroup {
  id: string;
  name: string;
  stocks: StoredStock[];
  isDefault?: boolean;
}

// 从 astock_watchlist_v2 格式转换为 WatchlistItem[]
function convertToItems(groups: StoredGroup[]): WatchlistItem[] {
  const items: WatchlistItem[] = [];
  for (const group of groups) {
    for (const stock of group.stocks) {
      items.push({
        symbol: stock.symbol,
        name: stock.name,
        market: stock.market,
        addedAt: Date.now(),
        groupId: stock.groupId || group.id,
      });
    }
  }
  return items;
}

export function useWatchlistStore() {
  const [groups, setGroups] = useWatchlistGroups(defaults);
  const items = convertToItems(groups);

  // 添加股票
  const add = useCallback((item: Omit<WatchlistItem, 'addedAt' | 'groupId'>, groupId = 'default') => {
    setGroups(prev => {
      if (!prev.some(g => g.id === groupId)) {
        if (groupId !== 'default') throw Error('目标分组不存在，请刷新核对');
        prev = [...prev, ...defaults()];
      }
      // 检查是否已存在
      const exists = prev.some(g => g.stocks.some(s => toStockSymbol(s.symbol) === toStockSymbol(item.symbol)));
      if (exists) return prev;

      return prev.map(g => {
        if (g.id !== groupId) return g;
        return {
          ...g,
          stocks: [...g.stocks, {
            symbol: item.symbol,
            name: item.name,
            market: item.market || '',
            sortIndex: g.stocks.length,
            groupId,
          }],
        };
      });
    });
  }, [setGroups]);

  // 移除股票
  const remove = useCallback((symbol: string) => {
    setGroups(prev => prev.map(g => ({
      ...g,
      stocks: g.stocks.filter(s => toStockSymbol(s.symbol) !== toStockSymbol(symbol)),
    })));
  }, [setGroups]);

  // 判断是否在自选中
  const has = useCallback((symbol: string) => {
    return groups.some(g => g.stocks.some(s => toStockSymbol(s.symbol) === toStockSymbol(symbol)));
  }, [groups]);

  // 切换自选
  const toggle = useCallback((item: Omit<WatchlistItem, 'addedAt' | 'groupId'>) => {
    try {
      if (has(item.symbol)) {
        remove(item.symbol);
        return false;
      }
      add(item);
      return true;
    } catch {
      message.warning('自选未保存，请核对账号、清单和浏览器可用空间');
      return has(item.symbol);
    }
  }, [has, remove, add]);

  // 移动到分组
  const moveToGroup = useCallback((symbol: string, groupId: string) => {
    setGroups(prev => {
      if (!prev.some(g => g.id === groupId)) throw Error('目标分组不存在，未移动');
      let stockToMove: StoredStock | null = null;
      // 先从原分组移除
      const newGroups = prev.map(g => ({
        ...g,
        stocks: g.stocks.filter(s => {
          if (toStockSymbol(s.symbol) === toStockSymbol(symbol)) {
            stockToMove = { ...s, groupId };
            return false;
          }
          return true;
        }),
      }));
      // 添加到目标分组
      if (stockToMove) {
        return newGroups.map(g => {
          if (g.id !== groupId) return g;
          return { ...g, stocks: [...g.stocks, stockToMove!] };
        });
      }
      return newGroups;
    });
  }, [setGroups]);

  return {
    items,
    groups,
    add,
    remove,
    has,
    toggle,
    moveToGroup,
  };
}
