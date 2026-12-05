import { afterEach, beforeEach, expect, it } from 'vitest';
import { Store } from './store.js';

let store: Store;
beforeEach(() => {
  store = new Store(':memory:');
  store.command({ type: 'conversation.create', epoch: store.epoch, opId: 'fixture', conversationId: 'room' });
});
afterEach(() => store.db.close());

function seed(count: number, text = (i: number) => String(i)) {
  const message = store.db.prepare("INSERT INTO messages VALUES (?, 'room')");
  const version = store.db.prepare('INSERT INTO versions VALUES (?, ?, ?, ?, ?, ?)');
  for (let i = 1; i <= count; i++) {
    const id = String(i);
    message.run(id);
    version.run(id, id, i > 1 ? String(i - 1) : null, i % 2 ? 'user' : 'assistant', text(i), i);
  }
}

function ids(head: number, target?: string) {
  return store.modelHistory(String(head), target).turns.map(t => Number(t.messageId));
}

it('keeps the same prefix between strides and drops exactly 25 messages for a target of 100', () => {
  seed(138);
  const expected = (start: number, end: number) => Array.from({ length: end - start + 1 }, (_, i) => start + i);
  for (const [head, first] of [[1, 1], [100, 1], [112, 1], [113, 26], [114, 26], [137, 26], [138, 51]]) {
    expect(ids(head, '100')).toEqual(expected(first, head));
  }
  expect(ids(113, '')).toEqual(expected(1, 113));
  expect(ids(113, '1')).toEqual([113]);
  expect(ids(8, '7')).toEqual(expected(1, 8));
  expect(ids(9, '7')).toEqual(expected(3, 9));
  expect(ids(112, '100')).toEqual(expected(1, 112)); // Revisit an earlier branch head.
});

it('anchors to eligible messages on the current branch even when the byte budget trims its start', () => {
  seed(140, i => i === 1 ? 'x'.repeat(90_001) : String(i));
  const trigger = store.db.prepare("INSERT INTO imported_meta VALUES ('version', ?, ?)");
  for (const id of ['2', '10', '114']) trigger.run(id, JSON.stringify({ origin: 'trigger-runtime' }));

  // Message 1 exceeds the byte budget. Its assistant successor is omitted as a partial turn.
  // Message 2 is also an old trigger, so only message 1 advances the phase before the raw suffix.
  const before = ids(114, '100');
  expect(before[0]).toBe(3);
  expect(before.at(-1)).toBe(114); // An active trigger still occupies the current input slot.
  expect(before).not.toContain(10);
  expect(ids(115, '100')[0]).toBe(3); // Previous trigger disappears, eligible length is still 112.
  const { raw, turns } = store.modelHistory('116', '100');
  expect(raw[0].messageId).toBe('3');
  expect(turns).toHaveLength(88);
  expect(turns[0].messageId).toBe('28');
  expect(turns.some(t => t.origin)).toBe(false);

  store.db.prepare("INSERT INTO versions VALUES ('fork', '116', '50', 'user', 'other branch', 141)").run();
  const fork = store.modelHistory('fork', '100').turns;
  expect(fork[0].messageId).toBe('3');
  expect(fork.at(-1)?.versionId).toBe('fork');
  expect(fork.some(t => t.versionId === '51')).toBe(false);
});
