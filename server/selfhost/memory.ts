import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { McpClient, normalizeMcpInputSchema, StreamableHttpTransport } from '@earendil-works/pi-mcp';
import type { SocialConnection } from './socialMcp.js';
import type { Turn } from '../../shared/protocol/chat.js';

export interface MemoryConfig {
  ownerDirect?: boolean;
  privateRecall?: boolean;
  privateRecallCurrent?: () => boolean;
  nativeTools?: boolean;
  entrySource?: { apiUrl: string; token: string };
  mcpUrl?: string;
  apiUrl?: string;
  evidenceUrl?: string;
  token?: string;
  extraTools?: string[];
  librarySelection?: ReadonlySet<string>;
  canWriteMemory?: () => boolean;
  sourceCurrent?: () => boolean;
  intent?: (callId: string, name: string) => void;
  outcome?: (callId: string, result: 'failed' | 'done') => void;
}
export type Diagnostic = (code: string) => void;
const allowed = new Set(['search_library', 'open_memory_source']);
const materialWrites = new Set(['write_information_card', 'write_long_term_reference', 'update_long_term_reference']);
export const directLibraryTools = new Set([...allowed, ...materialWrites]);
const renamedTools = new Map([
  ['openMemorySource', 'open_memory_source'],
  ['writeInformationCard', 'write_information_card'],
  ['writeLongTermReference', 'write_long_term_reference'],
  ['updateLongTermReference', 'update_long_term_reference'],
]);
export const retiredLibraryTools = new Set([...renamedTools.keys(), 'read_material', 'create_material', 'update_material']);

// Old names can survive in saved preferences and environment configuration, never in the model catalog.
export function configuredSereinName(name: string) {
  return renamedTools.get(name) ?? name;
}

function auth(config: MemoryConfig): Record<string, string> {
  return config.token ? { Authorization: 'Bearer ' + config.token } : {};
}

function privateReads(config: MemoryConfig) {
  return (config.privateRecall ?? config.ownerDirect) === true && config.privateRecallCurrent?.() !== false;
}

function audience(config: MemoryConfig): Record<string, string> {
  return privateReads(config) ? { 'X-Serein-Audience': 'owner-direct' } : {};
}

export function sereinToolConnection(config: MemoryConfig, stillOwnerDirect: () => boolean): SocialConnection | undefined {
  if (!config.nativeTools || !config.entrySource || !config.ownerDirect || !privateReads(config)) return;
  const source = config.entrySource;
  return {
    service: 'serein',
    label: 'Serein',
    topic: 'Serein 的日记、场景记忆、偏好和其他记忆工具',
    trusted: true,
    transport: 'streamable-http',
    url: new URL('/serein/mcp', source.apiUrl).href,
    headers: { ...auth(source), ...audience(config) },
    disabled: new Set(),
    directTools: config.mcpUrl ? directLibraryTools : undefined,
    restrictedTools: new Set([...materialWrites].filter(name => !config.extraTools?.includes(name))),
    canUse: (write) => stillOwnerDirect() && privateReads(config) && config.sourceCurrent?.() !== false
      && (!write || config.canWriteMemory?.() === true),
  };
}

async function entryRequest(config: MemoryConfig, path: string, options: RequestInit) {
  const source = config.entrySource ?? config;
  const response = await fetch(new URL('/v1/library/' + path, source.apiUrl), {
    ...options, redirect: 'error',
    headers: { ...auth(source), ...audience(config), ...(options.body && { 'Content-Type': 'application/json' }) },
    signal: options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(6000)]) : AbortSignal.timeout(6000),
  });
  if (!response.ok) throw Error('serein_entry_request_failed');
  return response.json();
}

export async function migrateEntryMemories(db: DatabaseSync, config: MemoryConfig, report: Diagnostic) {
  if (!config.entrySource && !config.apiUrl) return;
  const row = db.prepare("SELECT value FROM settings WHERE name='sereinEntryImport' AND value!='[]'").get();
  if (!row) return;
  try {
    const result = await entryRequest(config, 'entry-memories/import', {
      method: 'POST', body: JSON.stringify({ entries: JSON.parse(String(row.value)) }),
    });
    z.object({ imported: z.literal(true) }).parse(result);
    db.prepare("UPDATE settings SET value='[]' WHERE name='sereinEntryImport'").run();
  } catch { report('serein_entry_import_pending'); }
}

export const entryMemoryPrefix = '我的记忆\n';

export async function entryMemoryPrompt(config: MemoryConfig, signal: AbortSignal, report: Diagnostic) {
  if (!config.entrySource && !config.apiUrl) return '';
  try {
    const includePrivate = privateReads(config);
    const { items } = z.object({ items: z.array(z.string()) }).parse(await entryRequest(config, includePrivate ? 'entry-memories' : 'shared/entry-memories', { signal }));
    if (includePrivate && !privateReads(config)) return '';
    const entries = items.filter((text) => text.trim());
    return entries.length ? entryMemoryPrefix + entries.join('\n') : '';
  } catch {
    report('serein_entry_memories_unavailable');
    return '';
  }
}

// Aru searches the current authored message and uses its last eight dialogue
// messages only to suppress an exchange the model can already see.
function eventRecallWindow(turns: Turn[]) {
  const technical = /^(?:External event data,|<environment>|\[external_wake\]|【外部唤醒】|【小屋桥·|【心潮】|【此刻，顾守的)/u;
  const eligible = (turn: Turn) => turn.origin !== 'trigger-runtime' && turn.text.trim() && !technical.test(turn.text.trimStart());
  const last = turns.at(-1);
  if (!last || last.role !== 'user' || !eligible(last)) return;
  const query = last.text.replace(/\s*<sent_at \d{4}-\d{2}-\d{2} \d{2}:\d{2}>\s*$/u, '').trim();
  if (query) return { query, visible: turns.filter(eligible).slice(-8).map(turn => turn.text.trim()) };
}

