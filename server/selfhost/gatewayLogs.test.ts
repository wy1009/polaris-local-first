import { expect, test, vi } from 'vitest';
import Fastify from 'fastify';
import { GatewayLogs, readRequest, weekMs } from './gatewayLogs.js';
import { WorkspaceLogin } from './login.js';
import { UsageReceipt } from './logUsage.js';
import { createApi } from './http.js';
import { Store } from './store.js';
import { Worker } from './worker.js';

test('a chat sent to the gateway appears in the three password-protected log views', async () => {
  const store = new Store(':memory:');
  const problems: string[] = [];
  const logs = new GatewayLogs(':memory:', (s) => problems.push(s));
  const fixture = Fastify();
  const basic = 'Basic ' + Buffer.from('aru:demo:password').toString('base64');
  fixture.post('/__serein/polaris-session', async (req, reply) =>
    req.headers.authorization === basic ? { ticket: 'x'.repeat(43) } : reply.code(401).send(),
  );
  fixture.get('/v1/library/entry-memories', async () => ({ items: ['这条常驻'] }));
  fixture.post('/v1/library/recall', async () => ({ context: '真实资料命中' }));
  fixture.post('/v1/chat/completions', async (req, reply) => {
    expect(req.headers.authorization).toBe('Bearer fixture-secret-key');
    const { messages } = req.body as { messages: { role: string; content: string }[] };
    expect(messages).toMatchObject([
      { role: 'system', content: expect.stringContaining('[协作者记忆]\n这条常驻') },
      { role: 'user', content: '<environment>\nmemory.recall.recollections: |\n  真实资料命中\n</environment>' },
      { role: 'user', content: expect.stringContaining('周几见？') },
    ]);
    expect(messages[0].content).not.toContain('真实资料命中');
    return reply.type('text/event-stream').send(
      'data: ' +
        JSON.stringify({
          id: 'fixture',
          model: 'fixture',
          choices: [{ index: 0, delta: { role: 'assistant', content: '周六见' }, finish_reason: 'stop' }],
          usage: {
            prompt_tokens: 1200,
            completion_tokens: 22,
            prompt_tokens_details: { cached_tokens: 500 },
          },
        }) +
        '\n\ndata: [DONE]\n\n',
    );
  });
  const url = await fixture.listen({ host: '127.0.0.1', port: 0 });
  const worker = new Worker(
    store,
    {
      apiKey: 'fixture-secret-key',
      modelId: 'fixture',
      baseUrl: url + '/v1',
      systemPrompt: '会话指令',
      memory: { apiUrl: url },
    },
    (s) => problems.push(s),
    undefined,
    undefined,
    undefined,
    [],
    logs,
  );
  const login = new WorkspaceLogin(url, 'aru', url);
  const api = createApi(store, 'admin', () => worker.wake(), { login, logs });
  const get = (path: string, authorization = basic) =>
    api.inject({ url: '/logs' + path, headers: { authorization } });
  try {
    const challenge = await get('', '');
    expect(challenge.statusCode).toBe(401);
    expect(challenge.headers['www-authenticate']).toContain('Basic');
    expect(
      (await get('?feed=gateway&id=1', 'Basic ' + Buffer.from('aru:wrong').toString('base64'))).statusCode,
    ).toBe(401);
    const { token, epoch } = store.issueDevice();
    expect((await get('?feed=usage', 'Bearer ' + token)).statusCode).toBe(401);
    expect((await get('')).body).toContain('还没有聊天请求');
    const command = (payload: object) =>
      api.inject({
        method: 'POST',
        url: '/v1/commands',
        headers: { authorization: 'Bearer ' + token },
        payload: { epoch, conversationId: 'room', ...payload },
      });
    const create = (await command({ opId: 'create', type: 'conversation.create' })).json();
    const send = (
      await command({
        opId: 'send',
        type: 'message.send',
        branchId: create.branchId,
        expectedHead: null,
        payload: { messageId: 'm', text: '<script>周几见？</script>' },
      })
    ).json();
    await vi.waitFor(() => expect(store.run(send.runId).status).toBe('succeeded'));
    const summary = await get('');
    expect(summary.statusCode).toBe(200);
    expect(summary.headers['cache-control']).toContain('no-store');
    for (const content of [
      '召回简报',
      '完整请求',
      '模型用量',
      '这条常驻',
      '真实资料命中',
      '周六见',
      '&lt;script&gt;',
    ])
      expect(summary.body).toContain(content);
    const full = await get('?feed=gateway&id=1');
    expect(full.body).toContain('会话指令');
    expect(full.body).toContain('周六见');
    expect(full.body).not.toContain('fixture-secret-key');
    expect(full.body).not.toContain('<script>');
    expect(full.body).toContain('分块阅读');
    expect(full.body).toContain('class="rq-item"');
    const raw = await get('?feed=gateway&id=1&view=raw');
    expect(raw.statusCode).toBe(200);
    expect(raw.body).toContain('&quot;messages&quot;: [');
    expect(raw.body).not.toContain('class="rq-item"');
    for (const page of [full, raw, await get('?feed=gateway')]) {
      expect(page.body).toContain('已完成 · 未命中缓存的输入 700 token');
    }
    const today = await get('?feed=usage');
    for (const value of ['调用 1 次', '1,200 token', '22 token', '缓存命中 500 · 未命中 700', '待估价'])
      expect(today.body).toContain(value);
    for (const [hit, expected] of [[1200, '0 token'], [0, '1,200 token'], [null, '未提供']] as const) {
      logs.db.prepare('UPDATE calls SET hit=? WHERE id=1').run(hit);
      expect((await get('?feed=gateway')).body).toContain('未命中缓存的输入 ' + expected);
    }
    // Expired content must be inaccessible even before the next cleanup.
    const old = Date.now() - weekMs - 1;
    for (const table of ['recalls', 'bodies', 'calls'])
      logs.db.prepare('UPDATE ' + table + ' SET at=?').run(old);
    const expired = await get('?feed=gateway&id=1');
    expect(expired.statusCode).toBe(404);
    expect(expired.body).toContain('这条记录已过期或不存在');
    expect((await get('?feed=recall&id=1')).statusCode).toBe(404);
    logs.expire();
    expect(logs.db.prepare('SELECT id FROM bodies').get()).toBeUndefined();
    expect(logs.db.prepare('SELECT id FROM recalls').get()).toBeUndefined();
    expect((await get('?feed=usage&period=today')).body).toContain('还没有模型调用');
    expect((await get('?feed=usage&period=all')).body).toContain('1,200 token');
    expect(store.db.prepare('SELECT count(*) n FROM devices').get()?.n).toBe(1);
    expect(problems).toEqual([]);
  } finally {
    await api.close();
    await worker.close();
    await fixture.close();
    logs.db.close();
    store.db.close();
  }
});

