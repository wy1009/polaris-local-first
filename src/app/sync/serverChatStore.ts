import { installChatSource } from '../../stores/chatCurrentPersistence';
import { getConversationWritableFromState } from '../../stores/chatConversationBodyStatus';
import { useChatStore } from '../../stores/chatStore';
import type { ChatState } from '../../stores/chatStoreTypes';
import type { Conversation } from '../../types/domain';
import { updateConversationDraft } from '../../stores/chatConversationDrafts';
import type { Device } from './transport';
import { chatMessage, connectServer, connectionNotice, draftKey, subscribeServer, useServerRepository } from './session';

export function installServerChatStore(device: Device | null) {
  // The shell always uses this repository, including while a new device is pairing.
  useServerRepository();
  const service = device ? connectServer(device) : null;
  const store = useChatStore;
  const getDraft = (id: string) => localStorage.getItem(draftKey(id)) || '';
  let previousView: import('./cache').View | null = null;
  let creating: Promise<void> | null = null;
  function project() {
    const view = service?.view;
    if (!view || view === previousView) return;
    previousView = view;
    const timeline = view.timeline;
    const active = timeline?.conversationId ?? null;
    const messages = timeline?.messages.map(chatMessage) ?? [];
    const run = timeline?.run;
    if (run && ['queued', 'running'].includes(run.status)) {
      messages.push({
        id: 'run:' + run.id,
        role: 'assistant',
        content: run.partial,
        timestamp: messages[messages.length - 1]?.timestamp ?? Date.now(),
      });
    }
    const conversations: Conversation[] = view.snapshot.conversations.map((c) => ({
      id: c.conversationId,
      title: c.title || '新对话',
      kind: 'direct',
      collaboratorId: view.snapshot.collaboratorId || 'server:' + device!.epoch,
      updatedAt:
        c.updatedAt ?? (c.conversationId === active ? (messages[messages.length - 1]?.timestamp ?? 0) : 0),
      pinnedAt: c.pinnedAt ?? null,
      draft: getDraft(c.conversationId),
      messages: c.conversationId === active ? messages : [],
    }));
    store.setState({
      conversations,
      activeConversationId: active,
      inputDraft: active ? getDraft(active) : '',
      loadedMessageConversationIds: active ? [active] : [],
      conversationBodyStatuses: active ? { [active]: { state: 'loaded', updatedAt: Date.now() } } : {},
    });
  }
  async function readConversation(id: string) {
    if (!service) throw Error('请先连接服务器');
    return (await service.readHistory(id)).map(chatMessage);
  }
  const readCatalog = async (complete: boolean) => {
    const state = store.getState();
    const conversations = complete ? await Promise.all(state.conversations.map(async c => ({...c, messages:await readConversation(c.id)}))) : state.conversations;
    return {conversations, activeConversationId:state.activeConversationId,
      loadedConversationIds:complete ? conversations.map(c=>c.id) : state.loadedMessageConversationIds};
  };
  installChatSource({readConversation,readCatalog});
  subscribeServer(project);
  let startup: Promise<void> | undefined;
  const unsupported = () => {
    connectionNotice('当前服务端不支持这项操作');
  };
  const report = (error: unknown) => connectionNotice(error instanceof Error ? error.message : '同步失败');
  const setDraft = (id: string, value: string) => {
    if (!service) return;
    localStorage.setItem(draftKey(id), value);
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
    hydrateFromDb: () => (startup ??= (service?.start() ?? Promise.resolve()).finally(() => store.setState({ hydrated: true }))),
    persistToDb: async () => {},
    setConversationDraft: setDraft,
    setInputDraft: (value) => {
      const id = store.getState().activeConversationId;
      if (id) setDraft(id, value);
    },
    setActiveConversation: (id) => {
      if (
        id !== store.getState().activeConversationId &&
        service?.view?.snapshot.conversations.some((c) => c.conversationId === id)
      )
        void service.choose(id).catch(report);
    },
    createConversation: () => {
      if (!service) {
        window.dispatchEvent(new Event('polaris-pair-device'));
        return '';
      }
      const id = crypto.randomUUID();
      creating = service.submit({ type: 'conversation.create', conversationId: id }, '新建对话').catch(report).finally(() => { creating = null; });
      return id;
    },
    ensureConversationMessagesLoaded: async (id) =>
      store
        .getState()
        .conversations.find((c) => c.id === id && c.id === store.getState().activeConversationId) ?? null,
    getConversationWritable: (id) => getConversationWritableFromState(store.getState(), id),
    ensureConversationWritable: async (id) => {
      await creating;
      return getConversationWritableFromState(store.getState(), id);
    },
    ensureFullConversationBodiesLoaded: async () => (await readCatalog(true)).conversations,
    createGroupConversation: () => {
      throw Error('此服务端仅支持单协作者对话');
    },
    addMessage: unsupported,
    updateMessage: unsupported,
    replaceConversationMessages: unsupported,
    insertMessageBefore: unsupported,
    insertMessageAfter: unsupported,
    deleteConversation: (id) => changeConversation(id, 'delete'),
    renameConversation: (id, title) => changeConversation(id, 'rename', title),
    toggleConversationPinned: (id) => changeConversation(id, 'pin'),
    updateGroupConversation: unsupported,
    setConversationActiveProject: unsupported,
    touchConversation: () => {},
    orphanConversation: unsupported,
    reconcileConversationWorkspaceBindings: () => {},
    clearConversationAttachmentsByAssetIds: unsupported,
    setConversationTask: unsupported,
    ensureConversationTask: () => null,
  };
  store.setState(actions);
}
