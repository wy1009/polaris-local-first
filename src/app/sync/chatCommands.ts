import { getAssetBlob } from '../../infrastructure/assetStore';
import type { ChatMessage } from '../../types/domain';
import { commandTarget, serverChat, connectionNotice, chatMessage } from './session';

export function chatCommands() {
  const service = serverChat();
  if (!service) return undefined;
  return {
    async send(id: string, message: ChatMessage) {
      const target = commandTarget(id);
      const attachments = message.attachments || [];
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
          ...target,
          type: 'message.send',
          payload: {
            messageId: message.id,
            text: message.content,
            cardReference: message.cardReference,
            assetIds: files.map((f) => f.id),
          },
        },
        message.content || '附件',
        files,
      );
    },
    edit(id: string, message: ChatMessage, generate: boolean) {
      return service.submit(
        {
          ...commandTarget(id),
          type: 'message.edit',
          payload: {
            versionId: message.id,
            text: message.content,
            generate,
            keepFollowing: message.role === 'assistant',
            assetIds: message.role === 'user' ? (message.attachments?.map((a) => a.id) ?? []) : undefined,
          },
        },
        message.content,
      );
    },
    async history(id: string) {
      return (await service.readHistory(id)).map(chatMessage);
    },
    undo(id: string, message: ChatMessage) {
      return service.submit(
        { ...commandTarget(id), type: 'conversation.undo', payload: { versionId: message.id } },
        '撤回最后一轮',
      );
    },
    retry(id: string, message: ChatMessage, instruction?: string) {
      return service.submit(
        { ...commandTarget(id), type: 'message.retry', payload: { versionId: message.id, instruction } },
        '重新生成',
      );
    },
    fork(id: string, message: ChatMessage) {
      return service.submit(
        {
          ...commandTarget(id),
          type: 'conversation.fork',
          payload: { versionId: message.id, newId: crypto.randomUUID() },
        },
        '从这里分支',
      );
    },
    stop(id: string) {
      const run = service.view?.timeline?.run;
      if (run)
        void service
          .submit({ ...commandTarget(id), type: 'run.stop', payload: { runId: run.id } }, '停止生成')
          .catch((e) => connectionNotice(String(e)));
    },
  };
}
export type ChatCommands = NonNullable<ReturnType<typeof chatCommands>>;
export function deleteMessage(versionId: string, scope: 'reply' | 'turn', prompt: string) {
  const service = serverChat();
  if (!service || !window.confirm(prompt)) return;
  const target = commandTarget(service.view?.timeline?.conversationId ?? null);
  void service.submit({ ...target, type: 'message.delete', payload: { versionId, scope } }, '删除消息')
    .catch(error => connectionNotice(String(error)));
}

export function setContextStart(versionId: string | null, onSaved: () => void) {
  const service = serverChat();
  if (!service) return;
  const target = commandTarget(service.view?.timeline?.conversationId ?? null);
  void service.submit({ ...target, type: 'conversation.contextStart', payload: { versionId } }, '上下文范围')
    .then(() => { if (!service.pending && !service.issue) onSaved(); })
    .catch(error => connectionNotice(String(error)));
}

export function messageCommand(type: 'voice.generate', versionId: string) {
  const service = serverChat();
  if (!service) return;
  const target = commandTarget(service.view?.timeline?.conversationId ?? null);
  void service.submit({ ...target, type, payload: { versionId } }, '生成语音')
    .catch(error => connectionNotice(String(error)));
}
