// Native group conversations include lanes, member history and artifacts. Direct conversations
// keep their branch timeline on the chat service; only their additional native fields live here.
import { createStore } from 'zustand/vanilla';
import type { Conversation } from '../../types/domain';

type RoomDetail = Partial<
  Pick<
    Conversation,
    'draft' | 'activeProjectId' | 'collaboratorId' | 'task' | 'toolLedger' | 'workspaceLedger'
  >
> & { id: string };
export interface NativeRooms {
  groupConversations: Conversation[];
  roomDetails: RoomDetail[];
}
export const nativeRooms = createStore<NativeRooms>(() => ({ groupConversations: [], roomDetails: [] }));
const detailKeys = [
  'draft',
  'activeProjectId',
  'collaboratorId',
  'task',
  'toolLedger',
  'workspaceLedger',
] as const;

export function recordRoomChanges(before: Conversation[], after: Conversation[]) {
  if (before === after) return;
  const previous = new Map(before.map((room) => [room.id, room]));
  const groups = after.filter((room) => room.kind === 'group');
  const oldGroups = before.filter((room) => room.kind === 'group');
  const patch: Partial<NativeRooms> = {};
  if (groups.length !== oldGroups.length || groups.some((g, i) => g !== oldGroups[i]))
    patch.groupConversations = groups;
  const details = new Map(nativeRooms.getState().roomDetails.map((row) => [row.id, row]));
  let changed = false;
  for (const room of after) {
    const old = previous.get(room.id);
    if (!old || old === room || room.kind === 'group') continue;
    const fields = detailKeys.filter((key) => old[key] !== room[key]);
    if (!fields.length) continue;
    details.set(room.id, {
      ...details.get(room.id),
      id: room.id,
      ...Object.fromEntries(fields.map((key) => [key, room[key] ?? (key === 'draft' ? '' : null)])),
    });
    changed = true;
  }
  if (changed) patch.roomDetails = [...details.values()];
  if (Object.keys(patch).length) nativeRooms.setState(patch);
}
