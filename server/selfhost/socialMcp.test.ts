import Fastify from 'fastify';
import { expect, test, vi } from 'vitest';
import { generate } from './agent.js';
import { memoryForTurn, sereinToolConnection } from './memory.js';
import { sereinServerId, selectedLibraryTools, socialConnections, socialToolsForTurn, type SocialTarget } from './socialMcp.js';

test('opens the owner Serein catalog, preserves library routing and rechecks memory participation before writes', async () => {
  const core = Fastify();
  const calls: string[] = [];
  core.post('/serein/mcp', async (req, reply) => {
    expect(req.headers.authorization).toBe('Bearer fixture-core');
    expect(req.headers['x-serein-audience']).toBe('owner-direct');
    const { method, id, params } = req.body as { method: string; id: number; params: { name: string } };
    if (method.startsWith('notifications/')) return reply.code(202).send();
    if (method === 'tools/call') calls.push(params.name);
    const result = method === 'initialize'
      ? { protocolVersion: '2025-11-25', capabilities: { tools: {} }, serverInfo: { name: 'Serein', version: '1' } }
      : method === 'tools/list' ? { tools: ['read_diary', 'write_diary', 'search_library', 'open_memory_source', 'list_materials', 'write_information_card', 'update_long_term_reference', 'write_long_term_reference', 'create_material', 'openMemorySource'].map(name => ({
          name, inputSchema: { type: 'object' }, annotations: { readOnlyHint: ['read_diary', 'search_library', 'open_memory_source', 'list_materials'].includes(name) },
        })) }
      : { content: [{ type: 'text', text: 'fixture diary' }] };
    return { jsonrpc: '2.0', id, result };
  });
  const apiUrl = await core.listen({ host: '127.0.0.1', port: 0 });
  let owner = true;
  let participate = true;
  const config = { nativeTools: true, mcpUrl: apiUrl + '/serein/mcp', extraTools: ['write_information_card'], ownerDirect: true, entrySource: { apiUrl, token: 'fixture-core' }, canWriteMemory: () => participate };
  const current = () => owner;
  expect(sereinToolConnection({ ...config, privateRecall: false }, current)).toBeUndefined();
  expect(sereinToolConnection({ ...config, ownerDirect: false, privateRecall: true }, current)).toBeUndefined();
  expect(sereinToolConnection({ ...config, ownerDirect: false }, current)).toBeUndefined();
  expect(sereinToolConnection({ ...config, nativeTools: false }, current)).toBeUndefined();
  const { Store } = await import('./store.js');
  const { createApi } = await import('./http.js');
  const store = new Store(':memory:');
  const native = sereinToolConnection(config, current)!;
  const row = { id: sereinServerId, handle: 'serein', name: 'Serein', description: '', url: native.url, transport: native.transport, isActive: true, headers: [] };
  store.seedMcpServer(row);
  const app = createApi(store, 'fixture-admin', () => {}, { sereinCatalog: native });
  const headers = { authorization: 'Bearer ' + store.issueDevice().token };
  const settings = await app.inject({ method: 'GET', url: '/v1/settings', headers });
  expect(settings.json().values.mcpServers).toEqual([row]);
  expect(settings.body).not.toContain('fixture-core');
  const catalog = await app.inject({ method: 'POST', url: '/v1/settings/mcp/catalog', headers,
    payload: { server: { ...row, tools: [{ name: 'write_diary', enabled: false }] } } });
  expect(catalog.json().tools.map((t: { name: string; enabled: boolean }) => [t.name, t.enabled]))
    .toEqual([['read_diary', true], ['write_diary', false], ['search_library', true], ['open_memory_source', true],
      ['list_materials', true], ['write_information_card', true], ['update_long_term_reference', true], ['write_long_term_reference', true]]);
  expect(catalog.json().tools.filter((t: {serverRestricted?: boolean}) => t.serverRestricted).map((t: {name: string}) => t.name))
    .toEqual(['update_long_term_reference', 'write_long_term_reference']);
  const saved = [{ ...row, tools: [{ name: 'openMemorySource', enabled: false }] }];
  expect(selectedLibraryTools(saved, undefined, native.url)).not.toContain('open_memory_source');
  expect(selectedLibraryTools(saved, undefined, native.url)).toContain('search_library');
  expect(selectedLibraryTools(saved, { inheritGlobal: false, serverIds: [] }, native.url).size).toBe(0);
  expect(socialConnections([{ ...row, isActive: false }], [], undefined, native)).toEqual([]);
  expect(socialConnections([row], [], { inheritGlobal: false, serverIds: [] }, native)).toEqual([]);
  expect(socialConnections([{ ...row, url: 'https://other.example/mcp' }], [], undefined, native)).toEqual([]);
  const direct = await memoryForTurn({ ...config, token: 'fixture-core', intent: vi.fn(),
    librarySelection: selectedLibraryTools(saved, undefined, native.url) }, 'fixture', [], new AbortController().signal, vi.fn());
  try {
    expect(direct.tools.map(t => t.name)).toEqual(['serein_search_library', 'serein_write_information_card']);
    await direct.tools[1].execute('write', {});
  } finally {
    await direct.close();
  }
  const directory = socialToolsForTurn(socialConnections([row], [], undefined, native), { intent: vi.fn(), outcome: vi.fn() }, vi.fn());
  store.workspace.replace('mcpServers', []);
  store.seedMcpServer(row);
  expect(store.workspace.value('mcpServers')).toEqual([]);
  const call = (name: string) => directory.tools.find(tool => tool.name === name)!.execute('id', {});
  try {
    expect(directory.tools.map(t => t.name)).toEqual(['open_serein_tools']);
    await call('open_serein_tools');
    expect(directory.tools.map(t => t.name)).toEqual(['open_serein_tools', 'serein_read_diary', 'serein_write_diary', 'serein_list_materials']);
    await call('serein_write_diary');
    participate = false;
    await expect(call('serein_write_diary')).rejects.toThrow();
    await call('serein_read_diary');
    owner = false;
    await expect(call('serein_read_diary')).rejects.toThrow();
    expect(calls).toEqual(['write_information_card', 'write_diary', 'read_diary']);
  } finally {
    await directory.close();
    await app.close();
    store.db.close();
    await core.close();
  }
});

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
          inputSchema: {
            type: 'object',
            properties: { keyword: { type: 'string' } },
            required: ['keyword'],
          },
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
      id: t.service,
      name: t.service,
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

