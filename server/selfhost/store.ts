import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Command, Receipt, Turn } from '../../shared/protocol/chat.js';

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
  readonly db: DatabaseSync;
  readonly epoch: string;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
    const { user_version: v } = this.db.prepare('PRAGMA user_version').get()!;
    if (v !== 0 && v !== 1) throw new Error('Unsupported database version');
    this.atomic(() => {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS settings (name TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS devices (id TEXT PRIMARY KEY, digest TEXT NOT NULL UNIQUE);
        CREATE TABLE IF NOT EXISTS pairing (digest TEXT PRIMARY KEY, expires INTEGER NOT NULL);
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
        PRAGMA user_version=1;`);
      this.db.prepare("INSERT OR IGNORE INTO settings VALUES ('epoch',?)").run(randomUUID());
    });
    this.epoch = String(this.db.prepare("SELECT value FROM settings WHERE name='epoch'").get()!.value);
  }
  private atomic<T>(work: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
  pairCode() {
    const code = randomBytes(12).toString('base64url');
    const expires = Date.now() + 5 * 60_000;
    this.atomic(() => {
      this.db.prepare('DELETE FROM pairing WHERE expires<=?').run(Date.now());
      this.db.prepare('INSERT INTO pairing VALUES (?,?)').run(hash(code), expires);
    });
    return { code, expires };
  }
  pair(code: string) {
    return this.atomic(() => {
      if (
        !this.db.prepare('DELETE FROM pairing WHERE digest=? AND expires>?').run(hash(code), Date.now())
          .changes
      )
        throw new Problem(401, 'invalid_pair_code');
      const id = randomUUID(),
        token = randomBytes(32).toString('base64url');
      this.db.prepare('INSERT INTO devices VALUES (?,?)').run(id, hash(token));
      return { deviceId: id, token, epoch: this.epoch };
    });
  }
  authenticated(token: string) {
    return !!this.db.prepare('SELECT 1 FROM devices WHERE digest=?').get(hash(token));
  }
  revoke(id: string) {
    this.db.prepare('DELETE FROM devices WHERE id=?').run(id);
  }
  private active(id: string): Branch {
    const row = this.db
      .prepare(
        'SELECT branchId,head FROM branches JOIN conversations ON selected=branchId WHERE conversations.id=?',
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
  conversation(id: string, branchId?: string) {
    const active = this.active(id);
    const branches = this.db
      .prepare('SELECT branchId,head FROM branches WHERE conversationId=? ORDER BY rowid')
      .all(id) as Branch[];
    const selected = branchId ? branches.find((b) => b.branchId === branchId) : active;
    if (!selected) throw new Problem(404, 'branch_not_found');
    return {
      conversationId: id,
      activeBranchId: active.branchId,
      ...selected,
      branches,
      messages: this.history(selected.head),
    };
  }
  private change(id: string) {
    return Number(this.db.prepare('INSERT INTO changes(conversationId) VALUES (?)').run(id).lastInsertRowid);
  }
  snapshot() {
    return this.atomic(() => ({
      epoch: this.epoch,
      cursor: Number(this.db.prepare('SELECT coalesce(max(cursor),0) AS n FROM changes').get()!.n),
      conversations: this.db
        .prepare(
          'SELECT id AS conversationId, selected AS branchId, head FROM conversations JOIN branches ON selected=branchId ORDER BY conversations.rowid',
        )
        .all(),
    }));
  }
  changes(after: number) {
    const rows = this.db
      .prepare('SELECT cursor,conversationId FROM changes WHERE cursor>? ORDER BY cursor LIMIT 101')
      .all(after);
    const changes = rows.slice(0, 100);
    return {
      epoch: this.epoch,
      changes,
      cursor: changes.at(-1)?.cursor ?? after,
      hasMore: rows.length > 100,
    };
  }
  private version(message: string, parent: string | null, role: Turn['role'], text: string) {
    const version = randomUUID();
    this.db
      .prepare('INSERT INTO versions VALUES (?,?,?,?,?,?)')
      .run(version, message, parent, role, text, Date.now());
    return version;
  }
  command(cmd: Command): Receipt {
    return this.atomic(() => {
      if (cmd.epoch !== this.epoch) throw new Problem(409, 'epoch_changed', this.epoch);
      // commandSchema produces a stable key order before hashing.
      const digest = hash(JSON.stringify(cmd));
      const replay = this.db.prepare('SELECT digest,receipt FROM operations WHERE opId=?').get(cmd.opId);
      if (replay) {
        if (replay.digest !== digest) throw new Problem(409, 'op_id_reused');
        return JSON.parse(String(replay.receipt)) as Receipt;
      }
      const id = cmd.conversationId;
      let branchId: string, head: string | null;
      let generate = false;
      if (cmd.type === 'conversation.create') {
        if (this.db.prepare('SELECT 1 FROM conversations WHERE id=?').get(id))
          throw new Problem(409, 'conversation_exists');
        branchId = randomUUID();
        head = null;
        this.db.prepare('INSERT INTO conversations VALUES (?,?)').run(id, branchId);
        this.db.prepare('INSERT INTO branches VALUES (?,?,NULL)').run(branchId, id);
      } else {
        const active = this.active(id);
        if (active.branchId !== cmd.branchId || active.head !== cmd.expectedHead)
          throw new Problem(409, 'branch_changed', active);
        ({ branchId, head } = active);
        if (cmd.type === 'message.send') {
          const { messageId, text } = cmd.payload;
          if (this.db.prepare('SELECT 1 FROM messages WHERE id=?').get(messageId))
            throw new Problem(409, 'message_exists');
          this.db.prepare('INSERT INTO messages VALUES (?,?)').run(messageId, id);
          head = this.version(messageId, head, 'user', text);
          generate = true;
        } else if (cmd.type === 'message.edit') {
          const old = this.history(head).find((m) => m.versionId === cmd.payload.versionId);
          if (!old) throw new Problem(409, 'version_not_on_branch', active);
          if (cmd.payload.generate && old.role !== 'user')
            throw new Problem(422, 'generation_requires_user_input');
          head = this.version(old.messageId, old.parentId, old.role, cmd.payload.text);
          branchId = randomUUID();
          this.db.prepare('INSERT INTO branches VALUES (?,?,?)').run(branchId, id, head);
          generate = cmd.payload.generate;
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
      const receipt: Receipt = { conversationId: id, branchId, head, cursor: this.change(id) };
      if (generate) {
        receipt.runId = randomUUID();
        this.db
          .prepare("INSERT INTO runs(id,conversationId,branchId,input,status) VALUES (?,?,?,?,'queued')")
          .run(receipt.runId, id, branchId, head);
      }
      this.db.prepare('INSERT INTO operations VALUES (?,?,?)').run(cmd.opId, digest, JSON.stringify(receipt));
      return receipt;
    });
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
          "UPDATE runs SET status='failed',error='run_interrupted' WHERE status='running' AND leaseUntil<=? RETURNING conversationId",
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
  finish(job: Run, result: { text: string } | { error: string }) {
    this.atomic(() => {
      const active = this.active(job.conversationId);
      if (
        this.run(job.id).status !== 'running' ||
        active.branchId !== job.branchId ||
        active.head !== job.input
      )
        return;
      if ('error' in result) {
        this.db.prepare("UPDATE runs SET status='failed',error=? WHERE id=?").run(result.error, job.id);
      } else {
        const msg = randomUUID();
        this.db.prepare('INSERT INTO messages VALUES (?,?)').run(msg, job.conversationId);
        const head = this.version(msg, job.input, 'assistant', result.text);
        this.db.prepare('UPDATE branches SET head=? WHERE branchId=?').run(head, job.branchId);
        this.db.prepare("UPDATE runs SET status='succeeded' WHERE id=?").run(job.id);
      }
      this.change(job.conversationId);
    });
  }
}
