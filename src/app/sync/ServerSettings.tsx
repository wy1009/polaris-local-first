import { WorkspaceSettingsStatus } from './WorkspaceSettingsStatus';
import './server-settings.css';
import { useState } from 'react';
import { MenuSheetItem } from '../../ui/shell/menu/MenuSheetItem';
import { ApiError, Connection, deviceCredential, login } from './transport';
import { serverNotice, useServerChat, wantsPairing } from './session';
import { saveResponse } from './files';
import { RestorePanel } from './RestorePanel';

function reloadShell() {
  const url = new URL(location.href);
  url.searchParams.delete('server');
  location.replace(url.href);
}
async function disconnect(connection: Connection) {
  try {
    await connection.request('/v1/logout', { method: 'POST' });
  } catch (error) {
    if (!(error instanceof ApiError && error.status === 401)) throw error;
  }
  await forgetDevice();
}
async function forgetDevice() {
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
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  return (
    <>
      <MenuSheetItem
        icon="lighthouse"
        title="服务器连接"
        detail={service ? service.connection.device.base : '登录'}
        onClick={() => {
          setShowPassword(false);
          setOpen(!open);
        }}
      />
      {open &&
        (service ? (
          <section className="menu-section">
            <p>{serverNotice() || '此设备已登录'}</p>
            {service.connection.device.gatewayPassword && (
              <>
                <button
                  className="btn-secondary"
                  aria-expanded={showPassword}
                  onClick={() => setShowPassword(!showPassword)}
                >
                  {showPassword ? '隐藏网关密码' : '查看网关密码'}
                </button>
                {showPassword && (
                  <input
                    aria-label="当前网关密码"
                    readOnly
                    value={service.connection.device.gatewayPassword}
                  />
                )}
              </>
            )}
            <WorkspaceSettingsStatus />
            <button
              className="btn-secondary"
              onClick={() => {
                if (service.pending && !confirm('仍有待提交操作，退出登录会中断提交。继续？')) return;
                void disconnect(service.connection).catch((e) => setError(String(e)));
              }}
            >
              退出本机登录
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
                const device = await login(base, password);
                setPassword('');
                localStorage.setItem('polaris.lastServer', device.base);
                reloadShell();
              } catch (e) {
                const reasons: Record<string, string> = {
                  invalid_password: '密码不正确',
                  login_not_configured: '服务端尚未配置 Serein 网关地址',
                  serein_gateway_unavailable: '暂时无法连接 Serein 网关',
                  login_rate_limited: '登录尝试过于频繁，请稍后再试',
                };
                setError(e instanceof Error ? reasons[e.message] || e.message : '登录失败');
                setBusy(false);
              }
            }}
          >
            <label>
              服务地址
              <input type="url" required value={base} onChange={(e) => setBase(e.target.value)} />
            </label>
            <label>
              网关密码
              <input
                type="password"
                autoComplete="current-password"
                required
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </label>
            <button className="btn-secondary" disabled={busy}>
              登录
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
  const [includeCredentials, setIncludeCredentials] = useState(false);
  const [admin, setAdmin] = useState('');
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
          headers: {
            'content-type': 'application/json',
            ...(includeCredentials && { 'X-Polaris-Admin': admin }),
          },
          body: JSON.stringify({ password: password || undefined, includeCredentials }),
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
      setAdmin('');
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
        <label>
          <input
            type="checkbox"
            checked={includeCredentials}
            onChange={(e) => setIncludeCredentials(e.target.checked)}
          />
          加密备份中包含已保存的供应商及服务凭据
        </label>
        {includeCredentials && (
          <label>
            管理员凭据
            <input
              type="password"
              autoComplete="off"
              value={admin}
              onChange={(e) => setAdmin(e.target.value)}
            />
          </label>
        )}
        {includeCredentials && password.length < 12 && <p>请设置至少 12 位的备份加密口令。</p>}
        <button
          className="btn-secondary"
          disabled={busy || (includeCredentials && (!admin || password.length < 12))}
          onClick={() => void download()}
        >
          下载服务端备份
        </button>
        {error && <p role="alert">{error}</p>}
        <WorkspaceSettingsStatus allowImport />
        <RestorePanel conn={conn} reset={forgetDevice} />
      </section>
    </div>
  );
}
