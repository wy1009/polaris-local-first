import { getAssetBlob } from '../../infrastructure/assetStore';
import { useChatStore } from '../../stores/chatStore';
import { useSpaceStore } from '../../stores/spaceStore';
import type { ChatMessage } from '../../types/domain';
import type { ChatContextActionsValue } from '../../ui/worlds/chat/context/ChatContext';
import type { ChatEditingState } from '../../ui/worlds/chat/context/ChatUiState';
import { commandTarget, connectionNotice, serverChat } from './session';

export function serverMessageActions(
  conversationId: string | null,
  editing: ChatEditingState,
  cancelEdit: () => void,
) {
  const service = serverChat()!;
  const timeline = service.view?.timeline;
  // Bind actions to what this render actually showed, including the branch head.
  const target =
    timeline && timeline.conversationId === conversationId ? commandTarget(conversationId) : null;
  function checked() {
    if (!target || useChatStore.getState().activeConversationId !== conversationId)
      throw Error('请等待当前会话加载完成');
    return target;
  }
  const perform = async (work: () => Promise<void>) => {
    try {
      connectionNotice('');
      await work();
    } catch (err) {
      connectionNotice(err instanceof Error ? err.message : '提交失败');
    }
  };
  const edit = (message: ChatMessage, text: string, generate: boolean) =>
    perform(async () => {
      if (!text.trim()) throw Error('消息不能为空');
      await service.submit(
        { ...checked(), type: 'message.edit', payload: { versionId: message.id, text, generate } },
        text,
      );
      cancelEdit();
    });
  return {
    submit: () =>
      perform(async () => {
        const base = checked();
        const store = useChatStore.getState();
        const text = store.inputDraft;
        const space = useSpaceStore.getState();
        const attachments = space.pendingAttachments;
        if (space.pendingCardReference) throw Error('请将卡片作为文件或正文发送');
        if (!text.trim() && !attachments.length) return;
        if (attachments.length > 16) throw Error('每条消息最多 16 个附件');
        const files = await Promise.all(
          attachments.map(async (a) => {
            const blob = await getAssetBlob(a.assetId);
            if (!blob) throw Error('无法读取附件：' + a.name);
            return { id: crypto.randomUUID(), file: new File([blob], a.name, { type: a.mimeType }) };
          }),
        );
        await service.submit(
          {
            ...base,
            type: 'message.send',
            payload: { messageId: crypto.randomUUID(), text, assetIds: files.map((f) => f.id) },
          },
          text || '附件',
          files,
        );
        const current = useChatStore.getState();
        if (current.activeConversationId === base.conversationId) {
          if (current.inputDraft === text) current.setConversationDraft(base.conversationId, '');
          for (const a of attachments) space.removePendingAttachment(a.id);
        }
      }),
    retry: (m: ChatMessage) =>
      perform(async () =>
        service.submit({ ...checked(), type: 'message.retry', payload: { versionId: m.id } }, '重新生成'),
      ),
    editAssistantMessage: (m: ChatMessage, text: string) => {
      void edit(m, text, false);
    },
    commitEdit: (m: ChatMessage) =>
      editing?.messageId === m.id ? edit(m, editing.draft, m.role === 'user') : Promise.resolve(),
    stopGeneration: () => {
      void perform(async () => {
        if (timeline?.run)
          await service.submit(
            { ...checked(), type: 'run.stop', payload: { runId: timeline.run.id } },
            '停止生成',
          );
      });
    },
    forkFromMessage: () => connectionNotice('编辑或重新生成会保留原分支'),
  } satisfies Partial<ChatContextActionsValue>;
}

export async function saveServerEditOnly(message: ChatMessage, text: string, cancel: () => void) {
  const service = serverChat();
  if (!service) return;
  try {
    if (!text.trim()) throw Error('消息不能为空');
    await service.submit(
      {
        ...commandTarget(useChatStore.getState().activeConversationId),
        type: 'message.edit',
        payload: { versionId: message.id, text, generate: false },
      },
      text,
    );
    cancel();
  } catch (e) {
    connectionNotice(e instanceof Error ? e.message : '保存失败');
  }
}

export function messageCommand(type: 'voice.generate' | 'message.delete', versionId: string) {
  const service = serverChat();
  if (
    !service ||
    (type === 'message.delete' && !window.confirm('删除这条消息？后续消息也会从当前路径移除。'))
  )
    return;
  const target = commandTarget(useChatStore.getState().activeConversationId);
  void service
    .submit(
      { ...target, type, payload: { versionId } },
      type === 'voice.generate' ? '生成语音' : '删除消息',
    )
    .catch((error) => connectionNotice(String(error)));
}
