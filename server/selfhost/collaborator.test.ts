import { expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './store.js';
import { createApi } from './http.js';
import { defaultSystemPrompt } from './collaborator.js';

it('serves only the active profile, the effective model prompt and independent config revisions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polaris-persona-'));
  mkdirSync(join(dir, 'imports'));
  const active = { id: 'active', name: 'Imported', description: '印象', purpose: '定位', userName: 'Original' };
  writeFileSync(join(dir, 'imports', 'persona.json'), JSON.stringify({
    activeCollaboratorId: active.id,
    personas: [{ id: 'other', name: 'Other' }, { ...active, advanced: { customHeaders: 'private' } }],
  }));
  const store = new Store(join(dir, 'chat.sqlite'));
  const api = createApi(store, 'admin', () => {});
  try {
    expect(store.snapshot().collaborator).toMatchObject({ ...active, compiledPrompt: defaultSystemPrompt });
    const meta = store.db.prepare("INSERT INTO imported_meta VALUES ('persona',?,?)");
    meta.run('other', JSON.stringify({ userName: 'Other user' }));
    meta.run(active.id, JSON.stringify({ name: 'Imported from Aru', userName: '', messageTemplate: '<{{message}}>' }));
    const prompt = '指令原文\n{{user}}';
    store.db.prepare("INSERT INTO settings VALUES ('persona',?)").run(prompt);
    const { token } = store.pair(store.pairCode().code);
    const headers = { authorization: 'Bearer ' + token };
    const url = '/v1/snapshot';
    expect((await api.inject({ url })).statusCode).toBe(401);
    const first = (await api.inject({ url, headers })).json();
    expect(first.collaborator).toEqual({
      ...active, name: 'Imported from Aru', userName: '', messageTemplate: '<{{message}}>', compiledPrompt: prompt,
    });
    expect(first.collaboratorId).toBe(active.id);
    expect(first.collaboratorName).toBe(first.collaborator.name);
    const conditional = url + '?knownCollaborator=' + first.collaboratorRevision;
    expect((await api.inject({ url: conditional, headers })).json().collaborator).toBeUndefined();
    store.db.prepare("UPDATE settings SET value='' WHERE name='persona'").run();
    const changes = store.changes(first.cursor);
    expect(changes.changes).toEqual([]);
    expect(changes.collaboratorRevision).not.toBe(first.collaboratorRevision);
    const updated = (await api.inject({ url: conditional, headers })).json();
    expect(updated.collaboratorRevision).toBe(changes.collaboratorRevision);
    expect(updated.collaborator.compiledPrompt).toBe('');
  } finally {
    await api.close();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
