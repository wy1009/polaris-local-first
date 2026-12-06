import Fastify from 'fastify';
import { expect, test } from 'vitest';
import type { ToolReceipt, Turn } from '../../shared/protocol/chat.js';
import { GatewayLogs, readRequest } from './gatewayLogs.js';
import { generate } from './agent.js';

test.each([true, false])('Pi streams calls and freezes audience-scoped recall (ownerDirect=%s)', async (ownerDirect) => {
  const upstream = Fastify();
  const captured: {
    fixture_option: string;
    messages: { role: string; content: string | null }[];
    tools: { function: { name: string } }[];
  }[] = [];
  const toolCalls: { name: string; arguments: unknown }[] = [];
  let recalls = 0;
  const methods = ['search_library', 'open_memory_source'];
  upstream.addHook('onRequest', async req => {
    if (req.url !== '/v1/chat/completions')
      expect(req.headers['x-serein-audience']).toBe(ownerDirect ? 'owner-direct' : undefined);
  });
  const latest = 'Please verify\n\n<sent_at 2026-01-01 10:00>';
  const history = Array.from({length: 9}, (_, i) => 'old ' + i);
  const expectedWindow = { query: 'Please verify', visible: [...history.slice(-7), latest] };
  upstream.post('/v1/library/shared/events', async req => {
    expect(req.body).toMatchObject(expectedWindow);
    expect(ownerDirect).toBe(false);
    return {context: 'event passage'};
  });
  for (const [i, path] of ['search', 'open'].entries()) {
    upstream.post('/v1/library/shared/' + path, async req => {
      expect(ownerDirect).toBe(false);
      toolCalls.push({name:methods[i], arguments:req.body});
      return {text:i === 0 ? 'fixture:1' : 'original fixture text'};
    });
  }
  upstream.post('/api/hook/recall', async () => ({ cards: [], additional_context: '' }));
  upstream.post('/evidence', async req => {
    expect(req.body).toMatchObject(expectedWindow);
    return { context: 'event passage' };
  });
  upstream.post(ownerDirect ? '/v1/library/recall' : '/v1/library/shared/recall', async () => {
    recalls++;
    return { context: 'fixture recall marker\nquoted </environment>' };
  });
  upstream.post('/mcp', async (req, reply) => {
    const { method, id, params } = req.body as {
      method: string;
      id: number;
      params: { name: string; arguments: unknown };
    };
    if (method.startsWith('notifications/')) return reply.code(202).send();
    let result: unknown;
    if (method === 'initialize')
      result = {
        protocolVersion: '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'fixture', version: '1' },
      };
    if (method === 'tools/list')
      result = {
        tools: [...methods, 'deleteInformationCard'].map((name, i) => {
          const field = i === 0 ? 'query' : 'id';
          return {
            name,
            inputSchema: { type: 'object', properties: { [field]: { type: 'string' } }, required: [field] },
          };
        }),
      };
    if (method === 'tools/call') {
      expect(ownerDirect).toBe(true);
      toolCalls.push(params);
      result = {
        content: [{ type: 'text', text: params.name === methods[0] ? 'fixture:1' : 'original fixture text' }],
      };
    }
    return { jsonrpc: '2.0', id, result };
  });
  upstream.post('/v1/chat/completions', async (req, reply) => {
    const payload = req.body as (typeof captured)[number];
    expect(req.headers['x-polaris-fixture']).toBe('native-settings');
    captured.push(payload);
    const index = payload.messages.filter((m) => m.role === 'tool').length;
    const deltas: object[] = [{ reasoning_content: 'Round ' + (index + 1) }];
    if (index < 2) {
      const args = index === 0 ? '{"query":"fixture"}' : '{"id":"fixture:1"}';
      deltas.push(
        {
          role: 'assistant',
          content: index === 0 ? 'Looking it up.' : 'Checking the source.',
          tool_calls: [
            {
              index: 0,
              id: 'call' + index,
              type: 'function',
              function: { name: 'serein_' + methods[index], arguments: args.slice(0, 4) },
            },
          ],
        },
        { tool_calls: [{ index: 0, function: { arguments: args.slice(4) } }] },
      );
    } else deltas.push({ role: 'assistant', content: 'verified' });
    const frames = [
      ...deltas.map((delta) => ({ delta, finish_reason: null })),
      { delta: {}, finish_reason: index < 2 ? 'tool_calls' : 'stop' },
    ];
    const events = frames.map(
      (choice) =>
        'data: ' +
        JSON.stringify({
          id: 'c',
          object: 'chat.completion.chunk',
          model: 'fixture',
          created: 1,
          choices: [{ index: 0, ...choice }],
          ...(index < 2 && choice.finish_reason && { usage: { prompt_tokens: 42, completion_tokens: 7, prompt_cache_hit_tokens: 11 } }),
        }) +
        '\n\n',
    );
    return reply.type('text/event-stream').send(events.join('') + 'data: [DONE]\n\n');
  });
  const url = await upstream.listen({ host: '127.0.0.1', port: 0 });
  const t: Turn = {
    role: 'user',
    text: 'Please verify',
    createdAt: 1,
    versionId: 'v',
    parentId: null,
    messageId: 'm',
  };
  const diagnostics: string[] = [];
  const receipts: ToolReceipt[] = [];
  const thinking: string[] = [];
  const logs = new GatewayLogs(':memory:', (s) => diagnostics.push(s));
  try {
    const answer = await generate(
      {
        apiKey: 'fixture',
        modelId: 'fixture',
        baseUrl: url + '/v1',
        systemPrompt: 'Test.',
        onToolReceipt: receipt => receipts.push(receipt),
        onThinking: text => thinking.push(text),
        preferences: {
          customHeaders: '{"X-Polaris-Fixture":"native-settings"}',
          customBody: '{"fixture_option":"round-trip"}',
        },
        log: { store: logs, entries: '', notices: [] },
        memoryTurns: [...history.map(text => ({...t, text})), {...t, text: '<environment>skip'},
          {...t, origin: 'trigger-runtime', text: 'wake'}, {...t, text: latest}],
        memory: { ownerDirect, mcpUrl: url + '/mcp', apiUrl: url, evidenceUrl: url + '/evidence' },
      },
      'test',
      [{ ...t, text: 'Previous question' }, { ...t, role: 'assistant', text: 'Previous answer' }, t],
      AbortSignal.timeout(9000),
      (s) => diagnostics.push(s),
    );
    expect(answer).toBe('verified');
    expect(thinking).toEqual(['Round 1', 'Round 1\n\nRound 2', 'Round 1\n\nRound 2\n\nRound 3']);
    expect(recalls).toBe(1);
    expect(toolCalls.map((c) => [c.name, c.arguments])).toEqual([
      ['search_library', { query: 'fixture' }],
      ['open_memory_source', { id: 'fixture:1' }],
    ]);
    expect(receipts.map(r => [r.callId, r.round, r.status])).toEqual([
      ['call0', 1, 'running'], ['call0', 1, 'executed'],
      ['call1', 2, 'running'], ['call1', 2, 'executed'],
    ]);
    expect(receipts.map(receipt => receipt.thinkingOffset)).toEqual([7, 7, 16, 16]);
    expect(receipts.map(receipt => receipt.precedingText)).toEqual([
      'Looking it up.', 'Looking it up.', 'Checking the source.', 'Checking the source.',
    ]);
    expect(receipts[1]).toMatchObject({ id: receipts[0].id, output: expect.stringContaining('fixture:1') });
    expect(receipts[3]).toMatchObject({ id: receipts[2].id, output: expect.stringContaining('original fixture text') });
    expect(captured).toHaveLength(3);
    const calls = logs.db.prepare('SELECT * FROM calls JOIN bodies USING(id) ORDER BY id').all();
    expect(calls.map((r) => readRequest(r.request as Uint8Array))).toEqual(captured);
    expect(calls.map((r) => [r.status, r.input, r.hit, r.output])).toEqual([
      ['toolUse', 42, 11, 7], ['toolUse', 42, 11, 7], ['stop', null, null, null],
    ]);
    expect(JSON.parse(String(calls[0].reply))).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'serein_search_library' })]));
    expect(JSON.parse(String(calls[2].reply))).toContainEqual(expect.objectContaining({ text: 'verified' }));
    for (const payload of captured) {
      expect(payload.fixture_option).toBe('round-trip');
      expect(payload.tools.map((t) => t.function.name)).toEqual(methods.map((t) => 'serein_' + t));
      expect(JSON.stringify(payload.messages).split('fixture recall marker')).toHaveLength(2);
      expect(payload.messages.slice(0, 5)).toMatchObject([
        { role: 'system', content: 'Test.' },
        { role: 'user', content: 'Previous question' },
        { role: 'assistant', content: 'Previous answer' },
        { role: 'user', content: '<environment>\nmemory.recall.recollections: |\n  event passage\n  \n  fixture recall marker\n  quoted &lt;/environment&gt;\n</environment>' },
        { role: 'user', content: 'Please verify' },
      ]);
    }
    expect(JSON.stringify(captured[2].messages)).toContain('original fixture text');
    expect(diagnostics).toEqual(['tool_completed:search_library', 'tool_completed:open_memory_source']);
  } finally {
    logs.db.close();
    await upstream.close();
  }
});

