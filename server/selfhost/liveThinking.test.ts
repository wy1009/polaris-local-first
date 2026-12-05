import Fastify from 'fastify';
import { expect, test, vi } from 'vitest';
import { createApi } from './http.js';
import { Store } from './store.js';
import { Worker } from './worker.js';

test('a connected or returning device can read thinking before any answer text, and keep the same reply open', async () => {
  const upstream = Fastify();
  const store = new Store(':memory:');
  let finishResponse: (() => void) | undefined;
  upstream.post('/v1/chat/completions', async (_req, reply) => {
    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta: object, finish_reason: string | null = null) => reply.raw.write(
      'data: ' + JSON.stringify({ id: 'test', model: 'test', choices: [{ index: 0, delta, finish_reason }] }) + '\n\n',
    );
    chunk({ role: 'assistant', reasoning_content: 'First ' });
    chunk({ reasoning_content: 'and second' });
    finishResponse = () => {
      chunk({ content: 'Final reply' }, 'stop');
      reply.raw.end('data: [DONE]\n\n');
    };
  });
  const baseUrl = await upstream.listen({ host: '127.0.0.1', port: 0 });
  const worker = new Worker(store, { apiKey: 'test', modelId: 'test', baseUrl: baseUrl + '/v1', systemPrompt: '', memory: {} }, () => {});
  const api = createApi(store, 'test-admin', () => worker.wake());
  const { token } = store.issueDevice();
  const headers = { authorization: 'Bearer ' + token };
  const timeline = async () => (await api.inject({ url: '/v1/conversations/room/messages', headers })).json();
  try {
    const base = { epoch: store.epoch, conversationId: 'room' };
    const room = store.command({ ...base, type: 'conversation.create', opId: 'create' });
    const { runId } = store.command({ ...base, type: 'message.send', opId: 'send', branchId: room.branchId,
      expectedHead: null, payload: { text: 'Hello', messageId: 'user' } });
    worker.wake();
    await vi.waitFor(async () => expect((await timeline()).run).toMatchObject({
      id: runId, status: 'running', partial: '', thinkingText: 'First and second',
    }), { timeout: 7000 });
    finishResponse!();
    await vi.waitFor(async () => expect((await timeline()).messages.at(-1)).toMatchObject({
      versionId: runId, text: 'Final reply', thinkingText: 'First and second',
    }));
    expect(store.db.prepare('SELECT * FROM run_thinking').all()).toEqual([]);
  } finally {
    await worker.close();
    await api.close();
    await upstream.close();
    store.db.close();
  }
});
