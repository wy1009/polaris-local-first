import { useEffect, useState } from 'react';
import type { Connection } from './transport';

type Status = { enabled: boolean; rules: { id: string; name: string; binding: 'available' | 'mine' | 'other' }[] };
const json = (method: string, body: unknown) => ({ method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

export function BarkSettings({ connection }: { connection: Connection }) {
  const [status, setStatus] = useState<Status>();
  const [key, setKey] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  useEffect(() => {
    const abort = new AbortController();
    void connection.request('/v1/bark', { signal: abort.signal }).then(r => r.json()).then(setStatus).catch(() => {});
    return () => abort.abort();
  }, [connection]);
  if (!status) return null;
  async function update(path: string, options: RequestInit, success: string, submittedKey?: string) {
    setBusy(true);
    setNotice('');
    try {
      await connection.request(path, options);
      setStatus(await (await connection.request('/v1/bark')).json());
      setNotice(success);
      if (submittedKey !== undefined) setKey(draft => draft === submittedKey ? '' : draft);
    } catch (error) {
      const code = error instanceof Error ? error.message : '';
      setNotice(code === 'invalid_bark_key' ? '请输入 Bark 的设备 Key 或 api.day.app 推送地址'
        : code === 'bark_delivery_failed' ? 'Bark 未接受推送，请核对设备 Key 后再试'
        : code === 'bark_rule_already_bound' ? '这条规则已绑定其他设备' : '暂时无法连接网关，请重试');
    } finally { setBusy(false); }
  }
  return (
    <details className="server-form">
      <summary>Bark 回复通知{status.enabled ? ' · 已开启' : ''}</summary>
      <form className="server-form" onSubmit={e => {
        e.preventDefault();
        if (!busy && key.trim()) void update('/v1/bark', json('PUT', { key: key.trim() }), '已保存', key);
      }}>
        <label>Bark 推送地址或设备 Key
          <input type="password" autoComplete="off" spellCheck={false} value={key}
            placeholder={status.enabled ? '已保存，可输入新地址替换' : 'https://api.day.app/…'}
            onChange={e => setKey(e.target.value)} />
        </label>
        <small>开启后，本机发起的聊天回复和绑定的主动消息会把回复预览发送到这个 Bark 地址。</small>
        <button className="btn-secondary" disabled={busy || !key.trim()}>保存</button>
      </form>
      {status.enabled && <>
        <button className="btn-secondary" disabled={busy} onClick={() => void update('/v1/bark/test', { method: 'POST' }, '测试通知已交给 Bark')}>发送测试通知</button>
        {status.rules.length > 0 && <fieldset disabled={busy}><legend>接收这些主动消息</legend>
          {status.rules.map(rule => <label className="bark-rule" key={rule.id}>
            <input type="checkbox" checked={rule.binding === 'mine'} disabled={rule.binding === 'other'}
              onChange={e => void update('/v1/bark/rules/' + encodeURIComponent(rule.id), json('PUT', { enabled: e.target.checked }), '主动消息设置已保存')} />
            {rule.name}{rule.binding === 'other' ? '（其他设备）' : ''}
          </label>)}
        </fieldset>}
        <button className="btn-secondary" disabled={busy} onClick={() => void update('/v1/bark', json('PUT', { key: null }), '已关闭')}>关闭 Bark 通知</button>
      </>}
      {notice && <small role="status">{notice}</small>}
    </details>
  );
}
