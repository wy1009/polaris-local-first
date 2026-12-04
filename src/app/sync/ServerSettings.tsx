import './server-settings.css';
import { useState } from 'react';
import { MenuSheetItem } from '../../ui/shell/menu/MenuSheetItem';
import { deviceCredential, pair } from './transport';
import { serverNotice, useServerChat, wantsPairing } from './session';
import { saveResponse } from './files';
import { RestorePanel } from './RestorePanel';

function reloadShell() {
  const url = new URL(location.href);
  url.searchParams.delete('server');
  location.replace(url.href);
}
async function disconnect() {
  await deviceCredential(null);
  localStorage.removeItem('polaris.serverMode');
  reloadShell();
}
export function ServerSettings() {
  const service = useServerChat();
  const [open, setOpen] = useState(wantsPairing);
  const [base, setBase] = useState(
    localStorage.getItem('polaris.lastServer') ||
      (location.protocol === 'https:' && location.search.includes('server')
        ? new URL('.', location.href).href.replace(/\/$/, '')
        : ''),
  );
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <>
      <MenuSheetItem
        icon="lighthouse"
        title="服务端对话"
        detail={service ? service.connection.device.base : '配对设备'}
        onClick={() => setOpen(!open)}
      />
      {open &&
        (service ? (
          <section className="menu-section">
            <p>{serverNotice() || '此设备已配对'}</p>
            <button
              className="btn-secondary"
              onClick={() => {
                if (service.pending && !confirm('仍有待提交操作，解除配对会中断提交。继续？')) return;
                void disconnect().catch((e) => setError(String(e)));
              }}
            >
              解除本机配对
            </button>
          </section>
        ) : (
          <form
            className="menu-section server-form"
            onSubmit={async (e) => {
              e.preventDefault();
              if (busy) return;
              setBusy(true);
              try {
                const device = await pair(base, code);
                localStorage.setItem('polaris.lastServer', device.base);
                localStorage.setItem('polaris.serverMode', '1');
                reloadShell();
              } catch (e) {
                setError(e instanceof Error ? e.message : '配对失败');
                setBusy(false);
              }
            }}
          >
            <label>
              服务地址
              <input type="url" required value={base} onChange={(e) => setBase(e.target.value)} />
            </label>
            <label>
              一次性配对码
              <input
                autoComplete="one-time-code"
                required
                value={code}
                onChange={(e) => setCode(e.target.value)}
              />
            </label>
            <button className="btn-secondary" disabled={busy}>
              配对设备
            </button>
          </form>
        ))}
      {(error || (!service && serverNotice())) && <p role="alert">{error || serverNotice()}</p>}
    </>
  );
}

export function ServerBackupSettings({ back }: { back: () => void }) {
  const service = useServerChat()!;
  const conn = service.connection;
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function download() {
    setBusy(true);
    setError('');
    try {
      const job = await (
        await conn.request('/v1/backups', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(password ? { password } : {}),
        })
      ).json();
      for (;;) {
        const status = await (await conn.request('/v1/backups/' + job.id)).json();
        if (status.status === 'failed') throw Error(status.error || '备份失败');
        if (status.status === 'ready') break;
        await new Promise((resolve) => setTimeout(resolve, 1200));
      }
      await saveResponse(
        await conn.request('/v1/backups/' + job.id + '/file'),
        'polaris-server-' + job.id + (password ? '.pbackup' : '.zip'),
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : '下载失败');
    } finally {
      setBusy(false);
      setPassword('');
    }
  }
  return (
    <div className="menu-sheet-page">
      <div className="menu-sheet-header">
        <button className="menu-sheet-back" onClick={back}>
          返回
        </button>
        <h2>服务端备份</h2>
      </div>
      <section className="menu-section server-form">
        <label>
          备份加密口令（可选）
          <input
            type="password"
            autoComplete="new-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
          />
        </label>
        <button className="btn-secondary" disabled={busy} onClick={() => void download()}>
          下载服务端备份
        </button>
        {error && <p role="alert">{error}</p>}
        <RestorePanel conn={conn} reset={disconnect} />
      </section>
    </div>
  );
}
