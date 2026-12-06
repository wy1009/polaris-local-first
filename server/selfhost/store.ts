import { repairImportedSpeech } from './fileCatalog.js';
import { BarkNotifications, barkSchema, type BarkRule } from './bark.js';
import { addVersionChoices, eraseMessage } from './messageActions.js';
import { legacyRuleRows } from './schedules.js';
import type { PolarisTriggerRule } from '../../src/types/domain/companion.js';
import { mapAppearanceAssets } from '../../shared/protocol/workspace.js';
import { WorkspaceSettings } from './workspace.js';
import type { SettingsChange } from '../../shared/protocol/workspace.js';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Asset, AudioTranscript, Command, Receipt, ToolReceipt, Turn } from '../../shared/protocol/chat.js';
import { stageLegacyEntryMemories, collaboratorConfig, importedCollaborator, profileImageIds, storedOverrides } from './collaborator.js';

import { mergeCollaborator, safeImportedFields, type CollaboratorConfig, type CollaboratorPatch } from '../../shared/protocol/collaborator.js';
import { isDeepStrictEqual } from 'node:util';

export class Problem extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly current?: unknown,
  ) {
    super(code);
  }
}
type Branch = { branchId: string; head: string | null };
export interface Run {
  id: string;
  conversationId: string;
  branchId: string;
  input: string;
  status: string;
}
const hash = (value: string) => createHash('sha256').update(value).digest('hex');

