import { useState, useEffect } from 'react';
import { useWorkspaceSettings } from '../../app/sync/workspaceSettings';
import { buildProviderPresetPatch, PROVIDER_PRESETS } from '../../config/catalog/providerCatalog';
import { getDefaultProviderPath } from '../../engines/providerProtocol';
import { getLocalizedProviderProtocolLabel } from '../../i18n/providerLabels';
import { useI18n } from '../../i18n/useI18n';
import type { ProviderProfile } from '../../types/domain';
import { HelpHint } from '../HelpHint';

type ApiProviderConnectionSectionProps = {
  api: ProviderProfile;
  matchedPresetName: string;
  selectedPresetId: string;
  advancedOpen: boolean;
  interfacePath: string;
  onSetSelectedPresetId: (presetId: string) => void;
  onSetAdvancedOpen: (next: boolean | ((previous: boolean) => boolean)) => void;
  onSetApiConfig: (patch: Partial<ProviderProfile>) => void;
};

export function ApiProviderConnectionSection({
  api,
  matchedPresetName,
  selectedPresetId,
  advancedOpen,
  interfacePath,
  onSetSelectedPresetId,
  onSetAdvancedOpen,
  onSetApiConfig
}: ApiProviderConnectionSectionProps) {
  const { t } = useI18n();
  const workspace = useWorkspaceSettings();
  const [draftKey, setDraftKey] = useState('');
  useEffect(() => setDraftKey(''), [api.id]);
  const saveKey = () => {
    if (!workspace || !draftKey.trim()) return;
    onSetApiConfig({ apiKey: draftKey.trim() });
    setDraftKey('');
  };
  const saved = workspace?.hasKey(api.id);

  return (
    <section className="api-provider-section api-provider-section-config">
      <div className="api-provider-section-head">
        <h3>{t('apiProvider.connection.title')}</h3>
      </div>
      <div className="settings-form">
        <label>{t('apiProvider.connection.templateLabel')}</label>
        <select
          value={selectedPresetId}
          onChange={(event) => {
            const nextPresetId = event.target.value;
            onSetSelectedPresetId(nextPresetId);
            if (!nextPresetId) return;
            const patch = buildProviderPresetPatch(nextPresetId);
            if (!patch) return;
            onSetApiConfig(patch);
          }}
        >
          <option value="">{t('apiProvider.connection.manualOption')}</option>
          {PROVIDER_PRESETS.map((preset) => (
            <option key={preset.id} value={preset.id}>
              {preset.name}
            </option>
          ))}
        </select>

        <label>{t('apiProvider.connection.nameLabel')}</label>
        <input
          value={api.name}
          onChange={(event) => onSetApiConfig({ name: event.target.value })}
          placeholder={t('apiProvider.connection.namePlaceholder')}
          autoComplete="off"
        />
        <label className="api-provider-field-label">
          <span>API Base URL</span>
          <HelpHint
            className="help-hint--below"
            label="API Base URL"
            text={t('apiProvider.connection.baseHelp')}
          />
        </label>
        <input
          value={api.baseUrl}
          onChange={(event) => onSetApiConfig({ baseUrl: event.target.value })}
          placeholder="https://api.openai.com/v1"
          type="url"
          inputMode="url"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          autoComplete="off"
        />
        <label className="api-provider-field-label">
          <span>API Key</span>
          <HelpHint
            className="help-hint--below"
            label="API Key"
            text={t('apiProvider.connection.keyHelp')}
          />
        </label>
        <input
          className="api-provider-masked-input"
          value={workspace ? draftKey : api.apiKey}
          onChange={(event) =>
            workspace ? setDraftKey(event.target.value) : onSetApiConfig({ apiKey: event.target.value })
          }
          onBlur={saveKey}
          onKeyDown={(e) => {
            if (e.key === 'Enter') saveKey();
          }}
          placeholder={saved ? '服务端已配置，输入新值可替换' : 'sk-...'}
          type="password"
          inputMode="text"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          autoComplete="off"
        />
        {saved && (
          <button type="button" onClick={() => workspace?.clearProviderKey(api.id)}>
            清除服务端 API Key
          </button>
        )}
      </div>
      <div className="provider-health-note api-provider-connection-note">
        <strong>{matchedPresetName || t('apiProvider.connection.defaultPathNote')}</strong>
        <span>{getLocalizedProviderProtocolLabel(api.protocol, t)} · {interfacePath}</span>
      </div>
      <button
        type="button"
        className="btn-secondary compact api-provider-advanced-toggle"
        onClick={() => onSetAdvancedOpen((previous) => !previous)}
      >
        {advancedOpen ? t('apiProvider.connection.collapseAdvanced') : t('apiProvider.connection.expandAdvanced')}
      </button>
      {advancedOpen ? (
        <div className="settings-form api-provider-advanced-panel">
          <label>{t('apiProvider.connection.protocolLabel')}</label>
          <select
            value={api.protocol}
            onChange={(event) => {
              const protocol = event.target.value as ProviderProfile['protocol'];
              onSetApiConfig({
                protocol,
                path: getDefaultProviderPath(protocol)
              });
            }}
          >
            <option value="openai-completions">{getLocalizedProviderProtocolLabel('openai-completions', t)}</option>
            <option value="anthropic-messages">{getLocalizedProviderProtocolLabel('anthropic-messages', t)}</option>
            <option value="openai-responses">{getLocalizedProviderProtocolLabel('openai-responses', t)}</option>
            <option value="gemini-generate-content">{getLocalizedProviderProtocolLabel('gemini-generate-content', t)}</option>
          </select>
          <label>API Path</label>
          <input
            value={api.path}
            onChange={(event) => onSetApiConfig({ path: event.target.value })}
            placeholder="/chat/completions"
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            autoComplete="off"
          />
        </div>
      ) : null}
    </section>
  );
}
