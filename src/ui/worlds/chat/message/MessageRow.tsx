import { serverChat, hasServerSpeech } from '../../../../app/sync/session';
import { MessageVersionPager } from '../../../../app/sync/ServerTimelineControls';
import { deleteMessage, messageCommand, setContextStart } from '../../../../app/sync/chatCommands';
import { Fragment, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type PointerEvent as ReactPointerEvent } from 'react';
import { createPortal } from 'react-dom';
import { buildCardReference } from '../../../../app/collection/codeCollectionSource';
import { resolveAssistantStreamingChrome, type ChatMessageLifecycle } from '../../../../app/chat/chatStreamingDisplay';
import { writeTextToClipboard } from '../../../../infrastructure/clipboard';
import type { CodeCardActionMode, CodeCardMessageProgress } from '../../../../app/chat/chatDerivedState';
import type { AvatarDisplaySize, AvatarIconId, AvatarShape, ChatAttachment, ChatCardReference, ChatMessage, ChatMessageVoiceCache, CodeCard } from '../../../../types/domain';
import { PersonaAvatar } from '../../../collaborator/PersonaAvatar';
import { resolveChatAvatarSize } from '../../../collaborator/avatarDisplaySize';
import { Icon } from '../../../Icon';
import { runSelectionAction, runSuccessAction, selectionHaptic } from '../../../haptics';
import { ChatAttachmentStrip } from '../ChatAttachmentStrip';
import { ChatVoiceMessage } from '../ChatVoiceMessage';
import { isAudioFile } from '../../../../engines/attachmentFormat';
import type { ChatEditingState } from '../context/ChatUiState';
import { resolveCodeCardActionCopy, resolveMessageRowRoleClass } from '../messageRowMeta';
import { useI18n } from '../../../../i18n';
import { buildMessageCycleAttrs, buildUserBubbleCycleAttrs } from '../userBubbleCycles';
import { MessageActions, type MessageTaskReceiptAction } from './MessageActions';
import { MessageCardReference } from './MessageCardReference';
import { MessageContent } from './MessageContent';
import { MessageEditInline } from './MessageEditInline';
import { MessageMarkdown } from './MessageMarkdown';
import { MessageMeta } from './MessageMeta';
import { MessageGeneratedImages } from './MessageGeneratedImages';
import { MessageToolEvent } from './MessageToolEvent';
import { isProjectedCodeToolName } from './projectedCodeTools';
import { buildAssistantSpeechText } from './messageSpeechText';
import {
  buildVisibleToolProductCardMessageIds,
  nextToolProductCardActivationBlockedUntil,
  shouldBlockToolProductCardActivation
} from './toolProductCards';

export type MessageLifecycleState = ChatMessageLifecycle;

export type MessageRowState = {
  editing: ChatEditingState;
  isFocused: boolean;
  lifecycle: MessageLifecycleState;
  isThinkingCollapsed: boolean;
  isCodeExpanded: boolean;
  canEdit: boolean;
  canEditAssistant: boolean;
  canRetry: boolean;
  codeCardActionMode: CodeCardActionMode;
  codeCardProgress: CodeCardMessageProgress | null;
  messageCycleIndex: number | null;
};

export type MessageRowActions = {
  removeEditingAttachment: (attachmentId: string) => void;
  updateEditingDraft: (value: string) => void;
  commitEdit: (message: ChatMessage) => Promise<void>;
  cancelEdit: () => void;
  toggleThinkingCollapsed: (messageId: string) => void;
  openThinkingSummary: (message: ChatMessage) => void;
  saveImageAttachment: (message: ChatMessage, attachment: ChatAttachment) => void;
  toggleCodeExpanded: (messageId: string) => void;
  applyCustomCss: (css: string) => void;
  codeCardAction: (message: ChatMessage) => void;
  retry: (message: ChatMessage) => Promise<void>;
  editMessage: (message: ChatMessage) => void;
  editAssistantMessage: (message: ChatMessage, content: string) => void;
  cacheAssistantSpeech: (message: ChatMessage, voiceCache: ChatMessageVoiceCache) => void;
  forkFromMessage: (message: ChatMessage) => void;
  applyToolPreview: (message: ChatMessage) => void;
  saveToolPreview: (message: ChatMessage) => void;
  rollbackToolPreview: (message: ChatMessage) => void;
  openToolbox: () => void;
  openCodeCard: (cardId: string) => void;
  runCodeCard: (card: CodeCard) => void;
  setCommandStatus: (text: string, isError?: boolean) => void;
};

