import { CollaboratorEditor } from './collaboratorEditor';
import { cached, type Pending, type View } from './cache';
import { upload } from './files';
import { ApiError, Connection } from './transport';
import type { Command, Timeline } from '../../../shared/protocol/chat';
type Body = Command extends infer C ? (C extends Command ? Omit<C, 'epoch' | 'opId'> : never) : never;
export class SyncController {
  readonly profile: CollaboratorEditor;
  view: View | null = null;
  pending: Pending | null = null;
  issue = '';
  busy = false;
  private selected = '';
  private tail = Promise.resolve();
  private closed = false;
  private started = false;
  private stream?: AbortController;
  private attempts = 0;
  private conflict = false;
  private timer?: ReturnType<typeof setTimeout>;
  constructor(
    readonly connection: Connection,
    private updated: () => void,
  ) {
    this.profile = new CollaboratorEditor(connection, () => this.view?.snapshot, updated, () => this.refresh());
  }
  resolveProfile(keepEdits: boolean) {
    const revision = this.view?.snapshot.collaboratorRevision;
    return this.serial(async () => {
      this.profile.resolve(keepEdits, revision);
      await this.profile.flush();
      await this.updateView(true);
      this.updated();
    });
  }
  get scope() {
    return this.connection.device.deviceId;
  }
  get needsChoice() {
    return this.conflict;
  }
  private serial(task: () => Promise<void>) {
    const work = this.tail.then(async () => {
      if (!this.closed) await task();
    });
    this.tail = work.catch(() => {});
    return work;
  }
  async start() {
    this.view = await cached<View>(this.scope, 'view');
    this.selected = this.view?.timeline?.conversationId || '';
    this.pending = await cached<Pending>(this.scope, 'outbox');
    this.updated();
    await this.refresh();
    this.started = true;
    this.reconnect();
  }
  resume() {
    if (this.closed || !this.started) return;
    clearTimeout(this.timer);
    this.stream?.abort();
    void this.refresh();
    this.reconnect();
  }
  close() {
    this.closed = true;
    this.profile.close();
    this.stream?.abort();
    clearTimeout(this.timer);
  }
  private reconnect() {
    if (this.closed) return;
    const controller = new AbortController();
    this.stream = controller;
    this.connection
      .watch(controller.signal, (cursor, collaboratorRevision) => {
        if (this.stream !== controller || this.closed) return;
        this.attempts = 0;
        const snapshot = this.view?.snapshot;
        if (cursor > (snapshot?.cursor ?? -1) || collaboratorRevision !== snapshot?.collaboratorRevision) {
          void this.refresh();
        }
      })
      .catch(() => {})
      .finally(() => {
        if (this.closed || this.stream !== controller) return;
        this.timer = setTimeout(
          () => {
            void this.refresh();
            this.reconnect();
          },
          Math.min(15000, 1000 * 2 ** Math.min(++this.attempts, 4)),
        );
      });
  }
  private async flush() {
    const item = this.pending;
    if (!item || this.conflict) return;
    try {
      for (const entry of item.files ?? []) await upload(this.connection, entry.file, entry.id, () => {});
      const receipt = await this.connection.command(item.command);
      if (item.command.type === 'conversation.create' || item.command.type === 'conversation.fork' || !this.selected)
        this.selected = receipt.conversationId;
      await cached(this.scope, 'outbox', null);
      this.pending = null;
      this.issue = '';
    } catch (e) {
      if (e instanceof ApiError && [409, 422, 404].includes(e.status)) {
        this.conflict = true;
        this.issue = '服务器状态已改变，这次操作仍保留在本机。';
        return;
      }
      throw e;
    }
  }
  private async updateView(force: boolean) {
    const conn = this.connection;
    const previousSnapshot = this.view?.snapshot;
    const knownRevision = previousSnapshot?.collaborator ? previousSnapshot.collaboratorRevision : undefined;
    if (this.view && !force) {
      const changes = await conn.changes(this.view.snapshot.cursor);
      if (
        changes.collaboratorRevision === knownRevision &&
        !changes.changes.length &&
        this.selected === (this.view.timeline?.conversationId || '')
      ) return;
    }
    const snapshot = await conn.snapshot(knownRevision);
    if (snapshot.epoch !== conn.device.epoch) throw new ApiError(409, 'epoch_changed');
    if (knownRevision && snapshot.collaboratorRevision === knownRevision && !snapshot.collaborator) {
      snapshot.collaborator = previousSnapshot?.collaborator;
    }
    const id = snapshot.conversations.some((c) => c.conversationId === this.selected)
      ? this.selected
      : snapshot.conversations[0]?.conversationId;
    const timeline = id ? await conn.timeline(id) : null;
    const previous = this.view?.timeline;
    // Retain already paged-in history only when the new page overlaps the same branch.
    if (timeline?.before && previous?.conversationId === id && previous?.branchId === timeline.branchId && previous?.historyRevision === timeline.historyRevision) {
      const overlap = previous!.messages.findIndex((turn) => turn.versionId === timeline.before);
      if (overlap > 0) {
        timeline.messages = [...previous.messages.slice(0, overlap), ...timeline.messages];
        timeline.before = previous.before;
      }
    }
    const next = { snapshot, timeline };
    if (timeline) await cached(this.scope, 'timeline:' + id, timeline);
    await cached(this.scope, 'view', next);
    this.selected = id || '';
    this.view = next;
  }
  private fail(e: unknown) {
    this.issue =
      e instanceof ApiError && e.status === 401
        ? '设备凭据已失效，请重新登录。'
        : e instanceof ApiError && e.status === 409
          ? '服务端数据已换代，请核对草稿后重新登录。'
          : e instanceof ApiError
            ? e.message
            : '暂时连不上服务端，已保存的对话和待发送操作可以继续查看。';
  }
  refresh(force = false) {
    return this.serial(async () => {
      try {
        const hadProfileEdits = this.profile.pending;
        await this.profile.flush();
        await this.flush();
        await this.updateView(force || hadProfileEdits);
        if (!this.conflict) this.issue = '';
      } catch (e) {
        this.fail(e);
      } finally {
        this.updated();
      }
    });
  }
  choose(id: string) {
    return this.serial(async () => {
      this.selected = id;
      try {
        await this.updateView(true);
      } catch (e) {
        const local = await cached<Timeline>(this.scope, 'timeline:' + id);
        if (local && this.view) this.view = { ...this.view, timeline: local };
        this.fail(e);
      }
      this.updated();
    });
  }
  async submit(body: Body, label: string, files?: Pending['files']) {
    if (this.pending || this.busy) throw Error('请先处理上一项待提交操作');
    this.busy = true;
    this.updated();
    try {
      const item = {
        label,
        files,
        command: { ...body, epoch: this.connection.device.epoch, opId: crypto.randomUUID() } as Command,
      };
      // Put the command on disk before clearing the composer's copy.
      await cached(this.scope, 'outbox', item);
      this.pending = item;
      this.conflict = false;
      await this.refresh(true);
    } finally {
      this.busy = false;
      this.updated();
    }
  }
  async discard() {
    await this.serial(async () => {
      await cached(this.scope, 'outbox', null);
      this.pending = null;
      this.conflict = false;
      this.issue = '';
      this.updated();
    });
  }
  async readHistory(id: string) {
    let page = await this.connection.timeline(id);
    const { head, historyRevision } = page;
    const pages = [page.messages];
    while (page.before) {
      page = await this.connection.timeline(id, page.before, page.branchId);
      if (page.head !== head || page.historyRevision !== historyRevision) throw Error('读取期间会话已更新，请重试');
      pages.push(page.messages);
    }
    return pages.reverse().flat();
  }

  async reveal(id: string, version: string) {
    await this.choose(id);
    while (this.view?.timeline?.conversationId === id && this.view.timeline.before &&
      !this.view.timeline.messages.some(t => t.versionId === version)) {
      await this.earlier();
    }
  }
  async earlier() {
    const requested = this.view?.timeline;
    if (!requested?.before) return;
    await this.serial(async () => {
      const t = this.view?.timeline;
      if (!t?.before || t.conversationId !== requested.conversationId ||
          t.branchId !== requested.branchId || t.before !== requested.before) return;
      const prev = await this.connection.timeline(t.conversationId, t.before, t.branchId);
      if (prev.head !== t.head || prev.historyRevision !== t.historyRevision) throw Error('分支已更新，请刷新');
      this.view = {
        snapshot: this.view!.snapshot,
        timeline: { ...t, before: prev.before, messages: [...prev.messages, ...t.messages] },
      };
      this.updated();
    });
  }
}