// Both recalled passages and
// the MCP catalog are frozen for one generation, including tool continuations.
export async function memoryForTurn(
  config: MemoryConfig,
  session: string,
  turns: Turn[],
  signal: AbortSignal,
  report: Diagnostic,
) {
  const eventWindow = eventRecallWindow(turns);
  // Restricted reads use the library that owns the dashboard flags. An older
  // backend returns 404 on these routes; never retry on an unrestricted route.
  const sharedLibrary = config.entrySource ?? config;
  const post = async (url: string, body: unknown, source = config, requestSignal = signal) => {
    const res = await fetch(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.any([requestSignal, AbortSignal.timeout(18_000)]),
      headers: { ...auth(source), ...audience(config), 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error('serein_http_failure');
    const data: unknown = await res.json();
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('invalid_response');
    return data as Record<string, unknown>;
  };
  async function context(part: 'events' | 'materials'): Promise<string> {
    if (!config.apiUrl) return '';
    try {
      let result;
      const includePrivate = privateReads(config);
      if (part === 'materials') {
        const path = includePrivate ? '/v1/library/recall' : '/v1/library/shared/recall';
        const library = includePrivate ? config : sharedLibrary;
        result = await post(new URL(path, library.apiUrl).href, { query: turns.at(-1)!.text }, library);
      } else if (!eventWindow || !config.evidenceUrl) {
        return '';
      } else if (!includePrivate) {
        result = await post(new URL('/v1/library/shared/events', sharedLibrary.apiUrl).href, eventWindow, sharedLibrary);
      } else {
        const { query, visible } = eventWindow;
        const hook = await post(new URL('/api/hook/recall', config.apiUrl).href, {
          query,
          session_id: session,
          max_notes: 3,
          max_chars: 460,
          use_passages: true,
          with_evidence_positions: true,
        });
        if (!Array.isArray(hook.cards) || typeof hook.additional_context !== 'string')
          throw new Error('invalid_hook');
        result = await post(config.evidenceUrl, {
          cards: hook.cards,
          hook_context: hook.additional_context,
          query,
          latest: query,
          body_char_limit: 460,
          visible,
        });
      }
      if (typeof result.context !== 'string') throw new Error('invalid_context');
      return includePrivate && !privateReads(config) ? '' : result.context;
    } catch {
      report('serein_' + part + '_unavailable');
      return '';
    }
  }
  const client = new McpClient({
    name: 'polaris-selfhost',
    version: '1',
    connectTimeoutMs: 6000,
    requestTimeoutMs: 20_000,
  });
  async function catalog(): Promise<AgentTool[]> {
    if (!config.mcpUrl || config.librarySelection?.size === 0) return [];
    try {
      await client.connect(
        new StreamableHttpTransport({ url: config.mcpUrl, headers: { ...auth(config), ...audience(config) }, openGetStream: false }),
      );
      const entries = await client.listTools({ signal });
      return entries
        .filter(({ name }) => {
          if (config.librarySelection && !config.librarySelection.has(name)) return false;
          if (allowed.has(name)) return true;
          return materialWrites.has(name) && config.ownerDirect && privateReads(config)
            && config.canWriteMemory?.() !== false && config.intent && config.extraTools?.includes(name);
        })
        .map((t) => ({
          name: 'serein_' + t.name,
          label: t.name,
          description: t.description || t.name,
          parameters: normalizeMcpInputSchema(t.inputSchema),
          async execute(_id, args, toolSignal) {
            if (materialWrites.has(t.name) && config.canWriteMemory?.() === false)
              throw new Error('conversation_excluded_from_memory');
            if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('expected_object');
            if (config.sourceCurrent && !config.sourceCurrent()) throw new Error('source_projection_pending');
            if (!privateReads(config)) {
              if (!allowed.has(t.name)) throw new Error('memory_audience_changed');
              const endpoint = t.name === 'search_library' ? 'search' : 'open';
              const data = await post(new URL('/v1/library/shared/' + endpoint, sharedLibrary.apiUrl).href,
                args, sharedLibrary, toolSignal ?? signal);
              if (config.sourceCurrent && !config.sourceCurrent()) throw new Error('source_changed');
              report('tool_completed:' + t.name);
              return { content: [{ type: 'text' as const, text: JSON.stringify(data) }], details: undefined };
            }
            const write = materialWrites.has(t.name);
            if (write) config.intent!(_id, t.name);
            const res = await client.callTool(t.name, args as Record<string, unknown>, {
              signal: toolSignal,
            });
            if (write) config.outcome?.(_id, res.isError ? 'failed' : 'done');
            if (config.sourceCurrent && !config.sourceCurrent()) throw new Error('source_changed');
            if (!privateReads(config)) throw new Error('memory_audience_changed');
            const content = res.content.filter((block) => block.type === 'text');
            if (!content.length && res.structuredContent)
              content.push({ type: 'text', text: JSON.stringify(res.structuredContent) });
            report(res.isError ? 'tool_failed:' + t.name : 'tool_completed:' + t.name);
            return { content, details: undefined, isError: res.isError };
          },
        }));
    } catch {
      report('serein_tools_unavailable');
      return [];
    }
  }
  const [events, materials, tools] = await Promise.all([context('events'), context('materials'), catalog()]);
  return { events, materials, context: [events, materials].filter(Boolean).join('\n\n'), tools, close: () => client.close() };
}
