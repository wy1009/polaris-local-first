import { useEffect, useRef, useState } from 'react';
import { Connection } from './transport';
import { upload } from './files';

type Preflight = {
  id: string;
  epoch: string;
  cursor: number;
  status: string;
  error?: string;
  memory?: string;
};

export function RestorePanel({ conn, reset, file }: { conn: Connection; reset: () => Promise<void>; file: File | null }) {
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState(''),
    [job, setJob] = useState<Preflight | null>(null);
  const [admin, setAdmin] = useState(''),
    [password, setPassword] = useState('');
  const [format, setFormat] = useState('server');
  const details = useRef<HTMLDetailsElement>(null);
  useEffect(() => {
    if (file && details.current) {
      setJob(null);
      setMessage('');
      details.current.open = true;
      details.current.scrollIntoView({ block: 'center' });
    }
  }, [file]);
  async function inspect(file: File) {
    setBusy(true);
    setJob(null);
    try {
      setMessage('正在校验文件并上传…');
      const assetId = await upload(conn, file, crypto.randomUUID(), (p) => setMessage('已上传 ' + p + '%'));
      const res = await conn.request('/v1/restores', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ assetId, format, password: password || undefined }),
      });
      const { id } = await res.json();
      setMessage('服务端正在校验备份…');
      for (;;) {
        const status: Preflight = await (await conn.request('/v1/restores/' + id)).json();
        if (status.status === 'failed') throw Error(status.error || '校验失败');
        if (status.status === 'ready') {
          setJob(status);
          setMessage(status.memory === 'managed' ? '已校验聊天、附件和 Serein 记忆。' : '已校验聊天和附件。');
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    } catch (e) {
      setMessage(e instanceof Error ? e.message : '上传失败');
    } finally {
      setPassword(draft => draft === password ? '' : draft);
      setBusy(false);
    }
  }
  async function activate() {
    if (
      !job ||
      !admin ||
      !confirm('将工作区切换到这份备份？所有设备都需要重新登录。旧工作区保留在服务器上。')
    )
      return;
    setBusy(true);
    try {
      const response = await fetch(conn.device.base + '/v1/restores/' + job.id + '/activate', {
        method: 'POST',
        redirect: 'error',
        credentials: 'omit',
        headers: { authorization: 'Bearer ' + admin, 'content-type': 'application/json' },
        body: JSON.stringify({ epoch: job.epoch, cursor: job.cursor }),
      });
      if (!response.ok) {
        const error = (await response.json()).error;
        throw Error(error === 'workspace_changed' ? '校验期间对话已发生变化，请重新选择备份。' : error);
      }
      await reset();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : '恢复失败');
    } finally {
      setAdmin(draft => draft === admin ? '' : draft);
      setBusy(false);
    }
  }
  return (
    <details className="remote-restore" ref={details}>
      <summary>从服务端备份恢复</summary>
      <label>
        备份格式
        <select
          value={format}
          disabled={busy}
          onChange={(e) => {
            setFormat(e.target.value);
            setJob(null);
          }}
        >
          <option value="server">服务端备份</option>
          <option value="polaris-export">北极星客户端完整备份 ZIP</option>
        </select>
      </label>
      <label>
        备份口令（仅限加密包）
        <input
          type="password"
          autoComplete="off"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </label>
      <label>
        选择备份文件
        <input
          aria-label="选择服务端备份"
          type="file"
          accept=".zip,.pbackup"
          disabled={busy}
          onChange={(e) => {
            const f = e.target.files?.[0];
            e.target.value = '';
            if (f) void inspect(f);
          }}
        />
      </label>
      {file && <button type="button" disabled={busy} onClick={() => void inspect(file)}>校验所选备份 · {file.name}</button>}
      {message && <p role="status">{message}</p>}
      {job && (
        <>
          <label>
            管理员凭据
            <input
              autoComplete="off"
              type="password"
              value={admin}
              onChange={(e) => setAdmin(e.target.value)}
            />
          </label>
          <button disabled={busy || !admin} onClick={() => void activate()}>
            切换到已校验的备份
          </button>
        </>
      )}
    </details>
  );
}
