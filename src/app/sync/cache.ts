// A device only replaces acknowledged cache. An outbox record survives timeouts and app restarts.
import type { Command, Snapshot, Timeline } from '../../../shared/protocol/chat';
export interface View {
  snapshot: Snapshot;
  timeline: Timeline | null;
}
export interface Pending {
  command: Command;
  label: string;
  files?: { id: string; file: File }[];
}
const open = () =>
  new Promise<IDBDatabase>((resolve, reject) => {
    const r = indexedDB.open('polaris-server-client-v1', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('device-state');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
export async function cached<T>(scope: string, key: string, value?: T | null): Promise<T | null> {
  const db = await open();
  try {
    return await new Promise<T | null>((resolve, reject) => {
      const tx = db.transaction('device-state', value === undefined ? 'readonly' : 'readwrite'),
        s = tx.objectStore('device-state'),
        path = [scope, key];
      const req = value === undefined ? s.get(path) : value === null ? s.delete(path) : s.put(value, path);
      tx.oncomplete = () => resolve(value === undefined ? ((req.result as T) ?? null) : value);
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}
