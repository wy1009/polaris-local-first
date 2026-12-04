import { useRuntimeStore } from '../../stores/runtimeStore';
import { useServerChat } from './session';
import { EngineSettingsTab } from '../../ui/shell/persona/settings/EngineSettingsTab';
import { RELATIONSHIP_OPTIONS, EXPRESSION_OPTIONS } from '../../config/persona/personaBuilder';
import { PERSONA_TAG_GROUPS } from '../../config/persona/personaTags';
import { PERSONA_BUILDER_DEEP_FIELDS } from '../persona/builder/builderShared';
import type { PersonaTabProps } from '../../ui/shell/persona/personaUiShared';
import type { Persona } from '../../types/domain';

export function ProfileSyncStatus() {
  const service = useServerChat();
  const editor = service?.profile;
  if (!service || !editor) return null;
  return (
    <div className="ps-footnote" role="status">
      {editor.problem || (editor.pending ? '正在同步协作者设置…' : '协作者设置已与服务端同步')}
      {editor.migrationProblem && <p>{editor.migrationProblem}</p>}
      {editor.conflict && (
        <>
          <button
            type="button"
            onClick={() => void service.resolveProfile(false).catch((e) => alert(String(e)))}
          >
            使用服务端版本
          </button>
          <button
            type="button"
            onClick={() => void service.resolveProfile(true).catch((e) => alert(String(e)))}
          >
            重新提交本机修改
          </button>
        </>
      )}
    </div>
  );
}

export function ServerIdentity({ activePersona: p, onUpdatePersona: update }: PersonaTabProps) {
  if (!p) return null;
  return (
    <details>
      <summary>关系、性格与行为边界</summary>
      <label>
        关系
        <select
          className="ps-input"
          value={p.relationship}
          onChange={(e) => update({ relationship: e.target.value as Persona['relationship'] })}
        >
          {RELATIONSHIP_OPTIONS.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
      <label>
        表达方式
        <select
          className="ps-input"
          value={p.expression}
          onChange={(e) => update({ expression: e.target.value as Persona['expression'] })}
        >
          {EXPRESSION_OPTIONS.map((o) => (
            <option key={o.id} value={o.id}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
      {PERSONA_TAG_GROUPS.map((g) => (
        <details key={g.id}>
          <summary>{g.title}</summary>
          {g.options.map((o) => (
            <label key={o.id}>
              <input
                type="checkbox"
                checked={p.tags[g.id].includes(o.id)}
                onChange={(e) =>
                  update({
                    tags: {
                      ...p.tags,
                      [g.id]: e.target.checked
                        ? [...p.tags[g.id], o.id]
                        : p.tags[g.id].filter((t) => t !== o.id),
                    },
                  })
                }
              />
              {o.label}
            </label>
          ))}
        </details>
      ))}
      {PERSONA_BUILDER_DEEP_FIELDS.map(([key, label]) => (
        <label key={key}>
          {label}
          <textarea
            className="ps-textarea"
            value={p.deepDefinition[key]}
            onChange={(e) => update({ deepDefinition: { [key]: e.target.value } })}
          />
        </label>
      ))}
    </details>
  );
}

export function ServerRequestPreferences(props: PersonaTabProps) {
  const service = useServerChat();
  const profile = service?.profile;
  const providers = useRuntimeStore(s => s.providers);
  if (!profile) return null;
  return (
    <>
      <label>
        聊天供应商
        <select
          value={profile.config?.advanced?.providerId ?? ''}
          onChange={(e) => profile.edit({ advanced: { providerId: e.target.value } })}
        >
          <option value="">使用全局当前线路</option>
          {providers
            .filter((p) => p.baseUrl)
            .map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
        </select>
      </label>
      <label>
        聊天模型
        <input
          className="ps-input"
          value={profile.config?.advanced?.modelOverride ?? ''}
          placeholder="使用服务端默认值"
          onChange={(e) => profile.edit({ advanced: { modelOverride: e.target.value } })}
        />
      </label>
      <EngineSettingsTab {...props} serverMode />
      <label>
        语音音色 ID
        <input
          className="ps-input"
          value={profile.config?.voice?.voiceId ?? ''}
          placeholder="使用服务端默认值"
          onChange={(e) => profile.edit({ voice: { voiceId: e.target.value } })}
        />
      </label>
      <label>
        语音模型
        <input
          className="ps-input"
          value={profile.config?.voice?.model ?? ''}
          placeholder="使用服务端默认值"
          onChange={(e) => profile.edit({ voice: { model: e.target.value } })}
        />
      </label>
    </>
  );
}

export function ServerMemoryPreferences({ activePersona: p, onUpdatePersona: update }: PersonaTabProps) {
  if (!p) return null;
  return (
    <>
      <label>
        <input
          type="checkbox"
          checked={p.memory.inheritGlobal}
          onChange={(e) => update({ memory: { inheritGlobal: e.target.checked } })}
        />
        沿用服务端记忆设置
      </label>
      <label>
        <input
          type="checkbox"
          disabled={p.memory.inheritGlobal}
          checked={p.memory.crossConversationRecallEnabled}
          onChange={(e) => update({ memory: { crossConversationRecallEnabled: e.target.checked } })}
        />
        启用跨对话记忆召回
      </label>
      <label>
        协作者记忆（每行一条）
        <textarea
          className="ps-textarea"
          value={p.memory.personalMemories.join('\n')}
          onChange={(e) => update({ memory: { personalMemories: e.target.value.split('\n') } })}
        />
      </label>
    </>
  );
}