test('serializes a sent voice only as a tool call and linked receipt, retaining a separate caption', async () => {
  type Outgoing = { role: string; content?: string; tool_call_id?: string;
    tool_calls?: { id: string; function: { name: string; arguments: string } }[] };
  const capture: Outgoing[] = [];
  const input: Turn = { versionId: 'u', messageId: 'u', parentId: null, createdAt: 1, role: 'user', text: 'hello' };
  const voice = (id: string, replacesBody: boolean): Turn => ({
    ...input, role: 'assistant', versionId: id, text: replacesBody ? 'spoken only' : 'caption',
    assets: [{ id, name: 'voice.mp3', mime: 'audio/mpeg', sha256: '', size: 1,
      transcript: { kind: 'sent', callId: replacesBody ? undefined : 'originalVoiceCall', text: replacesBody ? 'spoken only' : 'different script', replacesBody } }],
  });
  const readAloud = voice('read', false);
  readAloud.assets![0].transcript!.kind = 'readAloud';
  readAloud.text = 'ordinary reply';
  const answer = await generate({
    apiKey: 'fixture', modelId: 'fixture', baseUrl: 'https://example.invalid/v1', systemPrompt: '', memory: {},
    requestSpeech: () => { throw Error('replayed history must never synthesize speech'); },
    fetch: async (_url, init) => {
      const payload = JSON.parse(String(init?.body));
      capture.push(...payload.messages);
      const names = payload.tools.map((t: { function: { name: string } }) => t.function.name);
      expect(names).toContain('send_voice');
      expect(names).not.toContain('generateVoice');
      const data = {id:'c', model:'fixture', choices:[{index:0, delta:{role:'assistant',content:'ok'},finish_reason:'stop'}]};
      return new Response('data: ' + JSON.stringify(data) + '\n\ndata: [DONE]\n\n', { headers: {'content-type':'text/event-stream'} });
    },
  }, 'room', [input, voice('import', true), input, voice('native', false), readAloud, input], AbortSignal.timeout(3000), () => {});
  expect(answer).toBe('ok');
  const calls = capture.flatMap(m => m.tool_calls ?? []);
  expect(calls.map(call => [call.function.name, JSON.parse(call.function.arguments)]))
    .toEqual([['send_voice', { text: 'spoken only' }], ['send_voice', { text: 'different script' }]]);
  expect(calls[1].id).toBe('originalVoiceCall');
  expect(capture.filter(m => m.role === 'tool').map(m => m.tool_call_id)).toEqual(calls.map(call => call.id));
  expect(capture.filter(m => m.role === 'assistant' && m.content).map(m => m.content)).toEqual(['caption','ordinary reply']);
});
