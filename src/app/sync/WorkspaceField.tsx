import { useState, type InputHTMLAttributes, type TextareaHTMLAttributes } from 'react';
import type { WorkspaceKey } from '../../../shared/protocol/workspace';
import { useI18n } from '../../i18n';
import { useWorkspaceSettings } from './workspaceSettings';

type Common = {
  section: WorkspaceKey;
  path: string;
  value: string;
  onValueChange: (value: string) => void;
  commitOnBlur?: boolean;
};
type Props = Common & (
  | ({ multiline: true } & Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, keyof Common>)
  | ({ multiline?: false } & Omit<InputHTMLAttributes<HTMLInputElement>, keyof Common>)
);

export function WorkspaceField({ section, path, value, onValueChange, commitOnBlur, ...props }: Props) {
  const workspace = useWorkspaceSettings();
  const { t } = useI18n();
  const [entry, setEntry] = useState<{ workspace: typeof workspace; text: string }>();
  const draft = entry && entry.workspace === workspace ? entry.text : undefined;
  const field = workspace?.field(section, path, value);
  const delayed = Boolean(workspace && commitOnBlur);
  const save = (text: string) => {
    onValueChange(text);
    workspace?.setField(section, path, text);
  };
  const change = (text: string) => {
    if (delayed) setEntry({ workspace, text });
    else save(text);
  };
  const commit = () => {
    if (draft === undefined) return;
    save(draft.trim());
    setEntry(undefined);
  };
  const displayed = draft ?? field?.value ?? value;
  const placeholder = field?.configured ? t('settings.credential.saved') : props.placeholder;
  let control;
  if (props.multiline) {
    const { multiline, ...attributes } = props;
    control = <textarea {...attributes} value={displayed} placeholder={placeholder} onChange={e => change(e.target.value)} />;
  } else {
    const { multiline, ...attributes } = props;
    control = <input {...attributes} value={displayed} placeholder={placeholder}
      onChange={e => change(e.target.value)} onBlur={commit}
      onKeyDown={e => { if (delayed && e.key === 'Enter') { e.preventDefault(); commit(); } }} />;
  }
  return <>{control}{field?.configured && !displayed && (
    <button type="button" className="btn-secondary compact" onClick={() => save('')}>{t('settings.credential.clear')}</button>
  )}</>;
}
