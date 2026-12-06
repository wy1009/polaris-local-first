import { noteScrollRequest } from '../../../developer/scrollDiagnostics';
import { useLayoutEffect, useRef, useState } from 'react';
import type { TouchEvent, WheelEvent } from 'react';
import type { ChatMessage } from '../../../../types/domain';
import { readTimelineReadingPosition, readingPositionScrollTop, readingPositionScrollDelta, type TimelineReadingPosition } from './timelineReadingPosition';

const JUMP_THRESHOLD = 300;
const TOP_JUMP_THRESHOLD = 300;
const USER_REPLY_STAGE_TOP_OFFSET = 18;
const PROGRAMMATIC_SCROLL_GUARD_MS = 160;
const PROGRAMMATIC_SMOOTH_SCROLL_GUARD_MS = 420;
const MAX_SMOOTH_JUMP_VIEWPORTS = 2;

export type FollowMode = 'bottom' | 'reply-stage' | 'manual';

type TimelineScrollArgs = {
  isHistoryReady: boolean;
  messages: ChatMessage[];
  isGenerationActive: boolean;
  isActiveWorld: boolean;
  isWorldSettled: boolean;
  onPullAtStart: () => void;
};

export function isTimelineAtBottom(scrollTop: number, maxScrollTop: number) {
  // Re-enter following only at the actual bottom. A proximity threshold
  // captures slow touch drags and repeatedly pulls them back to the bottom.
  return maxScrollTop - scrollTop <= 1;
}

function shouldShowJumpToTop(container: HTMLDivElement) {
  return container.scrollTop > TOP_JUMP_THRESHOLD;
}

function shouldShowJumpToLatest(container: HTMLDivElement) {
  return getMaxScrollTop(container) - container.scrollTop > JUMP_THRESHOLD;
}

function getMaxScrollTop(container: HTMLDivElement) {
  return Math.max(0, container.scrollHeight - container.clientHeight);
}

const retainedTailProperty = '--chat-retained-tail';

export function visibleReplySpace(tailHeight: number, distanceToBottom: number) {
  return Math.max(0, Math.ceil(tailHeight - Math.max(0, distanceToBottom)));
}

function retainVisibleReplySpace(container: HTMLDivElement) {
  if (!container.classList.contains('follow-reply-stage')) return;
  const tail = parseFloat(getComputedStyle(container, '::after').height) || 0;
  // Keep only the space already on screen so leaving reply-stage cannot clamp scrollTop.
  const visible = visibleReplySpace(tail, getMaxScrollTop(container) - container.scrollTop);
  if (visible > 0) container.style.setProperty(retainedTailProperty, visible + 'px');
}

function releaseOffscreenReplySpace(container: HTMLDivElement) {
  const tail = parseFloat(container.style.getPropertyValue(retainedTailProperty));
  if (tail > 0 && getMaxScrollTop(container) - container.scrollTop >= tail) {
    container.style.removeProperty(retainedTailProperty);
  }
}

export function resolveReplyStageScrollTop(args: {
  rowOffsetTop: number;
  maxScrollTop: number;
}) {
  return Math.min(
    Math.max(0, args.rowOffsetTop - USER_REPLY_STAGE_TOP_OFFSET),
    args.maxScrollTop
  );
}

export function resolveTimelineJumpBehavior(args: {
  currentTop: number;
  targetTop: number;
  viewportHeight: number;
}): ScrollBehavior {
  if (args.viewportHeight <= 0) return 'auto';
  return Math.abs(args.targetTop - args.currentTop) <= args.viewportHeight * MAX_SMOOTH_JUMP_VIEWPORTS
    ? 'smooth'
    : 'auto';
}

function getLatestMessageId(messages: ChatMessage[]) {
  return messages[messages.length - 1]?.id ?? null;
}

function getLatestUserMessageId(messages: ChatMessage[]) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === 'user' && !message.toolInvocation) {
      return message.id;
    }
  }
  return null;
}

