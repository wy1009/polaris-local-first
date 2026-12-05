import { parseHeaderOverrides, parseJsonObject } from '../../shared/protocol/requestOverrides.js';
import { resolveProviderProfile } from '../../src/engines/provider-runtime/internal/providerProfile.js';
import { buildProviderThinkingRequest } from '../../src/engines/provider-runtime/providerRuntimeThinking.js';
import type { CollaboratorPatch } from '../../shared/protocol/collaborator.js';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Agent, type AgentMessage, type AgentTool } from '@earendil-works/pi-agent-core';
import type { Model, SimpleStreamOptions } from '@earendil-works/pi-ai';
import { streamSimple as completions } from '@earendil-works/pi-ai/api/openai-completions';
import { streamSimple as responses } from '@earendil-works/pi-ai/api/openai-responses';
import { streamSimple as anthropic } from '@earendil-works/pi-ai/api/anthropic-messages';
import { streamSimple as google } from '@earendil-works/pi-ai/api/google-generative-ai';
type Protocol = 'openai-completions' | 'openai-responses' | 'anthropic-messages' | 'google-generative-ai';
import { normalizeMcpInputSchema } from '@earendil-works/pi-mcp';
import type { GatewayLogs } from './gatewayLogs.js';
import { observeToolReceipts } from './toolReceipts.js';
import type { ToolReceipt, Turn } from '../../shared/protocol/chat.js';
import { memoryForTurn, type Diagnostic, type MemoryConfig } from './memory.js';
import { socialToolsForTurn, type SocialConnection, type ToolActivity } from './socialMcp.js';

