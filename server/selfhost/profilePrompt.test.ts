import { expect, it } from 'vitest';
import type { CollaboratorConfig } from '../../shared/protocol/collaborator.js';
import { createPersonaTemplate } from '../../src/config/persona/personaBuilder.js';
import { resolvePersonaPromptForRuntimeSpec } from '../../src/engines/promptCompiler.js';
import { buildTemplateContext, resolveSystemPromptVars } from '../../src/engines/templateEngine.js';
import { prepareTurn } from './profileRules.js';

const collaborator: CollaboratorConfig = {
  id: 'fixture', name: '小北', description: '', purpose: '', userName: '小雨',
  messageTemplate: '{{ message }}', compiledPrompt: '', relationship: 'companion',
  deepDefinition: { hardBoundary: '只在生成模式使用这条边界' }, advanced: { snippets: ['慢慢说'] },
};

it.each([
  { label: 'handwritten', fields: { compiledPrompt: '手写指令\n\n[语气偏好]\n- 慢慢说' }, source: 'custom' },
  { label: 'generated', fields: {}, source: 'vnext' },
  { label: 'disabled', fields: { generatedPromptMode: 'off' }, source: 'none' },
  { label: 'Pharos with generation disabled', fields: { id: 'pharos', generatedPromptMode: 'off' }, source: 'builtin' },
  { label: 'null base', fields: { baseId: 'null' }, source: 'vnext' },
] as const)('uses the native persona prompt for $label', async ({ fields, source, label }) => {
  const profile = { ...collaborator, ...fields };
  const native = await resolvePersonaPromptForRuntimeSpec(createPersonaTemplate(profile));
  const { prompt } = await prepareTurn(profile, 'model', []);
  expect(native.source).toBe(source);
  const context = buildTemplateContext({ modelId: 'model', assistantName: profile.name, nickname: profile.userName });
  expect(prompt).toBe(resolveSystemPromptVars(native.prompt, context));
  expect(prompt.includes('只在生成模式使用这条边界')).toBe(label === 'generated');
});

it('includes every nonempty personal memory even on unrelated turns with cross-conversation recall off', async () => {
  const profile: CollaboratorConfig = {
    ...collaborator, generatedPromptMode: 'off',
    memory: { inheritGlobal: false, crossConversationRecallEnabled: false, personalMemories: ['花生过敏', '  ', '喜欢推理小说'] },
  };
  for (const text of ['周末天气怎么样？', '帮我算一下 2+2']) {
    const turn = { versionId: 'version', messageId: 'message', parentId: null, role: 'user' as const, text, createdAt: 1 };
    expect((await prepareTurn(profile, 'model', [turn])).prompt).toBe('[协作者记忆]\n花生过敏\n喜欢推理小说');
  }
});
