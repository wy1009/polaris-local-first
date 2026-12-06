import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { fetch as publicFetch } from 'undici';
import { publicAddress, publicDispatcher } from './provider.js';
import { sanitizeRequestHeaders } from '../mcpRelay.js';
import { LegacyMcpTransport } from './legacyMcp.js';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import {
  McpClient,
  createMcpToolName,
  type McpFetch,
  normalizeMcpInputSchema,
  StreamableHttpTransport,
  toLlmContent,
} from '@earendil-works/pi-mcp';
import { z } from 'zod';
import type { CollaboratorPatch } from '../../shared/protocol/collaborator.js';
import { configuredSereinName, directLibraryTools, retiredLibraryTools, type Diagnostic, type MemoryConfig } from './memory.js';

export const sereinServerId = 'polaris-serein';
type Service = 'xhs' | 'leto';
export interface SocialTarget {
  service: Service;
  workspaceUrl: string;
  connectUrl?: string;
}
export interface SocialConnection {
  service: string;
  label: string;
  topic: string;
  trusted: boolean;
  transport: 'sse' | 'streamable-http';
  url: string;
  headers: Record<string, string>;
  disabled: Set<string>;
  directTools?: ReadonlySet<string>;
  restrictedTools?: ReadonlySet<string>;
  canUse?: (write: boolean) => boolean;
}
export type ToolActivity = Required<Pick<MemoryConfig, 'intent' | 'outcome'>> & {
  waitForTool?: <T>(call: () => Promise<T>) => Promise<T>;
};
export const mcpRow = z.object({
  id: z.string().min(1),
  handle: z.string().optional(),
  name: z.string().min(1),
  url: z.string(),
  description: z.string().optional(),
  isActive: z.boolean(),
  transport: z.enum(['streamable-http', 'sse']),
  oauthClientId: z.string().optional(),
  headers: z.array(z.object({ id: z.string().optional(), key: z.string(), value: z.string() })).default([]),
  tools: z.array(z.object({ name: z.string(), enabled: z.boolean() })).optional(),
});

const labels = { xhs: '小红书', leto: 'Leto' };
const topics = { xhs: '小红书的笔记、搜索、评论和通知', leto: 'Leto 的小岛、群聊、好友、私信和公告' };
// Read the same workspace toggles even in conversations that may only use shared library reads.
export function selectedLibraryTools(rows: unknown, binding: CollaboratorPatch['mcp'], url: string) {
  const selected = binding?.inheritGlobal === false ? new Set(binding.serverIds) : undefined;
  for (const raw of Array.isArray(rows) ? rows : []) {
    const row = mcpRow.safeParse(raw).data;
    if (!row?.isActive || row.url !== url || row.transport !== 'streamable-http' || (selected && !selected.has(row.id))) continue;
    const enabled = new Set(directLibraryTools);
    for (const tool of row.tools ?? []) if (!tool.enabled) enabled.delete(configuredSereinName(tool.name));
    return enabled;
  }
  return new Set<string>();
}

export function socialConnections(
  rows: unknown,
  targets: SocialTarget[],
  binding?: CollaboratorPatch['mcp'],
  serein?: SocialConnection,
): SocialConnection[] {
  if (!Array.isArray(rows)) return [];
  const selected = binding?.inheritGlobal === false ? new Set(binding.serverIds) : undefined;
  const connections: SocialConnection[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const parsed = mcpRow.safeParse(row);
    if (!parsed.success || !parsed.data.isActive || (selected && !selected.has(parsed.data.id))) continue;
    const s = parsed.data;
    if (s.id === sereinServerId || s.url === serein?.url) {
      if (serein && s.url === serein.url && s.transport === serein.transport && !seen.has('serein')) {
        const disabled = new Set(serein.disabled);
        for (const tool of s.tools ?? []) if (!tool.enabled) disabled.add(configuredSereinName(tool.name));
        connections.push({ ...serein, disabled });
        seen.add('serein');
      }
      continue;
    }
    const target = targets.find((t) => t.workspaceUrl === s.url);
    let url: URL;
    try {
      url = new URL(target?.connectUrl ?? s.url);
    } catch {
      continue;
    }
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (
      url.username ||
      url.password ||
      url.hash ||
      (!target && (url.protocol !== 'https:' || (isIP(host) && !publicAddress(host))))
    )
      continue;
    const hash = createHash('sha256').update(s.id).digest('hex').slice(0, 10);
    const handle = (s.handle || s.name)
      .toLowerCase()
      .replace(/[^a-z0-9_]+/g, '_')
      .slice(0, 25);
    let service = target?.service ?? 'mcp_' + handle;
    if (seen.has(service)) service += '_' + hash;
    seen.add(service);
    connections.push({
      service,
      label: target ? labels[target.service] : s.name,
      topic: target ? topics[target.service] : [s.name, s.description].filter(Boolean).join(' · '),
      url: url.href,
      trusted: !!target,
      transport: s.transport,
      headers: sanitizeRequestHeaders(Object.fromEntries(s.headers.map((h) => [h.key, h.value]))),
      disabled: new Set(s.tools?.filter((t) => !t.enabled).map((t) => t.name)),
    });
  }
  return connections;
}