test('usage receipts keep provider conventions and unknown prices', () => {
  const receipt = new UsageReceipt();
  receipt.observe(
    { usage: { prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 30, completion_tokens: 10 } },
    'openai-completions',
  );
  expect(receipt.nanoyuan('api.siliconflow.cn', 'Pro/deepseek-ai/DeepSeek-V3.2')).toBe(180000);
  expect(receipt.nanoyuan('another.example', 'Pro/deepseek-ai/DeepSeek-V3.2')).toBeNull();
  receipt.observe(
    {
      response: {
        usage: { input_tokens: 50, input_tokens_details: { cached_tokens: 11 }, output_tokens: 7 },
      },
    },
    'openai-responses',
  );
  expect(receipt).toMatchObject({ input: 50, hit: 11, output: 7 });
  receipt.observe(
    { usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 20, thoughtsTokenCount: 3 } },
    'google-generative-ai',
  );
  expect(receipt).toMatchObject({ input: 50, hit: null, output: 23 });
  const anthropic = new UsageReceipt();
  anthropic.observe(
    {
      type: 'message_start',
      message: {
        usage: {
          input_tokens: 64,
          cache_read_input_tokens: 9,
          cache_creation_input_tokens: 3,
          output_tokens: 1,
        },
      },
    },
    'anthropic-messages',
  );
  anthropic.observe({ type: 'message_delta', usage: { output_tokens: 54 } }, 'anthropic-messages');
  expect(anthropic).toMatchObject({ input: 76, hit: 9, output: 54 });
});

test('full requests omit credentials and media while forwarding the exact original body, including failed calls', async () => {
  const logs = new GatewayLogs(':memory:', () => {});
  const turn = logs.turn(
    { events: '', materials: '', entries: '', dialogue: [], notices: [] },
    'up.example',
    'model',
  )!;
  const body = {
    messages: [
      {
        content: [
          { type: 'image_url', image_url: { url: 'https://media.example/?signature=private' } },
          { type: 'text', text: '保留原文' },
        ],
      },
    ],
    apiKey: 'never-save-this',
  };
  try {
    const transport = turn.transport(async (input, init) => {
      expect(await new Request(input, init).json()).toEqual(body);
      return new Response('busy', { status: 503 });
    });
    await transport(
      new Request('https://up.example/?key=hidden', { method: 'POST', body: JSON.stringify(body) }),
    );
    turn.finish();
    const row = logs.db.prepare('SELECT * FROM calls JOIN bodies USING(id)').get()!;
    const recorded = JSON.stringify(readRequest(row.request as Uint8Array));
    expect(recorded).toContain('保留原文');
    expect(recorded).not.toMatch(/never-save-this|signature=private|key=hidden/);
    expect(row).toMatchObject({ http: 503, input: null, nanoyuan: null });
    const provisional = new UsageReceipt();
    provisional.observe(
      { choices: [{ delta: {}, finish_reason: null }], usage: { prompt_tokens: 8, completion_tokens: 1 } },
      'openai-completions',
    );
    expect(provisional.input).toBeNull();
  } finally {
    logs.db.close();
  }
});