test('workspace MCP directories follow edits, disablement and deletion without operator configuration', () => {
  const row = {
    id: 'docs',
    handle: 'docs',
    name: 'Documentation',
    url: 'https://one.example/mcp',
    transport: 'streamable-http',
    isActive: true,
    headers: [{ key: 'X-Token', value: 'fixture' }, { key: 'X-Serein-Audience', value: 'owner-direct' }],
  };
  expect(socialConnections([row], [])[0].headers).toEqual({ 'X-Token': 'fixture' });
  expect(socialConnections([row], [])).toMatchObject([
    { service: 'mcp_docs', label: row.name, trusted: false, headers: { 'X-Token': 'fixture' } },
  ]);
  expect(
    socialConnections([{ ...row, url: 'https://two.example/events', transport: 'sse' }], []),
  ).toMatchObject([{ url: 'https://two.example/events', transport: 'sse' }]);
  expect(socialConnections([{ ...row, isActive: false }], [])).toEqual([]);
  expect(socialConnections([{ ...row, url: 'https://127.0.0.1/private' }], [])).toEqual([]);
  expect(socialConnections([], [])).toEqual([]);
  expect(socialConnections([row], [], { inheritGlobal: false, serverIds: [] })).toEqual([]);
  expect(socialConnections([row], [], { inheritGlobal: false, serverIds: ['docs'] })).toHaveLength(1);
});

test('the original settings connection test uses server credentials only for the saved destination, including legacy SSE', async () => {
  const { Store } = await import('./store.js');
  const { createApi } = await import('./http.js');
  const db = new Store(':memory:');
  const mock = Fastify();
  const seen: string[] = [];
  let stream: import('node:http').ServerResponse | undefined;
  mock.get('/events', async (request, reply) => {
    seen.push(request.headers.authorization ?? '');
    reply.hijack();
    stream = reply.raw;
    stream.writeHead(200, { 'content-type': 'text/event-stream' });
    stream.write('event: endpoint\ndata: /messages\n\n');
  });
  mock.post('/messages', async (request, reply) => {
    seen.push(request.headers.authorization ?? '');
    const { id, method } = request.body as { id?: number; method: string };
    if (id !== undefined) {
      const result =
        method === 'initialize'
          ? {
              protocolVersion: '2025-11-25',
              serverInfo: { name: 'test', version: '1' },
              capabilities: { tools: {} },
            }
          : { tools: [{ name: 'read', inputSchema: { type: 'object' } }] };
      stream!.write('event: message\ndata: ' + JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n\n');
    }
    return reply.code(202).send();
  });
  const loopback = await mock.listen({ host: '127.0.0.1', port: 0 });
  const row = {
    id: 'one',
    name: 'fixture',
    isActive: true,
    transport: 'sse',
    url: 'https://example.test/one',
    headers: [{ id: 'h', key: 'Authorization', value: 'Bearer fixture-only' }],
    tools: [{ name: 'read', enabled: false }],
  };
  const other = 'https://example.test/two';
  const app = createApi(db, 'admin', () => {}, {
    mcpTargets: [
      { service: 'xhs', workspaceUrl: row.url, connectUrl: loopback + '/events' },
      { service: 'leto', workspaceUrl: other, connectUrl: loopback + '/events' },
    ],
  });
  db.updateWorkspace({ epoch: db.epoch, versions: {}, values: { mcpServers: [row] } });
  const token = db.issueDevice().token;
  const probe = (url: string, headers: typeof row.headers = []) =>
    app.inject({
      method: 'POST',
      url: '/v1/settings/mcp/catalog',
      headers: { authorization: 'Bearer ' + token },
      payload: { server: { ...row, url, headers } },
    });
  try {
    const saved = await probe(row.url);
    expect(saved.json()).toMatchObject({ tools: [{ name: 'read', enabled: false }] });
    expect(saved.body).not.toContain('fixture-only');
    expect(new Set(seen)).toEqual(new Set(['Bearer fixture-only']));
    for (const headers of [[], row.headers]) {
      seen.length = 0;
      expect((await probe(other, headers)).statusCode).toBe(200);
      expect(new Set(seen)).toEqual(new Set(['']));
    }
    expect((await probe('http://127.0.0.1/')).statusCode).toBe(422);
  } finally {
    await app.close();
    await mock.close();
    db.db.close();
  }
});
