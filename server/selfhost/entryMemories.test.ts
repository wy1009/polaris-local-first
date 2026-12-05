import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { expect, it } from 'vitest';
import { entryMemoryPrompt, migrateEntryMemories } from './memory.js';
import { Store } from './store.js';
import { collaboratorFields } from '../../shared/protocol/collaborator.js';

it('moves the saved profile entries to Serein once and reads the current bodies on each turn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polaris-serein-entries-'));
  const path = join(dir, 'chat.sqlite');
  const old = new Store(path);
  old.db.prepare("INSERT INTO settings VALUES ('collaboratorOverrides',?)").run(JSON.stringify({
    memory: { personalMemories: ['已保存', '  ', '第二条'], inheritGlobal: false, crossConversationRecallEnabled: false },
  }));
  old.db.close();
  mkdirSync(join(dir, 'imports'));
  writeFileSync(join(dir, 'imports', 'persona.json'), JSON.stringify({
    activeCollaboratorId: 'c', personas: [{ id: 'c', memory: { personalMemories: ['更旧的备份'] } }],
  }));
  const store = new Store(path);
  const api = Fastify();
  let entries: string[] = [];
  let imports = 0;
  api.addHook('onRequest', async (req) => { expect(req.headers.authorization).toBe('Bearer fixture'); });
  api.post<{ Body: {entries: string[]} }>('/v1/library/entry-memories/import', async (req, reply) => {
    if (++imports === 1) return reply.code(503).send();
    entries = req.body.entries;
    return { imported: true };
  });
  api.get('/v1/library/entry-memories', async () => ({ items: entries }));
  const source = { apiUrl: await api.listen({ host: '127.0.0.1', port: 0 }), token: 'fixture' };
  const config = { apiUrl: 'http://127.0.0.1:1', token: 'separate-recall-key', entrySource: source };
  const diagnostics: string[] = [];
  const report = (code: string) => diagnostics.push(code);
  const prompt = () => entryMemoryPrompt(config, AbortSignal.timeout(3000), report);
  try {
    expect(store.collaborator().config.memory).toEqual({ inheritGlobal: false, crossConversationRecallEnabled: false });
    expect(collaboratorFields.safeParse({ memory: { personalMemories: ['旧客户端修改'] } }).success).toBe(false);
    await migrateEntryMemories(store.db, config, report);
    await migrateEntryMemories(store.db, config, report);
    expect(diagnostics).toEqual(['serein_entry_import_pending']);
    expect(await prompt()).toBe('[协作者记忆]\n已保存\n第二条');
    expect(await entryMemoryPrompt(source, AbortSignal.timeout(3000), report)).toBe(await prompt());
    entries = ['改过的条目'];
    expect(await prompt()).toBe('[协作者记忆]\n改过的条目');
    entries = [];
    const reopened = new Store(path);
    try { await migrateEntryMemories(reopened.db, config, report); }
    finally { reopened.db.close(); }
    expect(await prompt()).toBe('');
    expect(imports).toBe(2);
  } finally {
    await api.close();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
