import { useMemo, useState } from 'react';
import { useStore } from 'zustand';
import { writeTextToClipboard } from '../../../infrastructure/clipboard';
import { getScrollReport, scrollDiagnosticStatus, startScrollDiagnostics, stopScrollDiagnostics } from '../../developer/scrollDiagnostics';
import { MenuSheetItem } from './MenuSheetItem';
import type { I18nTranslator } from '../../../i18n/translator';
import { useI18n } from '../../../i18n/useI18n';
import type {
  AppAppearancePreference,
  AppDisplayPreferences
} from '../../../types/domain';
import { Icon } from '../../Icon';

type MenuDisplayPageProps = {
  displayPreferences: AppDisplayPreferences;
  onBack: () => void;
  onSetAppearance: (appearance: AppAppearancePreference) => void;
  onSetHapticsEnabled: (enabled: boolean) => void;
};

function getAppearanceOptions(t: I18nTranslator['t']): Array<{
  id: AppAppearancePreference;
  label: string;
  detail: string;
}> {
  return [
    {
      id: 'system',
      label: t('settings.display.appearanceSystem'),
      detail: t('settings.display.appearanceSystemDetail')
    },
    {
      id: 'light',
      label: t('settings.display.appearanceLight'),
      detail: t('settings.display.appearanceLightDetail')
    },
    {
      id: 'dark',
      label: t('settings.display.appearanceDark'),
      detail: t('settings.display.appearanceDarkDetail')
    }
  ];
}

export function MenuDisplayPage({
  displayPreferences,
  onBack,
  onSetAppearance,
  onSetHapticsEnabled
}: MenuDisplayPageProps) {
  const { t } = useI18n();
  const capture = useStore(scrollDiagnosticStatus);
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle');
  async function copyReport() {
    stopScrollDiagnostics();
    try {
      await writeTextToClipboard(getScrollReport());
      setCopyState('copied');
    } catch {
      setCopyState('failed');
    }
  }
  const appearanceOptions = useMemo(() => getAppearanceOptions(t), [t]);

  return (
    <div className="menu-sheet-page menu-display-page">
      <div className="menu-sheet-header">
        <button type="button" className="menu-sheet-back" aria-label={t('settings.pageBack')} onClick={onBack}>
          <span className="menu-sheet-back-icon"><Icon name="chevron" size={26} /></span>
        </button>
        <div className="menu-sheet-title">
          <small>{t('settings.display.section')}</small>
          <h2>{t('settings.display.title')}</h2>
        </div>
      </div>

      <section className="menu-section menu-display-preferences-section">
        <div className="menu-preference-list">
          <div className="menu-preference-row menu-preference-row--appearance">
            <span className="menu-preference-copy">
              <strong>{t('settings.display.appearanceTitle')}</strong>
              <small>{t('settings.display.appearanceDetail')}</small>
            </span>
            <div className="menu-appearance-options" role="group" aria-label={t('settings.display.appearanceTitle')}>
              {appearanceOptions.map((option) => (
                <button
                  key={option.id}
                  type="button"
                  className={`menu-appearance-option ${displayPreferences.appearance === option.id ? 'active' : ''}`}
                  aria-pressed={displayPreferences.appearance === option.id}
                  onClick={() => onSetAppearance(option.id)}
                >
                  <span>{option.label}</span>
                  <small>{option.detail}</small>
                </button>
              ))}
            </div>
          </div>
          <label className="menu-preference-row menu-preference-row--switch">
            <span className="menu-preference-copy">
              <strong>{t('settings.display.hapticsTitle')}</strong>
              <small>{displayPreferences.hapticsEnabled ? t('settings.enabled') : t('settings.disabled')}</small>
            </span>
            <input
              type="checkbox"
              checked={displayPreferences.hapticsEnabled}
              onChange={(event) => onSetHapticsEnabled(event.target.checked)}
            />
          </label>
        </div>
      </section>
      <section className="menu-section">
        <div className="menu-section-head">
          <span className="menu-section-kicker">{t('settings.display.scrollDiagnostics')}</span>
        </div>
        {capture !== 'recording' && <MenuSheetItem
          icon="search"
          title={t('settings.display.scrollStart')}
          detail={t('settings.display.scrollHelp')}
          onClick={() => {
            setCopyState('idle');
            startScrollDiagnostics();
          }}
        />}
        {capture !== 'idle' && <MenuSheetItem
          icon="copy"
          title={capture === 'recording' ? t('settings.display.scrollStopCopy') : t('settings.display.scrollCopy')}
          onClick={() => void copyReport()}
        />}
        {copyState !== 'idle' && <p role="status" className="menu-section-note">
          {copyState === 'copied' ? t('settings.docs.copied') : t('settings.docs.copyFailed')}
        </p>}
      </section>
    </div>
  );
}
