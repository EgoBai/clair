import { toStockSymbol } from '../utils/symbolCode';
import { useState } from 'react';
import { Button, Modal } from 'antd';
import { accountId, accountStorageKey } from '../utils/authToken';
import { requireOwner, withLocalWrite } from '../utils/accountStore';
import { buildSyncPayload } from '../hooks/useWatchlistSync';
import { parseGroups, saveGroups, watchlistKey } from '../hooks/useWatchlistGroups';

type Groups = ReturnType<typeof buildSyncPayload>;
type SourceGroup = {name?:string; stocks: Array<{symbol: string; name?: string; market?: string}>};

// 只通过用户选取的导出文件归入匿名资料。登录后不自动读取匿名区。
export function importPreview(source: string, owner: string | null) {
  requireOwner(owner);
  const key = watchlistKey();
  const raw = localStorage.getItem(key);
  const current = parseGroups<Groups[number]>(raw);
  if (raw !== null && !current) throw Error('本机自选格式异常，请先备份原件');
  const input = parseGroups<SourceGroup>(source);
  if (!input) throw Error('请选择 Clair 自选分组文件');
  const groups = current ?? [{id:'default', name:'默认分组', isDefault:true, stocks:[]}];
  const seen = new Set(groups.flatMap(g => g.stocks.map(s => toStockSymbol(s.symbol))));
  const added: Groups = [];
  let duplicates = 0;
  for (const [i, group] of input.entries()) {
    const incoming: SourceGroup['stocks'] = [];
    for (const item of group.stocks) {
      if (typeof item?.symbol !== 'string' || !/^\d{6}(\.(SH|SZ|BJ))?$/i.test(item.symbol.trim()))
        throw Error('文件中存在无法识别的证券，未导入任何记录');
      const id = toStockSymbol(item.symbol);
      if (seen.has(id)) { duplicates++; continue; }
      seen.add(id);
      incoming.push(item);
    }
    if (!incoming.length) continue;
    let order = i + 1;
    const prefix = typeof group.name === 'string' ? group.name.trim().slice(0, 24) : '';
    while ([...groups,...added].some(g => g.id === 'import-' + order || g.name === '导入' + order + ' ' + prefix)) order++;
    added.push(...buildSyncPayload([{id:'import-' + order, name:'导入' + order + ' ' + prefix, stocks:incoming}]));
  }
  return {key, raw, owner, groups, added, duplicates};
}

export function WatchlistImport() {
  const [view, setView] = useState<ReturnType<typeof importPreview>>();
  const [error, setError] = useState('');
  const owner = accountId();
  if (owner === '') return null;

  function preview(text: string) {
    setError('');
    try { setView(importPreview(text, owner)); }
    catch (e) { setView(undefined); setError(e instanceof Error ? e.message : '无法读取清单'); }
  }
  function legacy() {
    try {
      requireOwner(owner);
      const value = JSON.parse(localStorage.getItem(accountStorageKey('stock-store')) || 'null');
      const list = value?.state?.watchlist;
      if (!Array.isArray(list) || !list.length) { setError('当前分区没有旧版个股收藏'); return; }
      preview(JSON.stringify([{name:'旧版个股收藏', stocks:list.map(symbol => ({symbol}))}]));
    } catch { setError('旧收藏格式异常，原件已保留'); }
  }
  return <>
    <Button onClick={legacy}>查看旧版收藏</Button>
    {owner && <label style={{cursor:'pointer'}}>
      导入匿名清单
      <input type="file" aria-label="选择匿名自选文件" accept=".json" style={{maxWidth:165}}
        onChange={async e => {
          const file = e.currentTarget.files?.[0];
          e.currentTarget.value = '';
          if (!file) return;
          if (file.size > 2_000_000) { setError('请选取不超过 2 MB 的自选清单'); return; }
          try { preview(await file.text()); } catch { setError('文件读取失败'); }
        }} />
    </label>}
    {!view && error && <span role="status">{error}</span>}
    <Modal open={!!view} title="核对导入差异" cancelText="取消" okText="确认仅加入本机"
      okButtonProps={{disabled: !view?.added.length}} onCancel={() => setView(undefined)}
      onOk={async () => {
        if (!view) return;
        try {
          await withLocalWrite(view.owner, () => saveGroups(view.key, [...view.groups, ...view.added], view.raw));
          setView(undefined);
          setError('已加入本机，原清单保留。同步到账号前请对比自选。');
        } catch { setError('账号或自选已变化，未导入。请重新选择文件'); }
      }}>
      {view && <>
        <p>保留本机 {view.groups.reduce((n,g)=>n+g.stocks.length,0)} 只，跳过重复 {view.duplicates} 只。以下只会追加到新分组，不会上传。</p>
        {view.added.map(g => <p key={g.id}>{g.name} · {g.stocks.map(s=>s.name+'（'+s.symbol+'）').join('、')}</p>)}
        {error && <p role="alert">{error}</p>}
      </>}
    </Modal>
  </>;
}
