import { Icon } from '../../ui/Icon';
import { createStoredAttachment } from '../../infrastructure/assetStore';
import { useSpaceStore } from '../../stores/spaceStore';
import { useChatStore } from '../../stores/chatStore';
import { commandTarget, connectionNotice, draftKey, serverNotice, useServerChat } from './session';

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

export function ServerBranchHistory({onSelect}: {onSelect: () => void}) {
  const service = useServerChat();
  const timeline = service?.view?.timeline;
  if (!service) return null;
  const report = (e: unknown) => connectionNotice(e instanceof Error ? e.message : '同步失败');
  return (
    <>
      {timeline && timeline.branches.length > 1 && (
        <label className="assistant-message-action-btn server-branch-history">
          <Icon name="branch" size={18} />
          <select
            aria-label="对话分支"
            value={timeline.branchId}
            onChange={(e) => {
              onSelect();
              void service
                .submit(
                  {
                    ...commandTarget(timeline.conversationId),
                    type: 'branch.select',
                    payload: { branchId: e.target.value },
                  },
                  '切换分支',
                )
                .catch(report);
            }}
          >
            {timeline.branches.map((b, i) => (
              <option key={b.branchId} value={b.branchId}>
                分支 {i + 1}
              </option>
            ))}
          </select>
        </label>
      )}
    </>
  );
}