export interface AgentConfig {
  fetch?: typeof fetch;
  protocol?: Protocol;
  baseUrl: string;
  modelId: string;
  apiKey: string;
  systemPrompt: string;
  blobRoot?: string;
  vision?: boolean;
  memory: MemoryConfig;
  webSearch?: AgentTool;
  social?: { connections: SocialConnection[]; activity: ToolActivity; timeoutSeconds?: unknown };
  memoryTurns?: Turn[];
  preferences?: CollaboratorPatch['advanced'] & { customHeaders?: string; customBody?: string };
  onToolReceipt?: (receipt: ToolReceipt, started: boolean) => void;
  onThinking?: (text: string) => void;
  log?: { store: GatewayLogs; entries: string; notices: string[] };
  requestSpeech?: (text: string) => void;
}
const voiceToolName = 'send_voice';
const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
function past(
  t: Turn,
  model: Model<Protocol>,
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

function historyMessages(turn: Turn, model: Model<Protocol>, config: AgentConfig, usedIds: Set<string>): AgentMessage[] {
  const message = past(turn, model, config);
  if (message.role !== 'assistant') return [message];
  const sent = turn.assets?.filter(a => a.transcript?.kind === 'sent') ?? [];
  if (!sent.length) return [message];
  const history: AgentMessage[] = [];
  for (const audio of sent) {
    const { callId, text } = audio.transcript!;
    const id = callId && /^[a-zA-Z0-9_-]{1,64}$/.test(callId) && !usedIds.has(callId) ? callId
      : 'call_' + createHash('sha256').update(JSON.stringify([turn.versionId, audio.id, history.length])).digest('hex').slice(0, 24);
    usedIds.add(id);
    history.push({
      ...message, stopReason: 'toolUse',
      content: [{ type: 'toolCall', name: voiceToolName, id, arguments: { text } }],
    }, {
      role: 'toolResult', toolName: voiceToolName, toolCallId: id, isError: false,
      timestamp: turn.createdAt, content: [{ type: 'text', text: '已生成语音。' }],
    });
  }
  if (turn.text.trim() && !sent.some(audio => audio.transcript?.replacesBody)) history.push(message);
  return history;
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
  const headers = parseHeaderOverrides(config.preferences?.customHeaders);
  const overrides = parseJsonObject(config.preferences?.customBody, '自定义 Body');
  const protocol = config.protocol === 'google-generative-ai' ? 'gemini-generate-content' : config.protocol ?? 'openai-completions';
  const route = resolveProviderProfile({ baseUrl: config.baseUrl, model: config.modelId, path: '', protocol });
  const budget = Number(config.preferences?.thinkingBudget) || undefined;
  const thinking = buildProviderThinkingRequest({ thinking: { sendBudget: route.sendThinkingBudget, requestTransport: route.thinkingRequestTransport } }, budget);
  const memory = await memoryForTurn(config.memory, session, config.memoryTurns ?? turns, signal, report);
  const audit = config.log?.store.turn({
    events: memory.events, materials: memory.materials, entries: config.log.entries,
    dialogue: turns.filter((turn) => !turn.origin).slice(-10).map(({ role, text }) => ({ role, text })), notices: config.log.notices,
  }, new URL(config.baseUrl).hostname, config.modelId);
  if (config.requestSpeech)
    memory.tools.push({
      name: voiceToolName,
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
  const model: Model<Protocol> = {
    api: config.protocol ?? 'openai-completions',
    provider: 'polaris',
    id: config.modelId,
    name: config.modelId,
    baseUrl: config.baseUrl,
    reasoning: false,
    input: config.vision ? ['text', 'image'] : ['text'],
    contextWindow: 128_000,
    maxTokens: Number(config.preferences?.maxTokens) || 4096,
    cost: zero,
    ...(!config.protocol || config.protocol === 'openai-completions'
      ? {
          compat: {
            supportsDeveloperRole: false,
            supportsStore: false,
            maxTokensField: 'max_tokens' as const,
          },
        }
      : {}),
  };
  const social = config.social && socialToolsForTurn(config.social.connections, config.social.activity, report, config.social.timeoutSeconds);
  const tools = () => [...memory.tools, ...(config.webSearch ? [config.webSearch] : []), ...(social?.tools ?? [])];
  let requests = 0;
  const historicalCallIds = new Set<string>();
  const agent = new Agent({
    initialState: {
      model,
      tools: tools(),
      messages: turns.slice(0, -1).flatMap((t) => historyMessages(t, model, config, historicalCallIds)),
      systemPrompt: config.systemPrompt,
    },
    getApiKey: () => config.apiKey,
    toolExecution: 'sequential',
    prepareNextTurnWithContext: social ? ({ context }) => ({ context: { ...context, tools: tools() } }) : undefined,
    onPayload: async (payload, model) => {
      if (config.preferences?.topP && payload && typeof payload === 'object') {
        const topP = Number(config.preferences.topP);
        if (model.api === 'google-generative-ai' && 'config' in payload && payload.config) {
          Object.assign(payload.config, { topP });
        } else {
          Object.assign(payload, { top_p: topP });
        }
      }
      if (budget && route.thinkingRequestTransport === 'gemini-budget' && payload && typeof payload === 'object' && 'config' in payload && payload.config)
        Object.assign(payload.config, { thinkingConfig: { thinkingBudget: budget } });
      const body = { ...payload as object, ...thinking, ...overrides };
      return (await onPayload?.(body, model)) ?? body;
    },
    onResponse: ({ status }) => {
      if (status >= 400) report('model_http_' + status);
    },
    streamFn: (_model, context, options) => {
      if (++requests > 8) throw new Error('tool_turn_limit');
      const requestOptions = {
        ...options,
        headers: { ...options?.headers, ...headers },
        fetch: audit ? audit.transport(config.fetch ?? fetch) : config.fetch,
        onProviderStreamEvent: audit ? (chunk: unknown) => audit.observe(chunk, model.api) : undefined,
        maxRetries: 0,
        ...(config.preferences?.maxTokens && { maxTokens: Number(config.preferences.maxTokens) }),
        ...(config.preferences?.temperature && { temperature: Number(config.preferences.temperature) }),
      };
      switch (model.api) {
        case 'openai-responses':
          return responses(model as Model<'openai-responses'>, context, requestOptions);
        case 'anthropic-messages':
          return anthropic(model as Model<'anthropic-messages'>, context, requestOptions);
        case 'google-generative-ai':
          return google(model as Model<'google-generative-ai'>, context, requestOptions);
        default:
          return completions(model as Model<'openai-completions'>, context, requestOptions);
      }
    },
  });
  let previousThinking = '';
  let publishedThinking = '';
  if (config.onToolReceipt) {
    agent.subscribe(observeToolReceipts(
      name => tools().find(tool => tool.name === name)?.label || name,
      config.onToolReceipt,
      () => previousThinking.length,
      config.preferences?.regexRules,
    ));
  }
  if (audit || onText || config.onThinking || config.onToolReceipt)
    agent.subscribe((event) => {
      const update = event.type === 'message_update' ? event.assistantMessageEvent : undefined;
      const ended = event.type === 'message_end' && event.message.role === 'assistant' ? event.message : undefined;
      if (ended) audit?.finish(ended);
      const message = ended ?? (update?.type === 'thinking_delta' || update?.type === 'thinking_end' ? update.partial : undefined);
      if ((config.onThinking || config.onToolReceipt) && message) {
        const current = message.content.flatMap(block => block.type === 'thinking' && !block.redacted ? [block.thinking] : []).join('');
        const snapshot = [previousThinking, current].filter(Boolean).join('\n\n');
        if (snapshot !== publishedThinking) {
          publishedThinking = snapshot;
          config.onThinking?.(snapshot);
        }
        if (ended) previousThinking = snapshot;
      }
      if (onText && event.type === 'message_update' && event.assistantMessageEvent.type === 'text_delta')
        onText(event.assistantMessageEvent.delta);
    });
  const abort = () => agent.abort();
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    const input: AgentMessage[] = [];
    if (memory.context) {
      // Use Aru's per-turn environment envelope, keeping quoted source text inside its field.
      const quoted = memory.context.replaceAll('</environment>', '&lt;/environment&gt;').replaceAll('\n', '\n  ');
      input.push({
        role: 'user',
        content: `<environment>\nmemory.recall.recollections: |\n  ${quoted}\n</environment>`,
        timestamp: last.createdAt,
      });
    }
    input.push(past(last, model, config, true));
    await agent.prompt(input);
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
    audit?.finish();
    signal.removeEventListener('abort', abort);
    await Promise.all([memory.close(), social?.close()]);
  }
}