function findMessageRow(container: HTMLDivElement, messageId: string) {
  const rows = container.querySelectorAll<HTMLElement>('[data-message-id]');
  for (const row of rows) {
    if (row.dataset.messageId === messageId) return row;
  }
  return null;
}

type ConversationScrollSnapshot = {
  readingPosition: TimelineReadingPosition | null;
  bottomOffset: number;
  followMode: FollowMode;
  replyStageMessageId: string | null;
};

export function normalizePersistedFollowMode(mode: FollowMode, isGenerationActive: boolean): FollowMode {
  void isGenerationActive;
  return mode;
}

export function useTimelineScroll({
  isHistoryReady,
  messages,
  isGenerationActive,
  isActiveWorld,
  isWorldSettled,
  onPullAtStart
}: TimelineScrollArgs) {
  const containerRef = useRef<HTMLDivElement>(null);
  const readingPositionRef = useRef<TimelineReadingPosition | null>(null);
  // The timeline is keyed by conversation. Only restore a position while this same chat is open.
  const snapshotRef = useRef<ConversationScrollSnapshot | null>(null);
  const previousHistoryReadyRef = useRef(isHistoryReady);
  const previousActiveWorldRef = useRef(isActiveWorld);
  const previousWorldSettledRef = useRef(isWorldSettled);
  const previousGenerationActiveRef = useRef(isGenerationActive);
  const previousLatestMessageIdRef = useRef<string | null>(getLatestMessageId(messages));
  const previousLatestUserMessageIdRef = useRef<string | null>(getLatestUserMessageId(messages));
  const suppressNextLiveScrollAnimationRef = useRef(false);
  const touchOrigin = useRef<{ x: number; y: number; id: number } | null>(null);
  const pendingReplyStageMessageIdRef = useRef<string | null>(null);
  const ignoreProgrammaticScrollUntilRef = useRef(0);
  const lastProgrammaticScrollTopRef = useRef<number | null>(null);
  const programmaticScrollBehaviorRef = useRef<ScrollBehavior | null>(null);
  const manualScrollIntentRef = useRef(false);
  const [storedFollowMode, setFollowMode] = useState<FollowMode>('bottom');
  const followMode = manualScrollIntentRef.current ? 'manual' : storedFollowMode;
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const [showJumpToTop, setShowJumpToTop] = useState(false);
  const lastRole = messages[messages.length - 1]?.role;

  useLayoutEffect(() => {
    const container = containerRef.current;
    const world = container?.closest('.world-frame');
    if (!container || !world || !isActiveWorld || !isWorldSettled || isGenerationActive ||
        lastRole !== 'assistant' || followMode === 'manual') return;
    const preserveReadingOnFocus = (event: Event) => {
      if (!(event.target instanceof HTMLTextAreaElement) || !event.target.closest('.chat-box-main')) return;
      if (!window.matchMedia('(any-pointer: coarse)').matches) return;
      const position = readTimelineReadingPosition(container);
      if (!position) return;
      retainVisibleReplySpace(container);
      readingPositionRef.current = position;
      pendingReplyStageMessageIdRef.current = null;
      ignoreProgrammaticScrollUntilRef.current = 0;
      programmaticScrollBehaviorRef.current = null;
      manualScrollIntentRef.current = true;
      setFollowMode('manual');
    };
    world.addEventListener('focusin', preserveReadingOnFocus);
    return () => world.removeEventListener('focusin', preserveReadingOnFocus);
  }, [followMode, isActiveWorld, isWorldSettled, isGenerationActive, lastRole]);

  useLayoutEffect(() => {
    if (storedFollowMode === 'manual') manualScrollIntentRef.current = false;
  }, [storedFollowMode]);

  const updateJumpButtons = (container: HTMLDivElement, options?: { latest?: boolean }) => {
    const latest = options?.latest ?? shouldShowJumpToLatest(container);
    const top = shouldShowJumpToTop(container);
    if (latest !== showJumpToLatest) setShowJumpToLatest(latest);
    if (top !== showJumpToTop) setShowJumpToTop(top);
  };

  const guardProgrammaticScroll = (
    targetTop: number,
    behavior: ScrollBehavior = 'auto',
    durationMs = PROGRAMMATIC_SCROLL_GUARD_MS
  ) => {
    lastProgrammaticScrollTopRef.current = targetTop;
    programmaticScrollBehaviorRef.current = behavior;
    ignoreProgrammaticScrollUntilRef.current = window.performance.now() + durationMs;
  };

  const scrollToBottom = (behavior: ScrollBehavior) => {
    const container = containerRef.current;
    if (!container) return;
    const top = getMaxScrollTop(container);
    if (isTimelineAtBottom(container.scrollTop, top)) {
      updateJumpButtons(container, { latest: false });
      return;
    }
    noteScrollRequest(container, 'follow-bottom', top);
    if (behavior === 'smooth') {
      setShowJumpToTop(top > TOP_JUMP_THRESHOLD);
      guardProgrammaticScroll(top, 'smooth', PROGRAMMATIC_SMOOTH_SCROLL_GUARD_MS);
      container.scrollTo({ top, behavior: 'smooth' });
      return;
    }
    guardProgrammaticScroll(top);
    container.scrollTo({ top, behavior: 'instant' });
    updateJumpButtons(container, { latest: false });
  };

  const scrollToTop = (behavior: ScrollBehavior) => {
    const container = containerRef.current;
    if (!container) return;
    noteScrollRequest(container, 'jump-top', 0);
    guardProgrammaticScroll(0, behavior, behavior === 'smooth' ? PROGRAMMATIC_SMOOTH_SCROLL_GUARD_MS : PROGRAMMATIC_SCROLL_GUARD_MS);
    if (behavior === 'smooth') {
      container.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    container.scrollTo({ top: 0, behavior: 'instant' });
    updateJumpButtons(container, { latest: shouldShowJumpToLatest(container) });
  };

  const scrollMessageToReplyStage = (messageId: string) => {
    const container = containerRef.current;
    if (!container) return false;
    const row = findMessageRow(container, messageId);
    if (!row) return false;
    const top = resolveReplyStageScrollTop({
      rowOffsetTop: row.offsetTop,
      maxScrollTop: getMaxScrollTop(container)
    });
    if (Math.abs(container.scrollTop - top) > 1) {
      noteScrollRequest(container, 'reply-stage', top);
      guardProgrammaticScroll(top);
      container.scrollTo({ top, behavior: 'instant' });
    }
    // Geometry commits can call this again without a scroll-state change.
    // Publish the actual viewport state only when it changes; an unconditional
    // state write here recursively commits TimelineGeometryBoundary.
    updateJumpButtons(container, { latest: false });
    return true;
  };

  const queueReplyStageScroll = (messageId: string) => {
    manualScrollIntentRef.current = false;
    readingPositionRef.current = null;
    containerRef.current?.style.removeProperty(retainedTailProperty);
    pendingReplyStageMessageIdRef.current = messageId;
    setFollowMode('reply-stage');
    setShowJumpToLatest(false);
  };

  const rememberScrollState = (mode = followMode) => {
    const container = containerRef.current;
    if (!container) return;
    const maxScrollTop = getMaxScrollTop(container);
    const persistedMode = normalizePersistedFollowMode(mode, isGenerationActive);

    snapshotRef.current = {
      readingPosition: readTimelineReadingPosition(container),
      bottomOffset: Math.max(0, maxScrollTop - container.scrollTop),
      followMode: persistedMode,
      replyStageMessageId: getLatestUserMessageId(messages)
    };
  };

  const restoreConversationScroll = (
    snapshot: ConversationScrollSnapshot | null,
    latestUserMessageId: string | null
  ) => {
    const container = containerRef.current;
    if (!container) return;
    if (!snapshot) return;
    const maxScrollTop = getMaxScrollTop(container);

    if (snapshot.followMode === 'bottom') {
      scrollToBottom('auto');
      return;
    }

    if (snapshot.followMode === 'reply-stage') {
      if (!isGenerationActive) {
        const nextTop = Math.max(0, maxScrollTop - snapshot.bottomOffset);
        noteScrollRequest(container, 'restore', nextTop);
        guardProgrammaticScroll(nextTop);
        container.scrollTo({ top: nextTop, behavior: 'instant' });
        updateJumpButtons(container);
        return;
      }
      const replyStageMessageId = latestUserMessageId ?? snapshot.replyStageMessageId;
      if (replyStageMessageId) {
        queueReplyStageScroll(replyStageMessageId);
        return;
      }
      scrollToBottom('auto');
      return;
    }

    readingPositionRef.current = snapshot.readingPosition;
    const nextTop = (snapshot.readingPosition && readingPositionScrollTop(container, snapshot.readingPosition))
      ?? Math.max(0, maxScrollTop - snapshot.bottomOffset);
    noteScrollRequest(container, 'restore', nextTop);
    guardProgrammaticScroll(nextTop);
    container.scrollTo({ top: nextTop, behavior: 'instant' });
    updateJumpButtons(container);
  };

  const restoreConversationScrollOrLatest = (latestUserMessageId: string | null) => {
    const snapshot = snapshotRef.current;
    if (snapshot) {
      restoreConversationScroll(snapshot, latestUserMessageId);
      return;
    }
    scrollToBottom('auto');
  };

  useLayoutEffect(() => {
    if (previousActiveWorldRef.current && !isActiveWorld) {
      rememberScrollState();
    }
    previousActiveWorldRef.current = isActiveWorld;

    const becameSettled = isActiveWorld && isWorldSettled && !previousWorldSettledRef.current;
    previousWorldSettledRef.current = isWorldSettled;

    if (!isActiveWorld) return;
    if (becameSettled) {
      suppressNextLiveScrollAnimationRef.current = true;
    }
    restoreConversationScrollOrLatest(getLatestUserMessageId(messages));
  }, [isActiveWorld, isWorldSettled]);

  useLayoutEffect(() => {
    const latestMessageId = getLatestMessageId(messages);
    const latestUserMessageId = getLatestUserMessageId(messages);
    const historyJustLoaded = isHistoryReady && !previousHistoryReadyRef.current;
    previousHistoryReadyRef.current = isHistoryReady;
    const messagesChanged = previousLatestMessageIdRef.current !== latestMessageId;
    const latestUserChanged = previousLatestUserMessageIdRef.current !== latestUserMessageId;
    previousLatestMessageIdRef.current = latestMessageId;
    previousLatestUserMessageIdRef.current = latestUserMessageId;

    const generationStateChanged = previousGenerationActiveRef.current !== isGenerationActive;
    previousGenerationActiveRef.current = isGenerationActive;
    if (generationStateChanged) {
      suppressNextLiveScrollAnimationRef.current = true;
    }

    if (!isActiveWorld || !isWorldSettled || !isHistoryReady) return;
    // Hydrating an existing conversation supplies old user messages, just like opening it from cache.
    if (historyJustLoaded) return;
    if (latestUserChanged && latestUserMessageId) {
      queueReplyStageScroll(latestUserMessageId);
      return;
    }

    if (followMode === 'reply-stage') {
      if (!latestUserMessageId) {
        setFollowMode('bottom');
        scrollToBottom('auto');
        return;
      }
      if (!messagesChanged && !generationStateChanged) return;
      scrollMessageToReplyStage(latestUserMessageId);
      return;
    }

    if (followMode === 'manual') return;
    if (!messagesChanged && !generationStateChanged) return;
    const behavior: ScrollBehavior =
      isGenerationActive || suppressNextLiveScrollAnimationRef.current ? 'auto' : 'smooth';
    suppressNextLiveScrollAnimationRef.current = false;
    scrollToBottom(behavior);
  }, [followMode, isActiveWorld, isWorldSettled, isGenerationActive, isHistoryReady, messages]);

  useLayoutEffect(() => {
    if (!isActiveWorld || !isWorldSettled || followMode !== 'reply-stage') return;
    const messageId = pendingReplyStageMessageIdRef.current;
    if (!messageId) return;
    if (scrollMessageToReplyStage(messageId)) {
      pendingReplyStageMessageIdRef.current = null;
    }
  }, [followMode, isActiveWorld, isWorldSettled, messages]);

  const handleScroll = () => {
    const container = containerRef.current;
    if (!container) return;
    if (window.performance.now() <= ignoreProgrammaticScrollUntilRef.current) {
      if (programmaticScrollBehaviorRef.current === 'smooth') {
        if (Math.abs(container.scrollTop - (lastProgrammaticScrollTopRef.current ?? container.scrollTop)) <= 2) {
          programmaticScrollBehaviorRef.current = null;
        }
        return;
      }
      const expectedTop = lastProgrammaticScrollTopRef.current;
      if (expectedTop !== null && Math.abs(container.scrollTop - expectedTop) <= 2) {
        programmaticScrollBehaviorRef.current = null;
        return;
      }
      ignoreProgrammaticScrollUntilRef.current = 0;
      programmaticScrollBehaviorRef.current = null;
    }
    const nextIsAtBottom = isTimelineAtBottom(container.scrollTop, getMaxScrollTop(container));
    if (nextIsAtBottom) {
      manualScrollIntentRef.current = false;
      rememberScrollState('bottom');
      setFollowMode('bottom');
      setShowJumpToLatest(false);
      setShowJumpToTop(shouldShowJumpToTop(container));
      return;
    }
    retainVisibleReplySpace(container);
    releaseOffscreenReplySpace(container);
    rememberScrollState('manual');
    readingPositionRef.current = readTimelineReadingPosition(container);
    setFollowMode('manual');
    updateJumpButtons(container);
  };

  const beginManualScroll = (towardLatest: boolean) => {
    const container = containerRef.current;
    if (!container || (towardLatest && followMode === 'bottom' && isTimelineAtBottom(container.scrollTop, getMaxScrollTop(container)))) return false;
    // At the upper bound another pull has no scroll delta (notably in WKWebView).
    if (!towardLatest && container.scrollTop <= 1) onPullAtStart();
    retainVisibleReplySpace(container);
    manualScrollIntentRef.current = true;
    ignoreProgrammaticScrollUntilRef.current = 0;
    programmaticScrollBehaviorRef.current = null;
    pendingReplyStageMessageIdRef.current = null;
    readingPositionRef.current = readTimelineReadingPosition(container);
    setFollowMode('manual');
    return true;
  };

  return {
    readingMessageId: followMode === 'manual' ? readingPositionRef.current?.messageId ?? null : null,
    syncTimelineGeometry: (focusedMessageId: string | null, beforeUpdate: TimelineReadingPosition | null = null) => {
      const container = containerRef.current;
      if (!container || !isActiveWorld || !isWorldSettled) return;
      if (manualScrollIntentRef.current && followMode !== 'manual') return;
      // Search owns its explicit destination; never restore an old reading anchor over it.
      if (focusedMessageId) {
        const target = findMessageRow(container, focusedMessageId);
        if (!target) return false;
        const bounds = container.getBoundingClientRect();
        const row = target.getBoundingClientRect();
        if (row.top < bounds.top + 28 || row.bottom > bounds.bottom - 28) {
          noteScrollRequest(container, 'search');
          target.scrollIntoView({ block: 'nearest', behavior: 'instant' });
        }
        guardProgrammaticScroll(container.scrollTop);
        readingPositionRef.current = readTimelineReadingPosition(container);
        setFollowMode('manual');
        rememberScrollState('manual');
        updateJumpButtons(container);
        return true;
      }
      if (programmaticScrollBehaviorRef.current === 'smooth'
        && window.performance.now() <= ignoreProgrammaticScrollUntilRef.current) return;
      if (followMode === 'manual') {
        const position = beforeUpdate ?? readingPositionRef.current;
        const delta = position ? readingPositionScrollDelta(container, position) : null;
        // A restored conversation may need one projection render to mount its anchor.
        if (position && delta === null && messages.some((message) => message.id === position.messageId)) return;
        // A fractional layout rounding error must not interrupt native momentum.
        if (delta !== null && Math.abs(delta) > 1) {
          guardProgrammaticScroll(container.scrollTop + delta);
          // Correct only the layout delta; an absolute target can overwrite a
          // newer wheel position in the browser's asynchronous scrolling layer.
          noteScrollRequest(container, 'anchor-delta', delta);
          container.scrollBy({ top: delta, behavior: 'instant' });
        }
        releaseOffscreenReplySpace(container);
        readingPositionRef.current = readTimelineReadingPosition(container);
        rememberScrollState('manual');
        updateJumpButtons(container);
      } else if (followMode === 'bottom') {
        scrollToBottom('auto');
      } else {
        const messageId = getLatestUserMessageId(messages);
        if (messageId) scrollMessageToReplyStage(messageId);
      }
    },
    containerRef,
    onWheelCapture: (event: WheelEvent<HTMLDivElement>) => {
      if (!event.ctrlKey && Math.abs(event.deltaY) > Math.abs(event.deltaX)) beginManualScroll(event.deltaY > 0);
    },
    onTouchStartCapture: (event: TouchEvent<HTMLDivElement>) => {
      const point = event.touches[0];
      touchOrigin.current = event.touches.length === 1 ? { x: point.clientX, y: point.clientY, id: point.identifier } : null;
    },
    onTouchMoveCapture: (event: TouchEvent<HTMLDivElement>) => {
      const start = touchOrigin.current;
      const point = event.touches[0];
      if (!start || event.touches.length !== 1 || start.id !== point.identifier) return;
      const dy = start.y - point.clientY;
      if (Math.abs(dy) < 4 || Math.abs(dy) <= Math.abs(start.x - point.clientX)) return;
      if (beginManualScroll(dy > 0)) touchOrigin.current = null;
    },
    handleScroll,
    followMode,
    jumpToTop: () => {
      const container = containerRef.current;
      if (!container) return;
      readingPositionRef.current = null;
      container.style.removeProperty(retainedTailProperty);
      setFollowMode('manual');
      setShowJumpToLatest(getMaxScrollTop(container) > JUMP_THRESHOLD);
      setShowJumpToTop(false);
      scrollToTop(resolveTimelineJumpBehavior({
        currentTop: container.scrollTop,
        targetTop: 0,
        viewportHeight: container.clientHeight
      }));
    },
    jumpToLatest: () => {
      manualScrollIntentRef.current = false;
      readingPositionRef.current = null;
      containerRef.current?.style.removeProperty(retainedTailProperty);
      const latestUserMessageId = getLatestUserMessageId(messages);
      if (isGenerationActive && latestUserMessageId) {
        const container = containerRef.current;
        queueReplyStageScroll(latestUserMessageId);
        setShowJumpToTop(container ? shouldShowJumpToTop(container) : false);
        return;
      }
      setFollowMode('bottom');
      setShowJumpToLatest(false);
      const container = containerRef.current;
      scrollToBottom(container
        ? resolveTimelineJumpBehavior({
            currentTop: container.scrollTop,
            targetTop: getMaxScrollTop(container),
            viewportHeight: container.clientHeight
          })
        : 'auto');
    },
    showJumpToLatest,
    showJumpToTop
  };
}
