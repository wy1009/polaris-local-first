import { expect, test } from 'vitest';
import { Store } from './store.js';

test('restart reclaims queued work and marks an interrupted provider call without replaying it', () => {
  const store = new Store(':memory:');
  try {
    const { code, expires } = store.pairCode();
    expect(expires - Date.now()).toBeLessThanOrEqual(300_000);
    store.db.prepare('UPDATE pairing SET expires=0').run();
    expect(() => store.pair(code)).toThrow('invalid_pair_code');
    const base = { epoch: store.epoch, conversationId: 'c' };
    const created = store.command({ ...base, opId: 'create', type: 'conversation.create' });
    const sent = store.command({
      ...base,
      opId: 'send',
      type: 'message.send',
      branchId: created.branchId,
      expectedHead: null,
      payload: { text: 'fixture', messageId: 'm' },
    });
    const interrupted = store.claim()!;
    store.progress(interrupted, '', 'Partial thought');
    expect(store.conversation('c').run).toMatchObject({ thinkingText: 'Partial thought' });
    expect(store.claim()).toBeUndefined();
    store.db.prepare('UPDATE runs SET leaseUntil=0 WHERE id=?').run(interrupted.id);
    expect(store.claim()).toBeUndefined();
    expect(store.run(interrupted.id)).toMatchObject({ status: 'failed', error: 'run_interrupted' });
    expect(store.conversation('c').run).toMatchObject({ thinkingText: null });
    store.finish(interrupted, { text: 'late completion' });
    expect(store.conversation('c').head).toBe(sent.head);
    const revision = store.command({
      ...base,
      opId: 'retry-edit',
      type: 'message.edit',
      branchId: created.branchId,
      expectedHead: sent.head,
      payload: { versionId: sent.head!, text: 'revised', generate: true },
    });
    expect(store.claim()?.input).toBe(revision.head);
  } finally {
    store.db.close();
  }
});
