import { useEffect, useId, useRef, useState, type CSSProperties } from 'react';
import { useI18n } from '../../../i18n';
import type { ChatAttachment } from '../../../types/domain';
import { Icon } from '../../Icon';
import { useAssetObjectUrlState } from '../../useAssetObjectUrl';
import { useNearViewportAssetLoading } from '../../useNearViewportAssetLoading';
import './chat-voice-message.css';

let activeClip: HTMLAudioElement | null = null;

export function ChatVoiceMessage({ attachment, onRemove }: {
  attachment: ChatAttachment;
  onRemove?: (id: string) => void;
}) {
  const { t } = useI18n();
  const { ref, shouldLoad } = useNearViewportAssetLoading();
  const url = useAssetObjectUrlState(shouldLoad && !attachment.clearedAt ? attachment.assetId : undefined);
  const player = useRef<HTMLAudioElement>(null);
  const [seconds, setSeconds] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  const [failed, setFailed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const transcriptId = useId();
  const transcript = !attachment.clearedAt && attachment.transcript?.text;
  const unavailable = Boolean(attachment.clearedAt || !attachment.assetId || url === null);

  useEffect(() => {
    const audio = player.current;
    return () => {
      if (audio === activeClip) activeClip = null;
      audio?.pause();
    };
  }, [url]);

  function readDuration(audio: HTMLAudioElement) {
    setSeconds(Number.isFinite(audio.duration) && audio.duration > 0 ? Math.max(1, Math.round(audio.duration)) : null);
  }

  function togglePlay() {
    const audio = player.current;
    if (!audio || !url) return;
    if (!audio.paused) {
      audio.pause();
      return;
    }
    if (failed) audio.load();
    setFailed(false);
    void audio.play().catch((error: Error) => {
      if (error.name !== 'AbortError') setFailed(true);
    });
  }

  const playLabel = playing ? t('collection.files.pause') : failed ? t('collection.files.retryPlayback') : t('collection.files.play');
  const durationLabel = seconds === null ? t('chat.attachment.voice') : `${seconds}″`;
  return (
    <div className="chat-voice-message" ref={ref}>
      <audio ref={player} src={url ?? undefined} preload="metadata"
        onDurationChange={event => readDuration(event.currentTarget)}
        onLoadedMetadata={event => readDuration(event.currentTarget)}
        onPlay={event => {
          if (activeClip !== event.currentTarget) activeClip?.pause();
          activeClip = event.currentTarget;
          setPlaying(true);
        }}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onError={() => { setPlaying(false); setFailed(true); }}
      />
      <div className="chat-voice-controls">
        <button type="button" className="chat-voice-play"
          style={{ '--voice-width': `${Math.min(218, 104 + 3 * (seconds ?? 0))}px` } as CSSProperties}
          aria-label={`${playLabel} · ${durationLabel}`}
          disabled={!url || unavailable} onClick={togglePlay}>
          {playing ? <Icon name="pause" size={20} /> : <span aria-hidden="true" className="chat-voice-speaker" />}
          <span>{unavailable ? t('chat.attachment.voiceUnavailable') : failed ? t('collection.files.retryPlayback') : durationLabel}</span>
        </button>
        {transcript && <button type="button" className="chat-voice-transcript-toggle"
          aria-expanded={expanded} aria-controls={transcriptId} aria-label={t('chat.attachment.voiceTranscript')}
          title={t('chat.attachment.voiceTranscript')} onClick={() => setExpanded(value => !value)}>
          <span aria-hidden="true" className="chat-voice-caption-icon" />
        </button>}
        {onRemove && <button type="button" className="attachment-remove-btn"
          aria-label={t('chat.attachment.removeAria', { name: attachment.name })} onClick={() => onRemove(attachment.id)}>✕</button>}
      </div>
      {transcript && <div id={transcriptId} className="chat-voice-transcript" hidden={!expanded}>{transcript}</div>}
    </div>
  );
}
