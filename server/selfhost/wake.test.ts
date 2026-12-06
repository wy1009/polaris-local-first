import { it, expect } from 'vitest';
import { Store } from './store.js';

it('claims a room for one channel and releases the other designation', () => {
  const store = new Store(':memory:');
  try {
    store.command({ type: 'conversation.create', epoch: store.epoch, conversationId: 'room-a', opId: 'a' });
    store.command({ type: 'conversation.create', epoch: store.epoch, conversationId: 'room-b', opId: 'b' });
    const branch = (id: string) => {
      const room = store.conversation(id);
      return { branchId: String(room.branchId), expectedHead: room.head };
    };

    store.command({ type: 'conversation.qq', opId: 'q1', epoch: store.epoch, conversationId: 'room-a', ...branch('room-a'), payload: { enabled: true } });
    expect(store.qqConversationId()).toBe('room-a');
    expect(store.letoConversationId()).toBeUndefined();

    store.command({ type: 'conversation.leto', opId: 'l1', epoch: store.epoch, conversationId: 'room-a', ...branch('room-a'), payload: { enabled: true } });
    expect(store.letoConversationId()).toBe('room-a');
    expect(store.qqConversationId()).toBeUndefined();

    store.command({ type: 'conversation.qq', opId: 'q2', epoch: store.epoch, conversationId: 'room-b', ...branch('room-b'), payload: { enabled: true } });
    expect(store.qqConversationId()).toBe('room-b');
    expect(store.letoConversationId()).toBe('room-a');

    store.command({ type: 'conversation.leto', opId: 'l2', epoch: store.epoch, conversationId: 'room-a', ...branch('room-a'), payload: { enabled: false } });
    expect(store.letoConversationId()).toBeUndefined();

    const snapshot = store.snapshot().conversations;
    expect(snapshot.find((room) => room.conversationId === 'room-a')?.letoConversation).toBe(false);
    expect(snapshot.find((room) => room.conversationId === 'room-b')?.qqConversation).toBe(true);
  } finally {
    store.db.close();
  }
});