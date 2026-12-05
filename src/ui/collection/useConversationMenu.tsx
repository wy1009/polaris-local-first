import { useEffect, useRef, useState, type HTMLAttributes } from 'react';
import { setConversationMemory } from '../../app/sync/session';
import { useI18n } from '../../i18n';
import { Icon } from '../Icon';
import { CreateActionSheet } from '../create/CreateActionSheet';

type Room = { id: string; memoryEnabled?: boolean };

export function ConversationMemoryAction({ room, className, close }: {
  room: Room; className: string; close: () => void;
}) {
  const { t } = useI18n();
  if (room.memoryEnabled === undefined) return null;
  return (
    <button type="button" className={className} onClick={() => {
      setConversationMemory(room.id, !room.memoryEnabled);
      close();
    }}>
      <Icon name="memoryShelf" size={14} />
      <span>{t(room.memoryEnabled ? 'desktop.excludeFromMemory' : 'desktop.includeInMemory')}</span>
    </button>
  );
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
      if (!event.isPrimary || event.button !== 0 || event.pointerType === 'mouse' ||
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
      <ConversationMemoryAction room={room} className="user-bubble-action-btn" close={() => setOpen(false)} />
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
