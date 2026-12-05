import { useI18n } from '../../i18n';
import { Icon } from '../../ui/Icon';
import { createStoredAttachment } from '../../infrastructure/assetStore';
import { useSpaceStore } from '../../stores/spaceStore';
import { useChatStore } from '../../stores/chatStore';
import { commandTarget, connectionNotice, draftKey, serverChat, serverNotice, useServerChat } from './session';

export function ServerSyncStatus() {
  const service = useServerChat();
  if (!service) return null;
  const pending = service.pending;
  const issue = serverNotice();
  const report = (error: unknown) => connectionNotice(error instanceof Error ? error.message : '同步失败');
  return (
    <>
      {service.view?.timeline?.run && ['failed','needs_review','interrupted'].includes(service.view.timeline.run.status) &&
        <p className="command-status" role="status">{service.view.timeline.run.status==='needs_review' ? '资料工具写入待核对' : '生成中断，可重试'}</p>}
      {issue && (
        <p role="status" className="command-status error">
          {issue}
        </p>
      )}
      {pending && (
        <div className="command-status" role="status">
          待提交 · {pending.label.slice(0, 90)}{' '}
          <button onClick={() => void service.refresh(true)}>重试</button>
          {(service.needsChoice || service.issue) && (
            <button
              onClick={async () => {
                if (!confirm('撤回这次待提交操作，并取回文字和附件？')) return;
                if (pending.files?.length) {
                  if (pending.command.conversationId !== useChatStore.getState().activeConversationId) {
                    connectionNotice('请先打开这次发送所在的会话，再取回附件');
                    return;
                  }
                  try {
                    const attachments = await Promise.all(
                      pending.files.map(({ file }) =>
                        createStoredAttachment({
                          blob: file,
                          name: file.name,
                          mimeType: file.type,
                          kind: file.type.startsWith('image/') ? 'image' : 'file',
                        }),
                      ),
                    );
                    useSpaceStore.getState().addPendingAttachments(attachments);
                  } catch (error) {
                    report(error);
                    return;
                  }
                }
                const command = pending.command;
                if ('payload' in command && command.payload && 'text' in command.payload) {
                  const old = localStorage.getItem(draftKey(command.conversationId));
                  const text = [old !== command.payload.text ? old : '', command.payload.text]
                    .filter(Boolean)
                    .join('\n');
                  useChatStore.getState().setConversationDraft(command.conversationId, text);
                }
                await service.discard();
                await service.refresh(true);
              }}
            >
              撤回待提交操作
            </button>
          )}
        </div>
      )}
    </>
  );
}

export function MessageVersionPager({ branches, selected, question, disabled }: {
  branches: string[];
  selected: string;
  question: boolean;
  disabled: boolean;
}) {
  const { t } = useI18n();
  const index = branches.indexOf(selected);
  if (index < 0) return null;
  const label = question ? 'chat.questionVersions' : 'chat.replyVersions';
  const choose = (branchId: string) => {
    const service = serverChat();
    if (!service) return;
    const target = commandTarget(service.view?.timeline?.conversationId ?? null);
    void service.submit({ ...target, type: 'branch.select', payload: { branchId } }, '切换版本')
      .catch(error => connectionNotice(String(error)));
  };
  return (
    <div className="reply-version-pager" role="group" aria-label={t(`${label}.label`)}>
      <button type="button" aria-label={t(`${label}.previous`)} disabled={disabled || index === 0} onClick={() => choose(branches[index - 1])}>
        <Icon name="chevron" size={14} />
      </button>
      <span aria-live="polite">{index + 1}<i>/</i>{branches.length}</span>
      <button type="button" aria-label={t(`${label}.next`)} disabled={disabled || index + 1 === branches.length} onClick={() => choose(branches[index + 1])}>
        <Icon name="chevron" size={14} />
      </button>
    </div>
  );
}
