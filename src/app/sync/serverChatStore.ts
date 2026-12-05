import { enableAssetSync } from './nativeAssets';
import { saveNativeMessages } from './nativeMessages';
import { installChatSource } from '../../stores/chatCurrentPersistence';
import { getConversationWritableFromState } from '../../stores/chatConversationBodyStatus';
import { useChatStore } from '../../stores/chatStore';
import type { ChatState } from '../../stores/chatStoreTypes';
import type { ChatMessage, Conversation } from '../../types/domain';
import { nativeRooms, recordRoomChanges } from './nativeRooms';
import { updateConversationDraft } from '../../stores/chatConversationDrafts';
import type { Device } from './transport';
import {
  chatMessage,
  connectServer,
  connectionNotice,
  draftKey,
  subscribeServer,
  useServerRepository,
} from './session';

export function installServerChatStore(device: Device | null) {
  // The shell always uses this repository, including before a new device has logged in.
  useServerRepository();
  const service = device ? connectServer(device) : null;
  const store = useChatStore;
  if (device) enableAssetSync();
  const native = store.getState();
  let projecting = false;
  let selectedGroup: string | undefined;
  const getDraft = (id: string) =>
    nativeRooms.getState().roomDetails.find((d) => d.id === id)?.draft ??
    localStorage.getItem(draftKey(id)) ??
    '';
  let previousView: import('./cache').View | null = null;
  let creating: Promise<void> | null = null;
  function project(force = false) {
    const view = service?.view;
    if (!view || (!force && view === previousView)) return;
    previousView = view;
    const timeline = view.timeline;
    const active = timeline?.conversationId ?? null;
    const messages = timeline?.messages.map(chatMessage) ?? [];
    const run = timeline?.run;
    if (run && ['queued', 'running'].includes(run.status)) {
      messages.push({
        id: run.id,
        role: 'assistant',
        content: run.partial,
        thinkingText: run.thinkingText ?? undefined,
        timestamp: messages[messages.length - 1]?.timestamp ?? Date.now(),
      });
    }
    const { groupConversations, roomDetails } = nativeRooms.getState();
    const details = new Map(roomDetails.map((row) => [row.id, row]));
    const conversations: Conversation[] = view.snapshot.conversations.map((c) => ({
      id: c.conversationId,
      title: c.title || '新对话',
      kind: 'direct',
      activeProjectId: c.activeProjectId,
      collaboratorId: c.collaboratorId || view.snapshot.collaboratorId || 'server:' + device!.epoch,
      updatedAt:
        c.updatedAt ?? (c.conversationId === active ? (messages[messages.length - 1]?.timestamp ?? 0) : 0),
      pinnedAt: c.pinnedAt ?? null,
      ...details.get(c.conversationId),
      memoryEnabled: c.memoryEnabled,
      privateRecallEnabled: c.privateRecallEnabled,
      qqConversation: c.qqConversation,
      draft: getDraft(c.conversationId),
      messages: c.conversationId === active ? messages : [],
    }));
    conversations.push(...groupConversations);
    const group = groupConversations.find((g) => g.id === selectedGroup);
    const loaded = [...groupConversations.map((g) => g.id), ...(active ? [active] : [])];
    projecting = true;
    try {
      store.setState({
        conversations,
        activeConversationId: group?.id ?? active,
        inputDraft: group ? (group.draft ?? '') : active ? getDraft(active) : store.getState().activeConversationId ? '' : store.getState().inputDraft,
        loadedMessageConversationIds: loaded,
        conversationBodyStatuses: Object.fromEntries(
          loaded.map((id) => [id, { state: 'loaded', updatedAt: Date.now() }]),
        ),
      });
    } finally {
      projecting = false;
    }
  }
  async function readConversation(id: string) {
    const group = nativeRooms.getState().groupConversations.find((g) => g.id === id);
    if (group) return group.messages;
    if (!service) throw Error('请先连接服务器');
    return (await service.readHistory(id)).map(chatMessage);
  }
  const readCatalog = async (complete: boolean) => {
    const state = store.getState();
    const conversations = complete
      ? await Promise.all(
          state.conversations.map(async (c) => ({ ...c, messages: await readConversation(c.id) })),
        )
      : state.conversations;
    return {
      conversations,
      activeConversationId: state.activeConversationId,
      loadedConversationIds: complete ? conversations.map((c) => c.id) : state.loadedMessageConversationIds,
    };
  };
  installChatSource({ readConversation, readCatalog });
  subscribeServer(() => project());
  nativeRooms.subscribe(() => project(true));
  store.subscribe((next, prev) => {
    if (projecting || !service) return;
    if (next.activeConversationId !== prev.activeConversationId)
      selectedGroup = next.conversations.find(
        (c) => c.id === next.activeConversationId && c.kind === 'group',
      )?.id;
    recordRoomChanges(prev.conversations, next.conversations);
  });
  const isGroup = (id: string) => nativeRooms.getState().groupConversations.some((g) => g.id === id);
  let startup: Promise<void> | undefined;
  const report = (error: unknown) => connectionNotice(error instanceof Error ? error.message : '同步失败');
  let buffered: { id: string; before: ChatMessage[]; after: ChatMessage[] } | undefined;
  let submitting = false;
  function modify(id: string, action: () => void) {
    if (isGroup(id)) {
      action();
      return;
    }
    if (!service || submitting || service.pending || service.busy || (buffered && buffered.id !== id)) {
      report(Error('请等待上一项修改同步'));
      return;
    }
    const before = store.getState().conversations.find((c) => c.id === id)?.messages;
    if (!before || service.view?.timeline?.conversationId !== id) {
      report(Error('请先打开对话'));
      return;
    }
    action();
    const after = store.getState().conversations.find((c) => c.id === id)?.messages ?? [];
    if (before === after) return;
    if (buffered) {
      buffered.after = after;
      return;
    }
    buffered = { id, before, after };
    queueMicrotask(async () => {
      const batch = buffered!;
      buffered = undefined;
      submitting = true;
      try {
        await saveNativeMessages(service, batch.id, batch.before, batch.after);
      } catch (error) {
        report(error);
      } finally {
        submitting = false;
        project(true);
      }
    });
  }
  const setDraft = (id: string, value: string) => {
    if (!service) return;
    if (isGroup(id)) return native.setConversationDraft(id, value);
    const result = updateConversationDraft(store.getState(), id, value);
    if (result) store.setState(result.patch);
  };
  // This store is only a projection. Local chat hydration, the local generation pipeline and
  // local snapshot writers must never take a server timeline as writable input.
  function changeConversation(id: string, action: 'rename' | 'pin' | 'delete', title?: string) {
    const c = service?.view?.snapshot.conversations.find((c) => c.conversationId === id);
    if (!service || !c) return;
    const target = { conversationId: id, branchId: c.branchId, expectedHead: c.head };
    const command =
      action === 'rename'
        ? { ...target, type: 'conversation.rename' as const, payload: { title: title!, previous: c.title } }
        : action === 'pin'
          ? {
              ...target,
              type: 'conversation.pin' as const,
              payload: { pinned: !c.pinnedAt, previous: !!c.pinnedAt },
            }
          : { ...target, type: 'conversation.delete' as const };
    void service.submit(command, title || (action === 'pin' ? '置顶会话' : '删除会话')).catch(report);
  }
  const actions: Partial<ChatState> = {
    hydrateFromDb: () =>
      (startup ??= (service?.start() ?? Promise.resolve()).finally(() => store.setState({ hydrated: true }))),
    persistToDb: async () => {},
    setConversationDraft: setDraft,
    setInputDraft: (value) => {
      const id = store.getState().activeConversationId;
      if (id) setDraft(id, value);
      else native.setInputDraft(value);
    },
    setActiveConversation: (id) => {
      if (isGroup(id)) return native.setActiveConversation(id);
      selectedGroup = undefined;
      if (
        id !== store.getState().activeConversationId &&
        service?.view?.snapshot.conversations.some((c) => c.conversationId === id)
      )
        void service.choose(id).catch(report);
    },
    createConversation: (collaboratorId, options) => {
      if (!service) {
        window.dispatchEvent(new Event('polaris-server-login'));
        return '';
      }
      selectedGroup = undefined;
      const id = crypto.randomUUID();
      creating = service
        .submit(
          {
            type: 'conversation.create',
            conversationId: id,
            payload: { collaboratorId, activeProjectId: options?.activeProjectId },
          },
          '新建对话',
        )
        .catch(report)
        .finally(() => {
          creating = null;
        });
      return id;
    },
    ensureConversationMessagesLoaded: async (id) =>
      store
        .getState()
        .conversations.find(
          (c) => c.id === id && (isGroup(id) || c.id === store.getState().activeConversationId),
        ) ?? null,
    getConversationWritable: (id) => getConversationWritableFromState(store.getState(), id),
    ensureConversationWritable: async (id) => {
      await creating;
      return getConversationWritableFromState(store.getState(), id);
    },
    ensureFullConversationBodiesLoaded: async () => (await readCatalog(true)).conversations,
    createGroupConversation: (options) => {
      if (!service) throw Error('请先连接服务器');
      return native.createGroupConversation(options);
    },
    addMessage: (t, msg) => modify(t.conversationId, () => native.addMessage(t, msg)),
    updateMessage: (t, id, patch) => modify(t.conversationId, () => native.updateMessage(t, id, patch)),
    replaceConversationMessages: (t, rows) =>
      modify(t.conversationId, () => native.replaceConversationMessages(t, rows)),
    insertMessageBefore: (t, id, msg) =>
      modify(t.conversationId, () => native.insertMessageBefore(t, id, msg)),
    insertMessageAfter: (t, id, msg) => modify(t.conversationId, () => native.insertMessageAfter(t, id, msg)),
    deleteConversation: (id) =>
      isGroup(id) ? native.deleteConversation(id) : changeConversation(id, 'delete'),
    renameConversation: (id, title) =>
      isGroup(id) ? native.renameConversation(id, title) : changeConversation(id, 'rename', title),
    toggleConversationPinned: (id) =>
      isGroup(id) ? native.toggleConversationPinned(id) : changeConversation(id, 'pin'),
    clearConversationAttachmentsByAssetIds: (ids, at) => {
      const direct = service?.view?.timeline?.conversationId;
      if (direct) modify(direct, () => native.clearConversationAttachmentsByAssetIds(ids, at));
      else native.clearConversationAttachmentsByAssetIds(ids, at);
    },
  };
  store.setState(actions);
}
