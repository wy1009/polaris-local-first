import type { DatabaseSync } from 'node:sqlite';
import { Problem } from './store.js';

export type BarkRule = { id: string; name: string };
export const barkSchema = `
  CREATE TABLE IF NOT EXISTS bark_devices (device TEXT PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE, key TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS bark_rules (rule TEXT PRIMARY KEY, device TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE);
  CREATE TABLE IF NOT EXISTS bark_jobs (run TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
    device TEXT NOT NULL REFERENCES bark_devices(device) ON DELETE CASCADE, version TEXT REFERENCES versions(versionId),
    due INTEGER, attempts INTEGER NOT NULL DEFAULT 0);
`;

function deviceKey(input: string) {
  const raw = input.trim();
  // Bark can copy its example as a curl command. Extract the official URL as text.
  const example = /^curl\s/.test(raw) ? raw.match(/https:\/\/api\.day\.app\/[A-Za-z0-9_-]+/)?.[0] : undefined;
  let key = example ?? raw;
  if (key.includes('://')) {
    let url: URL;
    try { url = new URL(key); } catch { throw new Problem(422, 'invalid_bark_key'); }
    if (url.origin !== 'https://api.day.app' || url.username || url.password)
      throw new Problem(422, 'invalid_bark_key');
    key = url.pathname.split('/')[1] || '';
  }
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(key)) throw new Problem(422, 'invalid_bark_key');
  return key;
}

export async function sendBark(key: string, message: { title: string; body: string; id?: string; url?: string }) {
  const response = await fetch('https://api.day.app/push', {
    method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error',
    signal: AbortSignal.timeout(8000), body: JSON.stringify({ device_key: key, ...message }),
  });
  if (!response.ok || (await response.json() as { code: number }).code !== 200) throw Error('bark_delivery_failed');
}

export class BarkNotifications {
  private sending?: Promise<void>;
  constructor(private db: DatabaseSync, private send = sendBark) {}

  owner(rule: string) {
    return this.db.prepare('SELECT device FROM bark_rules WHERE rule=?').get(rule)?.device as string | undefined;
  }
  syncRules(previous: BarkRule[], next: BarkRule[], device?: string) {
    const oldIds = new Set(previous.map(rule => rule.id));
    const ids = new Set(next.map(rule => rule.id));
    for (const id of oldIds) if (!ids.has(id)) this.db.prepare('DELETE FROM bark_rules WHERE rule=?').run(id);
    if (device) for (const id of ids) if (!oldIds.has(id))
      this.db.prepare('INSERT OR IGNORE INTO bark_rules VALUES (?,?)').run(id, device);
  }
  setRule(id: string, device: string, enabled: boolean) {
    const owner = this.owner(id);
    if (owner && owner !== device) throw new Problem(409, 'bark_rule_already_bound');
    if (enabled) this.db.prepare('INSERT OR IGNORE INTO bark_rules VALUES (?,?)').run(id, device);
    else this.db.prepare('DELETE FROM bark_rules WHERE rule=? AND device=?').run(id, device);
  }
  view(device: string, rules: BarkRule[]) {
    return {
      enabled: !!this.db.prepare('SELECT 1 FROM bark_devices WHERE device=?').get(device),
      rules: rules.map(({ id, name }) => {
        const owner = this.owner(id);
        return { id, name, binding: !owner ? 'available' : owner === device ? 'mine' : 'other' };
      }),
    };
  }
  configure(device: string, value: string | null) {
    if (value === null) this.db.prepare('DELETE FROM bark_devices WHERE device=?').run(device);
    else {
      const key = deviceKey(value);
      // REPLACE also cancels queued deliveries to a previously configured phone.
      this.db.prepare('INSERT OR REPLACE INTO bark_devices SELECT ?,? WHERE NOT EXISTS (SELECT 1 FROM bark_devices WHERE device=? AND key=?)')
        .run(device, key, device, key);
    }
  }
  async test(device: string) {
    const row = this.db.prepare('SELECT key FROM bark_devices WHERE device=?').get(device);
    if (!row) throw new Problem(409, 'bark_not_configured');
    try { await this.send(String(row.key), { title: '北极星', body: 'Bark 通知已连接' }); }
    catch { throw new Problem(502, 'bark_delivery_failed'); }
  }
  track(run: string, device: string) {
    this.db.prepare('INSERT INTO bark_jobs(run,device) SELECT ?,device FROM bark_devices WHERE device=?').run(run, device);
  }
  complete(run: string, version: string, text: string) {
    if (text.trim()) this.db.prepare('UPDATE bark_jobs SET version=?, due=? WHERE run=?').run(version, Date.now() + 8000, run);
    else this.db.prepare('DELETE FROM bark_jobs WHERE run=?').run(run);
  }
  seen(device: string, version: string) {
    this.db.prepare('DELETE FROM bark_jobs WHERE version=? AND device=?').run(version, device);
  }
  idle() { return this.sending; }
  flush(epoch: string, nameForRoom: (id: string) => string) {
    if (!this.sending) this.sending = this.drain(epoch, nameForRoom).finally(() => { this.sending = undefined; });
    return this.sending;
  }
  private async drain(epoch: string, nameForRoom: (id: string) => string) {
    this.db.prepare(`DELETE FROM bark_jobs WHERE (version IS NULL AND EXISTS
      (SELECT 1 FROM runs WHERE id=run AND status NOT IN ('queued','running'))) OR EXISTS
      (SELECT 1 FROM versions v WHERE v.versionId=version AND v.createdAt < ?)`).run(Date.now() - 86400000);
    for (let count = 0; count < 20; count++) {
      const row = this.db.prepare(`SELECT j.run,j.version,j.attempts,d.key,r.conversationId,v.text
        FROM bark_jobs j JOIN bark_devices d ON d.device=j.device JOIN runs r ON r.id=j.run
        JOIN versions v ON v.versionId=j.version WHERE j.due<=? ORDER BY j.due LIMIT 1`).get(Date.now());
      if (!row) return;
      const room = String(row.conversationId);
      const stale = this.db.prepare(`SELECT 1 FROM conversation_state WHERE conversationId=? AND deleted=1
        UNION ALL SELECT 1 FROM removed JOIN versions USING(messageId) WHERE versionId=?`).get(room, row.version);
      if (!stale) {
        try {
          const text = Array.from(String(row.text).replace(/\s+/g, ' ').trim());
          await this.send(String(row.key), {
            id: String(row.version), title: nameForRoom(room), body: text.slice(0, 120).join('') + (text.length > 120 ? '…' : ''),
            url: 'polaris://conversation?' + new URLSearchParams({ id: room, epoch }),
          });
        } catch {
          const attempts = Number(row.attempts) + 1;
          if (attempts < 4) {
            this.db.prepare('UPDATE bark_jobs SET attempts=?,due=? WHERE run=?').run(attempts, Date.now() + 15000 * 2 ** attempts, row.run);
            continue;
          }
          console.warn('selfhost bark_delivery_failed');
        }
      }
      this.db.prepare('DELETE FROM bark_jobs WHERE run=?').run(row.run);
    }
  }
}
