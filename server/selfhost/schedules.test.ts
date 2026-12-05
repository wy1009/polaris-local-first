import { it, expect } from 'vitest';
import { Store } from './store.js';
import { tickSchedules } from './schedules.js';

it('runs a rule once in its configured timezone with two scheduler ticks and a repeated slot', () => {
  const store = new Store(':memory:');
  try {
    store.command({ type: 'conversation.create', epoch: store.epoch, conversationId: 'room', opId: 'new' });
    const { config, revision } = store.collaborator();
    const now = Date.UTC(2026, 11, 5, 1, 0);
    store.updateCollaborator(store.epoch, config.id, revision, {
      rules: [
        {
          id: 'morning',
          name: '早上',
          enabled: true,
          schedule: { kind: 'daily', time: '09:00' },
          timeZone: 'Asia/Shanghai',
          prompt: '早安',
          conversationId: 'room',
          createdAt: now - 86400000,
        },
      ],
    });
    tickSchedules(store, now - 60000);
    expect(store.conversation('room').messages).toHaveLength(0);
    tickSchedules(store, now);
    tickSchedules(store, now + 15000);
    expect(store.conversation('room').messages).toMatchObject([{ text: '早安', origin: 'trigger-runtime' }]);
  } finally {
    store.db.close();
  }
});

it('keeps the native rule deletion and dispatches a follow-latest rule into its own room', () => {
  const store = new Store(':memory:');
  try {
    const now = Date.UTC(2026, 11, 5);
    const { config, revision } = store.collaborator();
    store.updateCollaborator(store.epoch, config.id, revision, {
      rules: [
        {
          id: 'wake',
          name: 'wake',
          enabled: true,
          createdAt: now,
          timeZone: 'UTC',
          conversationId: null,
          prompt: 'fixture',
          schedule: { kind: 'interval', everyMinutes: 1 },
        },
      ],
    });
    tickSchedules(store, now);
    tickSchedules(store, now + 60000);
    const rooms = store.snapshot().conversations;
    expect(rooms).toHaveLength(1);
    expect(store.roomMetadata(String(rooms[0].conversationId)).collaboratorId).toBe(config.id);
    expect(store.conversation(String(rooms[0].conversationId)).messages).toMatchObject([{ text: 'fixture' }]);
    store.updateWorkspace({
      epoch: store.epoch,
      versions: { triggerRules: store.workspace.view().versions.triggerRules },
      values: { triggerRules: [] },
    });
    tickSchedules(store, now + 120000);
    expect(store.workspace.value('triggerRules')).toEqual([]);
    expect(store.db.prepare('select count(*) as n from runs').get()?.n).toBe(1);
  } finally {
    store.db.close();
  }
});
