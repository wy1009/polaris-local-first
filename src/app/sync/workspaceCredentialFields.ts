import { credentialBindingFields, type SettingsValues, type WorkspaceKey, type WorkspaceView } from '../../../shared/protocol/workspace';

function parts(path: string) {
  return path.slice(1).split('/').map(decodeURIComponent);
}

function indexIn(rows: unknown[], part: string) {
  const byId = rows.findIndex(row => row && typeof row === 'object' && 'id' in row && row.id === part);
  if (byId >= 0) return byId;
  const index = Number(part);
  const row = rows[index];
  const hasId = row && typeof row === 'object' && 'id' in row && typeof row.id === 'string';
  return String(index) === part && row !== undefined && !hasId ? index : -1;
}

export function atPath(value: unknown, path: string): unknown {
  for (const part of parts(path)) {
    if (!value || typeof value !== 'object') return undefined;
    if (Array.isArray(value)) value = value[indexIn(value, part)];
    else if (Object.prototype.hasOwnProperty.call(value, part)) value = (value as Record<string, unknown>)[part];
    else return undefined;
  }
  return value;
}

export function withPath(value: unknown, path: string, replacement: unknown): unknown {
  const keys = parts(path);
  function replace(node: unknown, i: number): unknown {
    if (i === keys.length) return replacement;
    if (!node || typeof node !== 'object') return node;
    const key = keys[i];
    if (Array.isArray(node)) {
      const index = indexIn(node, key);
      if (index < 0) return node;
      const rows = node.slice();
      rows[index] = replace(rows[index], i + 1);
      return rows;
    }
    const obj = node as Record<string, unknown>;
    return { ...obj, [key]: replace(obj[key], i + 1) };
  }
  return replace(value, 0);
}

// Compare the credential's destination in two public snapshots, including signed fields
// represented by empty strings in both. Arrays use stable IDs in these paths.
export function sameDestination(previous: unknown, next: unknown, path: string, clear: string[] = []) {
  const parent = path.slice(0, path.lastIndexOf('/'));
  const a = parent ? atPath(previous, parent) : previous;
  const b = parent ? atPath(next, parent) : next;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  return credentialBindingFields.every(key => {
    const before = (a as Record<string, unknown>)[key];
    const after = (b as Record<string, unknown>)[key];
    return (before ?? '') === (after ?? '') && !clear.includes(parent + '/' + key);
  });
}

export const filled = (v: unknown) => v !== undefined && v !== null && v !== '' &&
  (typeof v !== 'object' || Object.keys(v).length > 0);

export class WorkspaceCredentialFields {
  // Only values submitted by this device. Never add them to the redacted runtime snapshot.
  private own = new Map<WorkspaceKey, Map<string, string>>();
  private defaults = new Map<WorkspaceKey, Map<string, unknown>>();

  receive(view: WorkspaceView, previous?: WorkspaceView, sent: SettingsValues = {}) {
    if (view.credentialsOnDevice !== previous?.credentialsOnDevice) {
      this.own.clear();
      this.defaults.clear();
    }
    for (const key of this.own.keys()) {
      if (view.versions[key] !== previous?.versions[key] && !(key in sent)) this.own.delete(key);
    }
    if (view.credentialsOnDevice) return;
    for (const key of Object.keys(sent) as WorkspaceKey[]) {
      const known = this.own.get(key);
      const next = new Map<string, string>();
      for (const path of view.configured[key] ?? []) {
        const value = atPath(sent[key], path);
        if (typeof value === 'string' && value) next.set(path, value);
        else {
          const saved = known?.get(path);
          if (saved && sameDestination(previous?.values[key], sent[key], path)) next.set(path, saved);
        }
      }
      this.own.set(key, next);
    }
  }

  recordDefaults(key: WorkspaceKey, view: WorkspaceView, normalized: unknown) {
    const defaults = new Map<string, unknown>();
    if (!view.credentialsOnDevice) for (const path of view.configured[key] ?? []) {
      const value = atPath(normalized, path);
      if (filled(value)) defaults.set(path, value);
    }
    this.defaults.set(key, defaults);
  }

  // Native normalization can turn a masked empty path into e.g. "/audio/speech".
  // An unrelated edit must carry forward the server's mask, not that default.
  forSave(key: WorkspaceKey, value: unknown, view?: WorkspaceView, pending?: unknown) {
    if (!view || view.credentialsOnDevice) return value;
    for (const [path, fallback] of this.defaults.get(key) ?? []) {
      if (atPath(value, path) === fallback && atPath(pending, path) !== fallback) {
        value = withPath(value, path, atPath(view.values[key], path));
      }
    }
    return value;
  }

  value(key: WorkspaceKey, path: string) {
    return this.own.get(key)?.get(path);
  }
  forget(key: WorkspaceKey, path: string) {
    this.own.get(key)?.delete(path);
  }
}
