import { serverChat } from '../../../../app/sync/session';
import { createStoredAttachment } from '../../../../infrastructure/assetStore';
import { useCallback } from 'react';
import { useChatActions, useChatAttachments } from '../context/ChatContext';
import { ingestComposerFiles } from './ingestComposerFiles';
import { useI18n } from '../../../../i18n';

export function useComposerFileIngest() {
  const attachments = useChatAttachments();
  const actions = useChatActions();
  const { t } = useI18n();

  return useCallback(async (files: FileList | File[]) => {
    try {
      if (serverChat()) {
        const original = await Promise.all(Array.from(files, file => createStoredAttachment({
          name: file.name, blob: file, kind: file.type.startsWith('image/') ? 'image' : 'file', mimeType: file.type || 'application/octet-stream'
        })));
        attachments.add(original);
        return;
      }
      await ingestComposerFiles(files, attachments.add, actions.setCommandStatus);
    } catch (error) {
      actions.setCommandStatus(error instanceof Error ? error.message : t('chat.composer.readAttachmentFailed'), true);
    }
  }, [actions, attachments, t]);
}
