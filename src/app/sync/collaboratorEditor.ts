import {
  mergeCollaborator,
  type CollaboratorConfig,
  type CollaboratorPatch,
} from '../../../shared/protocol/collaborator';
import { cached } from './cache';
import { upload } from './files';
import { ApiError, type Connection } from './transport';
import type { Snapshot } from '../../../shared/protocol/chat';

interface Draft {
  id: string;
  revision: string;
  sending?: CollaboratorPatch;
  edits: CollaboratorPatch;
}

export class CollaboratorEditor {
  private draft: Draft | null;
  private projection?: { base: CollaboratorConfig; draft: Draft; config: CollaboratorConfig };
  private timer?: ReturnType<typeof setTimeout>;
  problem = '';
  conflict = false;
  migrationProblem = '';
  migrationIssue(message: string) {
    if (this.migrationProblem === message) return;
    this.migrationProblem = message;
    this.notify();
  }
  constructor(
    private connection: Connection,
    private snapshot: () => Snapshot | undefined,
    private notify: () => void,
    private refresh: () => Promise<void>,
  ) {
    this.draft = JSON.parse(localStorage.getItem(this.key) || 'null');
  }
  private get key() {
    return 'polaris.profile.' + this.connection.device.deviceId;
  }
  get pending() {
    return !!this.draft;
  }
  private persist(draft: Draft | null) {
    if (draft) localStorage.setItem(this.key, JSON.stringify(draft));
    else localStorage.removeItem(this.key);
    this.draft = draft;
  }
  get config() {
    const config = this.snapshot()?.collaborator;
    if (!config || !this.draft || this.draft.id !== config.id) return config;
    if (this.projection?.base !== config || this.projection.draft !== this.draft) {
      this.projection = {
        base: config,
        draft: this.draft,
        config: mergeCollaborator(mergeCollaborator(config, this.draft.sending ?? {}), this.draft.edits),
      };
    }
    return this.projection.config;
  }
  edit(patch: CollaboratorPatch) {
    const s = this.snapshot();
    if (!s?.collaboratorWritable || !s.collaborator || !s.collaboratorRevision)
      throw Error('请先升级并连接服务端');
    const draft = this.draft ?? { id: s.collaborator.id, revision: s.collaboratorRevision, edits: {} };
    this.persist({ ...draft, edits: mergeCollaborator(draft.edits, patch) });
    this.notify();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.refresh(), 550);
  }
  // All network writes and discard run in the controller's serial queue. Keep an immutable
  // in-flight patch for exact replay after an uncertain response, even if typing continues.
  async flush() {
    if (!this.draft || this.conflict) return;
    const draft = this.draft;
    const patch = draft.sending ?? draft.edits;
    if (!draft.sending) this.persist({ ...draft, sending: patch, edits: {} });
    try {
      const scope = this.connection.device.deviceId;
      const images = [patch.assistantAvatarAssetId, patch.userAvatarAssetId, patch.room?.backgroundAssetId];
      const uploads = new Map<string, File>();
      for (const key of new Set(images)) {
        if (!key) continue;
        const id = key.slice('server-asset:'.length);
        const file = await cached<File>(scope, 'profile-upload:' + id);
        if (file) {
          await upload(this.connection, file, id, () => {});
          uploads.set(id, file);
        }
      }
      const response = await this.connection.request('/v1/collaborator', {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          epoch: this.connection.device.epoch,
          id: draft.id,
          revision: draft.revision,
          patch,
        }),
      });
      const { config, revision } = (await response.json()) as {
        config: CollaboratorConfig;
        revision: string;
      };
      const snapshot = this.snapshot();
      if (snapshot)
        Object.assign(snapshot, {
          collaborator: config,
          collaboratorRevision: revision,
          collaboratorName: config.name,
        });
      const edits = this.draft!.edits;
      this.persist(Object.keys(edits).length ? { id: draft.id, revision, edits } : null);
      this.problem = '';
      for (const [id, file] of uploads) {
        await cached(scope, 'profile-image:' + id, file);
        await cached(scope, 'profile-upload:' + id, null);
      }
      if (this.draft) {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => void this.refresh(), 0);
      }
    } catch (e) {
      this.conflict = e instanceof ApiError && [409, 422, 404, 413].includes(e.status);
      this.problem = this.conflict
        ? '配置未保存，请核对本机修改和服务端版本。'
        : '配置暂存在本机，连接后会重试。';
    }
    this.notify();
  }
  resolve(keepEdits: boolean, shownRevision?: string) {
    const s = this.snapshot();
    if (keepEdits && this.draft) {
      if (!s || !shownRevision || this.draft.id !== s.collaboratorId)
        throw Error('当前协作者已更换，本机修改仍然保留。');
      this.persist({
        id: this.draft.id,
        revision: shownRevision,
        edits: mergeCollaborator(this.draft.sending ?? {}, this.draft.edits),
      });
    } else this.persist(null);
    this.conflict = false;
    this.problem = '';
    this.notify();
  }
  close() {
    clearTimeout(this.timer);
  }
}
