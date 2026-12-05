import { Capacitor, registerPlugin } from '@capacitor/core';
import type { Command, Receipt, Snapshot, Timeline } from '../../../shared/protocol/chat';

export interface Device {
  base: string;
  deviceId: string;
  token: string;
  epoch: string;
  dashboard?: string;
  gatewayUser?: string;
  gatewayPassword?: string;
}
type Keychain = {
  get(a: { key: string }): Promise<{ value?: string }>;
  set(a: { key: string; value: string }): Promise<void>;
  delete(a: { key: string }): Promise<void>;
};
const keychain = registerPlugin<Keychain>('NativeSecretStore');
const key = 'polaris.selfhost.device.v1';
type DesktopVault = { get(): Promise<string | null>; set(value: string | null): Promise<void> };
const desktop = () => (window as Window & { polarisDeviceVault?: DesktopVault }).polarisDeviceVault;
export async function deviceCredential(value?: Device | null): Promise<Device | null> {
  const encoded = value ? JSON.stringify(value) : null;
  let raw: string | null | undefined;
  if (Capacitor.getPlatform() === 'ios') {
    if (value === undefined) raw = (await keychain.get({ key })).value;
    else if (encoded) await keychain.set({ key, value: encoded });
    else await keychain.delete({ key });
  } else if (desktop()) {
    if (value === undefined) raw = await desktop()!.get();
    else await desktop()!.set(encoded);
  } else {
    // Browser testing uses a tab-scoped credential; native apps persist in their platform vault.
    if (value === undefined) raw = sessionStorage.getItem(key);
    else if (encoded) sessionStorage.setItem(key, encoded);
    else sessionStorage.removeItem(key);
  }
  return value === undefined ? (raw ? JSON.parse(raw) : null) : value;
}
export function endpoint(input: string) {
  const u = new URL(input.trim());
  if (
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    !(
      u.protocol === 'https:' ||
      (u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))
    )
  )
    throw Error('请输入 HTTPS 服务地址');
  return u.href.replace(/\/+$/, '');
}
export class ApiError extends Error {
  constructor(
    readonly status: number,
    code: string,
  ) {
    super(code);
  }
}
async function response(base: string, path: string, options: RequestInit = {}, token?: string) {
  const h = new Headers(options.headers);
  if (token) h.set('Authorization', 'Bearer ' + token);
  const r = await fetch(base + path, {
    ...options,
    headers: h,
    cache: 'no-store',
    redirect: 'error',
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
  });
  if (!r.ok) throw new ApiError(r.status, (await r.json().catch(() => null))?.error || 'HTTP ' + r.status);
  return r;
}
const json = (body: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});
export async function login(baseInput: string, password: string): Promise<Device> {
  const base = endpoint(baseInput);
  const d = await (await response(base, '/v1/login', json({ password }))).json();
  const device: Device = { base, deviceId: d.deviceId, epoch: d.epoch, token: d.token };
  if (d.dashboard && typeof d.gatewayUser === 'string') {
    device.dashboard = endpoint(d.dashboard) + '/';
    device.gatewayUser = d.gatewayUser;
    device.gatewayPassword = password;
  }
  await deviceCredential(device);
  return device;
}
export class Connection {
  constructor(readonly device: Device) {}
  request(path: string, options: RequestInit = {}) {
    return response(this.device.base, path, options, this.device.token);
  }
  async snapshot(knownCollaborator?: string): Promise<Snapshot> {
    const query = knownCollaborator ? '?knownCollaborator=' + encodeURIComponent(knownCollaborator) : '';
    return (await this.request('/v1/snapshot' + query)).json();
  }
  async changes(
    cursor: number,
  ): Promise<{ changes: { conversationId: string }[]; cursor: number; hasMore: boolean; collaboratorRevision?: string }> {
    return (
      await this.request('/v1/changes?epoch=' + encodeURIComponent(this.device.epoch) + '&after=' + cursor)
    ).json();
  }
  async timeline(id: string, before?: string, branchId?: string): Promise<Timeline> {
    const params = new URLSearchParams({ limit: '80' });
    if (before) params.set('before', before);
    if (branchId) params.set('branchId', branchId);
    return (await this.request('/v1/conversations/' + encodeURIComponent(id) + '/messages?' + params)).json();
  }
  async command(c: Command): Promise<Receipt> {
    return (await this.request('/v1/commands', json(c))).json();
  }
  async watch(signal: AbortSignal, notify: (cursor: number, collaboratorRevision?: string) => void) {
    const r = await this.request('/v1/events?epoch=' + encodeURIComponent(this.device.epoch), { signal });
    const reader = r.body?.getReader();
    if (!reader) throw Error('设备暂不支持流式连接');
    let pending = '';
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        pending += decoder.decode(value, { stream: true });
        let end;
        while ((end = pending.indexOf('\n\n')) >= 0) {
          const frame = pending.slice(0, end);
          pending = pending.slice(end + 2);
          if (frame.startsWith('data: ')) {
            const event = JSON.parse(frame.slice(6));
            notify(event.cursor, event.collaboratorRevision);
          }
        }
      }
    } finally {
      reader.releaseLock();
    }
  }
}
