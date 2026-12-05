import { useWorkspaceSettings } from '../../../../app/sync/workspaceSettings';
import { type PersonaTabProps } from '../personaUiShared';
import { useI18n } from '../../../../i18n/useI18n';

export function CustomRequestSettingsTab({ activePersona, onUpdatePersona }: PersonaTabProps) {
  const { t } = useI18n();
  const workspace = useWorkspaceSettings();
  const body = activePersona && workspace?.customBodyFor(activePersona);
  const updateBody = (value: string) => {
    onUpdatePersona({ advanced: { customBody: value } });
    if (!value && activePersona) workspace?.clearCustomBody(activePersona.id);
  };

  return (
    <>
      <div className="ps-field">
        <div className="ps-field-head ps-field-head--meta-right">
          <span className="ps-field-label">{t('request.custom.headersLabel')}</span>
          <span className="ps-field-hint">{t('request.custom.headersHint')}</span>
        </div>
        <textarea
          className="ps-textarea ps-textarea--mono"
          rows={4}
          value={activePersona?.advanced.customHeaders || ''}
          onChange={(e) => onUpdatePersona({ advanced: { customHeaders: e.target.value } })}
          placeholder={'{ "Authorization": "Bearer ..." }'}
        />
      </div>

      <div className="ps-field">
        <div className="ps-field-head ps-field-head--meta-right">
          <span className="ps-field-label">{t('request.custom.bodyLabel')}</span>
          <span className="ps-field-hint">{t('request.custom.bodyHint')}</span>
        </div>
        <textarea
          className="ps-textarea ps-textarea--mono"
          rows={4}
          aria-label={t('request.custom.bodyLabel')}
          value={body?.value ?? activePersona?.advanced.customBody ?? ''}
          onChange={(e) => updateBody(e.target.value)}
          placeholder={body?.configured ? t('request.custom.bodySaved') : '{ "response_format": { "type": "json_object" } }'}
        />
        {body?.configured && !body.value && (
          <button type="button" className="btn-secondary compact" onClick={() => updateBody('')}>
            {t('request.custom.clearBody')}
          </button>
        )}
      </div>
    </>
  );
}
