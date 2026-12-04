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
      payload: { versionId: reply.versionId },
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
