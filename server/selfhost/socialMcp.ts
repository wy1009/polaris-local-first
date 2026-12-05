import type { AgentTool } from '@earendil-works/pi-agent-core';
import {
  McpClient,
  normalizeMcpInputSchema,
  StreamableHttpTransport,
  toLlmContent,
} from '@earendil-works/pi-mcp';
import { z } from 'zod';
import type { Diagnostic, MemoryConfig } from './memory.js';

type Service = 'xhs' | 'leto';
export interface SocialTarget {
  service: Service;
  workspaceUrl: string;
  connectUrl?: string;
}
export interface SocialConnection {
  service: Service;
  url: string;
  authorization: string;
  disabled: Set<string>;
}
export type ToolActivity = Required<Pick<MemoryConfig, 'intent' | 'outcome'>> & {
  waitForTool?: <T>(call: () => Promise<T>) => Promise<T>;
};
const settingsRow = z.object({
  url: z.string(),
  isActive: z.literal(true),
  transport: z.literal('streamable-http'),
  headers: z.array(z.object({ key: z.string(), value: z.string() })),
  tools: z.array(z.object({ name: z.string(), enabled: z.boolean() })).optional(),
});

// Only operator-configured destinations can receive workspace credentials. The
// public URL stored by devices may point back to a local service on this host.
export function socialConnections(rows: unknown, targets: SocialTarget[]): SocialConnection[] {
  if (!Array.isArray(rows)) return [];
  const servers = rows.flatMap((row) => {
    const result = settingsRow.safeParse(row);
    return result.success ? [result.data] : [];
  });
  return targets.flatMap(({ service, workspaceUrl, connectUrl }) => {
    const matches = servers.filter((s) => s.url === workspaceUrl);
    if (matches.length !== 1) return [];
    const { headers, tools } = matches[0];
    const bearer = headers.find((h) => h.key.toLowerCase() === 'authorization')?.value;
    if (!bearer || !/^Bearer [^\s]+$/i.test(bearer)) return [];
    return [
      {
        service,
        url: connectUrl ?? workspaceUrl,
        authorization: bearer,
        disabled: new Set(tools?.filter((t) => !t.enabled).map((t) => t.name)),
      },
    ];
  });
}

const labels = { xhs: '小红书', leto: 'Leto' };
const topics = { xhs: '小红书的笔记、搜索、评论和通知', leto: 'Leto 的小岛、群聊、好友、私信和公告' };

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
  for (const { service, url, authorization, disabled } of connections) {
    let opened = false;
    const label = labels[service];
    tools.push({
      name: 'open_' + service + '_tools',
      label: '打开' + label + '工具',
      description: '要使用' + topics[service] + '时，先调用一次这个工具。随后直接调用展开的方法。',
      parameters: normalizeMcpInputSchema({ type: 'object', properties: {}, additionalProperties: false }),
      async execute(_id, _args, signal) {
        if (!opened) {
          const client = new McpClient({
            name: 'polaris-selfhost',
            version: '1',
            connectTimeoutMs: 8_000,
            requestTimeoutMs: timeoutMs,
          });
          try {
            signal?.throwIfAborted();
            await client.connect(
              new StreamableHttpTransport({
                url,
                headers: { Authorization: authorization },
                openGetStream: false,
                fetch: (input, init) => fetch(input, { ...init, redirect: 'error' }),
              }),
            );
            const catalog = await client.listTools({ signal, timeoutMs: 12_000 });
            const available: AgentTool[] = [];
            const names = new Set<string>();
            for (const t of catalog) {
              if (disabled.has(t.name)) continue;
              const name = t.name.startsWith(service + '_') ? t.name : service + '_' + t.name;
              if (!/^[A-Za-z0-9_-]{1,64}$/.test(name) || names.has(name)) throw Error('invalid_tool_name');
              names.add(name);
              available.push({
                name,
                label: label + ' · ' + (t.title || t.name),
                description: t.description || t.name,
                parameters: normalizeMcpInputSchema(t.inputSchema),
                async execute(id, args, callSignal) {
                  callSignal?.throwIfAborted();
                  const write = t.annotations?.readOnlyHint !== true;
                  if (write && unknownOutcome) throw Error('上一项操作的结果待核对。');
                  if (write) activity.intent(id, name);
                  try {
                    const call = () =>
                      client.callTool(t.name, args as Record<string, unknown>, {
                        signal: callSignal,
                      });
                    const result = await (activity.waitForTool ? activity.waitForTool(call) : call());
                    if (write) activity.outcome(id, result.isError ? 'failed' : 'done');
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
            clients.push(client);
            opened = true;
            report('tools_opened:' + service);
          } catch {
            await client.close().catch(() => {});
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
