import { isAudioFile } from '../../../engines/attachmentFormat';
import { useEffect, useRef, useState, type MutableRefObject } from 'react';
import type { CollectionFileCard } from '../../../app/collection/collectionFileCards';
import { useI18n } from '../../../i18n';
import { useAssetObjectUrlState } from '../../useAssetObjectUrl';
import { CollectionEmptyStateWhisper } from '../grid/CollectionEmptyStateWhisper';
import { collectionArchiveDateLabel } from '../collectionUtils';

type FileCollectionSectionProps = {
  cardsExpanded: boolean;
  cards: CollectionFileCard[];
  showLead?: boolean;
  onOpenFileSource: (card: CollectionFileCard) => void;
};

function formatAttachmentSize(size: number) {
  if (size < 1024) return `${size} B`;
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
  return `${(size / (1024 * 1024)).toFixed(1)} MB`;
}

function formatFileTypeLabel(mimeType: string, name: string) {
  const extension = name.trim().split('.').pop()?.toUpperCase();
  if (extension && extension !== name.trim().toUpperCase()) return extension;
  if (mimeType.includes('pdf')) return 'PDF';
  if (mimeType.includes('zip')) return 'ZIP';
  if (mimeType.includes('json')) return 'JSON';
  if (mimeType.includes('markdown')) return 'MD';
  if (mimeType.includes('text')) return 'TXT';
  return 'FILE';
}

function AudioPlaybackButton({ url, activeAudio }: { url: string; activeAudio: MutableRefObject<HTMLAudioElement | null> }) {
  const { t } = useI18n();
  const ref = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const audio = ref.current;
    return () => {
      audio?.pause();
      if (activeAudio.current === audio) activeAudio.current = null;
    };
  }, [activeAudio]);

  function togglePlayback() {
    const audio = ref.current;
    if (!audio) return;
    if (!audio.paused) {
      audio.pause();
      return;
    }
    if (activeAudio.current !== audio) activeAudio.current?.pause();
    activeAudio.current = audio;
    if (failed) audio.load();
    setFailed(false);
    void audio.play().catch((error: Error) => {
      if (error.name !== 'AbortError') setFailed(true);
    });
  }

  return <>
    <audio ref={ref} src={url} preload="none" onPlay={() => setPlaying(true)}
      onPause={() => setPlaying(false)} onEnded={() => setPlaying(false)}
      onError={() => { setPlaying(false); setFailed(true); }} />
    <button type="button" className="file-card-action" onClick={togglePlayback}>
      {t(failed ? 'collection.files.retryPlayback' : playing ? 'collection.files.pause' : 'collection.files.play')}
    </button>
  </>;
}

