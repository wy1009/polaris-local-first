import { useState } from 'react';
import { useWorkspaceSettings } from './workspaceSettings';

export function WorkspaceSettingsStatus({ allowImport = false }: { allowImport?: boolean }) {
  const workspace = useWorkspaceSettings();
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [admin, setAdmin] = useState('');
  if (!workspace) return null;
  return (
    <div className="server-form">
      <p role="status">
        {workspace.issue ||
          (workspace.pending
            ? '全局设置等待同步'
            : workspace.view
              ? '全局设置已与服务端同步'
              : '正在连接服务端设置')}
      </p>
      {workspace.conflict && (
        <div>
          <button onClick={() => workspace.resolve(false)}>采用服务端设置</button>
          <button onClick={() => workspace.resolve(true)}>重新提交本机修改</button>
        </div>
      )}
      {allowImport && (
        <label>
          从北极星 ZIP 导入全局设置（保留现有聊天）
          <input
            type="file"
            accept=".zip"
            aria-label="导入北极星全局设置"
            disabled={busy || !workspace.view}
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              if (!file || !confirm('将备份里的全局设置应用到当前工作区？同名设置会被替换。')) return;
              setBusy(true);
              setNotice('');
              void workspace
                .importBackup(file)
                .then((count) => setNotice('已读入 ' + count + ' 项全局设置。'))
                .catch((err) => setNotice(String(err)))
                .finally(() => setBusy(false));
            }}
          />
        </label>
      )}
      {allowImport && workspace.view && (
        <details>
          <summary>本机功能使用服务端凭据</summary>
          <p>
            授权后，这台设备会同步并在本机保存 API Key、WebDAV 密码和 MCP
            请求头，供本机功能调用。服务端聊天可直接使用已保存的 Key。
          </p>
          {!workspace.view.credentialsOnDevice && (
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
          <button
            type="button"
            disabled={busy || workspace.pending || (!workspace.view.credentialsOnDevice && !admin)}
            onClick={() => {
              const enable = !workspace.view?.credentialsOnDevice;
              setBusy(true);
              setNotice('');
              void workspace
                .setDeviceCredentials(enable, admin)
                .then(() =>
                  setNotice(enable ? '已授权此设备同步服务凭据。' : '已关闭凭据同步并清空当前设置中的凭据。'),
                )
                .catch((err) => setNotice(String(err)))
                .finally(() => {
                  setAdmin(draft => draft === admin ? '' : draft);
                  setBusy(false);
                });
            }}
          >
            {workspace.view.credentialsOnDevice ? '关闭本机凭据同步' : '授权此设备同步凭据'}
          </button>
        </details>
      )}
      {notice && <p role="status">{notice}</p>}
    </div>
  );
}
