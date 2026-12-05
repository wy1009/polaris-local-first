import { expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './store.js';
import { collaboratorConfig, defaultSystemPrompt } from './collaborator.js';
import { createApi } from './http.js';
import { missingLocalSettings, safeImportedFields } from '../../shared/protocol/collaborator.js';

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
    expect(store.snapshot().collaborator).toMatchObject({ ...active, compiledPrompt: '' });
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

it('preserves native prompt modes on import and honors a manual clear from an older client', () => {
  const store = new Store(':memory:');
  try {
    expect(store.collaborator().config.compiledPrompt).toBe(defaultSystemPrompt);
    const imported = { id: 'native', baseId: 'null', generatedPromptMode: 'vnext', compiledPrompt: ' ' };
    const snapshot = () => collaboratorConfig(store.db, imported, store.epoch).config;
    expect(snapshot()).toMatchObject(imported);
    expect(snapshot().defaultedFields).not.toContain('compiledPrompt');
    store.db.prepare("INSERT INTO settings VALUES ('persona',?)").run(imported.compiledPrompt);
    expect(snapshot()).toMatchObject(imported);
    store.db.prepare("UPDATE settings SET value='' WHERE name='persona'").run();
    expect(snapshot()).toMatchObject({ generatedPromptMode: 'off', compiledPrompt: '' });
    const current = store.collaborator();
    const edited = store.updateCollaborator(store.epoch, current.config.id, current.revision, { compiledPrompt: '手写' });
    const cleared = store.updateCollaborator(store.epoch, current.config.id, edited.revision, { compiledPrompt: '' });
    expect(cleared.config).toMatchObject({ generatedPromptMode: 'off', compiledPrompt: '' });
  } finally { store.db.close(); }
});

it('writes only submitted settings, rejects stale devices and retains media, clears and settings across restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polaris-profile-edit-'));
  const path = join(dir, 'chat.sqlite');
  const store = new Store(path);
  const api = createApi(store, 'admin', () => {}, { root: dir });
  try {
    const devices = [store.pair(store.pairCode().code), store.pair(store.pairCode().code)];
    const first = store.snapshot();
    const put = (token: string, patch: object, revision = first.collaboratorRevision, epoch = first.epoch) =>
      api.inject({ method: 'PUT', url: '/v1/collaborator', headers: { authorization: 'Bearer ' + token },
        payload: { epoch, id: first.collaboratorId, revision, patch } });
    const id = '00112233-4455-4677-8899-aabbccddeeff';
    const patch = { compiledPrompt: 'owner', voice: { voiceId: 'voice-2' }, assistantAvatarAssetId: 'server-asset:' + id,
      advanced: { snippets: ['warm'], regexTriggers: '[]' }, room: { showChatAvatars: true },
      memory: { inheritGlobal: false, crossConversationRecallEnabled: false } };
    expect((await put('admin', patch)).statusCode).toBe(401);
    expect((await put(devices[0].token, patch)).statusCode).toBe(422);
    expect(store.collaborator().revision).toBe(first.collaboratorRevision);
    store.db.prepare('INSERT INTO uploads VALUES (?,?,?,?,?,1)').run(id, 'avatar.png', 'image/png', 1, 'a'.repeat(64));
    const response = await put(devices[0].token, patch);
    expect(response.statusCode).toBe(200);
    const saved = response.json();
    expect((await put(devices[0].token, patch)).json()).toEqual(saved);
    expect((await put(devices[1].token, { name: 'stale' })).statusCode).toBe(409);
    expect((await put(devices[1].token, { name: 'new' }, saved.revision, 'previous')).statusCode).toBe(409);
    expect((await put(devices[1].token, { advanced: { customHeaders: 'private' } }, saved.revision)).statusCode).toBe(422);
    const cleared = (await put(devices[1].token, { advanced: { snippets: [] } }, saved.revision)).json();
    expect(cleared.config).toMatchObject({ ...patch, advanced: { snippets: [], regexTriggers: '[]' } });
    expect(store.snapshot().cursor).toBe(first.cursor);
    const headers = { authorization: 'Bearer ' + devices[1].token };
    expect((await api.inject({ url: '/v1/assets/' + id + '/info', headers })).statusCode).toBe(200);
    const restarted = new Store(path);
    try { expect(restarted.collaborator()).toEqual(cleared); } finally { restarted.db.close(); }
    await put(devices[1].token, { assistantAvatarAssetId: null }, cleared.revision);
    expect((await api.inject({ url: '/v1/assets/' + id + '/info', headers })).statusCode).toBe(404);
  } finally { await api.close(); store.db.close(); rmSync(dir, { recursive: true, force: true }); }
});


it('imports only changed local fields into vacant server slots, including after an explicit clear', () => {
  const store = new Store(':memory:');
  try {
    const { config, revision } = store.collaborator();
    const cleared = store.updateCollaborator(store.epoch, config.id, revision, {
      description: '', userAvatarAssetId: null, advanced: { snippets: [] }
    });
    const local = safeImportedFields({
      name: '旧设备的协作者', description: '旧介绍', compiledPrompt: '本机指令', assistantAvatarShape: 'rounded',
      userAvatarAssetId: 'server-asset:00112233-4455-4677-8899-aabbccddeeff', deepDefinition: { hardBoundary: '边界' },
      advanced: { snippets: ['旧语气'], modelOverride: 'chosen-model', customHeaders: 'private' },
    });
    const defaults = { assistantAvatarShape: 'rounded' as const };
    const patch = missingLocalSettings(local, defaults, cleared.config);
    expect(patch).toEqual({
      name: '旧设备的协作者', compiledPrompt: '本机指令',
      advanced: { modelOverride: 'chosen-model' }, deepDefinition: { hardBoundary: '边界' },
    });
    const saved = store.updateCollaborator(store.epoch, config.id, cleared.revision, patch);
    expect(missingLocalSettings(local, defaults, saved.config)).toEqual({});
  } finally { store.db.close(); }
});
