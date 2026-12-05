import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import policy from './ops/settings_policy.json' with { type: 'json' };
import {
  mapAppearanceAssets,
  runtimeKeys, collectionKeys, personaKeys, workspaceKeys,
  spaceKeys,
  type SettingsChange,
  type WorkspaceKey,
  type WorkspaceView,
} from '../../shared/protocol/workspace.js';
import { Problem } from './store.js';

const keys = workspaceKeys;
const labels = new Set(policy.map((s) => s.toLowerCase()));
const object = (x: unknown): x is Record<string, unknown> =>
  x !== null && typeof x === 'object' && !Array.isArray(x);
const fields = z.partialRecord(z.enum(keys), z.json());
export const changeSchema = z
  .object({
    epoch: z.string(),
    values: fields,
    versions: z.partialRecord(z.enum(keys), z.string()),
    clear: z.partialRecord(z.enum(keys), z.array(z.string())).optional(),
  })
  .strict();

function credential(key: string, value: unknown) {
  if (labels.has(key.toLowerCase().replace(/[^a-z]/g, ''))) return true;
  // Signed endpoints can themselves be credentials.
  return /(?:url|endpoint|path)$/i.test(key) && typeof value === 'string' && /[?#]|:\/\/[^/]+@/.test(value);
}
function empty(value: unknown) {
  return Array.isArray(value) ? [] : object(value) ? {} : value === null ? null : '';
}
const bindings = [
  'baseUrl',
  'url',
  'endpoint',
  'customEndpoint',
  'relayUrl',
  'path',
  'protocol',
  'providerId',
  'providerType',
  'provider',
  'username',
  'hostId',
  'clientId',
  'oauthClientId',
  'transport',
];
function walk(
  value: unknown,
  old: unknown,
  clear: Set<string>,
  configured: string[] | null,
  path = '',
  depth = 0,
): unknown {
  if (depth > 55) throw new Problem(422, 'settings_too_deep');
  if (Array.isArray(value)) {
    const rows = new Map((Array.isArray(old) ? old : []).filter(object).map((r) => [r.id, r]));
    const seen = new Set();
    return value.map((v, i) => {
      const id = object(v) && typeof v.id === 'string' ? v.id : undefined;
      if (id !== undefined && seen.has(id)) throw new Problem(422, 'duplicate_settings_id');
      if (id !== undefined) seen.add(id);
      return walk(
        v,
        id === undefined ? undefined : rows.get(id),
        clear,
        configured,
        path + '/' + encodeURIComponent(id ?? String(i)),
        depth + 1,
      );
    });
  }
  if (!object(value)) return value;
  const prior =
    object(old) &&
    bindings.every(
      (k) => old[k] === value[k] || (credential(k, old[k]) && !value[k] && !clear.has(path + '/' + k)),
    )
      ? old
      : {};
  // Normalizers may omit a blank optional key on paired clients.
  const entries = { ...value };
  if (!configured)
    for (const [k, v] of Object.entries(prior)) {
      if (!Object.hasOwn(entries, k) && credential(k, v) && !clear.has(path + '/' + encodeURIComponent(k)))
        entries[k] = v;
    }
  return Object.fromEntries(
    Object.entries(entries).map(([k, v]) => {
      if (['__proto__', 'prototype', 'constructor'].includes(k))
        throw new Problem(422, 'invalid_settings_key');
      const pointer = path + '/' + encodeURIComponent(k);
      if (credential(k, v) || credential(k, prior[k])) {
        if (configured) {
          if (!isDeepStrictEqual(v, empty(v))) configured.push(pointer);
          return [k, empty(v)];
        }
        if (clear.has(pointer)) return [k, empty(v)];
        // Editing a destination on a trusted client may echo the previous credential.
        if (object(old) && old !== prior && isDeepStrictEqual(v, old[k])) return [k, empty(v)];
        if (isDeepStrictEqual(v, empty(v)) && prior[k] !== undefined) return [k, prior[k]];
        return [k, v];
      }
      return [k, walk(v, prior[k], clear, configured, pointer, depth + 1)];
    }),
  );
}
const arrayKeys = new Set(['assetLibrary','groupConversations', 'roomDetails', 'providers', 'mcpServers', 'triggerRules', 'companionConnections', 'personas', 'cards', 'roomProjects', 'projectFiles', 'workspaceReferenceDocs', 'imageCards']);
function validate(key: WorkspaceKey, value: unknown) {
  let valid: boolean;
  if (arrayKeys.has(key))
    valid =
      Array.isArray(value) && value.every((r) => object(r) && typeof r.id === 'string' && r.id.length > 0);
  else if (key === 'deletedBundledCardIds' || key === 'seededDefaultPersonaIds') valid = Array.isArray(value) && value.every(id => typeof id === 'string');
  else if (['activeWorld','collectionShelf'].includes(key)) valid = typeof value === 'string';
  else if (['activeProviderId','activeCollaboratorId','collectionProjectId','activeCardId','frontstageCollaboratorId','editingCollaboratorId'].includes(key)) valid = value === null || typeof value === 'string';
  else if (key === 'appLanguage') valid = typeof value === 'string';
  else if (key === 'mcpToolTimeoutSeconds') valid = typeof value === 'number' && Number.isFinite(value);
  else if (key === 'taskModeEnabled' || key === 'screenshotDebugOverlayEnabled')
    valid = typeof value === 'boolean';
  else valid = object(value);
  if (valid && key === 'groupConversations')
    valid = (value as Record<string, unknown>[]).every(r => r.kind === 'group' && object(r.group) && Array.isArray(r.group.memberIds) && Array.isArray(r.messages));
  if (!valid) throw new Problem(422, 'invalid_settings_section');
  if (
    key === 'providers' &&
    !(value as Record<string, unknown>[]).every(
      (p) =>
        ['baseUrl', 'model', 'name'].every((k) => typeof p[k] === 'string') &&
        (p.apiKey === undefined || typeof p.apiKey === 'string'),
    )
  )
    throw new Problem(422, 'invalid_provider');
}

// Each installation can keep a different screen open while sharing the same workspace.
const deviceNavigation = new Set<WorkspaceKey>(['activeWorld','collectionShelf','collectionProjectId','activeCardId','frontstageCollaboratorId','editingCollaboratorId','activeCollaboratorId']);

// Native installs stamp their bundled cards and starter project when they first open.
// Keep the first dates if an unversioned initialization contains identical records.
const bundledCollections = new Set<WorkspaceKey>(['cards', 'roomProjects', 'projectFiles']);
function sameInitialRecords(saved: unknown, incoming: unknown) {
  if (!Array.isArray(saved) || !Array.isArray(incoming) || saved.length !== incoming.length) return false;
  const content = (row: Record<string, unknown>) => {
    const { createdAt, updatedAt, ...fields } = row;
    return fields;
  };
  return saved.every((row, index) => {
    const next = incoming[index];
    return object(row) && object(next) && isDeepStrictEqual(content(row), content(next));
  });
}

export class WorkspaceSettings {
  constructor(
    private db: DatabaseSync,
    readonly epoch: string,
  ) {}
  private read(name: string) {
    return this.db.prepare('SELECT value FROM settings WHERE name=?').get(name)?.value as string | undefined;
  }
  private put(name: string, value: string) {
    this.db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)').run(name, value);
  }
  version() {
    return this.read('workspaceRevision') ?? 'initial';
  }
  value(key: WorkspaceKey): unknown {
    const data = this.read('private/' + key) ?? this.read('public/' + key);
    return data === undefined ? undefined : JSON.parse(data);
  }
  has(key: WorkspaceKey) { return this.read('version/' + key) !== undefined; }
  replace(key: WorkspaceKey, value: unknown) {
    this.update({ epoch: this.epoch, values: { [key]: value }, versions: { [key]: this.read('version/' + key) } });
  }
  persona(id: string): Record<string, unknown> | undefined {
    const rows = this.value('personas') as Record<string, unknown>[] | undefined;
    return rows?.find(row => row.id === id);
  }
  mcpDraft(draft: { id: string } & Record<string, unknown>, clearHeaders: boolean) {
    const saved = this.value('mcpServers');
    const previous = Array.isArray(saved) ? saved.find((row) => row?.id === draft.id) : undefined;
    return walk(draft, previous, new Set(clearHeaders ? ['/headers'] : []), null);
  }
  deviceAccess(id: string) {
    return this.read('credentials-device/' + id) === '1';
  }
  setDeviceAccess(id: string, enabled: boolean) {
    if (enabled) this.put('credentials-device/' + id, '1');
    else this.db.prepare('DELETE FROM settings WHERE name=?').run('credentials-device/' + id);
  }
  revisionForDevice(include: boolean, device?: string) {
    return this.version() + (include ? '.local' : '') + (device ? '.' + (this.read('navigation-revision/' + device) ?? '0') : '');
  }
  view(includeCredentials = false, device?: string): WorkspaceView {
    const view: WorkspaceView = {
      epoch: this.epoch,
      revision: this.revisionForDevice(includeCredentials, device),
      credentialsOnDevice: includeCredentials,
      versions: {},
      values: {},
      configured: {},
    };
    for (const key of keys) {
      const nav = device && deviceNavigation.has(key) ? this.read('navigation/' + device + '/' + key) : undefined;
      if (nav) {
        const {version, value} = JSON.parse(nav);
        view.versions[key] = version;
        view.values[key] = value;
        continue;
      }
      const revision = this.read('version/' + key);
      if (!revision) continue;
      view.versions[key] = revision;
      view.values[key] = includeCredentials ? this.value(key) : JSON.parse(this.read('public/' + key)!);
      if (this.read('private/' + key))
        view.configured[key] = JSON.parse(this.read('configured/' + key) ?? '[]');
    }
    return view;
  }
  // Caller owns a single SQLite transaction for every section in the request.
  update(change: SettingsChange, includeCredentials = false, device?: string) {
    if (change.epoch !== this.epoch) throw new Problem(409, 'epoch_changed');
    for (const [k, value] of Object.entries(change.values)) {
      const key = k as WorkspaceKey;
      validate(key, value);
      if (device && deviceNavigation.has(key)) {
        const name = 'navigation/' + device + '/' + key, old = this.read(name);
        const prior = old ? JSON.parse(old) : {version:this.read('version/' + key),value:this.value(key)};
        if (isDeepStrictEqual(prior.value, value)) continue;
        if (change.versions[key] !== prior.version) throw new Problem(409,'settings_changed',key);
        const version = randomUUID();
        this.put(name, JSON.stringify({version, value}));
        this.put('navigation-revision/' + device, version);
        continue;
      }
      if (['assetLibrary','theme','customization','collaboratorThemes','imageCards','personas','groupConversations','roomDetails'].includes(key)) this.linkAssets(key, value);
      const old = this.value(key);
      const full = walk(value, old, new Set(change.clear?.[key]), null);
      if (isDeepStrictEqual(old, full)) continue;
      if (change.versions[key] === undefined && bundledCollections.has(key) && sameInitialRecords(old, full))
        continue;
      if (change.versions[key] !== this.read('version/' + key))
        throw new Problem(409, 'settings_changed', key);
      const configured: string[] = [];
      const portable = walk(full, undefined, new Set(), configured);
      this.put('public/' + key, JSON.stringify(portable));
      this.put('version/' + key, randomUUID());
      if (configured.length) {
        this.put('private/' + key, JSON.stringify(full));
        this.put('configured/' + key, JSON.stringify(configured));
      } else {
        this.db
          .prepare('DELETE FROM settings WHERE name IN (?,?)')
          .run('private/' + key, 'configured/' + key);
      }
      this.put('workspaceRevision', randomUUID());
    }
    return this.view(includeCredentials, device);
  }
  private linkAssets(key: string, value: unknown) {
    const ids = new Set<string>();
    mapAppearanceAssets(value, (ref) => {
      if (!ref.startsWith('server-asset:')) return ref; // Unresolved historical references stay portable.
      const id = ref.slice('server-asset:'.length);
      if (ids.has(id)) return ref;
      const row = this.db.prepare('SELECT mime,name FROM uploads WHERE ready=1 AND id=?').get(id);
      if (
        !row ||
        (!['assetLibrary','groupConversations','roomDetails'].includes(key) && !(/^(image|font)\//i.test(String(row.mime)) || /\.(ttf|otf|woff2?)$/i.test(String(row.name))))
      ) {
        throw new Problem(422, 'settings_asset_unavailable');
      }
      ids.add(id);
      return ref;
    });
    this.db
      .prepare("INSERT OR REPLACE INTO imported_meta VALUES ('assets',?,?)")
      .run('settings/' + key, JSON.stringify([...ids]));
  }
  loadImports(databasePath: string) {
    if (databasePath === ':memory:') return;
    for (const [domain, names] of [
      ['runtime', runtimeKeys],
      ['space', spaceKeys],
      ['collection', collectionKeys],
      ['assetLibrary', ['assetLibrary']],
      ['persona', personaKeys],
    ] as const) {
      const path = join(dirname(databasePath), 'imports', domain + '.json');
      if (!existsSync(path)) continue;
      const source = JSON.parse(this.read('private/imports/' + domain) ?? readFileSync(path, 'utf8'));
      if (domain === 'runtime' && Array.isArray(source.providers)) {
        source.providers = source.providers.map((provider: unknown, index: number) =>
          object(provider)
            ? {
                id: 'imported-provider-' + index,
                name: '线路 ' + (index + 1),
                baseUrl: '',
                model: '',
                ...provider,
              }
            : provider,
        );
      }
      if (domain === 'persona' && Array.isArray(source.personas)) {
        const file = join(dirname(databasePath), 'imports', 'personaMemoryDocContent.json');
        const bodies = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).docs : {};
        for (const persona of source.personas) {
          for (const doc of persona.memory?.referenceDocs ?? []) {
            const body = bodies?.[encodeURIComponent(persona.id) + ':' + encodeURIComponent(doc.id)] ?? doc.content;
            if (typeof body === 'string' && (doc.charCount === undefined || doc.charCount === body.length)) Object.assign(doc, { content: body, contentLoaded: true });
          }
        }
      }
      if (domain !== 'runtime') {
        const mapping = this.db
          .prepare("SELECT data FROM imported_meta WHERE kind='assets' AND id='ids'")
          .get();
        if (mapping) {
          const ids = JSON.parse(String(mapping.data));
          for (const k of names)
            source[k] = mapAppearanceAssets(source[k], (id) =>
              Object.hasOwn(ids, id) ? 'server-asset:' + ids[id] : id,
            );
        }
      }
      const values = Object.fromEntries(
        names.filter((k) => source[k] !== undefined && !this.read('version/' + k)).map((k) => [k, source[k]]),
      );
      this.update({ epoch: this.epoch, versions: {}, values });
      if (domain === 'runtime')
        this.db.prepare('DELETE FROM settings WHERE name=?').run('private/imports/runtime');
    }
  }
}
