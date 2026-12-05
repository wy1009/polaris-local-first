import { useEffect, useSyncExternalStore } from 'react';
import {
  runtimeKeys,
  roomKeys,
  collectionKeys,
  personaKeys,
  workspaceKeys,
  spaceKeys,
  mapAppearanceAssets,
  type SettingsChange,
  type SettingsValues,
  type Versions,
  type WorkspaceKey,
  type WorkspaceView,
} from '../../../shared/protocol/workspace';
import { useCollectionStore } from '../../stores/collectionStore';
import { usePersonaStore } from '../../stores/personaStore';
import { createPersonaTemplate } from '../../config/persona/personaBuilder';
import {
  buildWorkspaceReferenceDocContentPayload,
  restoreWorkspaceReferenceDocContent,
  loadWorkspaceReferenceDocsContent,
} from '../../stores/workspaceReferenceDocContentPersistence';
import {
  buildPersonaMemoryDocContentPayload,
  restorePersonaMemoryDocContent,
  loadPersonaMemoryReferenceDocsContent,
} from '../../stores/personaMemoryReferenceDocPersistence';
import type { Persona, WorkspaceReferenceDoc } from '../../types/domain';
import { useRuntimeStore } from '../../stores/runtimeStore';
import { normalizeRuntimePayload } from '../../stores/runtimeStorePersistence';
import { useSpaceStore } from '../../stores/spaceStore';
import { serializePersistedSpaceState, migratePersistedSpaceState } from '../../stores/spaceStorePersistence';
import {
  getAssetBlob,
  getAssetMeta,
  getAssetPreviewBlob,
  listActiveAssetMetaEntries,
  listActiveAssetPreviewKeys,
} from '../../infrastructure/assetStore';
import { upload, uploadStagedProfileImage } from './files';
import { cached } from './cache';
import { ApiError } from './transport';
import { refreshServerCapabilities, useServerChat } from './session';
import type { SyncController } from './controller';

import { matchesSavedStarterSettings } from './starterSettingsConflict';
import { atPath, filled, sameDestination, withPath, WorkspaceCredentialFields } from './workspaceCredentialFields';
import { assetLibrary, type AssetEntry } from './nativeAssets';
import { nativeRooms, type NativeRooms } from './nativeRooms';

const keys = workspaceKeys;
const equal = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
function capture(initial = false): SettingsValues {
  const rt = initial ? useRuntimeStore.getInitialState() : useRuntimeStore.getState();
  const sp = serializePersistedSpaceState(
    initial ? useSpaceStore.getInitialState() : useSpaceStore.getState(),
  );
  const collection = initial ? useCollectionStore.getInitialState() : useCollectionStore.getState();
  const persona = initial ? usePersonaStore.getInitialState() : usePersonaStore.getState();
  return Object.fromEntries([
    ['assetLibrary', initial ? [] : assetLibrary.getState().entries],
    ...roomKeys.map((k) => [k, (initial ? nativeRooms.getInitialState() : nativeRooms.getState())[k]]),
    ...collectionKeys.map((k) => [k, collection[k]]),
    ...personaKeys.map((k) => [k, persona[k]]),
    ...runtimeKeys.map((k) => [k, rt[k]]),
    ...spaceKeys.map((k) => [k, sp[k]]),
  ]);
}

