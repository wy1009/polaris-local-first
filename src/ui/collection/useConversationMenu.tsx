import { useEffect, useRef, useState, type HTMLAttributes } from 'react';
import { setConversationFlag } from '../../app/sync/session';
import { useI18n } from '../../i18n';
import { Icon } from '../Icon';
import { CreateActionSheet } from '../create/CreateActionSheet';

type Room = Pick<import('../../types/domain').Conversation,
  'id' | 'memoryEnabled' | 'privateRecallEnabled' | 'qqConversation' | 'letoConversation'>;

// Channels that can claim a room as their ingress target. A room carries at
// most one designation, so these render as one "assign to" choice.
const channelFlags = [
  { field: 'qqConversation', command: 'conversation.qq', icon: 'navDialogue',
    tag: 'desktop.qqConversationTag', label: 'desktop.assignQQ' },
  { field: 'letoConversation', command: 'conversation.leto', icon: 'navDialogue',
    tag: 'desktop.letoConversationTag', label: 'desktop.assignLeto' },
] as const;

const roomFlags = [
  { field: 'memoryEnabled', command: 'conversation.memory', icon: 'memoryShelf',
    tag: 'desktop.memoryExcludedTag', tagWhen: false, enable: 'desktop.includeInMemory', disable: 'desktop.excludeFromMemory' },
  { field: 'privateRecallEnabled', command: 'conversation.privateRecall', icon: 'eye',
    tag: 'desktop.privateRecallDisabledTag', tagWhen: false, enable: 'desktop.enablePrivateRecall', disable: 'desktop.disablePrivateRecall' },
] as const;

export function conversationStatusTags(room: Room) {
  return [
    ...roomFlags.filter(flag => room[flag.field] === flag.tagWhen),
    ...channelFlags.filter(flag => room[flag.field] === true),
  ];
}

export function ConversationStatusTags({ room }: { room: Room }) {
  const { t } = useI18n();
  const active = conversationStatusTags(room);
  if (!active.length) return null;
  return (
    <span className="conversation-status-tags">
      {active.map(flag => <span key={flag.field}>{t(flag.tag)}</span>)}
    </span>
  );
}

export function ConversationSettingsActions({ room, className, close }: {
  room: Room; className: string; close: () => void;
}) {
  const { t } = useI18n();
  const [assignOpen, setAssignOpen] = useState(false);
  const assigned = channelFlags.find(flag => room[flag.field] === true);
  return <>
    {roomFlags.map(flag => {
      const enabled = room[flag.field];
      if (enabled === undefined) return null;
      return (
        <button key={flag.field} type="button" className={className} onClick={() => {
          setConversationFlag(room.id, flag.command, !enabled);
          close();
        }}>
          <Icon name={flag.icon} size={14} />
          <span>{t(enabled ? flag.disable : flag.enable)}</span>
        </button>
      );
    })}
    <div className="conversation-assign-group">
      <button type="button" className={className} aria-expanded={assignOpen}
        aria-haspopup="menu"
        onClick={() => setAssignOpen(open => !open)}>
        <Icon name={assigned?.icon ?? 'navDialogue'} size={14} />
        <span>{assigned ? t('desktop.assignToCurrent', { channel: t(assigned.tag) }) : t('desktop.assignToMenu')}</span>
      </button>
      {assignOpen ? (
        <div className="conversation-assign-submenu" role="menu">
          {channelFlags.map(flag => {
            const enabled = room[flag.field] === true;
            return (
              <button key={flag.field} type="button" className={className} role="menuitemradio"
                aria-checked={enabled}
                onClick={() => {
                  // Claiming the room for one channel releases the other.
                  setConversationFlag(room.id, flag.command, !enabled);
                  close();
                }}>
                <Icon name="check" size={13} />
                <span>{t(flag.label)}</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  </>;
}

export type ConversationMenuOptions = {
  pinned?: boolean;
  onPinToggle?: () => void;
  onStartRename?: () => void;
};

export function useConversationMenu(room: Room, title: string, onDelete: () => void, editing = false, options?: ConversationMenuOptions) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const hold = useRef<{ timer: number; x: number; y: number } | null>(null);
  const suppressClick = useRef(false);
  const cancel = () => {
    if (hold.current) window.clearTimeout(hold.current.timer);
    hold.current = null;
  };
  useEffect(() => cancel, [room.id]);
  const show = () => {
    cancel();
    suppressClick.current = true;
    setOpen(true);
  };
  const pressProps: HTMLAttributes<HTMLElement> = editing ? {} : {
    onContextMenu(event) {
      if ((event.target as HTMLElement).closest('input,textarea')) return;
      event.preventDefault();
      show();
    },
    onKeyDown(event) {
      if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
        event.preventDefault();
        show();
      }
    },
    onPointerDown(event) {
      cancel();
      suppressClick.current = false;
      if (!event.isPrimary || event.button !== 0 || event.pointerType === 'mouse' ||
          (event.target as HTMLElement).closest('[data-conversation-action]')) return;
      hold.current = { timer: window.setTimeout(show, 500), x: event.clientX, y: event.clientY };
    },
    onPointerMove(event) {
      const p = hold.current;
      if (p && Math.hypot(event.clientX - p.x, event.clientY - p.y) >= 8) cancel();
    },
    onPointerUp: cancel, onPointerCancel: cancel, onPointerLeave: cancel,
    onTouchEnd(event) {
      // A long press opens the sheet under the finger. Swallow the tap the
      // browser would dispatch to its backdrop when that finger lifts.
      if (suppressClick.current) event.preventDefault();
    },
    onClickCapture(event) {
      if (!suppressClick.current) return;
      event.preventDefault();
      event.stopPropagation();
      suppressClick.current = false;
    },
  };
  const menu = open && (
    <CreateActionSheet open ariaLabel={t('desktop.conversationActions', { title })} onClose={() => setOpen(false)}>
      {options?.onPinToggle ? (
        <button type="button" className="user-bubble-action-btn" onClick={() => {
          close();
          options.onPinToggle?.();
        }}>
          <Icon name="pin" size={14} />
          <span>{t(options.pinned ? 'desktop.unpinConversation' : 'desktop.pinConversation')}</span>
        </button>
      ) : null}
      {options?.onStartRename ? (
        <button type="button" className="user-bubble-action-btn" onClick={() => {
          close();
          options.onStartRename?.();
        }}>
          <Icon name="edit" size={14} />
          <span>{t('desktop.renameConversation')}</span>
        </button>
      ) : null}
      <ConversationSettingsActions room={room} className="user-bubble-action-btn" close={() => setOpen(false)} />
      <button type="button" className="user-bubble-action-btn danger" onClick={() => {
        setOpen(false);
        onDelete();
      }}>
        <Icon name="trash" size={14} />
        <span>{t('desktop.deleteConversationAction')}</span>
      </button>
    </CreateActionSheet>
  );
  return { pressProps, menu, openMenu: () => setOpen(true), open };
}
