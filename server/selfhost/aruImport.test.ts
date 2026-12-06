import { expect, it } from 'vitest';
import JSZip from 'jszip';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from './store.js';

it('keeps converted reasoning and recovers only unambiguous matching Aru replies', async () => {
  const root = mkdtempSync(join(tmpdir(), 'aru-reasoning-'));
  try {
    const template = join(root, 'template.sqlite');
    new Store(template).db.close();
    const pack = new JSZip();
    pack.file('manifest.json', JSON.stringify({
      format: 'polaris-export', version: 1, stores: { chat: 'chat.json', persona: 'persona.json' },
      assets: { index: 'assets.json', count: 0 },
    }));
    pack.file('assets.json', '[]');
    pack.file('persona.json', '{}');
    const messages = ['converted', 'existing', 'missing', 'revision', 'ambiguous', 'edited'].map(id => ({
      id, role: 'assistant', content: 'body', timestamp: 42,
      reasoning: id === 'converted' ? 'from conversion' : undefined,
      thinkingText: id === 'existing' ? 'keep' : undefined,
    }));
    pack.file('chat.json', JSON.stringify({ conversations: [{ id: 'room', messages }] }));
    writeFileSync(join(root, 'converted.zip'), await pack.generateAsync({ type: 'nodebuffer' }));

    const path = join(root, 'aru.sqlite');
    const db = new DatabaseSync(path);
    db.exec(`CREATE TABLE message(id,conversationId,role,createdAt,deletedAt,content,reasoning,generationId);
      CREATE TABLE message_revision(messageId,role,content,reasoning,generationId)`);
    for (const { id } of messages) {
      const body = id === 'edited' || id === 'revision' ? 'new body' : 'body';
      db.prepare("INSERT INTO message VALUES (?,'room','assistant',42,NULL,?,'original','current')").run(id, body);
    }
    for (const id of ['ambiguous', 'revision'])
      db.prepare("INSERT INTO message_revision VALUES (?,'assistant','body','old thought','old')").run(id);
    db.close();
    const raw = new JSZip();
    raw.file('manifest.json', JSON.stringify({ format: 'polaris-native-archive', databasePath: 'database.sqlite' }));
    raw.file('database.sqlite', readFileSync(path));
    writeFileSync(join(root, 'raw.zip'), await raw.generateAsync({ type: 'nodebuffer' }));
    const active = join(root, 'active');
    execFileSync('python3', ['server/selfhost/ops/import_polaris.py', join(root, 'converted.zip'),
      active, template, '--origin', 'aru', '--aru-archive', join(root, 'raw.zip')]);
    const store = new Store(join(active, 'chat.sqlite'));
    try {
      const turns = store.conversation('room').messages;
      expect(turns.map(t => t.thinkingText)).toEqual(['from conversion', 'keep', 'original', 'old thought', undefined, undefined]);
      expect(turns.every(t => t.text === 'body')).toBe(true);
    } finally { store.db.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
