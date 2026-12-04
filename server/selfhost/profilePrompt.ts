import type { Turn } from '../../shared/protocol/chat.js';
import type { CollaboratorConfig } from '../../shared/protocol/collaborator.js';
import { buildRegexTriggerContext } from '../../src/engines/regexTriggerProcessor.js';
import { applyRegexRules, parseRegexRules } from '../../src/engines/regexProcessor.js';
import {
  buildMessageTemplateVars,
  buildTemplateContext,
  resolveMessageTemplate,
  resolveSystemPromptVars,
} from '../../src/engines/templateEngine.js';

export function prepareProfile(profile: CollaboratorConfig, modelId: string, turns: Turn[]) {
  const prefs = profile.advanced;
  const ctx = buildTemplateContext({ modelId, assistantName: profile.name, nickname: profile.userName });
  const history = turns.filter((t, index) => !t.origin || index === turns.length - 1);
  const visible = prefs?.contextMessageLimit ? history.slice(-Number(prefs.contextMessageLimit)) : history;
  const messages = visible.filter(t => !t.origin).map((t) => ({ role: t.role, content: t.text }));
  const book = buildRegexTriggerContext(messages, prefs?.regexTriggers, ctx);
  const tone = prefs?.snippets?.filter((s) => s.trim());
  const personal = profile.memory?.personalMemories?.filter((s) => s.trim());
  const character = [
    profile.relationship,
    profile.expression,
    ...Object.values(profile.tags ?? {}).flat(),
    ...Object.values(profile.deepDefinition ?? {}),
  ].filter(Boolean);
  const prompt = [
    resolveSystemPromptVars(profile.compiledPrompt, ctx),
    character.length && '[人设]\n' + character.join(' / '),
    tone?.length && '[语气偏好]\n' + tone.join('\n'),
    book,
    personal?.length && '[协作者记忆]\n' + personal.join('\n'),
    profile.systemTimeContextEnabled && '当前时间 ' + ctx.cur_datetime + ' ' + ctx.timezone,
  ]
    .filter(Boolean)
    .join('\n\n');
  const rules = parseRegexRules(prefs?.regexRules);
  return {
    prompt,
    turns: visible.map((t) => ({
      ...t,
      text: t.origin === 'trigger-runtime' ? '[定时主动消息]\n' + t.text : resolveMessageTemplate(profile.messageTemplate, {
        ...buildMessageTemplateVars(t.createdAt),
        role: t.role,
        message: applyRegexRules(t.text, rules, 'input'),
      }),
    })),
  };
}