export async function openMcpCatalog(
  connection: SocialConnection,
  timeoutMs: number,
  signal?: AbortSignal,
) {
  const { url, headers, trusted, transport } = connection;
  const client = new McpClient({
    name: 'polaris-selfhost',
    version: '1',
    connectTimeoutMs: 8000,
    requestTimeoutMs: timeoutMs,
  });
  const request: McpFetch = async (input, init) => {
    const dest = new URL(input);
    if (dest.origin !== new URL(url).origin || dest.username || dest.password)
      throw Error('mcp_origin_changed');
    if (trusted) return fetch(dest, { ...init, redirect: 'error' });
    const res = await publicFetch(dest, {
      method: init?.method,
      headers: Object.fromEntries(new Headers(init?.headers)),
      body: typeof init?.body === 'string' ? init.body : undefined,
      signal: init?.signal,
      redirect: 'error',
      dispatcher: publicDispatcher,
    });
    return new Response(res.body, { status: res.status, headers: res.headers });
  };
  try {
    signal?.throwIfAborted();
    await client.connect(
      transport === 'sse'
        ? new LegacyMcpTransport(url, headers, request)
        : new StreamableHttpTransport({ url, headers, openGetStream: false, fetch: request }),
    );
    const catalog = await client.listTools({ signal, timeoutMs: 12000 });
    return { client, catalog };
  } catch (err) {
    await client.close().catch(() => {});
    throw err;
  }
}

export function socialToolsForTurn(
  connections: SocialConnection[],
  activity: ToolActivity,
  report: Diagnostic,
  timeoutSeconds?: unknown,
) {
  const timeoutMs =
    typeof timeoutSeconds === 'number' && Number.isFinite(timeoutSeconds) && timeoutSeconds > 0
      ? Math.max(1, Math.min(2_147_483_647, Math.floor(timeoutSeconds * 1000)))
      : 30_000;
  const tools: AgentTool[] = [];
  const clients: McpClient[] = [];
  let unknownOutcome = false;
  for (const connection of connections) {
    const { service, label, topic, disabled } = connection;
    let opened = false;
    tools.push({
      name: 'open_' + service + '_tools',
      label: '打开' + label + '工具',
      description: '要使用' + topic + '时，先调用一次这个工具。随后直接调用展开的方法。',
      parameters: normalizeMcpInputSchema({ type: 'object', properties: {}, additionalProperties: false }),
      async execute(_id, _args, signal) {
        if (connection.canUse?.(false) === false) throw Error('当前对话无法使用这组工具。');
        if (!opened) {
          try {
            const { client, catalog } = await openMcpCatalog(connection, timeoutMs, signal);
            clients.push(client);
            const available: AgentTool[] = [];
            const names = new Set<string>();
            for (const t of catalog) {
              const write = t.annotations?.readOnlyHint !== true;
              if (service === 'serein' && retiredLibraryTools.has(t.name)) continue;
              if (disabled.has(t.name) || connection.directTools?.has(t.name) || connection.restrictedTools?.has(t.name) || connection.canUse?.(write) === false) continue;
              const name = service.startsWith('mcp_')
                ? createMcpToolName(service, t.name, (n) => names.has(n))
                : t.name.startsWith(service + '_')
                  ? t.name
                  : service + '_' + t.name;
              if (!/^[A-Za-z0-9_-]{1,64}$/.test(name) || names.has(name)) throw Error('invalid_tool_name');
              names.add(name);
              available.push({
                name,
                label: label + ' · ' + (t.title || t.name),
                description: t.description || t.name,
                parameters: normalizeMcpInputSchema(t.inputSchema),
                async execute(id, args, callSignal) {
                  callSignal?.throwIfAborted();
                  if (connection.canUse?.(write) === false) throw Error('当前对话无法调用此工具。');
                  if (write && unknownOutcome) throw Error('上一项操作的结果待核对。');
                  if (write) activity.intent(id, name);
                  try {
                    const call = () =>
                      client.callTool(t.name, args as Record<string, unknown>, {
                        signal: callSignal,
                      });
                    const result = await (activity.waitForTool ? activity.waitForTool(call) : call());
                    if (write) activity.outcome(id, result.isError ? 'failed' : 'done');
                    if (connection.canUse?.(false) === false) {
                      return { content: [{ type: 'text', text: '对话的记忆访问范围已变更。' }], details: undefined, isError: true };
                    }
                    report((result.isError ? 'tool_failed:' : 'tool_completed:') + name);
                    return { content: toLlmContent(result), details: undefined, isError: result.isError };
                  } catch {
                    if (write) unknownOutcome = true;
                    report('tool_transport_failed:' + name);
                    throw Error(write ? '未取得操作回执，请核对结果后再试。' : label + '请求失败。');
                  }
                },
              });
            }
            tools.push(...available);
            opened = true;
            report('tools_opened:' + service);
          } catch {
            report('tools_unavailable:' + service);
            throw Error(label + '工具目录暂时无法打开。');
          }
        }
        return {
          content: [{ type: 'text', text: label + '目录已打开，请从本轮工具列表直接选择所需方法。' }],
          details: undefined,
        };
      },
    });
  }
  return { tools, close: () => Promise.allSettled(clients.map((client) => client.close())) };
}
