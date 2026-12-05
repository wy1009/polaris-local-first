import { Capacitor } from '@capacitor/core';
import { useEffect, useRef, useState } from 'react';
import { getAssetBlob } from '../../../infrastructure/assetStore';
import { reportPersistenceError } from '../../../infrastructure/persistenceDiagnostics';
import { formatAttachmentSize } from '../../../engines/attachmentFormat';
import type { ChatAttachment } from '../../../types/domain';
import { useAssetObjectUrlState } from '../../useAssetObjectUrl';
import { useI18n, type I18nTranslator } from '../../../i18n';

type ChatAttachmentStripProps = {
  attachments: ChatAttachment[] | undefined;
  tone: 'pending' | 'message';
  onRemove?: (attachmentId: string) => void;
  onSaveImage?: (attachment: ChatAttachment) => void;
};

type AttachmentChipProps = {
  attachment: ChatAttachment;
  tone: 'pending' | 'message';
  onRemove?: (attachmentId: string) => void;
  onSaveImage?: (attachment: ChatAttachment) => void;
};

const FILE_PREVIEW_MAX_CHARS = 180;

export function canOpenImagePreviewLink() {
  return !Capacitor.isNativePlatform();
}

function resolveFileSecondaryText(attachment: ChatAttachment, t: I18nTranslator['t']) {
  const sizeLabel = formatAttachmentSize(attachment.size);
  if (attachment.clearedAt) return t('chat.attachment.cleared', { size: sizeLabel });
  const previewSource = attachment.textContent?.slice(0, FILE_PREVIEW_MAX_CHARS);
  const previewText = previewSource?.replace(/\s+/g, ' ').trim();
  if (!previewText) return sizeLabel;
  return `${sizeLabel} · ${previewText}${attachment.textContent && attachment.textContent.length > FILE_PREVIEW_MAX_CHARS ? '...' : ''}`;
}

export function useNearViewportAssetLoading() {
  const ref = useRef<HTMLDivElement>(null);
  const [shouldLoad, setShouldLoad] = useState(false);

  useEffect(() => {
    const element = ref.current;
    if (!element || shouldLoad) return;

    if (typeof IntersectionObserver === 'undefined') {
      setShouldLoad(true);
      return;
    }

    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      setShouldLoad(true);
      observer.disconnect();
    }, {
      root: null,
      rootMargin: '600px 0px'
    });

    observer.observe(element);
    return () => observer.disconnect();
  }, [shouldLoad]);

  return { ref, shouldLoad };
}

async function downloadAttachment(attachment: ChatAttachment) {
  if (!attachment.assetId || attachment.clearedAt) return;
  let objectUrl: string | null = null;
  try {
    const blob = await getAssetBlob(attachment.assetId);
    if (!blob) return;
    objectUrl = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = objectUrl;
    anchor.download = attachment.name;
    anchor.rel = 'noreferrer';
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
  } catch (error) {
    reportPersistenceError({ label: '[asset:download]', store: 'asset', operation: 'read-download' }, error);
  } finally {
    if (objectUrl) {
      const urlToRevoke = objectUrl;
      window.setTimeout(() => URL.revokeObjectURL(urlToRevoke), 0);
    }
  }
}