type MessageRowProps = {
  branchId?: string;
  versionBranches?: string[];
  contextStart?: boolean;
  message: ChatMessage;
  resolvedCardReference?: ChatCardReference | null;
  fallbackAssistantName: string;
  assistantAvatarUrl: string | null;
  assistantAvatarIconId: AvatarIconId | null;
  assistantAvatarShape: AvatarShape;
  assistantAvatarSize: AvatarDisplaySize;
  assistantSigilSeed: string | null;
  showChatAvatars: boolean;
  showThinking: boolean;
  state: MessageRowState;
  actions: MessageRowActions;
  userAvatarUrl: string | null;
  userAvatarIconId: AvatarIconId | null;
  userAvatarShape: AvatarShape;
  userAvatarSize: AvatarDisplaySize;
  toolMessages?: ChatMessage[];
  thinkingToolIds?: ReadonlySet<string>;
  codeCardsById: Record<string, CodeCard>;
  userBubbleIndex?: number;
  isAssistantContinuation?: boolean;
  isTerminalAssistantInUserTurn?: boolean;
  taskReceiptAction?: MessageTaskReceiptAction | null;
};

function MessageRowComponent({
  branchId, versionBranches, contextStart,
  message,
  resolvedCardReference,
  fallbackAssistantName,
  assistantAvatarUrl,
  assistantAvatarIconId,
  assistantAvatarShape,
  assistantAvatarSize,
  assistantSigilSeed,
  showChatAvatars,
  showThinking,
  state,
  actions,
  userAvatarUrl,
  userAvatarIconId,
  userAvatarShape,
  userAvatarSize,
  toolMessages = [],
  thinkingToolIds,
  codeCardsById,
  userBubbleIndex,
  isAssistantContinuation = false,
  isTerminalAssistantInUserTurn = true,
  taskReceiptAction = null
}: MessageRowProps) {
  const { t } = useI18n();
  const isToolEvent = Boolean(message.toolInvocation);
  const isAssistantReply = message.role === 'assistant' && !isToolEvent;
  const isUserMessage = message.role === 'user' && !isToolEvent;
  const isPlainSystemMessage = message.role === 'system' && !isToolEvent;
  const sandboxToolInvocation = toolMessages.find((toolMessage) => toolMessage.toolInvocation?.kind === 'runCode')?.toolInvocation ?? null;
  const hasProjectedCodeToolEvent = toolMessages.some((toolMessage) => {
    const tool = toolMessage.toolInvocation;
    return Boolean(tool && isProjectedCodeToolName(tool.kind));
  });
  const isStreamingLike = state.lifecycle === 'streaming-stage' || state.lifecycle === 'streaming-live';
  const streamingChrome = resolveAssistantStreamingChrome({
    message,
    lifecycle: state.lifecycle,
    showThinking
  });
  const showStreamingPrelude = streamingChrome.showPrelude;
  const StageIndicator = showThinking ? 'button' : 'div';
  const showAssistantBubble = showStreamingPrelude || Boolean(state.editing || message.content.trim() || message.attachments?.length || resolvedCardReference);
  const showStreamingLive = streamingChrome.showLiveHint;
  const collapseThinkingProjection =
    state.isThinkingCollapsed
    || toolMessages.length > 0
    || Boolean(taskReceiptAction)
    || !isTerminalAssistantInUserTurn;
  const shouldShowMeta = showThinking || showChatAvatars;
  const showAssistantMeta =
    shouldShowMeta
    && (!isAssistantContinuation || (showThinking && Boolean(message.thinkingText)))
    && !showChatAvatars;
  const showAssistantChatIdentity = showChatAvatars && (!isAssistantContinuation || (showThinking && Boolean(message.thinkingText)));
  const assistantAvatarPx = resolveChatAvatarSize(assistantAvatarSize);
  const userAvatarPx = resolveChatAvatarSize(userAvatarSize);
  const [userActionMenuOpen, setUserActionMenuOpen] = useState(false);
  const suppressVoiceClick = useRef(false);
  const longPress = useRef<{ timer: number; x: number; y: number } | null>(null);
  const bubbleFrameRef = useRef<HTMLDivElement>(null);
  const userMenuRef = useRef<HTMLDivElement>(null);
  const menuHost = userActionMenuOpen ? bubbleFrameRef.current?.closest<HTMLElement>('.chat-flow-shell') : null;
  const toolProductCardActivationBlockedUntilRef = useRef(0);
  const { label: codeCardActionLabel, progressLabel: codeCardProgressLabel } = resolveCodeCardActionCopy(
    state.codeCardActionMode,
    state.codeCardProgress,
    t
  );
  const resolvedCodeCard = resolvedCardReference ? codeCardsById[resolvedCardReference.id] ?? null : null;
  const visibleToolProductCardMessageIds = useMemo(
    () => buildVisibleToolProductCardMessageIds(toolMessages),
    [toolMessages]
  );
  const speechContent = useMemo(
    () => (isAssistantReply ? buildAssistantSpeechText(message.content) : ''),
    [isAssistantReply, message.content]
  );
  const currentInteractionTimeMs = () => (
    typeof performance !== 'undefined' && typeof performance.now === 'function'
      ? performance.now()
      : Date.now()
  );
  const markToolReceiptInteraction = () => {
    toolProductCardActivationBlockedUntilRef.current = nextToolProductCardActivationBlockedUntil(
      currentInteractionTimeMs()
    );
  };
  const isToolProductCardActivationBlocked = () => shouldBlockToolProductCardActivation(
    toolProductCardActivationBlockedUntilRef.current,
    currentInteractionTimeMs()
  );
  const runToolProductCardAction = (action: () => void) => {
    if (isToolProductCardActivationBlocked()) return;
    action();
  };
  const renderToolProductCard = (toolMessage: ChatMessage) => {
    // 生成的图片也是成品：大图挂在回执下面，而不是缩在附件 chip 里
    const tool = toolMessage.toolInvocation;
    const generatedImages = tool && tool.status !== 'failed' && tool.status !== 'running'
      ? (toolMessage.attachments ?? []).filter((attachment) => attachment.kind === 'image')
      : [];
    const imagesNode = generatedImages.length > 0 ? (
      <MessageGeneratedImages
        attachments={generatedImages}
        onSave={(attachment) => actions.saveImageAttachment(toolMessage, attachment)}
      />
    ) : null;

    const cardNode = (() => {
      if (toolMessages.length > 0 && !visibleToolProductCardMessageIds.has(toolMessage.id)) return null;
      const cardId = tool?.cardId;
      if (!cardId || tool?.status === 'failed') return null;
      const card = codeCardsById[cardId] ?? null;
      if (!card) return null;

      return (
        <MessageCardReference
          reference={buildCardReference(card, 'continue')}
          card={card}
          tone="created"
          onOpen={() => runToolProductCardAction(() => actions.openCodeCard(card.id))}
          onRun={() => runToolProductCardAction(() => actions.runCodeCard(card))}
        />
      );
    })();

    if (!imagesNode && !cardNode) return null;
    return (
      <>
        {imagesNode}
        {cardNode}
      </>
    );
  };
  const renderToolReceipt = (toolMessage: ChatMessage) => {
    const showReceipt = !thinkingToolIds?.has(toolMessage.id);
    const precedingText = toolMessage.toolInvocation?.precedingText;
    const product = renderToolProductCard(toolMessage);
    if (!showReceipt && !precedingText && !product) return null;
    return (
      <Fragment key={toolMessage.id}>
        {precedingText && (showChatAvatars ? (
          <MessageMarkdown content={precedingText} bubbleLayout={{}} />
        ) : (
          <div className="bubble-frame assistant">
            <div className="bubble assistant"><MessageMarkdown content={precedingText} /></div>
          </div>
        ))}
        {(showReceipt || product) && (
          <div className="tool-product-stack">
            {showReceipt && (
              <MessageToolEvent
                message={toolMessage}
                onSaveImageAttachment={actions.saveImageAttachment}
                onApplyToolPreview={actions.applyToolPreview}
                onSaveToolPreview={actions.saveToolPreview}
                onRollbackToolPreview={actions.rollbackToolPreview}
                onOpenToolbox={actions.openToolbox}
                onInteractionBoundary={markToolReceiptInteraction}
              />
            )}
            {product}
          </div>
        )}
      </Fragment>
    );
  };
  const leadingToolContent = toolMessages.map(renderToolReceipt).filter(Boolean);
  const contextLabel = t(contextStart ? 'chat.messageActions.contextReset' : 'chat.messageActions.contextStart');
  const changeContext = () => setContextStart(contextStart ? null : message.id, () =>
    actions.setCommandStatus(t(contextStart ? 'chat.messageActions.contextResetSaved' : 'chat.messageActions.contextStartSaved')));
  const versionPager = versionBranches && branchId ? (
    <MessageVersionPager branches={versionBranches} selected={branchId} question={isUserMessage} disabled={!state.canEdit && !state.canEditAssistant} />
  ) : null;
  const messageActions = isAssistantReply && !state.editing && !isStreamingLike && isTerminalAssistantInUserTurn ? (
    <MessageActions
      canCopyAssistant={message.role === 'assistant' && !message.toolInvocation && !isStreamingLike && isTerminalAssistantInUserTurn && Boolean(message.content.trim())}
      memoryEvidence={message.memoryEvidence ?? null}
      canRetryAssistant={state.canRetry}
      canEditAssistant={state.canEditAssistant}
      canForkAssistant={state.canEditAssistant}
      contextLabel={contextLabel}
      onContextStart={contextStart !== undefined && state.canEditAssistant ? changeContext : undefined}
      onDelete={contextStart !== undefined && state.canEditAssistant ? () => deleteMessage(message.id, 'reply', t('chat.messageActions.deleteAssistantConfirm')) : undefined}
      serverSpeech={serverChat() && hasServerSpeech() && !message.voiceCache && !message.attachments?.some(isAudioFile)
        ? () => messageCommand('voice.generate',message.id)
        : undefined}
      taskReceiptAction={taskReceiptAction}
      codeCardActionLabel={codeCardActionLabel}
      codeCardActionMode={state.codeCardActionMode}
      codeCardProgressLabel={codeCardProgressLabel}
      messageContent={message.content}
      speechContent={speechContent}
      speechCache={message.voiceCache ?? null}
      role={message.role === 'assistant' ? 'assistant' : 'user'}
      onSetCommandStatus={actions.setCommandStatus}
      onCodeCardAction={() => actions.codeCardAction(message)}
      onRetryLatestAssistant={() => void actions.retry(message)}
      onEditAssistant={(content) => actions.editAssistantMessage(message, content)}
      onSpeechCacheReady={(voiceCache) => actions.cacheAssistantSpeech(message, voiceCache)}
      onForkAssistant={() => actions.forkFromMessage(message)}
    />
  ) : null;
  useLayoutEffect(() => {
    const bubble = bubbleFrameRef.current;
    const menu = userMenuRef.current;
    if (!menuHost || !bubble || !menu) return;
    const positionMenu = () => {
      const anchor = bubble.getBoundingClientRect();
      const bounds = menuHost.getBoundingClientRect();
      const gap = 8;
      const below = anchor.bottom - bounds.top + gap;
      const above = anchor.top - bounds.top - menu.offsetHeight - gap;
      const lastTop = menuHost.clientHeight - menu.offsetHeight - gap;
      const top = below <= lastTop ? below : above;
      const right = Math.min(anchor.right - bounds.left, menuHost.clientWidth - gap);
      menu.style.top = `${Math.max(gap, Math.min(top, lastTop))}px`;
      menu.style.left = `${Math.max(gap, right - menu.offsetWidth)}px`;
    };
    positionMenu();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(positionMenu);
    observer.observe(menuHost);
    observer.observe(bubble);
    observer.observe(menu);
    return () => observer.disconnect();
  }, [menuHost]);

  useEffect(() => {
    if (!userActionMenuOpen) return;

    const handlePointerDownOutside = (event: globalThis.PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) return;
      if (bubbleFrameRef.current?.contains(target) || userMenuRef.current?.contains(target)) return;
      setUserActionMenuOpen(false);
    };

    const timeline = bubbleFrameRef.current?.closest('.chat-flow');
    const dismiss = () => setUserActionMenuOpen(false);
    timeline?.addEventListener('scroll', dismiss, { passive: true });
    document.addEventListener('pointerdown', handlePointerDownOutside);
    return () => {
      timeline?.removeEventListener('scroll', dismiss);
      document.removeEventListener('pointerdown', handlePointerDownOutside);
    };
  }, [userActionMenuOpen]);

  const clearLongPressTimer = () => {
    if (longPress.current) window.clearTimeout(longPress.current.timer);
    longPress.current = null;
  };
  useEffect(() => clearLongPressTimer, [message.id, state.canEdit, state.editing]);

  const openUserActionMenu = () => {
    if (!isUserMessage || state.editing || !state.canEdit) return;
    void selectionHaptic();
    setUserActionMenuOpen(true);
  };

  const copyUserMessage = async () => {
    if (!message.content.trim()) return;
    await runSuccessAction(() => writeTextToClipboard(message.content));
    setUserActionMenuOpen(false);
  };

  const editUserMessage = () => {
    runSelectionAction(() => {
      setUserActionMenuOpen(false);
      actions.editMessage(message);
    }, { settle: 'none' });
  };

  const canOpenUserMenuAt = (target: EventTarget | null) =>
    isUserMessage && !state.editing && state.canEdit && target instanceof Element &&
    (Boolean(target.closest('.chat-voice-play')) || !target.closest('button, a, input, textarea, summary, audio, [role="menu"]'));

  const handleBubblePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    clearLongPressTimer();
    suppressVoiceClick.current = false;
    if (!event.isPrimary || event.pointerType === 'mouse' || !canOpenUserMenuAt(event.target)) return;
    longPress.current = {
      x: event.clientX,
      y: event.clientY,
      timer: window.setTimeout(() => {
        longPress.current = null;
        suppressVoiceClick.current = event.target instanceof Element && Boolean(event.target.closest('.chat-voice-play'));
        openUserActionMenu();
      }, 360),
    };
  };

  const handleBubbleContextMenu = (event: MouseEvent<HTMLDivElement>) => {
    if (!canOpenUserMenuAt(event.target)) return;
    clearLongPressTimer();
    event.preventDefault();
    if (!userActionMenuOpen) openUserActionMenu();
  };

  const voiceAttachments = message.attachments?.filter(isAudioFile);
  const hasVoice = Boolean(voiceAttachments?.length) && !state.editing;
  const otherAttachments = hasVoice ? message.attachments?.filter(item => !isAudioFile(item)) : message.attachments;
  const transcriptIsBody = message.attachments?.some(a => !a.clearedAt && a.transcript?.replacesBody && a.transcript.text === message.content);
  const displayMessage = transcriptIsBody ? { ...message, content: '' } : message;
  const showTextFrame = !hasVoice || Boolean(displayMessage.content.trim() || otherAttachments?.length || resolvedCardReference
    || showStreamingPrelude || (showThinking && !collapseThinkingProjection && message.thinkingText?.trim()));
  const voiceMessages = hasVoice && voiceAttachments?.map(attachment => (
    <ChatVoiceMessage key={attachment.id + ':' + attachment.assetId} attachment={attachment} />
  ));
  const attachments = (
    <>
      <ChatAttachmentStrip
        attachments={otherAttachments}
        tone="message"
        onSaveImage={(attachment) => actions.saveImageAttachment(message, attachment)}
      />
      {resolvedCardReference ? (
        <MessageCardReference
          reference={resolvedCardReference}
          card={resolvedCodeCard}
          onOpen={resolvedCodeCard ? () => actions.openCodeCard(resolvedCodeCard.id) : undefined}
          onRun={resolvedCodeCard ? () => actions.runCodeCard(resolvedCodeCard) : undefined}
        />
      ) : null}
    </>
  );
  const separateBubbles = isAssistantReply && showChatAvatars && !state.editing && !showStreamingPrelude;
  const content = (
    <MessageContent
      key={isStreamingLike ? toolMessages[toolMessages.length - 1]?.id : undefined}
      bubbleLayout={separateBubbles ? { leading: attachments, frameClassName: `bubble-frame assistant ${state.lifecycle}` } : undefined}
      message={displayMessage}
      codeCardActionMode={state.codeCardActionMode}
      isCodeExpanded={state.isCodeExpanded}
      sandboxToolInvocation={sandboxToolInvocation}
      hasProjectedCodeToolEvent={hasProjectedCodeToolEvent}
      hasResolvedToolEvent={toolMessages.length > 0}
      collapseThinkingProjection={collapseThinkingProjection}
      showThinking={showThinking}
      preferInlineCode={showStreamingLive}
      smoothStreamingText={showStreamingLive}
      onToggleCodeExpanded={() => actions.toggleCodeExpanded(message.id)}
      onApplyCustomCss={actions.applyCustomCss}
    />
  );
  const frameClassName = `bubble-frame ${message.role === 'assistant' ? 'assistant' : 'user'} ${state.editing ? 'editing' : ''} ${state.lifecycle} ${showStreamingPrelude ? 'streaming-prelude' : ''} ${userActionMenuOpen ? 'action-menu-open' : ''}`;
  const bubbleBody = (
    <div
      className={`bubble ${message.role === 'assistant' ? 'assistant' : 'user'} ${state.editing ? 'editing' : ''}`}
    >
      {state.editing ? (
        <MessageEditInline
          message={message}
          editing={state.editing}
          onRemoveEditingAttachment={actions.removeEditingAttachment}
          onUpdateEditingDraft={actions.updateEditingDraft}
          onCommitEdit={actions.commitEdit}
          onCancelEdit={actions.cancelEdit}
        />
      ) : (
        <>
          {attachments}
          {showStreamingPrelude ? (
            <StageIndicator
              className="assistant-stage-live"
              type={showThinking ? 'button' : undefined}
              aria-label={showThinking ? t('chat.messageActions.openThinkingActive') : t('chat.messageRow.generatingAria')}
              onClick={showThinking ? () => actions.openThinkingSummary(message) : undefined}
            >
              <span className="assistant-stage-live-icon" aria-hidden="true">
                <Icon name="polarisStar" size={16} color="polarisDeepSpace" />
              </span>
            </StageIndicator>
          ) : (
            content
          )}
        </>
      )}
    </div>
  );
  const messageBubble = separateBubbles ? <>{showTextFrame && content}{voiceMessages}</> : (
    <div
      ref={bubbleFrameRef}
      className={hasVoice ? `voice-message-group ${message.role}` : frameClassName}
      onClickCapture={event => {
        if (suppressVoiceClick.current && event.target instanceof Element && event.target.closest('.chat-voice-play')) {
          suppressVoiceClick.current = false;
          event.stopPropagation();
        }
      }}
      onContextMenu={handleBubbleContextMenu}
      onPointerDown={handleBubblePointerDown}
      onPointerUp={clearLongPressTimer}
      onPointerCancel={clearLongPressTimer}
      onPointerLeave={clearLongPressTimer}
      onPointerMove={(event) => {
        const press = longPress.current;
        if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 10) clearLongPressTimer();
      }}
    >
      {showTextFrame && (hasVoice ? <div className={frameClassName}>{bubbleBody}</div> : bubbleBody)}
      {voiceMessages}
      {isUserMessage && !state.editing && state.canEdit && menuHost ? createPortal(
        <div ref={userMenuRef} className="user-bubble-action-menu" role="menu" aria-label={t('chat.messageActions.userMenuAria')}>
          <button type="button" className="user-bubble-action-btn" role="menuitem" onClick={() => { void copyUserMessage(); }}>
            <Icon name="copy" size={14} />
            <span>{t('chat.messageActions.copy')}</span>
          </button>
          <button type="button" className="user-bubble-action-btn" role="menuitem" onClick={editUserMessage}>
            <Icon name="edit" size={14} />
            <span>{t('chat.messageActions.editAndRetry')}</span>
          </button>
          {contextStart !== undefined && (
            <button type="button" role="menuitem" className="user-bubble-action-btn" onClick={() => {
              setUserActionMenuOpen(false);
              changeContext();
            }}>
              <Icon name="chevron" size={14} />
              <span>{contextLabel}</span>
            </button>
          )}
          {contextStart !== undefined && (
            <button type="button" role="menuitem" className="user-bubble-action-btn danger" onClick={() => {
              runSelectionAction(() => {
                setUserActionMenuOpen(false);
                deleteMessage(message.id, 'turn', t('chat.messageActions.deleteTurnConfirm'));
              }, { settle: 'none' });
            }}>
              <Icon name="trash" size={14} />
              <span>{t('chat.messageActions.delete')}</span>
            </button>
          )}
        </div>,
        menuHost
      ) : null}
    </div>
  );

  return (
    <div
      className={`msg-row ${resolveMessageRowRoleClass(message, isToolEvent)} ${state.isFocused ? 'focused' : ''}`}
      data-message-id={message.id}
      data-row-state={state.lifecycle}
      {...buildUserBubbleCycleAttrs(userBubbleIndex)}
      {...buildMessageCycleAttrs(state.messageCycleIndex)}
    >
      {isToolEvent ? (
        renderToolReceipt(message)
      ) : isPlainSystemMessage ? (
        <div className="system-inline-note">{message.content}</div>
      ) : isAssistantReply ? (
        <div className={`message-turn assistant ${showChatAvatars ? 'with-avatar' : ''}`}>
          <div className="message-turn-body assistant">
            {showChatAvatars ? (
              <div
                className={`message-avatar-slot assistant ${isAssistantContinuation ? 'empty' : ''}`}
                style={{ width: assistantAvatarPx, minWidth: assistantAvatarPx }}
              >
                {!isAssistantContinuation ? (
                  <PersonaAvatar
                    role="assistant"
                    seed={assistantSigilSeed}
                    imageUrl={assistantAvatarUrl}
                    iconId={assistantAvatarIconId}
                    shape={assistantAvatarShape}
                    size={assistantAvatarPx}
                    className="message-avatar"
                  />
                ) : null}
              </div>
            ) : null}
            <div className="message-turn-stack assistant">
              {showAssistantChatIdentity ? (
                <MessageMeta
                  message={message}
                  fallbackAssistantName={fallbackAssistantName}
                  isThinkingActive={isStreamingLike && !message.content.trim()}
                  onOpenThinkingSummary={actions.openThinkingSummary}
                  showIdentity={!isAssistantContinuation}
                  showDetails={false}
                  showThinking={showThinking}
                />
              ) : null}
              {showAssistantMeta ? (
                <MessageMeta
                  message={message}
                  fallbackAssistantName={fallbackAssistantName}
                  isThinkingActive={isStreamingLike && !message.content.trim()}
                  onOpenThinkingSummary={actions.openThinkingSummary}
                  showIdentity={!isAssistantContinuation}
                  showThinking={showThinking}
                />
              ) : null}
              {leadingToolContent.length > 0 ? (
                <div className="assistant-leading-tool-list">{leadingToolContent}</div>
              ) : null}
              {showAssistantBubble ? messageBubble : null}
              {messageActions}
              {versionPager}
            </div>
          </div>
        </div>
      ) : (
        <div className={`message-turn user ${showChatAvatars ? 'with-avatar' : ''}`}>
          <div className="message-turn-body user">
            <div className="message-turn-stack user">
              {messageBubble}
              {messageActions}
              {versionPager}
            </div>
            {showChatAvatars ? (
              <div className="message-avatar-slot user">
                <PersonaAvatar
                  role="user"
                  seed={assistantSigilSeed}
                  imageUrl={userAvatarUrl}
                  iconId={userAvatarIconId}
                  shape={userAvatarShape}
                  size={userAvatarPx}
                  className="message-avatar"
                />
              </div>
            ) : null}
          </div>
        </div>
      )}
    </div>
  );
}

