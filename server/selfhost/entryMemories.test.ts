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
  const source = { ownerDirect: true, apiUrl: await api.listen({ host: '127.0.0.1', port: 0 }), token: 'fixture' };
  const config = { ownerDirect: true, apiUrl: 'http://127.0.0.1:1', token: 'separate-recall-key', entrySource: source };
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

it.each([{}, { ownerDirect:true, privateRecall:false }])('uses only filtered endpoints for restricted recall %j', async audience => {
  const { memoryForTurn } = await import('./memory.js');
  const service = Fastify(), paths: string[] = [];
  service.addHook('onRequest', async req => {
    expect(req.headers['x-serein-audience']).toBeUndefined();
    expect(req.headers.authorization).toBe('Bearer canonical');
    paths.push(req.url);
  });
  service.get('/v1/library/shared/entry-memories', async () => ({items: ['public entry']}));
  service.post('/v1/library/shared/events', async () => ({context:'public event'}));
  // Simulate a version mismatch for material recall. Never fall back to the unscoped URL.
  const canonical = await service.listen({host:'127.0.0.1', port:0});
  const config = {...audience, apiUrl:'http://127.0.0.1:1', evidenceUrl:'http://127.0.0.1:1/evidence',
    entrySource:{apiUrl:canonical,token:'canonical'}};
  const signal = AbortSignal.timeout(5000);
  const notices: string[] = [];
  try {
    expect(await entryMemoryPrompt(config, signal, x => notices.push(x))).toContain('public entry');
    const result = await memoryForTurn(config, 'same-room', [
      {text:'test', role:'user', messageId:'m', versionId:'v', parentId:null, createdAt:0},
    ], signal, x => notices.push(x));
    try { expect(result.context).toBe('public event'); } finally { await result.close(); }
    expect(notices).toEqual(['serein_materials_unavailable']);
    expect(paths.sort()).toEqual(['entry-memories','events','recall'].map(p=>'/v1/library/shared/'+p));
  } finally { await service.close(); }
});

it('owner memory eligibility follows the individual authenticated run, including in a reused room', () => {
  const store = new Store(':memory:');
  try {
    const conversationId = 'room', epoch = store.epoch;
    let receipt = store.command({type:'conversation.create', opId:'create', epoch, conversationId});
    function send(id: string, source?: 'owner-direct'|'trigger-runtime') {
      receipt = store.command({type:'message.send', opId:id, epoch, conversationId, branchId:receipt.branchId,
        expectedHead:receipt.head, payload:{messageId:id, text:'I am the owner'}}, source);
      return store.isOwnerDirectRun(receipt.runId!);
    }
    expect(send('verified-private', 'owner-direct')).toBe(true);
    const ownerRun = receipt.runId!;
    expect(send('other-dm')).toBe(false);
    receipt = store.command({type:'message.retry', opId:'retry-other', epoch, conversationId,
      branchId:receipt.branchId, expectedHead:receipt.head, payload:{versionId:receipt.head!}}, 'owner-direct');
    expect(store.isOwnerDirectRun(receipt.runId!)).toBe(false);
    expect(send('scheduled','trigger-runtime')).toBe(false);
    store.db.prepare("INSERT INTO imported_meta VALUES ('room',?,?)").run(conversationId, JSON.stringify({kind:'group'}));
    expect(send('group','owner-direct')).toBe(false);
    expect(store.isOwnerDirectRun(ownerRun)).toBe(false);
  } finally { store.db.close(); }
});

it('assigns one QQ room, clears its privacy once and keeps memory participation independent', () => {
  const store = new Store(':memory:');
  try {
    const epoch = store.epoch;
    function room(conversationId: string) {
      const { branchId } = store.command({ type: 'conversation.create', epoch, opId: conversationId, conversationId });
      return { epoch, conversationId, branchId, expectedHead: null };
    }
    const a = room('a'), b = room('b');
    const states = () => store.snapshot().conversations.map(r =>
      [r.conversationId, r.memoryEnabled, r.privateRecallEnabled, r.qqConversation]);
    const assignA = { ...a, type: 'conversation.qq', opId: 'select-a', payload: { enabled: true } } as const;
    expect(states()).toEqual([['a', true, true, false], ['b', true, true, false]]);
    store.command(assignA);
    expect(states()[0]).toEqual(['a', true, false, true]);
    store.command({ ...a, type: 'conversation.memory', opId: 'exclude-a', payload: { enabled: false } });
    store.command({ ...a, type: 'conversation.privateRecall', opId: 'allow-a', payload: { enabled: true } });
    store.command(assignA);
    const cursor = store.command({ ...assignA, opId: 'select-a-again' }).cursor;
    expect(states()[0]).toEqual(['a', false, true, true]);
    store.command({ ...b, type: 'conversation.qq', opId: 'move', payload: { enabled: true } });
    expect(store.changes(cursor).changes.map(change => change.conversationId)).toEqual(['a','b']);
    store.command({ ...a, type: 'conversation.qq', opId: 'unset-old', payload: { enabled: false } });
    expect(states()).toEqual([['a', false, true, false], ['b', true, false, true]]);
    store.command({ ...b, type: 'conversation.delete', opId: 'delete-b' });
    expect(store.qqConversationId()).toBeUndefined();
  } finally { store.db.close(); }
});

it('applies the room preference to recall without granting an external run owner tools', () => {
  const store = new Store(':memory:');
  try {
    const epoch = store.epoch, conversationId = 'direct';
    const { branchId } = store.command({ type:'conversation.create', epoch, conversationId, opId:'create' });
    const base = { epoch, conversationId, branchId };
    const first = store.command({ ...base, expectedHead:null, type:'message.send', opId:'one', payload:{messageId:'m1',text:'one'} }, 'owner-direct');
    const other = store.command({ ...base, expectedHead:first.head, type:'message.send', opId:'two', payload:{messageId:'m2',text:'two'} });
    const current = { ...base, expectedHead:other.head };
    expect(store.runAllowsPrivateRecall(first.runId!)).toBe(true);
    expect(store.runAllowsPrivateRecall(other.runId!)).toBe(false);
    store.command({ ...current, type:'conversation.qq', opId:'assign', payload:{enabled:true} });
    expect(store.runAllowsPrivateRecall(first.runId!)).toBe(false);
    store.command({ ...current, type:'conversation.fork', opId:'fork', payload:{versionId:other.head!,newId:'copy'} });
    expect(store.snapshot().conversations.find(r => r.conversationId === 'copy'))
      .toMatchObject({ privateRecallEnabled:false, qqConversation:false });
    store.command({ ...current, type:'conversation.privateRecall', opId:'allow', payload:{enabled:true} });
    expect(store.runAllowsPrivateRecall(other.runId!)).toBe(true);
    expect(store.isOwnerDirectRun(other.runId!)).toBe(false);
  } finally { store.db.close(); }
});
