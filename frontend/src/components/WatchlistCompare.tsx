import { WatchlistImport } from './WatchlistImport';
import { withLocalWrite } from '../utils/accountStore';
import { useState } from 'react';
import { Alert, Button, Checkbox, Modal } from 'antd';
import { accountId } from '../utils/authToken';
import {
  confirmWatchlist,
  previewWatchlist,
  type WatchlistPreview,
} from '../hooks/useWatchlistSync';
import { watchlistKey, saveGroups } from '../hooks/useWatchlistGroups';

function download(name: string, raw: string) {
  const url = URL.createObjectURL(new Blob([raw], { type: 'application/json' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name + '.json';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function Groups({ title, groups }: { title: string; groups: WatchlistPreview['local'] }) {
  return (
    <section style={{ flex: '1 1 250px', minWidth: 0, overflowWrap: 'anywhere' }}>
      <strong>
        {title} · {groups.reduce((n, g) => n + g.stocks.length, 0)} 只
      </strong>
      {groups.map((g) => (
        <div key={g.id} style={{ marginTop: 10 }}>
          <b>{g.name}</b>
          <div>{g.stocks.map((s) => s.name + '（' + s.symbol + '）').join('、') || '空分组'}</div>
        </div>
      ))}
    </section>
  );
}

export function WatchlistCompare() {
  const [view, setView] = useState<WatchlistPreview>();
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [clear, setClear] = useState(false);
  const [replace, setReplace] = useState(false);
  const [open, setOpen] = useState(false);
  const owner = accountId();
  const empty = !!view && !view.local.some((g) => g.stocks.length);
  async function run(job: () => Promise<void>) {
    setBusy(true);
    setNotice('');
    try {
      await job();
    } catch (e) {
      setNotice(e instanceof Error ? e.message : '暂时无法同步自选');
    } finally {
      setBusy(false);
    }
  }
  function compare() {
    setOpen(true);
    setClear(false);
    setReplace(false);
    setView(undefined);
    void run(async () => {
      setView(await previewWatchlist());
    });
  }
  if (owner === null)
    return (
      <>
        <Button
          onClick={() => {
            const raw = localStorage.getItem(watchlistKey());
            if (raw !== null) download('Clair-匿名自选', raw);
            else setNotice('本机还没有匿名自选记录');
          }}
        >
          导出匿名自选
        </Button>
        <WatchlistImport />
        {notice && <span role="status">{notice}</span>}
      </>
    );
  if (!owner) return null;
  return (
    <>
      <Button onClick={compare}>对比自选</Button>
      <WatchlistImport />
      <Modal
        title="本机与当前账号的自选"
        open={open}
        width={700}
        onCancel={() => setOpen(false)}
        footer={
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
            <Button onClick={() => setOpen(false)}>关闭</Button>
            <Button disabled={busy} onClick={compare}>
              重新比较
            </Button>
            {view && view.raw !== null && (
              <Button
                onClick={() =>
                  download(
                    'Clair-自选比较',
                    JSON.stringify({ local: view.local, remote: view.remote }, null, 2),
                  )
                }
              >
                导出两份清单
              </Button>
            )}
            {view && view.raw === null && view.remote.some((g) => g.stocks.length) && (
              <Button
                type="primary"
                onClick={() =>
                  void run(async () => {
                    await withLocalWrite(view.owner, () => saveGroups(view.key, view.remote, null));
                    setView(undefined);
                    setNotice('自选已读回本机');
                  })
                }
              >
                读回本机
              </Button>
            )}
            {view && view.raw !== null && (
              <Button disabled={busy} onClick={() => setReplace(true)}>用账号清单更新本机</Button>
            )}
            {view && view.raw !== null && !replace && (
              <Button
                type="primary"
                danger={empty}
                loading={busy}
                disabled={empty && !clear}
                onClick={() =>
                  void run(async () => {
                    await confirmWatchlist(view, clear);
                    setView(undefined);
                    setNotice('已按本机清单更新账号自选');
                  })
                }
              >
                {empty ? '确认清空账号自选' : '用本机清单替换账号自选'}
              </Button>
            )}
          </div>
        }
      >
        {busy && <p role="status">正在核对自选…</p>}
        {notice && <p role="status">{notice}</p>}
        {view && (
          <>
            <div
              style={{
                display: 'flex',
                flexWrap: 'wrap',
                gap: 20,
                maxHeight: '42vh',
                overflowY: 'auto',
                marginBottom: 16,
              }}
            >
              <Groups title="本机" groups={view.local} />
              <Groups title="账号" groups={view.remote} />
            </div>
            {replace && view.raw !== null && (
              <div>
                <p>将用上方账号分组替换本机清单，包含本机未同步的修改。确认时先下载本机原件。</p>
                <Button onClick={() => setReplace(false)}>保留本机</Button>
                <Button danger disabled={busy} onClick={() => void run(async () => {
                  const latest = await previewWatchlist();
                  if (latest.owner !== view.owner || latest.raw !== view.raw || latest.revision !== view.revision)
                    throw Error('资料已变化，请重新比较');
                  await withLocalWrite(view.owner, () => {
                    download('Clair-替换前的本机清单', view.raw!);
                    saveGroups(view.key, view.remote, view.raw);
                  });
                  setView(undefined);
                  setNotice('本机自选已按账号更新');
                })}>下载原件并确认替换本机</Button>
              </div>
            )}
            {view.raw !== null && !replace && (
              <Alert
                type="warning"
                showIcon
                message="替换将删除账号中本机没有的股票、分组及相关备注。"
                description={
                  view.remoteNoteCount
                    ? '账号有 ' + view.remoteNoteCount + ' 条备注。导出清单仅含分组和股票。'
                    : '关闭可保留两份清单。'
                }
              />
            )}
            {empty && view.raw !== null && (
              <Checkbox checked={clear} onChange={(e) => setClear(e.target.checked)}>
                我确认要移除账号内的全部自选股票
              </Checkbox>
            )}
          </>
        )}
      </Modal>
    </>
  );
}