function areMessageRowPropsEqual(previous: MessageRowProps, next: MessageRowProps) {
  return (
    previous.message === next.message
    && previous.branchId === next.branchId
    && previous.versionBranches === next.versionBranches
    && previous.contextStart === next.contextStart
    && previous.fallbackAssistantName === next.fallbackAssistantName
    && previous.assistantAvatarUrl === next.assistantAvatarUrl
    && previous.assistantAvatarIconId === next.assistantAvatarIconId
    && previous.assistantAvatarShape === next.assistantAvatarShape
    && previous.assistantAvatarSize === next.assistantAvatarSize
    && previous.assistantSigilSeed === next.assistantSigilSeed
    && previous.showChatAvatars === next.showChatAvatars
    && previous.showThinking === next.showThinking
    && previous.userAvatarUrl === next.userAvatarUrl
    && previous.userAvatarIconId === next.userAvatarIconId
    && previous.userAvatarShape === next.userAvatarShape
    && previous.userAvatarSize === next.userAvatarSize
    && previous.toolMessages === next.toolMessages
    && previous.thinkingToolIds === next.thinkingToolIds
    && previous.codeCardsById === next.codeCardsById
    && previous.userBubbleIndex === next.userBubbleIndex
    && previous.isAssistantContinuation === next.isAssistantContinuation
    && previous.isTerminalAssistantInUserTurn === next.isTerminalAssistantInUserTurn
    && previous.taskReceiptAction === next.taskReceiptAction
    && previous.message.memoryEvidence === next.message.memoryEvidence
    && previous.state.editing === next.state.editing
    && previous.state.isFocused === next.state.isFocused
    && previous.state.lifecycle === next.state.lifecycle
    && previous.state.isThinkingCollapsed === next.state.isThinkingCollapsed
    && previous.state.isCodeExpanded === next.state.isCodeExpanded
    && previous.state.canEdit === next.state.canEdit
    && previous.state.canEditAssistant === next.state.canEditAssistant
    && previous.state.canRetry === next.state.canRetry
    && previous.state.codeCardActionMode === next.state.codeCardActionMode
    && previous.state.codeCardProgress === next.state.codeCardProgress
    && previous.state.messageCycleIndex === next.state.messageCycleIndex
  );
}

export const MessageRow = memo(MessageRowComponent, areMessageRowPropsEqual);