function FileCard({
  card,
  cardsExpanded,
  activeAudio,
  onOpenFileSource
}: {
  card: CollectionFileCard;
  cardsExpanded: boolean;
  activeAudio: MutableRefObject<HTMLAudioElement | null>;
  onOpenFileSource: (card: CollectionFileCard) => void;
}) {
  const { t } = useI18n();
  const element = useRef<HTMLElement>(null);
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!element.current || !('IntersectionObserver' in window)) { setVisible(true); return; }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        setVisible(true);
        observer.disconnect();
      }
    }, { rootMargin: '160px' });
    observer.observe(element.current);
    return () => observer.disconnect();
  }, []);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const assetUrl = useAssetObjectUrlState(visible ? card.assetId : undefined, false, loadAttempt);
  const source = card.conversationId ? card.conversationTitle : t('collection.files.standalone');
  const canOpenFile = Boolean(assetUrl);
  const audio = isAudioFile(card);

  return (
    <article ref={element}
      className={`card file-collection-card actionable-card ${cardsExpanded ? 'editing' : 'viewing'} ${canOpenFile ? 'file-openable' : 'file-unavailable'}`}
    >
      {canOpenFile ? (
        <a
          href={assetUrl ?? undefined}
          target="_blank"
          rel="noreferrer"
          className="file-card-main"
          aria-label={t('collection.files.openAria', { name: card.name })}
          title={card.name}
        >
          <div className="card-meta-row">
            <small>{source}</small>
            <small>{collectionArchiveDateLabel(card.updatedAt)}</small>
          </div>
          <div className="file-card-topline">
            <span className="file-card-type-pill">{formatFileTypeLabel(card.mimeType, card.name)}</span>
            <span className="file-card-fixed-tag">{t('collection.files.fileTag')}</span>
          </div>
          <h3>{card.name}</h3>
          <p className="file-card-subline">{`${card.mimeType} · ${formatAttachmentSize(card.size)}`}</p>
          <p className="file-card-preview">{card.textPreview ?? t(card.conversationId ? 'collection.files.openableFallbackPreview' : 'collection.files.openAria', { name: card.name })}</p>
        </a>
      ) : (
        <div className="file-card-main" aria-label={t('collection.files.unavailableAria', { name: card.name })}>
          <div className="card-meta-row">
            <small>{source}</small>
            <small>{collectionArchiveDateLabel(card.updatedAt)}</small>
          </div>
          <div className="file-card-topline">
            <span className="file-card-type-pill">{formatFileTypeLabel(card.mimeType, card.name)}</span>
            <span className="file-card-fixed-tag">{t('collection.files.fileTag')}</span>
          </div>
          <h3>{card.name}</h3>
          <p className="file-card-subline">{`${card.mimeType} · ${formatAttachmentSize(card.size)}`}</p>
          <p className="file-card-preview">{card.textPreview ?? (card.conversationId ? t('collection.files.unavailableFallbackPreview') : null)}</p>
        </div>
      )}
      <div className={audio ? 'file-card-actions audio-card-actions' : 'file-card-actions'}>
        {audio && assetUrl ? (
          <AudioPlaybackButton key={assetUrl} url={assetUrl} activeAudio={activeAudio} />
        ) : audio ? (
          <button
            type="button"
            className="file-card-action"
            disabled={visible && assetUrl === undefined}
            onClick={() => {
              setVisible(true);
              setLoadAttempt(attempt => attempt + 1);
            }}
          >
            {t(assetUrl === null ? 'collection.files.retryPlayback' : 'collection.files.play')}
          </button>
        ) : canOpenFile ? (
          <a
            href={assetUrl ?? undefined}
            download={card.name}
            className="file-card-action"
            onClick={(event) => event.stopPropagation()}
          >
            {t('collection.files.download')}
          </a>
        ) : null}
        {card.conversationId && <button
          type="button"
          className="file-card-action secondary"
          onClick={() => onOpenFileSource(card)}
        >
          {t('collection.files.backToChat')}
        </button>}
      </div>
    </article>
  );
}

export function FileCollectionSection({
  cardsExpanded,
  cards,
  showLead = false,
  onOpenFileSource
}: FileCollectionSectionProps) {
  const { t, formatNumber } = useI18n();
  const activeAudio = useRef<HTMLAudioElement | null>(null);

  if (cards.length === 0) {
    return (
      <CollectionEmptyStateWhisper
        as="div"
        className="code-collection-filter-empty"
        title={t('collection.files.emptyTitle')}
        hint={t('collection.files.emptyHint')}
      />
    );
  }

  return (
    <section className="collection-file-section">
      {showLead ? (
        <div className="collection-file-section-lead" aria-label={t('collection.files.leadAria')}>
          <span>{t('collection.files.leadTitle')}</span>
          <small>{t('collection.files.leadCount', { count: formatNumber(cards.length) })}</small>
        </div>
      ) : null}
      <div className="grid collection-file-grid">
        {cards.map((card) => (
          <FileCard
            key={card.id}
            card={card}
            cardsExpanded={cardsExpanded}
            activeAudio={activeAudio}
            onOpenFileSource={onOpenFileSource}
          />
        ))}
      </div>
    </section>
  );
}
