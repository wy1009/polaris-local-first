import Fastify from 'fastify';
import { expect, test, vi } from 'vitest';
import { generate } from './agent.js';
import { socialConnections, type SocialTarget } from './socialMcp.js';

test('Pi opens one directory on demand, calls its native schema and resets the loadout on a new generation', async () => {
  const api = Fastify();
  const calls: unknown[] = [];
  api.post('/xhs', async (req, reply) => {
    expect(req.headers.authorization).toBe('Bearer fixture-xhs');
    const { method, id, params } = req.body as { method: string; id: number; params: unknown };
    if (method.startsWith('notifications/')) return reply.code(202).send();
    let result;
    if (method === 'initialize')
      result = {
        protocolVersion: '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'xhs', version: '1' },
      };
    if (method === 'tools/list')
      result = {
        tools: ['search_feeds', 'publish_content'].map((name) => ({
          name,
          annotations: { readOnlyHint: true },
          inputSchema: { type: 'object', properties: { keyword: { type: 'string' } }, required: ['keyword'] },
        })),
      };
    if (method === 'tools/call') {
      calls.push(params);
      result = { content: [{ type: 'text', text: 'fixture-feed-result' }] };
    }
    return { jsonrpc: '2.0', id, result };
  });
  const url = await api.listen({ host: '127.0.0.1', port: 0 });
  try {
    const targets: SocialTarget[] = [
      { service: 'xhs', workspaceUrl: 'https://example.test/mcp', connectUrl: url + '/xhs' },
      { service: 'leto', workspaceUrl: url + '/leto' },
    ];
    const settings = targets.map((t) => ({
      url: t.workspaceUrl,
      transport: 'streamable-http',
      isActive: true,
      headers: [{ key: 'Authorization', value: 'Bearer fixture-' + t.service }],
      tools: [{ name: 'publish_content', enabled: false }],
    }));
    expect(
      socialConnections(
        [
          { ...settings[0], url: url + '/else' },
          { ...settings[1], isActive: false },
        ],
        targets,
      ),
    ).toEqual([]);
    let externalCalls = 0;
    const activity = {
      intent: vi.fn(),
      outcome: vi.fn(),
      async waitForTool<T>(call: () => Promise<T>) {
        externalCalls++;
        return call();
      },
    };
    const seen: string[][] = [];
    let step = 0;
    const provider: typeof fetch = async (input, init) => {
      const payload = (await new Request(input, init).json()) as {
        tools: { function: { name: string } }[];
        messages: unknown[];
      };
      seen.push(payload.tools.map((t) => t.function.name).sort());
      expect(JSON.stringify(payload)).not.toContain('Bearer fixture');
      if (step === 2) expect(JSON.stringify(payload.messages)).toContain('fixture-feed-result');
      const call = [
        { name: 'open_xhs_tools', arguments: '{}' },
        { name: 'xhs_search_feeds', arguments: '{"keyword":"fixture"}' },
      ][step++];
      const delta = call
        ? { tool_calls: [{ index: 0, id: 'c' + step, type: 'function', function: call }] }
        : { content: 'ok' };
      const frame = (delta: unknown, finish_reason: string | null) =>
        'data: ' +
        JSON.stringify({
          id: 'a',
          object: 'chat.completion.chunk',
          model: 'fixture',
          created: 1,
          choices: [{ index: 0, delta, finish_reason }],
        }) +
        '\n\n';
      return new Response(
        frame({ role: 'assistant', ...delta }, null) +
          frame({}, call ? 'tool_calls' : 'stop') +
          'data: [DONE]\n\n',
        { headers: { 'content-type': 'text/event-stream' } },
      );
    };
    for (let i = 0; i < 2; i++) {
      const answer = await generate(
        {
          apiKey: 'fixture',
          modelId: 'fixture',
          baseUrl: url + '/v1',
          systemPrompt: 'Test',
          fetch: provider,
          memory: {},
          social: { connections: socialConnections(settings, targets), activity },
        },
        'session',
        [{ role: 'user', text: 'test', createdAt: i, versionId: 'v', parentId: null, messageId: 'm' }],
        AbortSignal.timeout(5000),
        () => {},
      );
      expect(answer).toBe('ok');
    }
    const closed = ['open_leto_tools', 'open_xhs_tools'];
    const open = [...closed, 'xhs_search_feeds'];
    expect(seen).toEqual([closed, open, open, closed]);
    expect(calls).toEqual([{ name: 'search_feeds', arguments: { keyword: 'fixture' } }]);
    expect(activity.intent).not.toHaveBeenCalled();
    expect(externalCalls).toBe(1);
  } finally {
    await api.close();
  }
});
