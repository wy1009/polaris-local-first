import { createHash, randomUUID } from 'node:crypto';
import { Store, Problem } from './store.js';
import type { ScheduleRule } from '../../shared/protocol/collaborator.js';

function occurrence(rule: ScheduleRule, now: number) {
  if (rule.schedule.kind === 'interval') {
    const interval = rule.schedule.everyMinutes * 60_000;
    const slot = Math.floor((now - rule.createdAt) / interval);
    return slot >= 1 ? String(rule.createdAt + slot * interval) : null;
  }
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: rule.timeZone,
    dateStyle: 'short',
    timeStyle: 'short',
    hourCycle: 'h23',
  }).formatToParts(now);
  const part = (kind: Intl.DateTimeFormatPartTypes) => parts.find((p) => p.type === kind)?.value;
  return part('hour') + ':' + part('minute') === rule.schedule.time
    ? [part('year'), part('month'), part('day'), rule.schedule.time].join('-')
    : null;
}
export function deliverRule(store: Store, rule: ScheduleRule, slot: string) {
  const opId =
    'schedule:' +
    createHash('sha256')
      .update(JSON.stringify([rule.id, slot]))
      .digest('hex');
  if (store.db.prepare('SELECT 1 FROM operations WHERE opId=?').get(opId)) return;
  const rooms = store.snapshot().conversations;
  const room = rule.conversationId
    ? rooms.find((r) => r.conversationId === rule.conversationId)
    : rooms.sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0))[0];
  if (!room) throw new Problem(409, 'schedule_conversation_unavailable');
  if (
    store.db
      .prepare("SELECT 1 FROM runs WHERE conversationId=? AND status IN ('queued','running')")
      .get(room.conversationId)
  )
    throw new Problem(409, 'schedule_conversation_busy');
  store.command({
    type: 'message.send',
    opId,
    epoch: store.epoch,
    conversationId: String(room.conversationId),
    branchId: String(room.branchId),
    expectedHead: room.head === null ? null : String(room.head),
    payload: { messageId: randomUUID(), text: rule.prompt },
  }, 'trigger-runtime');
}
export function tickSchedules(store: Store, now = Date.now()) {
  for (const rule of store.collaborator().config.rules ?? []) {
    if (!rule.enabled) continue;
    const slot = occurrence(rule, now);
    if (!slot) continue;
    try {
      deliverRule(store, rule, slot);
    } catch (e) {
      if (!(e instanceof Problem && e.status === 409)) throw e;
    }
  }
}
