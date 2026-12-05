import { cached } from './cache';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex } from '@noble/hashes/utils.js';
import {
  appendExportFileChunkViaSystemFiles,
  beginExportFileViaSystemFiles,
  cancelExportFileViaSystemFiles,
  canStreamNativeSystemBackupFiles,
  finishExportFileViaSystemFiles,
} from '../../native/systemBackupFiles';
import type { Connection } from './transport';
const part = 1024 * 1024;
export async function digest(file: Blob) {
  const hash = sha256.create();
  for (let i = 0; i < file.size; i += part)
    hash.update(new Uint8Array(await file.slice(i, i + part).arrayBuffer()));
  return bytesToHex(hash.digest());
}
export async function upload(conn: Connection, file: File, id: string, progress: (p: number) => void) {
  const description = {
    id,
    name: file.name,
    mime: file.type.split(';')[0] || 'application/octet-stream',
    size: file.size,
    sha256: await digest(file),
  };
  const init = await (
    await conn.request('/v1/uploads', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(description),
    })
  ).json();
  if (!init.ready) {
    for (let i = 0; i < file.size; i += init.partSize) {
      await conn.request('/v1/uploads/' + id + '/parts/' + Math.floor(i / init.partSize), {
        method: 'PUT',
        headers: { 'content-type': 'application/octet-stream' },
        body: file.slice(i, i + init.partSize),
      });
      progress(Math.min(100, Math.round(((i + init.partSize) / file.size) * 100)));
    }
    await conn.request('/v1/uploads/' + id + '/complete', { method: 'POST' });
  }
  return id;
}
// Legacy profile edits and workspace updates can reference the same offline upload.
const stagedImages = new Map<string, Promise<File | null>>();
export function uploadStagedProfileImage(connection: Connection, id: string) {
  const scope = connection.device.deviceId;
  const key = scope + '/' + id, pending = stagedImages.get(key);
  if (pending) return pending;
  const work = (async () => {
    const file = await cached<File>(scope, 'profile-upload:' + id);
    if (file) {
      await upload(connection, file, id, () => {});
      await cached(scope, 'profile-image:' + id, file);
      await cached(scope, 'profile-upload:' + id, null);
    }
    return file;
  })().finally(() => stagedImages.delete(key));
  stagedImages.set(key, work);
  return work;
}
export async function saveResponse(r: Response, name: string) {
  const desktop = (
    window as Window & {
      polarisDownload?: {
        begin(n: string): Promise<string | null>;
        append(id: string, data: Uint8Array): Promise<void>;
        end(id: string, save: boolean): Promise<void>;
      };
    }
  ).polarisDownload;
  if (desktop && r.body) {
    const id = await desktop.begin(name);
    if (!id) {
      await r.body.cancel();
      return;
    }
    const reader = r.body.getReader();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        for (let i = 0; i < value.length; i += part) await desktop.append(id, value.subarray(i, i + part));
      }
      await desktop.end(id, true);
    } catch (e) {
      await desktop.end(id, false).catch(() => {});
      throw e;
    } finally {
      reader.releaseLock();
    }
  } else if (canStreamNativeSystemBackupFiles() && r.body) {
    const id = await beginExportFileViaSystemFiles(name, r.headers.get('content-type') || 'application/zip'),
      reader = r.body.getReader();
    try {
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        await appendExportFileChunkViaSystemFiles(id, chunk.value);
      }
      await finishExportFileViaSystemFiles(id);
    } catch (e) {
      await cancelExportFileViaSystemFiles(id);
      throw e;
    } finally {
      reader.releaseLock();
    }
  } else {
    const url = URL.createObjectURL(await r.blob()),
      link = document.createElement('a');
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
}