function AttachmentChip({
  attachment,
  tone,
  onRemove,
  onSaveImage
}: AttachmentChipProps) {
  const { t } = useI18n();
  const { ref, shouldLoad } = useNearViewportAssetLoading();
  const audio = attachment.mimeType.startsWith('audio/') && tone === 'message';
  const imageAssetId = (attachment.kind === 'image' || audio) && shouldLoad && !attachment.clearedAt ? attachment.assetId : undefined;
  const assetUrl = useAssetObjectUrlState(imageAssetId, true);
  const imageSecondaryText = attachment.clearedAt
    ? t('chat.attachment.cleared', { size: formatAttachmentSize(attachment.size) })
    : formatAttachmentSize(attachment.size);
  const canOpenImagePreview = canOpenImagePreviewLink();

  const renderFileChip = (
    <>
      <div className="attachment-file-icon">{attachment.mimeType.includes('zip') ? 'ZIP' : t('chat.attachment.documentIcon')}</div>
      <div className="attachment-copy">
        <strong>{attachment.name}</strong>
        <span>{resolveFileSecondaryText(attachment, t)}</span>
      </div>
    </>
  );
  const renderImagePlaceholder = (
    <div className="attachment-preview-link attachment-preview-static">
      <div className="attachment-file-icon">{t('chat.attachment.imageIcon')}</div>
      <div className="attachment-copy">
        <strong>{tone === 'message' ? t('chat.attachment.image') : attachment.name}</strong>
        <span>{imageSecondaryText}</span>
      </div>
    </div>
  );

  return (
    <div ref={ref} key={attachment.id} className={`attachment-chip ${attachment.kind} ${tone}${audio && attachment.transcript ? ' with-transcript' : ''}${attachment.clearedAt ? ' cleared' : ''}`}>
      {audio && attachment.assetId && !attachment.clearedAt && assetUrl !== null ? (
        <audio controls preload="metadata" src={assetUrl} aria-label={attachment.name} />
      ) : attachment.kind === 'image' && assetUrl ? (
        canOpenImagePreview ? (
          <a
            href={assetUrl}
            target="_blank"
            rel="noreferrer"
            className="attachment-preview-link"
            aria-label={t('chat.attachment.openAria', { name: attachment.name })}
            title={attachment.name}
          >
            <img src={assetUrl} alt={attachment.name} className="attachment-thumb" />
            <div className="attachment-copy">
              <strong>{tone === 'message' ? t('chat.attachment.image') : attachment.name}</strong>
              <span>{imageSecondaryText}</span>
            </div>
          </a>
        ) : (
          <div className="attachment-preview-link attachment-preview-static" title={attachment.name}>
            <img src={assetUrl} alt={attachment.name} className="attachment-thumb" />
            <div className="attachment-copy">
              <strong>{tone === 'message' ? t('chat.attachment.image') : attachment.name}</strong>
              <span>{imageSecondaryText}</span>
            </div>
          </div>
        )
      ) : attachment.kind === 'image' ? (
        renderImagePlaceholder
      ) : attachment.assetId && !attachment.clearedAt ? (
        <button
          type="button"
          className="attachment-preview-link"
          aria-label={t('chat.attachment.downloadAria', { name: attachment.name })}
          title={attachment.name}
          onClick={() => { void downloadAttachment(attachment); }}
        >
          {renderFileChip}
        </button>
      ) : (
        renderFileChip
      )}
      {audio && !attachment.clearedAt && attachment.transcript?.text && (
        <details className="audio-transcript">
          <summary>{t('chat.attachment.voiceTranscript')}</summary>
          <div>{attachment.transcript.text}</div>
        </details>
      )}
      {onRemove && (
        <button
          type="button"
          className="attachment-remove-btn"
          onClick={() => onRemove(attachment.id)}
          aria-label={t('chat.attachment.removeAria', { name: attachment.name })}
        >
          ✕
        </button>
      )}
      {!onRemove && onSaveImage && attachment.kind === 'image' && !attachment.clearedAt ? (
        <button
          type="button"
          className="attachment-save-btn"
          onClick={() => onSaveImage(attachment)}
          aria-label={t('chat.attachment.saveAria', { name: attachment.name })}
        >
          {t('chat.attachment.save')}
        </button>
      ) : null}
    </div>
  );
}

export function ChatAttachmentStrip({
  attachments,
  tone,
  onRemove,
  onSaveImage
}: ChatAttachmentStripProps) {
  if (!attachments?.length) return null;

  return (
    <div className={`attachment-strip ${tone}`}>
      {attachments.map((attachment) => (
        <AttachmentChip
          key={attachment.id}
          attachment={attachment}
          tone={tone}
          onRemove={onRemove}
          onSaveImage={onSaveImage}
        />
      ))}
    </div>
  );
}