type Edit = { version?: string; value: unknown; clear?: string[] };
type Journal = Partial<Record<WorkspaceKey, Edit>>;
let current: WorkspaceSync | undefined;
let counter = 0;
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};
function notify() {
  counter++;
  for (const fn of listeners) fn();
}
export function useWorkspaceSettings() {
  useSyncExternalStore(subscribe, () => counter);
  return current;
}
export function applyingWorkspaceSettings() {
  return current?.applying === true;
}
export class WorkspaceSync {
  view?: WorkspaceView;
  issue = '';
  conflict = false;
  applying = false;
  private edits: Journal = {};
  private fields = new WorkspaceCredentialFields();
  private journalReady: Promise<void>;
  private writing: Promise<void> = Promise.resolve();
  private confirmed: Versions;
  private busy = false;
  private closed = false;
  private timer?: ReturnType<typeof setTimeout>;
  private seeded = false;
  private get storageKey() {
    return 'polaris.workspace.' + this.service.scope;
  }
  constructor(private service: SyncController) {
    this.journalReady = cached<Journal>(service.scope, 'workspace-edits').then((saved) => {
      this.edits = { ...saved, ...this.edits };
    });
    this.confirmed = JSON.parse(localStorage.getItem(this.storageKey + '.versions') || '{}');
  }
  get pending() {
    return Object.keys(this.edits).length > 0;
  }
  private persist() {
    this.writing = this.writing
      .catch(() => {})
      .then(async () => {
        await this.journalReady;
        await cached(this.service.scope, 'workspace-edits', this.pending ? this.edits : null);
      });
    void this.writing.catch(() => {
      this.issue = '本机未能保存待同步设置。';
      notify();
    });
  }
  edit(key: WorkspaceKey, value: unknown, clear?: string[], explicit?: { path: string; text: string }) {
    // Capture a newly edited body before native persistence clears its staged contents.
    if (key === 'workspaceReferenceDocs') {
      const docs = value as WorkspaceReferenceDoc[];
      value = restoreWorkspaceReferenceDocContent(docs, buildWorkspaceReferenceDocContentPayload(docs));
    }
    if (key === 'personas') {
      const rows = value as Persona[];
      value = restorePersonaMemoryDocContent(rows, buildPersonaMemoryDocContentPayload(rows));
    }
    const existing = this.edits[key];
    value = this.fields.forSave(key, value, this.view, existing?.value);
    if (explicit) value = withPath(value, explicit.path, explicit.text);
    const clearCandidates = this.view?.credentialsOnDevice ? this.view.configured[key] : existing?.clear;
    this.edits[key] = {
      version: existing ? existing.version : (this.view?.versions ?? this.confirmed)[key],
      value,
      clear: clear ?? clearCandidates?.filter((path) => !filled(atPath(value, path))),
    };
    this.persist();
    this.schedule();
    notify();
  }
  private schedule(delay = 750) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.sync(), delay);
  }
  private project(remote: WorkspaceView, acknowledged: WorkspaceKey[] = [], sent: SettingsValues = {}) {
    const previous = this.view;
    this.view = remote;
    this.confirmed = remote.versions;
    localStorage.setItem(this.storageKey + '.versions', JSON.stringify(remote.versions));
    const accessChanged = !!previous?.credentialsOnDevice !== !!remote.credentialsOnDevice;
    this.fields.receive(remote, previous, sent);
    const settled = (['roomProjects', 'projectFiles'] as const).filter(key => {
      const edit = this.edits[key];
      return edit && edit.version !== remote.versions[key] &&
        matchesSavedStarterSettings(key, edit.value, remote.values[key]);
    });
    if (settled.length) {
      for (const key of settled) delete this.edits[key];
      acknowledged = [...acknowledged, ...settled];
      if (!keys.some(key => this.edits[key] && this.edits[key]!.version !== remote.versions[key])) this.conflict = false;
      this.persist();
    }
    const changed = keys.filter(
      (k) =>
        !this.edits[k] &&
        ((accessChanged && !!remote.versions[k]) ||
          acknowledged.includes(k) ||
          remote.versions[k] !== previous?.versions[k]),
    );
    if (changed.includes('voiceGeneration')) void refreshServerCapabilities(this.service);
    this.applying = true;
    try {
      if (changed.includes('assetLibrary'))
        assetLibrary.setState({
          hydrated: true,
          entries: (remote.values.assetLibrary as AssetEntry[]) ?? [],
        });
      const rooms = roomKeys.filter((k) => changed.includes(k) && remote.values[k] !== undefined);
      if (rooms.length)
        nativeRooms.setState(
          Object.fromEntries(rooms.map((k) => [k, remote.values[k]])) as Partial<NativeRooms>,
        );
      const collection = collectionKeys.filter((k) => changed.includes(k) && remote.values[k] !== undefined);
      if (collection.length)
        useCollectionStore.setState(Object.fromEntries(collection.map((k) => [k, remote.values[k]])));
      const persona = personaKeys.filter((k) => changed.includes(k) && remote.values[k] !== undefined);
      if (persona.length)
        usePersonaStore.setState(
          Object.fromEntries(
            persona.map((k) => [
              k,
              k === 'personas'
                ? (remote.values.personas as Persona[]).map((row) => createPersonaTemplate(row))
                : remote.values[k],
            ]),
          ),
        );
      for (const k of persona) this.fields.recordDefaults(k, remote, usePersonaStore.getState()[k]);
      const rt = runtimeKeys.filter((k) => changed.includes(k));
      if (rt.length) {
        const next = normalizeRuntimePayload({
          ...useRuntimeStore.getState(),
          ...Object.fromEntries(rt.map((k) => [k, remote.values[k]])),
        });
        useRuntimeStore.setState(Object.fromEntries(rt.map((k) => [k, next[k]])));
      }
      for (const k of rt) this.fields.recordDefaults(k, remote, useRuntimeStore.getState()[k]);
      const sp = spaceKeys.filter((k) => changed.includes(k));
      if (sp.length) {
        const next = migratePersistedSpaceState({
          ...serializePersistedSpaceState(useSpaceStore.getState()),
          ...Object.fromEntries(sp.map((k) => [k, remote.values[k]])),
        });
        useSpaceStore.setState(Object.fromEntries(sp.map((k) => [k, next[k]])));
        for (const k of sp) this.fields.recordDefaults(k, remote, next[k]);
      }
    } finally {
      this.applying = false;
    }
  }
  private async seed(remote: WorkspaceView) {
    if (this.seeded || localStorage.getItem(this.storageKey + '.native-data-seeded-v2')) return;
    const local = capture(),
      defaults = capture(true);
    if (!remote.versions.assetLibrary && !this.edits.assetLibrary) {
      const [metas, previews] = await Promise.all([
        listActiveAssetMetaEntries(),
        listActiveAssetPreviewKeys(),
      ]);
      const previewIds = new Set(previews);
      local.assetLibrary = metas.map(({ value }) => ({
        ...value,
        assetId: value.id,
        ...(previewIds.has(value.id) && { previewAssetId: 'native-preview:' + value.id }),
      }));
    }
    if (remote.values.personas === undefined && !this.edits.personas) {
      const registry = usePersonaStore.getState().personas;
      const profile = this.service.view?.snapshot.collaborator;
      if (!profile) throw Error('等待服务端协作者资料');
      const previous = registry.find((p) => p.id === profile.id);
      local.personas = [
        createPersonaTemplate({
          ...previous,
          ...profile,
          memory: { ...previous?.memory, ...profile.memory },
          advanced: { ...previous?.advanced, ...profile.advanced },
        }),
        ...registry.filter((p) => p.id !== profile.id),
      ];
      local.activeCollaboratorId = profile.id;
    }
    for (const k of keys) {
      if (!this.edits[k] && remote.values[k] === undefined && !equal(local[k], defaults[k]))
        this.edit(k, local[k]);
    }
    if (this.edits.providers && !remote.versions.activeProviderId && !this.edits.activeProviderId)
      this.edit('activeProviderId', local.activeProviderId);
    if (remote.values.providers && !this.edits.providers) {
      const providers = remote.values.providers as { id: string }[];
      const added = useRuntimeStore
        .getState()
        .providers.filter((p) => p.baseUrl && !providers.some((r) => r.id === p.id));
      if (added.length) this.edit('providers', [...providers, ...added]);
    }
    this.seeded = true;
    this.persist();
    void this.writing
      .then(() => localStorage.setItem(this.storageKey + '.native-data-seeded-v2', '1'))
      .catch(() => {});
  }
  private async assets(value: unknown) {
    const mapping = new Map<string, string>();
    const serverRefs = new Set<string>();
    mapAppearanceAssets(value, (id) => {
      if (id.startsWith('server-asset:')) serverRefs.add(id.slice('server-asset:'.length));
      else mapping.set(id, '');
      return id;
    });
    for (const id of serverRefs) await uploadStagedProfileImage(this.service.connection,id);
    for (const id of mapping.keys()) {
      const key = 'workspace-asset:' + id;
      const saved = await cached<string>(this.service.scope, key);
      if (saved) {
        mapping.set(id, saved);
        continue;
      }
      const preview = id.startsWith('native-preview:');
      const localId = preview ? id.slice('native-preview:'.length) : id;
      const [blob, meta] = await Promise.all([
        preview ? getAssetPreviewBlob(localId) : getAssetBlob(localId),
        getAssetMeta(localId),
      ]);
      if (!blob || !meta) throw Error('找不到设置引用的本机图片或字体，请重新选择文件。');
      const remote =
        'server-asset:' +
        (await upload(
          this.service.connection,
          new File([blob], meta.name, { type: blob.type || meta.mimeType }),
          crypto.randomUUID(),
          () => {},
        ));
      await cached(this.service.scope, key, remote);
      mapping.set(id, remote);
    }
    return mapAppearanceAssets(value, (id) => mapping.get(id) ?? id);
  }
  field(key: WorkspaceKey, path: string, local: string | undefined) {
    const edit = this.edits[key];
    const remote = this.view;
    const saved = remote?.configured[key]?.includes(path) === true;
    if (edit?.clear?.includes(path)) return { configured: false, value: '' };
    if (!saved || remote?.credentialsOnDevice) return { configured: saved, value: local ?? '' };
    const own = this.fields.value(key, path);
    const pending = atPath(edit?.value, path);
    const configured = !edit || sameDestination(remote.values[key], edit.value, path, edit.clear);
    if (typeof pending === 'string' && pending && (configured || pending !== own)) {
      return { configured, value: pending };
    }
    return { configured, value: configured ? own ?? '' : '' };
  }

  setField(key: WorkspaceKey, path: string, value: string) {
    const edit = this.edits[key];
    if (!edit && !this.view?.configured[key]?.includes(path)) return;
    if (!value) this.fields.forget(key, path);
    const clear = new Set(edit?.clear);
    if (value) clear.delete(path);
    else clear.add(path);
    if (edit && value && filled(atPath(edit.value, path)) && !edit.clear?.includes(path)) return;
    this.edit(key, edit?.value ?? capture()[key], [...clear], { path, text: value });
  }
  get searchKeySaved() {
    return this.view?.configured.search?.includes('/apiKey') === true;
  }
  get searchPending() {
    return !!this.edits.search;
  }
  hasKey(providerId: string) {
    return (
      this.view?.configured.providers?.includes('/' + encodeURIComponent(providerId) + '/apiKey') === true
    );
  }
  hasMcpCredential(id: string, field: 'headers' | 'url') {
    return this.view?.configured.mcpServers?.includes('/' + encodeURIComponent(id) + '/' + field) === true;
  }
  clearMcpHeaders(id: string) {
    const rows = useRuntimeStore.getState().mcpServers;
    this.edit('mcpServers', rows, [
      ...(this.edits.mcpServers?.clear ?? []),
      '/' + encodeURIComponent(id) + '/headers',
    ]);
  }
  async setDeviceCredentials(enabled: boolean, admin: string) {
    if (this.pending || this.busy) throw Error('正在同步，请稍后再试。');
    this.busy = true;
    try {
      const response = await this.service.connection.request('/v1/settings/device-credentials', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(enabled && { 'X-Polaris-Admin': admin }) },
        body: JSON.stringify({ enabled }),
      });
      const remote = (await response.json()) as WorkspaceView;
      if (!this.closed) this.project(remote);
    } finally {
      this.busy = false;
      notify();
    }
  }
  async importBackup(file: File) {
    const base = this.view;
    if (!base) throw Error('请先等本机设置同步完成。');
    const { readBackupSettings } = await import('./workspaceImport');
    const values = await readBackupSettings(file, this.service);
    const imported = Object.keys(values) as WorkspaceKey[];
    if (this.closed || imported.some((k) => this.edits[k] || this.view?.versions[k] !== base.versions[k]))
      throw Error('读取备份期间设置发生变化，请重新选择文件。');
    // Imported blank secrets preserve the server value for the same route.
    for (const k of keys) if (values[k] !== undefined) this.edit(k, values[k], []);
    this.schedule(0);
    return Object.keys(values).length;
  }
  async sync() {
    if (this.busy || this.closed) return;
    this.busy = true;
    const conn = this.service.connection;
    try {
      await this.journalReady;
      if (this.closed) return;
      const result = await conn.request(
        '/v1/settings' + (this.view ? '?known=' + encodeURIComponent(this.view.revision) : ''),
      );
      if (this.closed) return;
      if (result.status !== 204) {
        const remote: WorkspaceView = await result.json();
        if (this.closed) return;
        if (remote.epoch !== conn.device.epoch) throw Error('服务端数据已换代，请重新登录。');
        if (!this.view) {
          this.view = remote;
          try {
            await this.seed(remote);
          } finally {
            this.view = undefined;
          }
        }
        this.project(remote);
      }
      if (this.conflict || !this.pending) {
        if (!this.conflict) this.issue = '';
        return;
      }
      await this.writing;
      const sending = { ...this.edits };
      const change: SettingsChange = { epoch: conn.device.epoch, versions: {}, values: {}, clear: {} };
      for (const k of keys) {
        const edit = sending[k];
        if (!edit) continue;
        change.versions[k] = edit.version;
        let value = edit.value;
        if (k === 'personas') value = await loadPersonaMemoryReferenceDocsContent(value as Persona[]);
        if (k === 'workspaceReferenceDocs')
          value = await loadWorkspaceReferenceDocsContent(value as WorkspaceReferenceDoc[]);
        change.values[k] =
          spaceKeys.some((s) => s === k) ||
          k === 'personas' ||
          k === 'imageCards' ||
          k === 'assetLibrary' ||
          roomKeys.some((r) => r === k)
            ? await this.assets(value)
            : value;
        if (edit.clear) change.clear![k] = edit.clear;
      }
      const response = await conn.request('/v1/settings', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(change),
      });
      const ack: WorkspaceView = await response.json();
      if (this.closed) return;
      for (const k of keys) {
        if (!sending[k]) continue;
        if (this.edits[k] === sending[k]) delete this.edits[k];
        else if (this.edits[k]) this.edits[k]!.version = ack.versions[k];
      }
      this.persist();
      this.project(ack, Object.keys(sending) as WorkspaceKey[], change.values);
      this.issue = '';
      if (this.pending) this.schedule();
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        this.conflict = true;
        try {
          const latest = (await (await conn.request('/v1/settings')).json()) as WorkspaceView;
          if (!this.closed && latest.epoch === conn.device.epoch) this.project(latest);
        } catch {
          /* The next poll can refresh the conflict version. */
        }
        if (!this.conflict) {
          this.issue = '';
          if (this.pending) this.schedule(0);
          return;
        }
      }
      this.issue = this.conflict
        ? '其他设备已修改设置。本机改动已保留。'
        : error instanceof ApiError && error.status === 404
          ? '当前服务端尚未支持全局设置同步。'
          : error instanceof TypeError
            ? '暂时连不上服务端，设置保留在本机。'
            : String(error instanceof Error ? error.message : error);
    } finally {
      this.busy = false;
      notify();
    }
  }
  resolve(keep: boolean) {
    if (!this.view) return;
    if (keep) {
      for (const key of keys) if (this.edits[key]) this.edits[key]!.version = this.view.versions[key];
    } else {
      const remote = this.view;
      const discarded = Object.keys(this.edits) as WorkspaceKey[];
      this.edits = {};
      this.project(remote, discarded);
    }
    this.persist();
    this.conflict = false;
    this.issue = '';
    this.schedule(0);
    notify();
  }
  start() {
    const watchAssets = assetLibrary.subscribe(({ entries }) => {
      if (!this.applying) this.edit('assetLibrary', entries);
    });
    const watchRooms = nativeRooms.subscribe((next, previous) => {
      if (!this.applying) for (const k of roomKeys) if (next[k] !== previous[k]) this.edit(k, next[k]);
    });
    const watchCollection = useCollectionStore.subscribe((next, prev) => {
      if (!this.applying)
        for (const key of collectionKeys) if (next[key] !== prev[key]) this.edit(key, next[key]);
    });
    const watchPersona = usePersonaStore.subscribe((next, prev) => {
      if (!this.applying)
        for (const key of personaKeys) if (next[key] !== prev[key]) this.edit(key, next[key]);
    });
    const watchRuntime = useRuntimeStore.subscribe((next, prev) => {
      if (this.applying) return;
      for (const k of runtimeKeys) if (next[k] !== prev[k]) this.edit(k, next[k]);
    });
    const watchSpace = useSpaceStore.subscribe((next, prev) => {
      if (this.applying || next.activeThemePreview || spaceKeys.every((k) => next[k] === prev[k])) return;
      const before = serializePersistedSpaceState(prev),
        after = serializePersistedSpaceState(next);
      for (const k of spaceKeys) if (!equal(before[k], after[k])) this.edit(k, after[k]);
    });
    const refresh = () => {
      if (!document.hidden) void this.sync();
    };
    const interval = setInterval(refresh, 4000);
    window.addEventListener('online', refresh);
    document.addEventListener('visibilitychange', refresh);
    void this.sync();
    return () => {
      this.closed = true;
      clearInterval(interval);
      clearTimeout(this.timer);
      watchSpace();
      watchCollection();
      watchRooms();
      watchAssets();
      watchPersona();
      watchRuntime();
      window.removeEventListener('online', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }
}
export function useWorkspaceSettingsSync(ready: boolean) {
  const service = useServerChat();
  useEffect(() => {
    if (!ready || !service) return;
    const sync = new WorkspaceSync(service);
    current = sync;
    notify();
    const stop = sync.start();
    return () => {
      stop();
      if (current === sync) current = undefined;
      notify();
    };
  }, [service, ready]);
}
