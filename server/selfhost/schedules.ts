import { createHash, randomUUID } from 'node:crypto';
import { Store, Problem } from './store.js';
import type { PolarisTriggerRule } from '../../src/types/domain/companion.js';
import { ruleSchema, type ScheduleRule } from '../../shared/protocol/collaborator.js';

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
export function deliverRule(
  store: Store,
  rule: ScheduleRule,
  slot: string,
  collaboratorId = store.collaborator().config.id,
) {
  const opId =
    'schedule:' +
    createHash('sha256')
      .update(JSON.stringify([rule.id, slot]))
      .digest('hex');
  if (store.db.prepare('SELECT 1 FROM operations WHERE opId=?').get(opId)) return;
  const snapshot = store.snapshot();
  const rooms = snapshot.conversations.filter((room) => {
    const owner = store.roomMetadata(String(room.conversationId)).collaboratorId;
    return (owner === undefined ? snapshot.collaboratorId : owner) === collaboratorId;
  });
  let room = rule.conversationId
    ? rooms.find((r) => r.conversationId === rule.conversationId)
    : rooms.sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0))[0];
  if (!room && !rule.conversationId) {
    const conversationId = randomUUID();
    store.command({
      type: 'conversation.create',
      opId: opId + ':room',
      epoch: store.epoch,
      conversationId,
      payload: { collaboratorId },
    });
    room = store.snapshot().conversations.find((row) => row.conversationId === conversationId);
  }
  if (!room) throw new Problem(409, 'schedule_conversation_unavailable');
  if (
    store.db
      .prepare("SELECT 1 FROM runs WHERE conversationId=? AND status IN ('queued','running')")
      .get(room.conversationId)
  )
    throw new Problem(409, 'schedule_conversation_busy');
  store.command(
    {
      type: 'message.send',
      opId,
      epoch: store.epoch,
      conversationId: String(room.conversationId),
      branchId: String(room.branchId),
      expectedHead: room.head === null ? null : String(room.head),
      payload: { messageId: randomUUID(), text: rule.prompt },
    },
    'trigger-runtime',
    store.bark.owner(rule.id),
  );
}
function nextRun(rule: ScheduleRule, now: number) {
  if (rule.schedule.kind === 'interval') return now + rule.schedule.everyMinutes * 60_000;
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: rule.timeZone,
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const start = now - (now % 60_000) + 60_000;
  for (let minute = start; minute <= start + 72 * 3_600_000; minute += 60_000) {
    if (formatter.format(minute) === rule.schedule.time) return minute;
  }
  throw Error('schedule_time_unavailable');
}
export function legacyRuleRows(
  rules: ScheduleRule[],
  owner: string,
  existing: PolarisTriggerRule[],
  now: number,
) {
  return rules.map((rule) => {
    const old = existing.find((row) => row.id === rule.id);
    const same =
      old && old.timeZone === rule.timeZone && JSON.stringify(old.schedule) === JSON.stringify(rule.schedule);
    const next = same ? old.nextRunAt : occurrence(rule, now) ? now : nextRun(rule, now);
    return {
      id: rule.id,
      name: rule.name,
      enabled: rule.enabled,
      source: 'schedule' as const,
      webhookSecret: old?.webhookSecret ?? randomUUID(),
      timeZone: rule.timeZone,
      schedule: rule.schedule,
      target: {
        collaboratorId: owner,
        conversationMode: rule.conversationId ? ('fixed' as const) : ('follow-latest' as const),
        conversationId: rule.conversationId,
      },
      action: { prompt: rule.prompt },
      createdAt: rule.createdAt,
      updatedAt: now,
      lastRunAt: old?.lastRunAt ?? null,
      nextRunAt: next,
      lastError: old?.lastError ?? null,
    };
  });
}
export function scheduleFromNative(row: PolarisTriggerRule) {
  return ruleSchema.safeParse({
    id: row.id,
    name: row.name,
    enabled: row.enabled,
    prompt: row.action?.prompt,
    schedule: row.schedule,
    timeZone: row.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    createdAt: row.createdAt,
    conversationId: row.target?.conversationMode === 'fixed' ? row.target.conversationId : null,
  });
}
export function tickSchedules(store: Store, now = Date.now()) {
  if (!store.workspace.has('triggerRules')) {
    const profile = store.collaborator().config;
    if (!profile.rules?.length) return;
    store.updateWorkspace({
      epoch: store.epoch,
      values: { triggerRules: legacyRuleRows(profile.rules, profile.id, [], now) },
      versions: {},
    });
  }
  const native = store.workspace.value('triggerRules') as PolarisTriggerRule[];
  const rules = native.map((row) => {
    if (
      !row.enabled ||
      typeof row.nextRunAt !== 'number' ||
      row.nextRunAt > now ||
      !row.target?.collaboratorId
    )
      return row;
    const result = scheduleFromNative(row);
    if (!result.success) return row;
    try {
      deliverRule(store, result.data, String(row.nextRunAt), row.target.collaboratorId);
      return { ...row, lastRunAt: now, nextRunAt: nextRun(result.data, now), lastError: null };
    } catch (err) {
      if (!(err instanceof Problem && err.status === 409)) throw err;
      return row.lastError === err.code ? row : { ...row, lastError: err.code };
    }
  });
  if (rules.some((row, i) => row !== native[i]))
    store.updateWorkspace({
      epoch: store.epoch,
      values: { triggerRules: rules },
      versions: { triggerRules: store.workspace.view().versions.triggerRules },
    });
}
