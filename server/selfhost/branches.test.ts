import { expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { Store } from './store.js';
it('isolates retry, rejects a stale device, and erases a logical message on retained branches', () => {
  const store = new Store(':memory:');
  try {
    const base = () => ({ epoch: store.epoch, opId: randomUUID(), conversationId: 'room' });
    const first = store.command({ ...base(), type: 'conversation.create' });
    const send = store.command({
      ...base(),
      type: 'message.send',
      branchId: first.branchId,
      expectedHead: null,
      payload: { messageId: 'u', text: 'initial fixture' },
    });
    store.finish(store.claim()!, { text: 'one' });
    const view = store.conversation('room'),
      reply = view.messages[1];
    const retry = store.command({
      ...base(),
      type: 'message.retry',
      branchId: view.branchId,
      expectedHead: view.head,
      payload: { versionId: send.head! },
    });
    store.finish(store.claim()!, { text: 'two' });
    const next = store.conversation('room');
    expect(next.messages[1].messageId).toBe(reply.messageId);
    expect(next.messages[1].versionId).not.toBe(reply.versionId);
    expect(store.conversation('room', view.branchId).messages[1].text).toBe('one');
    expect(() =>
      store.command({
        ...base(),
        type: 'message.delete',
        branchId: view.branchId,
        expectedHead: view.head,
        payload: { versionId: send.head! },
      }),
    ).toThrow('branch_changed');
    store.command({
      ...base(),
      type: 'message.delete',
      branchId: retry.branchId,
      expectedHead: next.head,
      payload: { versionId: send.head! },
    });
    expect(store.conversation('room').messages).toEqual([]);
    expect(store.conversation('room', view.branchId).messages).toEqual([]);
    expect(store.conversation('room').title).not.toBe('initial fixture');
  } finally {
    store.db.close();
  }
});

it('synchronizes sidebar changes and rejects late writes to a deleted room', () => {
  const store = new Store(':memory:');
  try {
    const base = { epoch: store.epoch, conversationId: 'fixture' };
    const room = store.command({ ...base, opId: randomUUID(), type: 'conversation.create' });
    const target = { ...base, branchId: room.branchId, expectedHead: null };
    const rename = {
      ...target,
      type: 'conversation.rename' as const,
      payload: { title: 'A', previous: '' },
    };
    store.command({ ...rename, opId: randomUUID() });
    expect(() => store.command({ ...rename, opId: randomUUID() })).toThrow('title_changed');
    store.command({
      ...target,
      opId: randomUUID(),
      type: 'conversation.pin',
      payload: { pinned: true, previous: false },
    });
    expect(store.snapshot().conversations[0]).toMatchObject({ title: 'A', pinnedAt: expect.any(Number) });
    const sent = store.command({
      ...target,
      opId: randomUUID(),
      type: 'message.send',
      payload: { messageId: 'm', text: 'fixture' },
    });
    const running = store.claim()!;
    const deletion = {
      ...target,
      opId: randomUUID(),
      type: 'conversation.delete' as const,
      expectedHead: sent.head,
    };
    const receipt = store.command(deletion);
    expect(store.command(deletion)).toEqual(receipt);
    store.finish(running, { text: 'late reply' });
    expect(store.snapshot().conversations).toEqual([]);
    expect(() => store.conversation('fixture')).toThrow('conversation_not_found');
    expect(() => store.command({ ...rename, opId: randomUUID() })).toThrow('conversation_not_found');
    expect(store.db.prepare('SELECT text FROM versions').get()?.text).toBe('');
  } finally {
    store.db.close();
  }
});

it('keeps subsequent messages when editing an answer and forks only the selected prefix', () => {
  const store = new Store(':memory:');
  try {
    const command = () => ({ epoch: store.epoch, opId: randomUUID(), conversationId: 'original' });
    const room = store.command({ ...command(), type: 'conversation.create' });
    const card = {
      id: 'card',
      title: 'fixture',
      code: 'hello',
      language: 'text',
      mode: 'reference' as const,
    };
    store.command({
      ...command(),
      type: 'message.send',
      branchId: room.branchId,
      expectedHead: null,
      payload: { messageId: 'a', text: '', cardReference: card },
    });
    store.finish(store.claim()!, { text: 'first answer' });
    const first = store.conversation('original');
    expect(first.messages[0].cardReference).toEqual(card);
    store.command({
      ...command(),
      type: 'message.send',
      branchId: first.branchId,
      expectedHead: first.head,
      payload: { messageId: 'b', text: 'later question' },
    });
    store.finish(store.claim()!, { text: 'later answer' });
    const before = store.conversation('original');
    const edit = store.command({
      ...command(),
      type: 'message.edit',
      branchId: before.branchId,
      expectedHead: before.head,
      payload: { versionId: first.head!, text: 'edited answer', generate: false, keepFollowing: true },
    });
    const after = store.conversation('original');
    expect(after.messages.map((t) => t.text)).toEqual([
      '',
      'edited answer',
      'later question',
      'later answer',
    ]);
    expect(after.messages.map((t) => t.messageId)).toEqual(before.messages.map((t) => t.messageId));
    const fork = {
      ...command(),
      type: 'conversation.fork' as const,
      branchId: edit.branchId,
      expectedHead: edit.head,
      payload: { versionId: after.messages[1].versionId, newId: 'fork' },
    };
    expect(store.command(fork)).toEqual(store.command(fork));
    const copy = store.conversation('fork');
    expect(copy.messages.map((t) => t.text)).toEqual(['', 'edited answer']);
    expect(copy.messages[0].cardReference).toEqual(card);
    expect(copy.messages[0].messageId).not.toBe(after.messages[0].messageId);
    expect(store.conversation('original', before.branchId).messages[1].text).toBe('first answer');
  } finally {
    store.db.close();
  }
});

it('appends native notes linearly and preserves the old path when an earlier note changes', () => {
  const store = new Store(':memory:');
  try {
    const base = { epoch:store.epoch, conversationId:'notes' };
    let tip = store.command({...base,opId:'create',type:'conversation.create'});
    const note = (id:string,content:string) => ({id,content,role:'system' as const,timestamp:10,assetIds:[],metadata:{}});
    for (const id of ['first','second']) {
      tip = store.command({...base,opId:'append-'+id,type:'message.splice',expectedHead:tip.head,branchId:tip.branchId,
        payload:{parentId:tip.head,rows:[note(id,id)]}});
    }
    const old = store.conversation('notes');
    expect(old.branches).toHaveLength(1);
    store.command({...base,opId:'revise',type:'message.splice',expectedHead:tip.head,branchId:tip.branchId,
      payload:{parentId:null, rows:[note(old.messages[0].versionId,'revised'),{versionId:old.messages[1].versionId}]}});
    expect(store.conversation('notes').branches).toHaveLength(2);
    expect(store.conversation('notes').messages.map(m=>m.text)).toEqual(['revised','second']);
    expect(store.conversation('notes',old.branchId).messages.map(m=>m.text)).toEqual(['first','second']);
  } finally {store.db.close();}
});
