import { prepareComposerFiles } from '../../../../app/chat/composerFilePreparation';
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

  return useCallback((files: FileList | File[]) => prepareComposerFiles(async () => {
    try {
      if (serverChat()) {
        const original = await Promise.all(Array.from(files, file => createStoredAttachment({
          name: file.name, blob: file, kind: file.type.startsWith('image/') ? 'image' : 'file', mimeType: file.type || 'application/octet-stream'
        })));
        attachments.add(original);
        return true;
      }
      await ingestComposerFiles(files, attachments.add, actions.setCommandStatus);
      return true;
    } catch (error) {
      actions.setCommandStatus(error instanceof Error ? error.message : t('chat.composer.readAttachmentFailed'), true);
      return false;
    }
  }), [actions, attachments, t]);
}
