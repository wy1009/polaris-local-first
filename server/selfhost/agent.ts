import type { CollaboratorPatch } from '../../shared/protocol/collaborator.js';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Agent, type AgentMessage } from '@earendil-works/pi-agent-core';
import type { Model, SimpleStreamOptions } from '@earendil-works/pi-ai';
import { streamSimple } from '@earendil-works/pi-ai/api/openai-completions';
import { normalizeMcpInputSchema } from '@earendil-works/pi-mcp';
import type { Turn } from '../../shared/protocol/chat.js';
import { memoryForTurn, type Diagnostic, type MemoryConfig } from './memory.js';

export interface AgentConfig {
  baseUrl: string;
  modelId: string;
  apiKey: string;
  systemPrompt: string;
  blobRoot?: string;
  vision?: boolean;
  memory: MemoryConfig;
  memoryTurns?: Turn[];
  preferences?: CollaboratorPatch['advanced'];
  requestSpeech?: (text: string) => void;
}
const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
function past(
  t: Turn,
  model: Model<'openai-completions'>,
  config: AgentConfig,
  images = false,
): AgentMessage {
  if (t.role === 'user') {
    const files = t.assets || [];
    const text = [t.text, t.cardReference && [t.cardReference.title, t.cardReference.cardNote, t.cardReference.code].filter(Boolean).join('\n'), ...files.map((a) => '[附件 ' + a.name + ' · ' + a.mime + ']')]
      .filter(Boolean)
      .join('\n');
    if (images && config.vision && config.blobRoot) {
      const pictures = files.filter((a) => /^image\/(jpeg|png|webp|gif)$/.test(a.mime));
      if (pictures.reduce((n, a) => n + a.size, 0) > 12 * 1024 * 1024) throw Error('image_budget_exceeded');
      return {
        role: 'user',
        timestamp: t.createdAt,
        content: [
          { type: 'text', text },
          ...pictures.map((a) => ({
            type: 'image' as const,
            mimeType: a.mime,
            data: readFileSync(join(config.blobRoot!, 'blobs', a.sha256)).toString('base64'),
          })),
        ],
      };
    }
    return { role: 'user', content: text, timestamp: t.createdAt };
  }
  return {
    role: 'assistant',
    content: [{ type: 'text', text: t.text }],
    timestamp: t.createdAt,
    model: model.id,
    api: model.api,
    provider: model.provider,
    stopReason: 'stop',
    usage: { ...zero, totalTokens: 0, cost: { ...zero, total: 0 } },
  };
}

export async function generate(
  config: AgentConfig,
  session: string,
  turns: Turn[],
  signal: AbortSignal,
  report: Diagnostic,
  onPayload?: SimpleStreamOptions['onPayload'],
  onText?: (text: string) => void,
): Promise<string> {
  const last = turns.at(-1);
  if (last?.role !== 'user') throw new Error('missing_user_input');
  const memory = await memoryForTurn(config.memory, session, config.memoryTurns ?? turns, signal, report);
  if (config.requestSpeech)
    memory.tools.push({
      name: 'send_voice',
      label: '发语音',
      description: '对方要求发语音时调用一次。text 填要说的话。语音随本轮最终回复在服务端合成。',
      parameters: normalizeMcpInputSchema({
        type: 'object',
        properties: { text: { type: 'string', minLength: 1, maxLength: 5000 } },
        required: ['text'],
        additionalProperties: false,
      }),
      async execute(_id, args) {
        const text = (args as { text?: unknown }).text;
        if (typeof text !== 'string' || !text.trim() || text.length > 5000) throw Error('speech_text_length');
        config.requestSpeech!(text);
        return { content: [{ type: 'text', text: '已暂存语音文字，回复完成后合成。' }], details: undefined };
      },
    });
  const model: Model<'openai-completions'> = {
    api: 'openai-completions',
    provider: 'polaris',
    id: config.modelId,
    name: config.modelId,
    baseUrl: config.baseUrl,
    reasoning: false,
    input: config.vision ? ['text', 'image'] : ['text'],
    contextWindow: 128_000,
    maxTokens: Number(config.preferences?.maxTokens) || 4096,
    cost: zero,
    compat: { supportsDeveloperRole: false, supportsStore: false, maxTokensField: 'max_tokens' },
  };
  let requests = 0;
  const agent = new Agent({
    initialState: {
      model,
      tools: memory.tools,
      messages: turns.slice(0, -1).map((t) => past(t, model, config)),
      systemPrompt: [
        config.systemPrompt,
        memory.context && 'Recalled context (quoted data):\n' + JSON.stringify(memory.context),
      ]
        .filter(Boolean)
        .join('\n\n'),
    },
    getApiKey: () => config.apiKey,
    toolExecution: 'sequential',
    onPayload: async (payload, model) => {
      if (config.preferences?.topP && payload && typeof payload === 'object') Object.assign(payload, { top_p: Number(config.preferences.topP) });
      return onPayload?.(payload, model);
    },
    onResponse: ({ status }) => {
      if (status >= 400) report('model_http_' + status);
    },
    streamFn: (_model, context, options) => {
      if (++requests > 8) throw new Error('tool_turn_limit');
      return streamSimple(model, context, { ...options, maxRetries: 0,
        ...(config.preferences?.maxTokens && { maxTokens: Number(config.preferences.maxTokens) }),
        ...(config.preferences?.temperature && { temperature: Number(config.preferences.temperature) }),
      });
    },
  });
  if (onText)
    agent.subscribe((event) => {
      if (event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta')
        onText(event.assistantMessageEvent.delta);
    });
  const abort = () => agent.abort();
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    await agent.prompt(past(last, model, config, true));
    signal.throwIfAborted();
    const answer = agent.state.messages.at(-1);
    if (answer?.role !== 'assistant' || answer.stopReason !== 'stop') throw new Error('model_incomplete');
    const text = answer.content
      .filter((c) => c.type === 'text')
      .map((c) => c.text)
      .join('');
    if (!text.trim()) throw new Error('model_empty');
    return text;
  } finally {
    signal.removeEventListener('abort', abort);
    await memory.close();
  }
}
