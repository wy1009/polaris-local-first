import { useEffect, useRef, useState } from 'react';
import type { Asset, Turn } from '../../../shared/protocol/chat';
import { Connection, deviceCredential, pair, type Device } from './transport';
import { SyncController } from './controller';
import { digest, saveResponse } from './files';
import { RestorePanel } from './RestorePanel';
import './workspace.css';

function Attachment({ conn, asset }: { conn: Connection; asset: Asset }) {
  const [url, setUrl] = useState(''),
    [error, setError] = useState('');
  const audio = asset.mime.startsWith('audio/'),
    image = /^image\/(jpeg|png|gif|webp|avif)$/.test(asset.mime);
  useEffect(() => {
    if (!image && !audio) return;
    const ac = new AbortController();
    let objectUrl = '';
    void conn
      .request('/v1/assets/' + asset.id, { signal: ac.signal })
      .then((r) => r.blob())
      .then(async (b) => {
        if (b.size !== asset.size || (await digest(b)) !== asset.sha256)
          throw Error('asset_checksum_mismatch');
        if (ac.signal.aborted) return;
        objectUrl = URL.createObjectURL(b);
        setUrl(objectUrl);
      })
      .catch(() => {
        if (!ac.signal.aborted) setError('原件暂时无法加载');
      });
    return () => {
      ac.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [conn, asset.id, audio, image]);
  return (
    <div className="remote-attachment">
      {image && url && <img src={url} alt={asset.name} />}
      {audio && url && <audio controls preload="metadata" src={url} aria-label={asset.name} />}
      <button
        onClick={() =>
          void conn
            .request('/v1/assets/' + asset.id)
            .then((r) => saveResponse(r, asset.name))
            .catch(() => setError('原件下载失败'))
        }
      >
        {asset.name} ↓
      </button>
      {error && <small role="status">{error}</small>}
    </div>
  );
}
function localMode() {
  localStorage.removeItem('polaris.serverMode');
  const url = new URL(location.href);
  url.searchParams.delete('server');
  location.replace(url.href);
}
export function ServerWorkspace() {
  const [device, setDevice] = useState<Device | null>(null),
    [ready, setReady] = useState(false),
    [error, setError] = useState('');
  const [base, setBase] = useState(
      localStorage.getItem('polaris.lastServer') ||
        (location.protocol === 'https:' && new URLSearchParams(location.search).has('server')
          ? new URL('.', location.href).href.replace(/\/$/, '')
          : ''),
    ),
    [code, setCode] = useState(''),
    [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    deviceCredential()
      .then((d) => {
        if (alive) setDevice(d);
      })
      .catch(() => {
        if (alive) setError('无法读取设备凭据');
      })
      .finally(() => {
        if (alive) setReady(true);
      });
    return () => {
      alive = false;
    };
  }, []);
  if (device)
    return (
      <Workspace
        key={device.deviceId}
        device={device}
        unpair={async () => {
          await deviceCredential(null);
          setDevice(null);
        }}
      />
    );
  return (
    <main className="remote-shell remote-pair">
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (busy) return;
          setBusy(true);
          setError('');
          try {
            const d = await pair(base, code);
            localStorage.setItem('polaris.lastServer', d.base);
            localStorage.setItem('polaris.serverMode', '1');
            setDevice(d);
          } catch (err) {
            setError(err instanceof Error ? err.message : '配对失败');
          } finally {
            setBusy(false);
          }
        }}
      >
        <h1>连接服务端</h1>
        <label>
          服务地址
          <input
            type="url"
            required
            value={base}
            onChange={(e) => setBase(e.target.value)}
            placeholder="https://…"
          />
        </label>
        <label>
          一次性配对码
          <input
            required
            autoComplete="one-time-code"
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
        </label>
        {error && <p role="alert">{error}</p>}
        <button className="remote-primary" disabled={!ready || busy}>
          配对设备
        </button>
        <button type="button" onClick={localMode}>
          返回本机空间
        </button>
      </form>
    </main>
  );
}
function Workspace({ device, unpair }: { device: Device; unpair: () => Promise<void> }) {
  const [, render] = useState(0);
  const [speech, setSpeech] = useState(false);
  const [service] = useState(() => new SyncController(new Connection(device), () => render((n) => n + 1)));
  const [error, setError] = useState(''),
    [menu, setMenu] = useState(false),
    [draft, setDraft] = useState('');
  const [editing, setEditing] = useState<Turn | null>(null),
    [files, setFiles] = useState<File[]>([]),
    [backup, setBackup] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null),
    scroll = useRef<HTMLDivElement>(null),
    follow = useRef(true);
  const conn = service.connection,
    view = service.view,
    t = view?.timeline;
  const draftKey = 'polaris.draft.' + device.deviceId + '.' + (t?.conversationId || '');
  const showError = (e: unknown) => setError(e instanceof Error ? e.message : '操作失败');
  useEffect(() => {
    const ac = new AbortController();
    void conn
      .request('/v1/capabilities', { signal: ac.signal })
      .then((r) => r.json())
      .then((c) => {
        if (!ac.signal.aborted) setSpeech(c.commands?.includes('voice.generate') === true);
      })
      .catch(() => {});
    return () => ac.abort();
  }, [conn]);
  const updateDraft = (text: string) => {
    localStorage.setItem(draftKey, text);
    setDraft(text);
  };
  useEffect(() => {
    void service.start().catch(showError);
    const go = () => {
      if (!document.hidden) void service.refresh();
    };
    window.addEventListener('online', go);
    document.addEventListener('visibilitychange', go);
    return () => {
      service.close();
      window.removeEventListener('online', go);
      document.removeEventListener('visibilitychange', go);
    };
  }, [service]);
  useEffect(() => {
    setDraft(localStorage.getItem(draftKey) || '');
    setEditing(null);
    setFiles([]);
    follow.current = true;
  }, [draftKey]);
  useEffect(() => {
    if (follow.current) scroll.current?.scrollTo(0, scroll.current.scrollHeight);
  }, [t?.head, t?.run?.partial]);
  const locked = service.busy || !!service.pending;
  const commandBase = t
    ? { conversationId: t.conversationId, branchId: t.branchId, expectedHead: t.head }
    : null;
  async function send(generate = true) {
    if (locked || !commandBase || (!draft.trim() && !files.length)) return;
    const assets = files.map((file) => ({ file, id: crypto.randomUUID() }));
    try {
      if (editing)
        await service.submit(
          {
            ...commandBase,
            type: 'message.edit',
            payload: {
              versionId: editing.versionId,
              text: draft,
              generate: generate && editing.role === 'user',
            },
          },
          draft,
        );
      else
        await service.submit(
          {
            ...commandBase,
            type: 'message.send',
            payload: { messageId: crypto.randomUUID(), text: draft, assetIds: assets.map((a) => a.id) },
          },
          draft || '发送附件',
          assets,
        );
      updateDraft('');
      setFiles([]);
      setEditing(null);
      follow.current = true;
    } catch (e) {
      showError(e);
    }
  }
  const [backupPass, setBackupPass] = useState('');
  async function backupDownload() {
    setBackup(true);
    try {
      const job = await (
        await conn.request('/v1/backups', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(backupPass ? { password: backupPass } : {}),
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
        'polaris-server-' + job.id + (backupPass ? '.pbackup' : '.zip'),
      );
    } catch (e) {
      showError(e);
    } finally {
      setBackup(false);
      setBackupPass('');
    }
  }
  return (
    <main className={'remote-shell remote-workspace' + (menu ? ' show-nav' : '')}>
      <aside>
        <header>
          <h2>服务端对话</h2>
          <button className="remote-mobile" onClick={() => setMenu(false)}>
            关闭
          </button>
        </header>
        <button
          className="remote-primary"
          disabled={locked}
          onClick={() =>
            void service
              .submit({ type: 'conversation.create', conversationId: crypto.randomUUID() }, '新建对话')
              .then(() => setMenu(false))
              .catch(showError)
          }
        >
          ＋ 新建对话
        </button>
        <nav aria-label="会话">
          {view?.snapshot.conversations.map((c, i) => (
            <button
              className={t?.conversationId === c.conversationId ? 'selected' : ''}
              key={c.conversationId}
              onClick={() => {
                setMenu(false);
                void service.choose(c.conversationId);
              }}
            >
              {c.title || '对话 ' + (i + 1)}
            </button>
          ))}
        </nav>
        <footer>
          <RestorePanel conn={conn} reset={unpair} />
          <details>
            <summary>备份加密</summary>
            <label>
              恢复口令（至少 12 个字符）
              <input
                type="password"
                autoComplete="new-password"
                value={backupPass}
                onChange={(e) => setBackupPass(e.target.value)}
              />
            </label>
          </details>
          <button
            disabled={backup || (!!backupPass && backupPass.length < 12)}
            onClick={() => void backupDownload()}
          >
            {backup ? '正在导出…' : '下载服务端备份'}
          </button>
          <button onClick={localMode}>返回本机空间</button>
          <button
            onClick={() => {
              if (confirm('从本设备移除连接？服务端的对话将保留。')) void unpair().catch(showError);
            }}
          >
            移除本机连接
          </button>
        </footer>
      </aside>
      <section className="remote-chat">
        <header>
          <button className="remote-mobile" onClick={() => setMenu(true)}>
            会话
          </button>
          <h1>{t?.title || '服务端对话'}</h1>
          {!!t && t.branches.length > 1 && (
            <select
              aria-label="对话分支"
              value={t.branchId}
              disabled={locked}
              onChange={(e) =>
                void service
                  .submit(
                    { ...commandBase!, type: 'branch.select', payload: { branchId: e.target.value } },
                    '切换分支',
                  )
                  .catch(showError)
              }
            >
              {t.branches.map((b, i) => (
                <option key={b.branchId} value={b.branchId}>
                  分支 {i + 1}
                </option>
              ))}
            </select>
          )}
          <button onClick={() => void service.refresh(true)}>刷新</button>
        </header>
        {(error || service.issue) && (
          <div className="remote-status" role="status">
            {error || service.issue}
            {error && <button onClick={() => setError('')}>关闭</button>}
          </div>
        )}
        {service.pending && (
          <div className="remote-status">
            待提交 · {service.pending.label.slice(0, 90)}
            <button onClick={() => void service.refresh(true)}>重试</button>
            {(service.needsChoice || service.issue) && (
              <button
                onClick={async () => {
                  const p = service.pending!;
                  if (!confirm('撤回本机待办并保留文字草稿？如服务端已收到，请先核对会话。')) return;
                  if ('payload' in p.command && p.command.payload && 'text' in p.command.payload) {
                    updateDraft(p.command.payload.text);
                    setFiles(p.files?.map((f) => f.file) || []);
                  }
                  await service.discard();
                }}
              >
                保留为草稿
              </button>
            )}
          </div>
        )}
        <div
          className="remote-feed"
          ref={scroll}
          onScroll={() => {
            const el = scroll.current;
            follow.current = !!el && el.scrollHeight - el.scrollTop - el.clientHeight < 90;
          }}
        >
          {t?.before && <button onClick={() => void service.earlier().catch(showError)}>更早的消息</button>}
          {!t && <p>选择或新建一段对话。</p>}
          {t?.messages.map((m) => (
            <article className={'remote-turn ' + m.role} key={m.versionId}>
              <small>{m.role === 'user' ? '我' : '协作者'}</small>
              <p>{m.text}</p>
              {m.assets?.map((a) => (
                <Attachment key={a.id} asset={a} conn={conn} />
              ))}
              <div className="remote-actions">
                {speech && m.role === 'assistant' && !m.assets?.some((a) => a.mime.startsWith('audio/')) && (
                  <button
                    disabled={locked || m.speech === 'queued' || m.speech === 'running'}
                    onClick={() =>
                      void service
                        .submit(
                          { ...commandBase!, type: 'voice.generate', payload: { versionId: m.versionId } },
                          '生成语音',
                        )
                        .catch(showError)
                    }
                  >
                    {m.speech === 'queued' || m.speech === 'running'
                      ? '正在合成语音…'
                      : m.speech === 'failed' || m.speech === 'interrupted'
                        ? '重新合成语音'
                        : '生成语音'}
                  </button>
                )}
                <button
                  disabled={locked}
                  onClick={() => {
                    setEditing(m);
                    updateDraft(m.text);
                    setFiles([]);
                  }}
                >
                  编辑
                </button>
                <button
                  disabled={locked}
                  onClick={() =>
                    void service
                      .submit(
                        { ...commandBase!, type: 'message.retry', payload: { versionId: m.versionId } },
                        '重新生成',
                      )
                      .catch(showError)
                  }
                >
                  重试生成
                </button>
                <button
                  disabled={locked}
                  onClick={() => {
                    if (confirm('删除这条消息的各个版本？依赖它的后续对话也会从当前路径移除。'))
                      void service
                        .submit(
                          { ...commandBase!, type: 'message.delete', payload: { versionId: m.versionId } },
                          '删除消息',
                        )
                        .catch(showError);
                  }}
                >
                  删除
                </button>
              </div>
            </article>
          ))}
          {t?.run && ['running', 'queued'].includes(t.run.status) && (
            <article className="remote-turn">
              <small>{t.run.status === 'queued' ? '等待生成' : '正在生成'}</small>
              <p>{t.run.partial}</p>
              <button
                disabled={locked}
                onClick={() =>
                  void service
                    .submit({ ...commandBase!, type: 'run.stop', payload: { runId: t.run!.id } }, '停止生成')
                    .catch(showError)
                }
              >
                停止
              </button>
            </article>
          )}
          {t?.run?.status === 'needs_review' && (
            <p role="status">资料工具的写入结果尚待核对，请先查看资料，再决定是否继续。</p>
          )}
          {t?.run?.status === 'failed' && <p role="status">生成失败，可从上一条消息重试。</p>}
        </div>
        {t && (
          <form
            className="remote-compose"
            onSubmit={(e) => {
              e.preventDefault();
              void send();
            }}
          >
            {editing && (
              <div>
                编辑消息{' '}
                <button
                  type="button"
                  onClick={() => {
                    setEditing(null);
                    updateDraft('');
                  }}
                >
                  取消
                </button>
              </div>
            )}
            {files.length > 0 && (
              <div>
                {files.map((f) => f.name).join('、')}{' '}
                <button type="button" onClick={() => setFiles([])}>
                  移除附件
                </button>
              </div>
            )}
            <textarea
              rows={2}
              aria-label="消息"
              value={draft}
              onChange={(e) => updateDraft(e.target.value)}
              placeholder="写消息…"
              onKeyDown={(e) => {
                if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
            <div>
              <input
                ref={fileInput}
                type="file"
                multiple
                hidden
                onChange={(e) => {
                  setFiles(Array.from(e.target.files || []).slice(0, 16));
                  e.target.value = '';
                }}
              />
              {!editing && (
                <button type="button" disabled={locked} onClick={() => fileInput.current?.click()}>
                  添加附件
                </button>
              )}
              {editing?.role === 'user' && (
                <button type="button" disabled={locked} onClick={() => void send(false)}>
                  仅保存
                </button>
              )}
              <button className="remote-primary" disabled={locked || (!draft.trim() && !files.length)}>
                {editing ? (editing.role === 'user' ? '保存并重新生成' : '保存') : '发送'}
              </button>
            </div>
          </form>
        )}
      </section>
    </main>
  );
}
