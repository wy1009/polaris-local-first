import { WorkspaceField } from '../../../../app/sync/WorkspaceField';
import { type PersonaTabProps } from '../personaUiShared';
import { useI18n } from '../../../../i18n/useI18n';

export function CustomRequestSettingsTab({ activePersona, onUpdatePersona }: PersonaTabProps) {
  const { t } = useI18n();
  return (
    <>
      <div className="ps-field">
        <div className="ps-field-head ps-field-head--meta-right">
          <span className="ps-field-label">{t('request.custom.headersLabel')}</span>
          <span className="ps-field-hint">{t('request.custom.headersHint')}</span>
        </div>
        <WorkspaceField multiline section="personas" path={`/${encodeURIComponent(activePersona?.id ?? '')}/advanced/customHeaders`}
          className="ps-textarea ps-textarea--mono"
          rows={4}
          value={activePersona?.advanced.customHeaders || ''}
          onValueChange={value => onUpdatePersona({ advanced: { customHeaders: value } })}
          placeholder={'{ "Authorization": "Bearer ..." }'}
        />
      </div>

      <div className="ps-field">
        <div className="ps-field-head ps-field-head--meta-right">
          <span className="ps-field-label">{t('request.custom.bodyLabel')}</span>
          <span className="ps-field-hint">{t('request.custom.bodyHint')}</span>
        </div>
        <WorkspaceField multiline section="personas" path={`/${encodeURIComponent(activePersona?.id ?? '')}/advanced/customBody`}
          className="ps-textarea ps-textarea--mono"
          rows={4}
          aria-label={t('request.custom.bodyLabel')}
          value={activePersona?.advanced.customBody ?? ''}
          onValueChange={value => onUpdatePersona({ advanced: { customBody: value } })}
          placeholder={'{ "response_format": { "type": "json_object" } }'}
        />
      </div>
    </>
  );
}
