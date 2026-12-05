import { deflateSync, inflateSync } from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { Diagnostic } from './memory.js';
import { UsageReceipt } from './logUsage.js';

export const weekMs = 7 * 86400_000;
export interface RecallSummary {
  events: string;
  materials: string;
  entries: string;
  dialogue: { role: string; text: string }[];
  notices: string[];
}

function auditJson(value: unknown) {
  return JSON.stringify(value, function (key, item) {
    if (
      /^(?:authorization|proxy-authorization|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|password|cookie)$/i.test(
        key,
      )
    )
      return '[已隐藏]';
    if (
      /^(?:image_url|imageUrl|inlineData|inline_data|fileData|file_data|input_audio|file_url|thoughtSignature|thinkingSignature|encrypted_content)$/i.test(
        key,
      ) ||
      (key === 'source' && ['image', 'document'].includes(this.type)) ||
      (key === 'data' && ['image', 'audio'].includes(this.type))
    )
      return '[媒体或二进制内容已省略]';
    if (typeof item === 'string' && /^data:[^,]{0,160};base64,/i.test(item)) return '[媒体已省略]';
    return item;
  });
}

// Provider payloads repeat most of the conversation on every call.
export function readRequest(body: Uint8Array) {
  return JSON.parse(inflateSync(body).toString('utf8'));
}

export class GatewayLogs {
  readonly db: DatabaseSync;
  constructor(
    path: string,
    private report: Diagnostic,
  ) {
    this.db = new DatabaseSync(path);
    try {
      this.db.exec(`
      PRAGMA secure_delete=ON;
      CREATE TABLE IF NOT EXISTS recalls(id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, summary TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS recall_time ON recalls(at);
      CREATE TABLE IF NOT EXISTS calls(id INTEGER PRIMARY KEY, recall INTEGER NOT NULL, at INTEGER NOT NULL, host TEXT NOT NULL,
        model TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', http INTEGER, input INTEGER, hit INTEGER, output INTEGER, nanoyuan INTEGER);
      CREATE INDEX IF NOT EXISTS call_time ON calls(at);
      CREATE INDEX IF NOT EXISTS call_recall ON calls(recall,id);
      CREATE TABLE IF NOT EXISTS bodies(id INTEGER PRIMARY KEY REFERENCES calls(id), at INTEGER NOT NULL, request BLOB NOT NULL, reply TEXT);
      CREATE INDEX IF NOT EXISTS body_time ON bodies(at);
      UPDATE calls SET status='interrupted' WHERE status='pending';
    `);
      this.expire();
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  // A failed audit write must not change generation, delivery or billing.
  write<T>(action: () => T): T | undefined {
    try {
      return action();
    } catch {
      this.report('gateway_log_write_failed');
    }
  }
  expire() {
    const cutoff = Date.now() - weekMs;
    this.write(() => {
      this.db.prepare('DELETE FROM recalls WHERE at<=?').run(cutoff);
      this.db.prepare('DELETE FROM bodies WHERE at<=?').run(cutoff);
    });
  }
  turn(summary: RecallSummary, host: string, model: string) {
    const id = this.write(
      () =>
        this.db.prepare('INSERT INTO recalls(at,summary) VALUES(?,?)').run(Date.now(), auditJson(summary))
          .lastInsertRowid,
    );
    if (id !== undefined) return new LoggedTurn(this, Number(id), host, model);
  }
}

export class LoggedTurn {
  private call?: number;
  private usage = new UsageReceipt();
  constructor(
    private logs: GatewayLogs,
    private recall: number,
    private host: string,
    private model: string,
  ) {}

  // Capture the HTTP body after the SDK has serialized it. Credentials in the
  // URL and headers are deliberately outside the stored record.
  transport(next: typeof fetch): typeof fetch {
    return async (input, init) => {
      this.finish();
      this.usage = new UsageReceipt();
      const at = Date.now();
      let body: unknown;
      try {
        if (typeof init?.body === 'string') body = JSON.parse(init.body);
        else {
          const request = new Request(input, init);
          input = request;
          init = undefined;
          body = await request.clone().json();
        }
      } catch {
        body = '[请求正文无法读取]';
      }
      const id = this.logs.write(() => {
        const db = this.logs.db;
        db.exec('BEGIN');
        try {
          const id = Number(
            db
              .prepare('INSERT INTO calls(recall,at,host,model) VALUES(?,?,?,?)')
              .run(this.recall, at, this.host, this.model).lastInsertRowid,
          );
          db.prepare('INSERT INTO bodies(id,at,request) VALUES(?,?,?)').run(
            id,
            at,
            deflateSync(auditJson(body), { level: 1 }),
          );
          db.exec('COMMIT');
          return id;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      });
      this.call = id;
      const response = await next(input, init);
      if (id !== undefined)
        this.logs.write(() =>
          this.logs.db.prepare('UPDATE calls SET http=? WHERE id=?').run(response.status, id),
        );
      return response;
    };
  }
  observe(chunk: unknown, protocol: string) {
    this.usage.observe(chunk, protocol);
  }
  finish(message?: AssistantMessage) {
    const id = this.call;
    if (id === undefined) return;
    this.call = undefined;
    const status = message?.stopReason ?? 'interrupted';
    const usage = message && ['stop', 'toolUse', 'length'].includes(status) ? this.usage : new UsageReceipt();
    this.logs.write(() => {
      const db = this.logs.db;
      db.prepare(
        "UPDATE calls SET status=CASE WHEN ?='interrupted' AND http>=400 THEN 'error' ELSE ? END,input=?,hit=?,output=?,nanoyuan=? WHERE id=?",
      ).run(status, status, usage.input, usage.hit, usage.output, usage.nanoyuan(this.host, this.model), id);
      const visible = message?.content.flatMap((part): unknown[] => {
        if (part.type === 'text') return [{ text: part.text }];
        if (part.type === 'toolCall') return [{ name: part.name, arguments: part.arguments }];
        return [];
      });
      if (visible?.length) db.prepare('UPDATE bodies SET reply=? WHERE id=?').run(auditJson(visible), id);
    });
  }
}
