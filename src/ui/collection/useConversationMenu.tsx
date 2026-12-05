import { useEffect, useRef, useState, type HTMLAttributes } from 'react';
import { setConversationFlag } from '../../app/sync/session';
import { useI18n } from '../../i18n';
import { Icon } from '../Icon';
import { CreateActionSheet } from '../create/CreateActionSheet';

type Room = Pick<import('../../types/domain').Conversation,
  'id' | 'memoryEnabled' | 'privateRecallEnabled' | 'qqConversation'>;

const roomFlags = [
  { field: 'memoryEnabled', command: 'conversation.memory', icon: 'memoryShelf',
    tag: 'desktop.memoryTag', enable: 'desktop.includeInMemory', disable: 'desktop.excludeFromMemory' },
  { field: 'privateRecallEnabled', command: 'conversation.privateRecall', icon: 'eye',
    tag: 'desktop.privateRecallTag', enable: 'desktop.enablePrivateRecall', disable: 'desktop.disablePrivateRecall' },
  { field: 'qqConversation', command: 'conversation.qq', icon: 'navDialogue',
    tag: 'desktop.qqConversationTag', enable: 'desktop.assignQQ', disable: 'desktop.removeQQ' },
] as const;

export function ConversationStatusTags({ room }: { room: Room }) {
  const { t } = useI18n();
  const active = roomFlags.filter(flag => room[flag.field]);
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
  return <>{roomFlags.map(flag => {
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
  })}</>;
}

export function useConversationMenu(room: Room, title: string, onDelete: () => void, editing = false) {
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
      if (!event.isPrimary || event.button !== 0 ||
          (event.target as HTMLElement).closest('[data-conversation-action]')) return;
      hold.current = { timer: window.setTimeout(show, 500), x: event.clientX, y: event.clientY };
    },
    onPointerMove(event) {
      const p = hold.current;
      if (p && Math.hypot(event.clientX - p.x, event.clientY - p.y) >= 8) cancel();
    },
    onPointerUp: cancel, onPointerCancel: cancel, onPointerLeave: cancel,
    onClickCapture(event) {
      if (!suppressClick.current) return;
      event.preventDefault();
      event.stopPropagation();
      suppressClick.current = false;
    },
  };
  const menu = open && (
    <CreateActionSheet open ariaLabel={t('desktop.conversationActions', { title })} onClose={() => setOpen(false)}>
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