export class Store {
  readonly updates = new Set<() => void>();
  onScheduledRun?: (runId: string, room: string) => void;
  private dirty = false;
  readonly db: DatabaseSync;
  readonly epoch: string;
  readonly workspace: WorkspaceSettings;
  readonly bark: BarkNotifications;
  private readonly importedPersona: Record<string, unknown>;
  constructor(path: string) {
    this.importedPersona = importedCollaborator(path);
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
    const { user_version: v } = this.db.prepare('PRAGMA user_version').get()!;
    if (![0, 1, 2, 3, 4].includes(Number(v))) throw new Error('Unsupported database version');
    this.atomic(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, digest TEXT NOT NULL UNIQUE);
        DROP TABLE IF EXISTS pairing;
        CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, selected TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY, conversationId TEXT NOT NULL REFERENCES conversations(id));
        CREATE TABLE IF NOT EXISTS versions (versionId TEXT PRIMARY KEY, messageId TEXT NOT NULL REFERENCES messages(id),
          parentId TEXT REFERENCES versions(versionId), role TEXT NOT NULL CHECK(role IN ('user','assistant')), text TEXT NOT NULL, createdAt INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS branches (branchId TEXT PRIMARY KEY, conversationId TEXT NOT NULL REFERENCES conversations(id),
          head TEXT REFERENCES versions(versionId));
        CREATE INDEX IF NOT EXISTS conversation_branches ON branches(conversationId);
        CREATE TABLE IF NOT EXISTS operations (opId TEXT PRIMARY KEY, digest TEXT NOT NULL, receipt TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS changes (cursor INTEGER PRIMARY KEY AUTOINCREMENT, conversationId TEXT NOT NULL REFERENCES conversations(id));
        CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, conversationId TEXT NOT NULL REFERENCES conversations(id),
          branchId TEXT NOT NULL REFERENCES branches(branchId), input TEXT NOT NULL REFERENCES versions(versionId),
          status TEXT NOT NULL, leaseUntil INTEGER, error TEXT);
        CREATE INDEX IF NOT EXISTS run_status ON runs(status);
        CREATE INDEX IF NOT EXISTS run_branch_input ON runs(branchId,input);
        CREATE TABLE IF NOT EXISTS weixin_turns (eventId TEXT PRIMARY KEY, runId TEXT UNIQUE NOT NULL REFERENCES runs(id), replyVersion TEXT REFERENCES versions(versionId));
        CREATE TABLE IF NOT EXISTS owner_direct_runs (id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE);
        CREATE TABLE IF NOT EXISTS titles (conversationId TEXT PRIMARY KEY REFERENCES conversations(id), title TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS run_thinking (id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE, thinkingText TEXT NOT NULL);
        CREATE TRIGGER IF NOT EXISTS clear_run_thinking AFTER UPDATE OF status ON runs
          WHEN OLD.status='running' AND NEW.status!='running' BEGIN DELETE FROM run_thinking WHERE id=NEW.id; END;
        CREATE TABLE IF NOT EXISTS run_progress (id TEXT PRIMARY KEY REFERENCES runs(id), partial TEXT NOT NULL DEFAULT '');
        CREATE TABLE IF NOT EXISTS replacement (id TEXT PRIMARY KEY REFERENCES runs(id), messageId TEXT NOT NULL REFERENCES messages(id));
        CREATE TABLE IF NOT EXISTS uploads (id TEXT PRIMARY KEY,name TEXT NOT NULL,mime TEXT NOT NULL,size INTEGER NOT NULL,sha256 TEXT NOT NULL,ready INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS version_assets (versionId TEXT NOT NULL REFERENCES versions(versionId),position INTEGER NOT NULL,assetId TEXT NOT NULL REFERENCES uploads(id),PRIMARY KEY(versionId,position));
        CREATE TABLE IF NOT EXISTS removed (messageId TEXT PRIMARY KEY REFERENCES messages(id));
        CREATE INDEX IF NOT EXISTS versions_message ON versions(messageId);
        CREATE INDEX IF NOT EXISTS versions_parent ON versions(parentId);
        CREATE TABLE IF NOT EXISTS source_refs (messageId TEXT PRIMARY KEY REFERENCES messages(id),source TEXT NOT NULL,session TEXT NOT NULL,mid TEXT NOT NULL, UNIQUE(source,session,mid));
        CREATE TABLE IF NOT EXISTS memory_excluded_rooms (conversationId TEXT PRIMARY KEY REFERENCES conversations(id));
        CREATE TABLE IF NOT EXISTS memory_dirty (conversationId TEXT PRIMARY KEY REFERENCES conversations(id),generation TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS run_tool_receipts (runId TEXT NOT NULL REFERENCES runs(id), receiptId TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(runId,receiptId));
        CREATE TABLE IF NOT EXISTS run_tools (id TEXT NOT NULL REFERENCES runs(id),callId TEXT NOT NULL,name TEXT NOT NULL,status TEXT NOT NULL,PRIMARY KEY(id,callId));
        CREATE TABLE IF NOT EXISTS imported_meta (kind TEXT NOT NULL,id TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(kind,id));
        CREATE TABLE IF NOT EXISTS speech_jobs (versionId TEXT PRIMARY KEY REFERENCES versions(versionId), text TEXT NOT NULL, status TEXT NOT NULL, attempt TEXT);
        CREATE TABLE IF NOT EXISTS conversation_state (conversationId TEXT PRIMARY KEY REFERENCES conversations(id), pinnedAt INTEGER, deleted INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS qq_peers (
      account TEXT NOT NULL, scope TEXT NOT NULL, peer TEXT NOT NULL, label TEXT NOT NULL,
      PRIMARY KEY(account,scope,peer));
      CREATE TABLE IF NOT EXISTS qq_jobs (id TEXT PRIMARY KEY, account TEXT NOT NULL, room TEXT NOT NULL,
        scope TEXT NOT NULL, peer TEXT NOT NULL, msg TEXT, body TEXT, run TEXT, part INTEGER NOT NULL DEFAULT 0,
        tries INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL, expires INTEGER NOT NULL, done INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS qq_pending ON qq_jobs(account,done,due);
        PRAGMA user_version=4;`);
      if (!this.db.prepare('PRAGMA table_info(qq_jobs)').all().some(column => column.name === 'voicePart'))
        this.db.exec('ALTER TABLE qq_jobs ADD COLUMN voicePart INTEGER');
      // Remove legacy proactive column and index from qq_peers
      if (this.db.prepare('PRAGMA table_info(qq_peers)').all().some(column => column.name === 'proactive')) {
        this.db.exec('DROP INDEX IF EXISTS qq_proactive');
        this.db.exec('ALTER TABLE qq_peers DROP COLUMN proactive');
      }
      this.db.prepare("INSERT OR IGNORE INTO settings VALUES ('epoch',?)").run(randomUUID());
      this.db.exec(barkSchema);
      repairImportedSpeech(this.db);
      stageLegacyEntryMemories(this.db, this.importedPersona);
    });
    this.epoch = String(this.db.prepare("SELECT value FROM settings WHERE name='epoch'").get()!.value);
    this.bark = new BarkNotifications(this.db);
    this.workspace = new WorkspaceSettings(this.db, this.epoch);
    this.atomic(() => {
      const seeded = this.workspace.has('personas');
      this.workspace.loadImports(path);
      this.importNativeRoomData();
      if (!seeded && this.workspace.has('personas')) {
        const legacy = this.collaborator().config;
        this.mirrorProfile(legacy.id, legacy);
      }
    });
  }
  private atomic<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      if (this.dirty) {
        this.dirty = false;
        queueMicrotask(() => {
          for (const cb of this.updates) cb();
        });
      }
      return result;
    } catch (error) {
      this.dirty = false;
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  seedMcpServer(server: import('../../src/types/domain/runtime.js').McpServerConfig) {
    this.atomic(() => {
      const marker = 'seeded-mcp/' + server.id;
      if (this.db.prepare('SELECT 1 FROM settings WHERE name=?').get(marker)) return;
      const saved = this.workspace.value('mcpServers');
      const servers = Array.isArray(saved) ? saved : [];
      if (!servers.some(row => row.id === server.id || row.url === server.url)) {
        this.workspace.replace('mcpServers', [...servers, server]);
      }
      this.db.prepare('INSERT INTO settings VALUES (?,?)').run(marker, '1');
    });
  }
  notificationRules(): BarkRule[] {
    return this.workspace.value('triggerRules') as BarkRule[] | undefined ?? this.collaborator().config.rules ?? [];
  }
  updateWorkspace(change: SettingsChange, includeCredentials = false, device?: string) {
    return this.atomic(() => {
      const previous = change.values.triggerRules ? this.notificationRules() : undefined;
      const result = this.workspace.update(change, includeCredentials, device);
      if (previous) this.bark.syncRules(previous, this.notificationRules(), device);
      if (change.values.personas) {
        const primary = this.collaborator().config.id;
        const row = this.workspace.persona(primary);
        if (row) {
          // Older clients read this compatibility projection. Secrets stay in the workspace vault.
          const { compiledPrompt, ...fields } = safeImportedFields(row);
          const put = this.db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)');
          if (compiledPrompt !== undefined) put.run('persona', compiledPrompt);
          put.run('collaboratorOverrides', JSON.stringify(mergeCollaborator(storedOverrides(this.db), fields)));
          this.dirty = true;
        }
      }
      return result;
    });
  }
  issueDevice() {
    const id = randomUUID(), token = randomBytes(32).toString('base64url');
    this.db.prepare('INSERT INTO devices VALUES (?,?)').run(id, hash(token));
    return { deviceId: id, token, epoch: this.epoch };
  }
  logout(token: string) {
    const id = this.deviceForToken(token);
    if (id) this.revoke(id);
  }
  authenticated(token: string) {
    return this.deviceForToken(token) !== undefined;
  }
  deviceForToken(token: string) {
    return this.db.prepare('SELECT id FROM devices WHERE digest=?').get(hash(token))?.id as string | undefined;
  }
  revoke(id: string) {
    this.atomic(() => {
      this.workspace.setDeviceAccess(id, false);
      this.db.prepare('DELETE FROM devices WHERE id=?').run(id);
    });
    for (const cb of this.updates) cb();
  }
  private active(id: string): Branch {
    const row = this.db
      .prepare(
        'SELECT branchId,head FROM branches JOIN conversations ON selected=branchId WHERE conversations.id=? AND NOT EXISTS (SELECT 1 FROM conversation_state WHERE conversationId=conversations.id AND deleted=1)',
      )
      .get(id);
    if (!row) throw new Problem(404, 'conversation_not_found');
    return row as Branch;
  }
  history(head: string | null): Turn[] {
    return this.db
      .prepare(
        `WITH RECURSIVE path(versionId,depth) AS (
      SELECT ?,0 UNION ALL SELECT v.parentId, path.depth+1 FROM versions v JOIN path USING(versionId) WHERE v.parentId IS NOT NULL
    ) SELECT v.* FROM path JOIN versions v USING(versionId) ORDER BY depth DESC`,
      )
      .all(head) as unknown as Turn[];
  }
  private turnReader(includeToolReceipts = false) {
    const assets = this.db
      .prepare(`SELECT u.id,name,mime,size,sha256 FROM version_assets va JOIN uploads u ON u.id=assetId
      WHERE versionId=? AND ready=1 ORDER BY position`);
    const speech = this.db.prepare('SELECT status,text FROM speech_jobs WHERE versionId=?');
    // Tool receipts are presentation data, excluded from model and recall history.
    const receipts = includeToolReceipts ? "json_extract(data,'$.toolReceipts')" : 'NULL';
    const metadata = this.db.prepare(`SELECT ${receipts} AS receipts, json_extract(data,'$.cardReference') AS card, json_remove(data,'$.toolReceipts') AS native, json_extract(data,'$.thinkingText') AS thinkingText, json_extract(data,'$.origin') AS origin FROM imported_meta WHERE kind='version' AND id=?`);
    const voiceCall = this.db.prepare(`SELECT json_extract(r.value,'$.callId') AS id FROM imported_meta m, json_each(m.data,'$.toolReceipts') r
      WHERE m.kind='version' AND m.id=? AND json_extract(r.value,'$.name') IN ('send_voice','generateVoice')
      AND json_extract(r.value,'$.status')='executed' LIMIT 1`);
    return (row: Turn) => {
      const meta = metadata.get(row.versionId);
      if (typeof meta?.native === 'string') row.native = JSON.parse(meta.native);
      if (typeof meta?.receipts === 'string') row.toolReceipts = JSON.parse(meta.receipts);
      const ref = meta?.card;
      if (typeof meta?.thinkingText === 'string') row.thinkingText = meta.thinkingText;
      if (meta?.origin === 'trigger-runtime') row.origin = 'trigger-runtime';
      if (typeof ref === 'string') row.cardReference = JSON.parse(ref);
      row.assets = assets.all(row.versionId) as unknown as Asset[];
      const attachments = row.native?.attachments;
      if (Array.isArray(attachments)) {
        for (const asset of row.assets) {
          if (!asset.mime.startsWith('audio/')) continue;
          const entry = attachments.find(a => a?.assetId === 'server-asset:' + asset.id);
          const transcript: AudioTranscript | undefined = entry?.transcript;
          if (typeof transcript?.text !== 'string' || !transcript.text.trim()) continue;
          if (row.role === 'user' ? transcript.kind !== 'received' : !['sent', 'readAloud'].includes(transcript.kind)) continue;
          asset.transcript = { ...transcript, replacesBody: transcript.replacesBody === true && row.text === transcript.text };
        }
      }
      const job = speech.get(row.versionId);
      row.speech = job?.status as Turn['speech'];
      // finishSpeech appends the produced MP3 to the immutable version after its other files.
      const recording = row.assets.at(-1);
      if (row.speech === 'done' &&
          recording?.mime === 'audio/mpeg' && recording.name === '语音.mp3') {
        const script = String(job!.text);
        const spoken = script.trim();
        // Old manual read-aloud jobs always used the reply body. New agent jobs
        // retain their origin even if their script matches the reply verbatim.
        const call = voiceCall.get(row.versionId);
        const sent = row.native?.sentVoice === true || script !== row.text || Boolean(call);
        recording.transcript = { text: script, kind: sent ? 'sent' : 'readAloud', replacesBody: false,
          ...(typeof call?.id === 'string' && { callId: call.id }) };
        if (!includeToolReceipts || row.native?.voiceCache) return row;
        row.native = { ...row.native, voiceCache: {
          assetId: 'server-asset:' + recording.id, name: recording.name, mimeType: recording.mime,
          size: recording.size, createdAt: row.createdAt, textHash: hash(spoken), textLength: spoken.length,
          providerType: 'elevenlabs', model: '', voice: '', format: 'mp3',
        } };
      }
      return row;
    };
  }
  modelHistory(head: string, messageLimit?: string) {
    // Keep the newest complete user/assistant turns within a conservative text budget.
    const row = this.db.prepare('SELECT * FROM versions WHERE versionId=?');
    const readTurn = this.turnReader();
    const anchor = this.db.prepare(`SELECT settings.value FROM versions v JOIN messages ON messages.id=v.messageId
      JOIN settings ON settings.name='context-start/' || messages.conversationId WHERE v.versionId=?`).get(head)?.value as string | undefined;
    const recent: Turn[] = [];
    let bytes = 0;
    for (let id: string | null = head; id;) {
      const item = row.get(id) as unknown as Turn | undefined;
      if (!item) break;
      readTurn(item);
      bytes += Buffer.byteLength(item.text);
      for (const asset of item.assets ?? []) {
        if (asset.transcript?.kind === 'sent' && !asset.transcript.replacesBody)
          bytes += Buffer.byteLength(asset.transcript.text);
      }
      if (recent.length && bytes > 90000) break;
      recent.push(item);
      if (item.messageId === anchor) break;
      id = item.parentId;
    }
    const reachedAnchor = anchor !== undefined && recent.at(-1)?.messageId === anchor;
    if (!reachedAnchor && recent.at(-1)?.role === 'assistant') recent.pop();
    const raw = recent.reverse();
    const history = raw.filter((turn, index) => !turn.origin || index === raw.length - 1);
    return { raw, turns: this.contextWindow(history, Number(messageLimit), reachedAnchor ? null : raw[0]?.parentId, anchor) };
  }

  private contextWindow(history: Turn[], target: number, olderHead?: string | null, anchor?: string) {
    if (!Number.isSafeInteger(target) || target < 1) return history;
    const stride = Math.max(1, Math.round(target / 4));
    const upper = target + Math.floor(stride / 2);
    const lower = upper - stride + 1;
    if (history.length <= lower) return history;

    // Anchor the stride to the branch root even when the byte budget hides older messages.
    let total = history.length;
    if (olderHead && stride > 1) {
      const older = this.db.prepare(`WITH RECURSIVE ancestors(id) AS (
        SELECT ? UNION ALL SELECT v.parentId FROM versions v JOIN ancestors a ON v.versionId=a.id
        WHERE v.parentId IS NOT NULL AND v.messageId IS NOT ?
      ) SELECT COUNT(*) AS count FROM ancestors a
      LEFT JOIN imported_meta m ON m.kind='version' AND m.id=a.id
      WHERE json_extract(m.data, '$.origin') IS NOT 'trigger-runtime'`).get(olderHead, anchor ?? null)!;
      total += Number(older.count);
    }
    const keep = lower + (total - lower) % stride;
    return history.slice(-keep);
  }

  conversation(id: string, branchId?: string, limit?: number, before?: string) {
    const active = this.active(id);
    const branches = this.db
      .prepare('SELECT branchId,head FROM branches WHERE conversationId=? ORDER BY rowid')
      .all(id) as Branch[];
    const selected = branchId ? branches.find((b) => b.branchId === branchId) : active;
    if (!selected) throw new Problem(404, 'branch_not_found');
    let start = selected.head;
    if (before) {
      const parent = this.db
        .prepare(
          `WITH RECURSIVE chain(v) AS (SELECT ? UNION ALL
        SELECT parentId FROM versions JOIN chain ON versionId=v WHERE parentId IS NOT NULL AND v<>?)
        SELECT parentId FROM versions JOIN chain ON v=versionId WHERE v=?`,
        )
        .get(start, before, before);
      if (!parent) throw new Problem(409, 'page_changed');
      start = parent.parentId as string | null;
    }
    const recent = this.db
      .prepare(
        `WITH RECURSIVE chain(v,n) AS (SELECT ?,0 UNION ALL
       SELECT parentId,n+1 FROM versions JOIN chain ON versionId=v WHERE parentId IS NOT NULL AND n<?)
       SELECT versions.* FROM chain JOIN versions ON v=versionId ORDER BY n`,
      )
      .all(start, limit ?? 2147483647) as unknown as Turn[];
    const paged = limit !== undefined && recent.length > limit;
    if (paged) recent.pop();
    const messages = recent.reverse().map(this.turnReader(true));
    if (branches.length > 1) addVersionChoices(this.db, id, selected.branchId, messages);
    // A stopped or failed run has no assistant version. Keep its receipts with
    // its input on this branch, including after the user sends another message.
    const inputs = new Map(messages.filter(message => message.role === 'user').map(message => [message.versionId, message]));
    if (inputs.size) {
      const interrupted = this.db.prepare(`SELECT r.input, t.data FROM runs r
        JOIN run_tool_receipts t ON t.runId=r.id
        WHERE r.branchId=? AND r.input IN (SELECT value FROM json_each(?))
        AND r.status IN ('cancelled','failed','needs_review','interrupted') ORDER BY r.rowid,t.rowid`)
        .all(selected.branchId, JSON.stringify([...inputs.keys()]));
      for (const row of interrupted) {
        const message = inputs.get(String(row.input))!;
        const receipt: ToolReceipt = JSON.parse(String(row.data));
        if (receipt.status === 'running') {
          receipt.status = 'failed';
          receipt.output = '调用已中断，未收到最终回执。';
        }
        (message.toolReceipts ??= []).push(receipt);
      }
    }
    const run =
      this.db
        .prepare(
          `SELECT runs.id,status,error,coalesce(partial,'') AS partial, thinkingText FROM runs
      LEFT JOIN run_progress USING(id) LEFT JOIN run_thinking USING(id) WHERE branchId=? AND input=? ORDER BY runs.rowid DESC LIMIT 1`,
        )
        .get(selected.branchId, selected.head) ?? null;
    return {
      title: String(
        this.db.prepare('SELECT title FROM titles WHERE conversationId=?').get(id)?.title ?? '',
      ),
      run: run && { ...run, ...(run.status === 'running' && { toolReceipts: this.runToolReceipts(String(run.id)) }) },
      before: paged ? messages[0].versionId : undefined,
      conversationId: id,
      activeBranchId: active.branchId,
      contextStartMessageId: this.contextStart(id),
      historyRevision: this.db.prepare('SELECT value FROM settings WHERE name=?').get('history-revision/' + id)?.value as string ?? null,
      ...selected,
      branches,
      messages,
    };
  }
  private contextStart(id: string): string | null {
    return this.db.prepare('SELECT value FROM settings WHERE name=?').get('context-start/' + id)?.value as string ?? null;
  }
  private change(id: string) {
    this.dirty = true;
    return Number(
      this.db.prepare('INSERT INTO changes(conversationId) VALUES (?)').run(id).lastInsertRowid,
    );
  }
  collaborator(fallbackPrompt?: string) {
    return collaboratorConfig(this.db, this.importedPersona, this.epoch, fallbackPrompt);
  }
  private importNativeRoomData() {
    if (this.db.prepare("SELECT 1 FROM settings WHERE name='nativeRoomsImported'").get()) return;
    const groups = [], details = [];
    const mapping = this.db.prepare("SELECT data FROM imported_meta WHERE kind='assets' AND id='ids'").get();
    const assetIds = mapping ? JSON.parse(String(mapping.data)) : {};
    for (const row of this.db.prepare("SELECT id,data FROM imported_meta WHERE kind='room'").all()) {
      const id = String(row.id);
      const meta = JSON.parse(String(row.data));
      if (meta.kind === 'group' && meta.group) {
        const timeline = this.conversation(id);
        const messages = timeline.messages.map(t => ({
          ...t.native, id:t.messageId, role:t.native?.nativeRole ?? t.role, content:t.text, timestamp:t.createdAt,
        }));
        groups.push(mapAppearanceAssets({ ...meta, id, title:timeline.title, messages }, ref => assetIds[ref] ? 'server-asset:' + assetIds[ref] : ref));
      } else {
        const fields = ['draft','task','toolLedger','workspaceLedger','activeProjectId','collaboratorId'].filter(k => Object.hasOwn(meta,k));
        if (fields.length) details.push({id,...Object.fromEntries(fields.map(k => [k, meta[k]]))});
      }
    }
    if (groups.length && !this.workspace.has('groupConversations')) this.workspace.replace('groupConversations',groups);
    if (details.length && !this.workspace.has('roomDetails')) this.workspace.replace('roomDetails',details);
    this.db.prepare("INSERT INTO settings VALUES ('nativeRoomsImported','1')").run();
  }
  private mirrorProfile(id: string, patch: CollaboratorPatch) {
    const rows = this.workspace.value('personas') as (CollaboratorConfig & Record<string, unknown>)[] | undefined;
    if (!rows?.some(row => row.id === id)) return;
    this.workspace.replace('personas', rows.map(row => row.id === id ? mergeCollaborator(row, patch) : row));
  }
  roomMetadata(id: string): Record<string, unknown> {
    const row = this.db.prepare("SELECT data FROM imported_meta WHERE kind='room' AND id=?").get(id);
    const detail = (this.workspace.value('roomDetails') as Array<Record<string, unknown>> | undefined)?.find(d => d.id === id);
    return { ...(row ? JSON.parse(String(row.data)) : {}), ...detail };
  }
  runProfile(conversationId: string, fallbackPrompt: string) {
    const primary = this.collaborator(fallbackPrompt).config;
    const metadata = this.roomMetadata(conversationId);
    const id = metadata.collaboratorId === undefined ? primary.id : metadata.collaboratorId;
    if (!id) throw new Problem(409,'missing_conversation_persona');
    const row = this.workspace.persona(String(id));
    if (!row && (id !== primary.id || this.workspace.has('personas'))) throw new Problem(409, 'missing_conversation_persona');
    return { primary: id === primary.id, profile: row ? {
      ...(id === primary.id ? primary : {}), ...row, id: String(id),
    } as CollaboratorConfig : primary };
  }
  updateCollaborator(epoch: string, id: string, revision: string, patch: CollaboratorPatch, device?: string) {
    return this.atomic(() => {
      if (epoch !== this.epoch) throw new Problem(409, 'epoch_changed');
      const current = this.collaborator();
      const previousRules = patch.rules ? this.notificationRules() : undefined;
      if (id !== current.config.id) throw new Problem(409, 'collaborator_changed');
      if (patch.compiledPrompt !== undefined && patch.generatedPromptMode === undefined) {
        // Older clients send only the edited prompt.
        patch = { ...patch, generatedPromptMode: patch.compiledPrompt.trim() ? 'vnext' : 'off' };
      }
      const next = mergeCollaborator(current.config, patch);
      const fillsDefault = current.config.defaultedFields?.some(key => Object.hasOwn(patch, key));
      if (!fillsDefault && isDeepStrictEqual(next, current.config)) return current;
      if (current.revision !== revision) throw new Problem(409, 'collaborator_changed');
      for (const aid of profileImageIds(next)) {
        if (!this.db.prepare("SELECT 1 FROM uploads WHERE ready=1 AND id=? AND mime LIKE 'image/%'").get(aid))
          throw new Problem(422, 'profile_image_unavailable');
      }
      const { compiledPrompt, ...fields } = patch;
      const put = this.db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)');
      if (compiledPrompt !== undefined) put.run('persona', compiledPrompt);
      const overrides = JSON.stringify(mergeCollaborator(storedOverrides(this.db), fields));
      if (Buffer.byteLength(overrides) > 2 * 1024 * 1024) throw new Problem(422, 'profile_too_large');
      put.run('collaboratorOverrides', overrides);
      if (patch.rules && this.workspace.has('triggerRules')) {
        const rows = this.workspace.value('triggerRules') as PolarisTriggerRule[];
        const legacyIds = new Set([...(current.config.rules ?? []), ...patch.rules].map(rule => rule.id));
        this.workspace.replace('triggerRules', [...rows.filter(row => !legacyIds.has(row.id)),
          ...legacyRuleRows(patch.rules, id, rows, Date.now())]);
      }
      this.mirrorProfile(id, patch);
      if (previousRules) this.bark.syncRules(previousRules, this.notificationRules(), device);
      this.db.prepare("INSERT OR REPLACE INTO imported_meta VALUES ('assets','collaborator',?)").run(JSON.stringify(profileImageIds(next)));
      this.dirty = true;
      return this.collaborator();
    });
  }
  snapshot(knownRevision?: string) {
    return this.atomic(() => {
      const { config, revision } = this.collaborator();
      const qqRoom = this.qqConversationId();
      const letoRoom = this.letoConversationId();
      return {
        epoch: this.epoch,
        cursor: Number(this.db.prepare('SELECT coalesce(max(cursor),0) AS n FROM changes').get()!.n),
        collaboratorWritable: true,
        collaboratorId: config.id,
        collaboratorName: config.name,
        collaboratorRevision: revision,
        collaborator: knownRevision === revision ? undefined : config,
        conversations: this.db
          .prepare(
            "SELECT conversations.id AS conversationId, selected AS branchId, head,coalesce(title,'') AS title, createdAt AS updatedAt, pinnedAt, NOT EXISTS (SELECT 1 FROM memory_excluded_rooms WHERE conversationId=conversations.id) AS memoryEnabled, coalesce(privacy.value,'1') AS privateRecallEnabled, json_extract(meta.data,'$.collaboratorId') AS collaboratorId, json_extract(meta.data,'$.activeProjectId') AS activeProjectId FROM conversations LEFT JOIN settings privacy ON privacy.name='private-recall/'||conversations.id LEFT JOIN imported_meta meta ON meta.kind='room' AND meta.id=conversations.id LEFT JOIN conversation_state cs ON cs.conversationId=conversations.id JOIN branches ON selected=branchId LEFT JOIN versions ON versionId=head LEFT JOIN titles ON titles.conversationId=conversations.id WHERE coalesce(cs.deleted,0)=0 AND coalesce(json_extract(meta.data,'$.kind'),'direct')!='group' ORDER BY conversations.rowid",
          )
          .all().map(room => Object.assign(room, {
            memoryEnabled: Boolean(room.memoryEnabled), privateRecallEnabled: room.privateRecallEnabled === '1',
            qqConversation: room.conversationId === qqRoom,
            letoConversation: room.conversationId === letoRoom,
          })),
      };
    });
  }
  changes(after: number) {
    const rows = this.db
      .prepare('SELECT cursor,conversationId FROM changes WHERE cursor>? ORDER BY cursor LIMIT 101')
      .all(after);
    const changes = rows.slice(0, 100);
    return {
      epoch: this.epoch,
      changes,
      collaboratorRevision: this.collaborator().revision,
      cursor: changes.at(-1)?.cursor ?? after,
      hasMore: rows.length > 100,
    };
  }
  private version(message: string, parent: string | null, role: Turn['role'], text: string, version: string = randomUUID()) {
    this.db
      .prepare('INSERT INTO versions VALUES (?,?,?,?,?,?)')
      .run(version, message, parent, role, text, Date.now());
    return version;
  }
  private copyVersion(turn: Turn, parent: string | null, messageId: string) {
    const version = this.version(messageId, parent, turn.role, turn.text);
    this.db.prepare('UPDATE versions SET createdAt=? WHERE versionId=?').run(turn.createdAt, version);
    this.db.prepare('INSERT INTO version_assets SELECT ?,position,assetId FROM version_assets WHERE versionId=?').run(version, turn.versionId);
    this.db.prepare("INSERT INTO imported_meta SELECT kind,?,data FROM imported_meta WHERE kind='version' AND id=?").run(version, turn.versionId);
    this.db.prepare("INSERT INTO speech_jobs SELECT ?,text,status,NULL FROM speech_jobs WHERE versionId=? AND status='done'").run(version, turn.versionId);
    return version;
  }
  // Replay a provider delivery before looking at the current branch (its head may have advanced).
  weixinTurn(room: string, eventId: string, text: string) {
    if (!this.isDirectRoom(room)) throw new Problem(409, 'weixin_room_not_direct');
    const active = this.active(room);
    const existing = this.db.prepare(`
      SELECT r.status, v.text FROM weixin_turns w JOIN runs r ON r.id=w.runId
      LEFT JOIN versions v ON v.versionId=w.replyVersion WHERE eventId=? AND r.conversationId=?`).get(eventId, room);
    if (existing) return {status: String(existing.status), text: String(existing.text ?? '')};
    const busy = this.db.prepare("SELECT 1 FROM runs WHERE conversationId=? AND status IN ('running','queued')").get(room);
    if (busy) return {status: 'queued', text: ''};
    this.command({
      type: 'message.send', conversationId: room, epoch: this.epoch, opId: eventId,
      branchId: active.branchId, expectedHead: active.head, payload: {messageId: eventId, text},
    }, 'weixin-owner');
    return {status: 'queued', text: ''};
  }
  startQQTurn(room: string, eventId: string, text: string) {
    const prior = this.db.prepare('SELECT receipt FROM operations WHERE opId=?').get(eventId);
    if (prior) return (JSON.parse(String(prior.receipt)) as Receipt).runId;
    const active = this.active(room);
    if (this.db.prepare("SELECT 1 FROM runs WHERE conversationId=? AND status IN ('running','queued')").get(room)) return;
    // A QQ contact shares the selected room but never authenticates as its owner.
    return this.command({ type: 'message.send', opId: eventId, epoch: this.epoch,
      conversationId: room, branchId: active.branchId, expectedHead: active.head,
      payload: { messageId: eventId, text },
    }).runId;
  }
  command(cmd: Command, source?: 'trigger-runtime' | 'owner-direct' | 'weixin-owner', device?: string): Receipt {
    return this.atomic(() => {
      if (cmd.epoch !== this.epoch) throw new Problem(409, 'epoch_changed', this.epoch);
      // commandSchema produces a stable key order before hashing.
      const origin = source === 'trigger-runtime' ? source : undefined;
      const digest = hash(JSON.stringify(origin ? { cmd, origin } : cmd));
      const replay = this.db.prepare('SELECT digest,receipt FROM operations WHERE opId=?').get(cmd.opId);
      if (replay) {
        if (replay.digest !== digest) throw new Problem(409, 'op_id_reused');
        return JSON.parse(String(replay.receipt)) as Receipt;
      }
      let id = cmd.conversationId;
      let branchId: string, head: string | null;
      let generate = false;
      let replaceMessage: string | undefined;
      let originalInput: string | undefined;
      if (cmd.type === 'conversation.create') {
        if (this.db.prepare('SELECT 1 FROM conversations WHERE id=?').get(id))
          throw new Problem(409, 'conversation_exists');
        branchId = randomUUID();
        head = null;

        this.db.prepare('INSERT INTO conversations VALUES (?,?)').run(id, branchId);
        this.db.prepare('INSERT INTO branches VALUES (?,?,NULL)').run(branchId, id);
        if (cmd.payload?.title) this.db.prepare('INSERT INTO titles VALUES (?,?)').run(id, cmd.payload.title);
        if (cmd.payload?.collaboratorId || cmd.payload?.activeProjectId) {
          this.db.prepare("INSERT INTO imported_meta VALUES ('room',?,?)").run(id, JSON.stringify({
            collaboratorId: cmd.payload.collaboratorId, activeProjectId: cmd.payload.activeProjectId,
          }));
        }
      } else {
        const active = this.active(id);
        if (active.branchId !== cmd.branchId || active.head !== cmd.expectedHead)
          throw new Problem(409, 'branch_changed', active);
        ({ branchId, head } = active);
        if (cmd.type === 'conversation.fork') {
          const path = this.history(head);
          const end = path.findIndex(t => t.versionId === cmd.payload.versionId);
          if (end < 0) throw new Problem(409, 'version_not_on_branch');
          id = cmd.payload.newId;
          if (this.db.prepare('SELECT 1 FROM conversations WHERE id=?').get(id)) throw new Problem(409, 'conversation_exists');
          branchId = randomUUID();
          this.db.prepare('INSERT INTO conversations VALUES (?,?)').run(id, branchId);
          this.db.prepare("INSERT INTO imported_meta SELECT 'room',?,data FROM imported_meta WHERE kind='room' AND id=?").run(id,cmd.conversationId);
          head = null;
          this.db.prepare('INSERT INTO memory_excluded_rooms SELECT ? FROM memory_excluded_rooms WHERE conversationId=?')
            .run(id, cmd.conversationId);
          this.db.prepare('INSERT INTO settings SELECT ?,value FROM settings WHERE name=?')
            .run('private-recall/' + id, 'private-recall/' + cmd.conversationId);
          const anchor = this.contextStart(cmd.conversationId);
          for (const turn of path.slice(0, end + 1)) {
            const messageId = randomUUID();
            this.db.prepare('INSERT INTO messages VALUES (?,?)').run(messageId, id);
            head = this.copyVersion(turn, head, messageId);
            if (turn.messageId === anchor) this.db.prepare('INSERT INTO settings VALUES (?,?)').run('context-start/' + id, messageId);
          }
          this.db.prepare('INSERT INTO branches VALUES (?,?,?)').run(branchId,id,head);
          this.db.prepare('INSERT INTO titles SELECT ?,title FROM titles WHERE conversationId=?').run(id,cmd.conversationId);
        } else if (cmd.type === 'conversation.rename') {
          const title =
            this.db.prepare('SELECT title FROM titles WHERE conversationId=?').get(id)?.title ?? '';
          if (title !== cmd.payload.previous) throw new Problem(409, 'title_changed');
          this.db.prepare('INSERT OR REPLACE INTO titles VALUES (?,?)').run(id, cmd.payload.title);
        } else if (cmd.type === 'conversation.memory') {
          if (cmd.payload.enabled) this.db.prepare('DELETE FROM memory_excluded_rooms WHERE conversationId=?').run(id);
          else this.db.prepare('INSERT OR IGNORE INTO memory_excluded_rooms VALUES (?)').run(id);
        } else if (cmd.type === 'conversation.privateRecall') {
          this.setPrivateRecall(id, cmd.payload.enabled);
        } else if (cmd.type === 'conversation.qq' || cmd.type === 'conversation.leto') {
          // One room can carry at most one channel designation; claiming a room
          // for one channel releases the other.
          const isQQ = cmd.type === 'conversation.qq';
          const key = isQQ ? 'qq-conversation' : 'leto-conversation';
          const otherKey = isQQ ? 'leto-conversation' : 'qq-conversation';
          const previous = this.db.prepare('SELECT value FROM settings WHERE name=?').get(key)?.value as string | undefined;
          const other = this.db.prepare('SELECT value FROM settings WHERE name=?').get(otherKey)?.value as string | undefined;
          if (cmd.payload.enabled && previous !== id) {
            this.db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)').run(key, id);
            this.setPrivateRecall(id, false);
            if (other === id) {
              this.db.prepare('DELETE FROM settings WHERE name=?').run(otherKey);
              this.change(id);
            }
            if (previous) this.change(previous);
          } else if (!cmd.payload.enabled && previous === id) {
            this.db.prepare('DELETE FROM settings WHERE name=?').run(key);
          }
        } else if (cmd.type === 'conversation.pin') {
          const pinned = this.db
            .prepare('SELECT pinnedAt FROM conversation_state WHERE conversationId=?')
            .get(id)?.pinnedAt;
          if (Boolean(pinned) !== cmd.payload.previous) throw new Problem(409, 'pin_changed');
          this.db
            .prepare('INSERT OR REPLACE INTO conversation_state(conversationId,pinnedAt) VALUES (?,?)')
            .run(id, cmd.payload.pinned ? Date.now() : null);
        } else if (cmd.type === 'conversation.delete') {
          // Keep identifiers for cursor replay and memory retraction. Remove content from every branch.
          const versions =
            'SELECT versionId FROM versions JOIN messages ON messages.id=versions.messageId WHERE conversationId=?';
          this.db
            .prepare(
              "UPDATE runs SET status='cancelled' WHERE conversationId=? AND status IN ('queued','running')",
            )
            .run(id);
          this.db
            .prepare('DELETE FROM run_progress WHERE id IN (SELECT id FROM runs WHERE conversationId=?)')
            .run(id);
          this.db.prepare('DELETE FROM run_tool_receipts WHERE runId IN (SELECT id FROM runs WHERE conversationId=?)').run(id);
          this.db.prepare('DELETE FROM speech_jobs WHERE versionId IN (' + versions + ')').run(id);
          this.db.prepare('DELETE FROM version_assets WHERE versionId IN (' + versions + ')').run(id);
          this.db
            .prepare(
              "DELETE FROM imported_meta WHERE (kind='room' AND id=?) OR (kind='version' AND id IN (" +
                versions +
                '))',
            )
            .run(id, id);
          this.db.prepare("UPDATE versions SET text='' WHERE versionId IN (" + versions + ')').run(id);
          this.db.prepare('UPDATE branches SET head=NULL WHERE conversationId=?').run(id);
          this.db.prepare('DELETE FROM titles WHERE conversationId=?').run(id);
          this.db.prepare('INSERT OR REPLACE INTO conversation_state VALUES (?,NULL,1)').run(id);
          const details = this.workspace.value('roomDetails') as Array<{id:string}> | undefined;
          if (details?.some(r => r.id === id)) this.workspace.replace('roomDetails',details.filter(r => r.id !== id));
          this.db.prepare('DELETE FROM memory_excluded_rooms WHERE conversationId=?').run(id);
          this.db.prepare("DELETE FROM settings WHERE name=? OR (name='qq-conversation' AND value=?)")
            .run('private-recall/' + id, id);
          head = null;
        } else if (cmd.type === 'message.send') {
          const { messageId, text } = cmd.payload;
          if (this.db.prepare('SELECT 1 FROM messages WHERE id=?').get(messageId))
            throw new Problem(409, 'message_exists');
          this.db.prepare('INSERT INTO messages VALUES (?,?)').run(messageId, id);
          head = this.version(messageId, head, 'user', text);
          if (origin || cmd.payload.cardReference) {
            this.db.prepare("INSERT INTO imported_meta VALUES ('version',?,?)")
              .run(head, JSON.stringify({ origin, cardReference: cmd.payload.cardReference }));
          }
          const assets = cmd.payload.assetIds ?? [];
          for (const [index, asset] of assets.entries()) {
            if (!this.db.prepare('SELECT 1 FROM uploads WHERE id=? AND ready=1').get(asset))
              throw new Problem(422, 'asset_not_ready');
            this.db.prepare('INSERT INTO version_assets VALUES (?,?,?)').run(head, index, asset);
          }
          const title = text.trim().slice(0, 40) || '附件';
          this.db.prepare('INSERT OR IGNORE INTO titles VALUES (?,?)').run(id, title);
          generate = true;
        } else if (cmd.type === 'message.edit') {
          const path = this.history(head);
          const old = path.find((m) => m.versionId === cmd.payload.versionId);
          if (!old) throw new Problem(409, 'version_not_on_branch', active);
          originalInput = old.versionId;
          if (cmd.payload.generate && old.role !== 'user')
            throw new Problem(422, 'generation_requires_user_input');
          head = this.version(old.messageId, old.parentId, old.role, cmd.payload.text);
          this.db
            .prepare(
              `INSERT INTO version_assets SELECT ?,position,assetId FROM version_assets JOIN uploads ON uploads.id=assetId
               WHERE versionId=? AND (?='user' OR mime NOT LIKE 'audio/%')`,
            )
            .run(head, old.versionId, old.role);
          const allowed = cmd.payload.assetIds;
          if (allowed) {
            const retained = this.db.prepare('SELECT assetId FROM version_assets WHERE versionId=?').all(head);
            if (allowed.some(a => !retained.some(r => r.assetId === a))) throw new Problem(422,'invalid_edit_attachment');
            for (const row of retained) if (!allowed.includes(String(row.assetId)))
              this.db.prepare('DELETE FROM version_assets WHERE versionId=? AND assetId=?').run(head,row.assetId);
          }
          this.db.prepare(`INSERT INTO imported_meta SELECT kind,?,json_patch(
            json_object('cardReference',json_extract(data,'$.cardReference')),
            json_object('attachments',CASE WHEN ?='user' THEN json_extract(data,'$.attachments') END))
            FROM imported_meta WHERE kind='version' AND id=? AND (json_extract(data,'$.cardReference') IS NOT NULL
            OR (?='user' AND EXISTS(SELECT 1 FROM version_assets WHERE versionId=?)
                AND json_type(data,'$.attachments')='array'))`).run(head,old.role,old.versionId,old.role,head);
          if (!cmd.payload.text.trim() && !this.db.prepare('SELECT 1 FROM version_assets WHERE versionId=?').get(head) && !this.db.prepare("SELECT 1 FROM imported_meta WHERE kind='version' AND id=?").get(head)) throw new Problem(422,'empty_message');
          if (cmd.payload.keepFollowing) {
            if (cmd.payload.generate || old.role !== 'assistant') throw new Problem(422,'invalid_edit');
            for (const turn of path.slice(path.indexOf(old) + 1)) head = this.copyVersion(turn,head,turn.messageId);
          }
          branchId = randomUUID();
          this.db.prepare('INSERT INTO branches VALUES (?,?,?)').run(branchId, id, head);
          generate = cmd.payload.generate;
        } else if (cmd.type === 'message.splice') {
          const original = this.history(head);
          const anchor = cmd.payload.parentId;
          const pos = anchor === null ? -1 : original.findIndex(row => row.versionId === anchor);
          if (anchor !== null && pos < 0) throw new Problem(409, 'splice_anchor_changed');
          const old = new Map(original.slice(pos + 1).map(row => [row.versionId, row]));
          const used = new Set<string>();
          let parent = anchor;
          let retainsHead = anchor === head;
          for (const item of cmd.payload.rows) {
            const before = old.get('versionId' in item ? item.versionId : item.id);
            const messageId = before?.messageId ?? ('id' in item ? item.id : undefined);
            if (!messageId || used.has(messageId)) throw new Problem(422, 'invalid_splice');
            used.add(messageId);
            if ('versionId' in item) {
              if (!before) throw new Problem(409, 'version_not_on_branch');
              if (parent === before.parentId) {
                parent = before.versionId;
                if (parent === head) retainsHead = true;
              } else {
                parent = this.copyVersion(before, parent, before.messageId);
              }
              continue;
            }
            if (!before) {
              if (this.db.prepare('SELECT 1 FROM messages WHERE id=?').get(messageId)) throw new Problem(409, 'message_exists');
              this.db.prepare('INSERT INTO messages VALUES (?,?)').run(messageId, id);
            }
            const version = this.version(messageId, parent, item.role === 'assistant' ? 'assistant' : 'user', item.content);
            this.db.prepare('UPDATE versions SET createdAt=? WHERE versionId=?').run(item.timestamp, version);
            this.db.prepare("INSERT INTO imported_meta VALUES ('version',?,?)").run(version, JSON.stringify({ ...item.metadata, nativeRole:item.role }));
            for (const [index, attachment] of item.assetIds.entries()) {
              if (!this.db.prepare('SELECT 1 FROM uploads WHERE ready=1 AND id=?').get(attachment)) throw new Problem(422, 'asset_not_ready');
              this.db.prepare('INSERT INTO version_assets VALUES (?,?,?)').run(version, index, attachment);
            }
            parent = version;
          }
          if (head && !retainsHead) {
            branchId = randomUUID();
            this.db.prepare('INSERT INTO branches VALUES (?,?,?)').run(branchId, id, parent);
          }
          head = parent;
        } else if (cmd.type === 'conversation.contextStart') {
          const key = 'context-start/' + id;
          if (cmd.payload.versionId === null) {
            this.db.prepare('DELETE FROM settings WHERE name=?').run(key);
          } else {
            const turn = this.history(head).find(t => t.versionId === cmd.payload.versionId);
            if (!turn) throw new Problem(409, 'version_not_on_branch', active);
            this.db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)').run(key, turn.messageId);
          }
        } else if (cmd.type === 'message.delete') {
          const old = this.history(head).find(t => t.versionId === cmd.payload.versionId);
          if (!old) throw new Problem(409, 'version_not_on_branch', active);
          if (cmd.payload.scope && cmd.payload.scope !== (old.role === 'assistant' ? 'reply' : 'turn'))
            throw new Problem(422, 'invalid_delete_scope');
          this.db.prepare("UPDATE runs SET status='cancelled' WHERE conversationId=? AND status IN ('queued','running')").run(id);
          eraseMessage(this.db, id, old);
          this.db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)').run('history-revision/' + id, randomUUID());
          head = this.active(id).head;
        } else if (cmd.type === 'voice.generate') {
          const turn = this.history(head).find((t) => t.versionId === cmd.payload.versionId);
          if (!turn || turn.role !== 'assistant') throw new Problem(422, 'assistant_version_required');
          const audio = this.db
            .prepare(
              "SELECT 1 FROM version_assets JOIN uploads ON id=assetId WHERE versionId=? AND mime LIKE 'audio/%'",
            )
            .get(turn.versionId);
          if (!audio) {
            const job = this.db
              .prepare('SELECT status FROM speech_jobs WHERE versionId=?')
              .get(turn.versionId);
            if (!job && (!turn.text.trim() || turn.text.length > 5000))
              throw new Problem(422, 'speech_text_length');
            this.db
              .prepare(
                "INSERT INTO speech_jobs VALUES (?,?,'queued',NULL) ON CONFLICT(versionId) DO UPDATE SET status='queued',attempt=NULL WHERE speech_jobs.status IN ('failed','interrupted')",
              )
              .run(turn.versionId, turn.text);
          }
        } else if (cmd.type === 'conversation.undo') {
          const latest = this.history(head).reverse().find(turn => turn.role === 'user');
          if (!latest || latest.versionId !== cmd.payload.versionId) throw new Problem(409, 'turn_changed');
          head = latest.parentId;
          branchId = randomUUID();
          this.db.prepare('INSERT INTO branches VALUES (?,?,?)').run(branchId, id, head);
        } else if (cmd.type === 'message.retry') {
          const path = this.history(head);
          const old = path.find((t) => t.versionId === cmd.payload.versionId);
          if (!old) throw new Problem(409, 'version_not_on_branch', active);
          if (
            this.db
              .prepare(
                "SELECT 1 FROM runs JOIN run_tools USING(id) WHERE runs.conversationId=? AND run_tools.status='started' LIMIT 1",
              )
              .get(id)
          )
            throw new Problem(409, 'tool_outcome_unknown');
          const user = old.role === 'user' ? old : path.find((t) => t.versionId === old.parentId);
          if (user?.role !== 'user') throw new Problem(422, 'generation_requires_user_input');
          originalInput = user.versionId;
          replaceMessage =
            old.role === 'assistant'
              ? old.messageId
              : path.find((t) => t.parentId === old.versionId && t.role === 'assistant')?.messageId;
          branchId = randomUUID();
          head = user.versionId;
          if (cmd.payload.instruction) {
            const instructionId = randomUUID();
            this.db.prepare('INSERT INTO messages VALUES (?,?)').run(instructionId, id);
            head = this.version(instructionId, head, 'user', cmd.payload.instruction);
          }
          this.db.prepare('INSERT INTO branches VALUES (?,?,?)').run(branchId, id, head);
          generate = true;
        } else if (cmd.type === 'run.stop') {
          if (
            !this.db
              .prepare(
                "UPDATE runs SET status='cancelled' WHERE id=? AND conversationId=? AND branchId=? AND input IS ? AND status IN ('queued','running')",
              )
              .run(cmd.payload.runId, id, branchId, head).changes
          )
            throw new Problem(409, 'run_finished', active);
        } else {
          branchId = cmd.payload.branchId;
          const target = this.db
            .prepare('SELECT head FROM branches WHERE branchId=? AND conversationId=?')
            .get(branchId, id);
          if (!target) throw new Problem(404, 'branch_not_found');
          head = target.head as string | null;
        }
        if (active.branchId !== branchId || active.head !== head) {
          this.db
            .prepare(
              "UPDATE runs SET status='cancelled' WHERE conversationId=? AND status IN ('queued','running')",
            )
            .run(id);
          this.db.prepare('UPDATE conversations SET selected=? WHERE id=?').run(branchId, id);
          this.db.prepare('UPDATE branches SET head=? WHERE branchId=?').run(head, branchId);
        }
      }
      if (!['run.stop', 'voice.generate', 'conversation.contextStart', 'conversation.pin', 'conversation.rename', 'conversation.privateRecall', 'conversation.qq', 'conversation.leto'].includes(cmd.type))
        this.dirtyMemory(id, cmd.type === 'conversation.memory');
      const receipt: Receipt = { conversationId: id, branchId, head, cursor: this.change(id) };
      if (generate) {
        receipt.runId = randomUUID();
        this.db
          .prepare("INSERT INTO runs(id,conversationId,branchId,input,status) VALUES (?,?,?,?,'queued')")
          .run(receipt.runId, id, branchId, head);
        const inherited = !originalInput || this.db.prepare(`
          SELECT 1 FROM runs JOIN owner_direct_runs USING(id) WHERE runs.input=? LIMIT 1`).get(originalInput);
        if ((source === 'owner-direct' || source === 'weixin-owner') && inherited && this.isDirectRoom(id)) {
          this.db.prepare('INSERT INTO owner_direct_runs VALUES (?)').run(receipt.runId);
        }
        if (source === 'trigger-runtime') this.onScheduledRun?.(receipt.runId, id);
        if (device && this.isDirectRoom(id)) this.bark.track(receipt.runId, device);
        if (source === 'weixin-owner') this.db.prepare('INSERT INTO weixin_turns(eventId,runId) VALUES (?,?)').run(cmd.opId, receipt.runId);
        if (replaceMessage)
          this.db.prepare('INSERT INTO replacement VALUES (?,?)').run(receipt.runId, replaceMessage);
      }
      this.db
        .prepare('INSERT INTO operations VALUES (?,?,?)')
        .run(cmd.opId, digest, JSON.stringify(receipt));
      return receipt;
    });
  }
  conversationMemoryEnabled(id: string) {
    return !this.db.prepare('SELECT 1 FROM memory_excluded_rooms WHERE conversationId=?').get(id);
  }
  qqConversationId(): string | undefined {
    return this.db.prepare("SELECT value FROM settings WHERE name='qq-conversation'").get()?.value as string | undefined;
  }
  letoConversationId(): string | undefined {
    return this.db.prepare("SELECT value FROM settings WHERE name='leto-conversation'").get()?.value as string | undefined;
  }
  private setPrivateRecall(id: string, enabled: boolean) {
    this.db.prepare('INSERT OR REPLACE INTO settings VALUES (?,?)').run('private-recall/' + id, enabled ? '1' : '0');
  }
  runAllowsPrivateRecall(runId: string) {
    const row = this.db.prepare(`
      SELECT r.conversationId, p.value AS preference, owner.id AS ownerRun FROM runs r
      LEFT JOIN settings p ON p.name='private-recall/' || r.conversationId
      LEFT JOIN owner_direct_runs owner ON owner.id=r.id WHERE r.id=?
    `).get(runId);
    if (!row || !this.isDirectRoom(String(row.conversationId))) return false;
    // Preserve the original audience for rooms whose owner has never chosen a setting.
    return row.preference == null ? Boolean(row.ownerRun) : row.preference === '1';
  }
  private isDirectRoom(id: string) {
    const room = this.roomMetadata(id);
    const groups = this.workspace.value('groupConversations') as { id: string }[] | undefined;
    return (room.kind === undefined || room.kind === 'direct') && !room.group && !groups?.some(group => group.id === id);
  }
  isOwnerDirectRun(id: string) {
    const row = this.db.prepare('SELECT conversationId FROM runs JOIN owner_direct_runs USING(id) WHERE id=?').get(id);
    return Boolean(row && this.isDirectRoom(String(row.conversationId)));
  }
  run(id: string) {
    const row = this.db
      .prepare('SELECT id,conversationId,branchId,input,status,error FROM runs WHERE id=?')
      .get(id);
    if (!row) throw new Problem(404, 'run_not_found');
    return row as unknown as Run & { error: string | null };
  }
  claim(): Run | undefined {
    return this.atomic(() => {
      const expired = this.db
        .prepare(
          "UPDATE runs SET status=CASE WHEN EXISTS(SELECT 1 FROM run_tools t WHERE t.id=runs.id AND t.status='started') THEN 'needs_review' ELSE 'failed' END,error='run_interrupted' WHERE status='running' AND leaseUntil<=? RETURNING conversationId",
        )
        .all(Date.now());
      for (const row of expired) this.change(String(row.conversationId));
      const job = this.db.prepare("SELECT id FROM runs WHERE status='queued' ORDER BY rowid LIMIT 1").get();
      if (!job) return;
      this.db
        .prepare("UPDATE runs SET status='running',leaseUntil=? WHERE id=?")
        .run(Date.now() + 180_000, job.id);
      const run = this.run(String(job.id));
      this.change(run.conversationId);
      return run;
    });
  }
  recoverSpeech() {
    // Repeating an interrupted provider request can incur a second charge.
    this.atomic(() => {
      const rows = this.db
        .prepare(
          "UPDATE speech_jobs SET status='interrupted',attempt=NULL WHERE status='running' RETURNING versionId",
        )
        .all();
      for (const row of rows) this.change(this.speechRoom(String(row.versionId)));
    });
  }
  private speechRoom(versionId: string) {
    return String(
      this.db
        .prepare(
          'SELECT conversationId FROM versions JOIN messages ON messages.id=messageId WHERE versionId=?',
        )
        .get(versionId)!.conversationId,
    );
  }
  claimSpeech() {
    return this.atomic(() => {
      const row = this.db
        .prepare("SELECT versionId,text FROM speech_jobs WHERE status='queued' ORDER BY rowid LIMIT 1")
        .get() as { versionId: string; text: string } | undefined;
      if (!row) return;
      const attempt = randomUUID();
      this.db
        .prepare("UPDATE speech_jobs SET status='running',attempt=? WHERE versionId=?")
        .run(attempt, row.versionId);
      this.change(this.speechRoom(row.versionId));
      return { ...row, attempt };
    });
  }
  finishSpeech(versionId: string, attempt: string, outcome: Asset | 'failed' | 'interrupted') {
    this.atomic(() => {
      const changed = this.db
        .prepare(
          "UPDATE speech_jobs SET status=?,attempt=NULL WHERE versionId=? AND status='running' AND attempt=?",
        )
        .run(typeof outcome === 'string' ? outcome : 'done', versionId, attempt);
      if (!changed.changes) return;
      if (typeof outcome !== 'string') {
        const a = outcome;
        this.db
          .prepare('INSERT INTO uploads(id,name,mime,size,sha256,ready) VALUES (?,?,?,?,?,1)')
          .run(a.id, a.name, a.mime, a.size, a.sha256);
        this.db
          .prepare(
            'INSERT INTO version_assets SELECT ?,coalesce(max(position),-1)+1,? FROM version_assets WHERE versionId=?',
          )
          .run(versionId, a.id, versionId);
      }
      this.change(this.speechRoom(versionId));
    });
  }
  private dirtyMemory(id: string, scopeChanged = false) {
    if (!scopeChanged && !this.conversationMemoryEnabled(id)) return;
    const owner = this.roomMetadata(id).collaboratorId;
    if (owner && owner !== this.collaborator().config.id) return;
    this.db.prepare('INSERT OR REPLACE INTO memory_dirty VALUES (?,?)').run(id, randomUUID());
  }
  private runToolReceipts(runId: string): ToolReceipt[] {
    return this.db.prepare('SELECT data FROM run_tool_receipts WHERE runId=? ORDER BY rowid')
      .all(runId).map(row => JSON.parse(String(row.data)));
  }
  toolProgress(job: Run, receipt: ToolReceipt, clearPartial = false) {
    this.atomic(() => {
      if (this.run(job.id).status !== 'running') return;
      if (clearPartial) this.db.prepare('DELETE FROM run_progress WHERE id=?').run(job.id);
      this.db.prepare(`INSERT INTO run_tool_receipts VALUES (?,?,?)
        ON CONFLICT(runId,receiptId) DO UPDATE SET data=excluded.data`).run(job.id, receipt.id, JSON.stringify(receipt));
      this.change(job.conversationId);
    });
  }
  progress(job: Run, partial: string, thinkingText?: string) {
    if (this.run(job.id).status !== 'running') return;
    this.atomic(() => {
      this.db.prepare('INSERT OR REPLACE INTO run_progress VALUES (?,?)').run(job.id, partial);
      if (thinkingText !== undefined) {
        if (thinkingText) {
          this.db.prepare(`INSERT INTO run_thinking VALUES (?,?) ON CONFLICT(id)
            DO UPDATE SET thinkingText=excluded.thinkingText WHERE thinkingText!=excluded.thinkingText`).run(job.id, thinkingText);
        } else this.db.prepare('DELETE FROM run_thinking WHERE id=?').run(job.id);
      }
      this.change(job.conversationId);
    });
  }
  finish(job: Run, result: { text: string; speech?: string; thinkingText?: string } | { error: string }) {
    this.atomic(() => {
      if (this.run(job.id).status !== 'running') return;
      const active = this.active(job.conversationId);
      if (active.branchId !== job.branchId || active.head !== job.input) return;
      if (this.db.prepare("SELECT 1 FROM run_tools WHERE id=? AND status='started'").get(job.id)) {
        this.db
          .prepare("UPDATE runs SET status='needs_review',error='tool_outcome_unknown' WHERE id=?")
          .run(job.id);
        this.change(job.conversationId);
        return;
      }
      if ('error' in result) {
        this.db.prepare("UPDATE runs SET status='failed',error=? WHERE id=?").run(result.error, job.id);
      } else {
        const target = this.db.prepare('SELECT messageId FROM replacement WHERE id=?').get(job.id);
        const msg = target ? String(target.messageId) : randomUUID();
        if (!target) this.db.prepare('INSERT INTO messages VALUES (?,?)').run(msg, job.conversationId);
        // Keep the open thinking sheet attached when the pending reply becomes a stored version.
        const head = this.version(msg, job.input, 'assistant', result.text, job.id);
        this.bark.complete(job.id, head, result.text);
        this.db.prepare('UPDATE weixin_turns SET replyVersion=? WHERE runId=?').run(head, job.id);
        const toolReceipts = this.runToolReceipts(job.id);
        if (result.speech || result.thinkingText || toolReceipts.length) {
          this.db.prepare("INSERT INTO imported_meta VALUES ('version',?,?)").run(head, JSON.stringify({
            sentVoice: result.speech ? true : undefined, thinkingText: result.thinkingText, toolReceipts: toolReceipts.length ? toolReceipts : undefined,
          }));
        }
        this.db.prepare('DELETE FROM run_tool_receipts WHERE runId=?').run(job.id);
        if (result.speech)
          this.db.prepare("INSERT INTO speech_jobs VALUES (?,?,'queued',NULL)").run(head, result.speech);
        this.db.prepare('UPDATE branches SET head=? WHERE branchId=?').run(head, job.branchId);
        this.dirtyMemory(job.conversationId);
        this.db.prepare("UPDATE runs SET status='succeeded' WHERE id=?").run(job.id);
      }
      this.db.prepare('DELETE FROM run_progress WHERE id=?').run(job.id);
      this.change(job.conversationId);
    });
  }
}
