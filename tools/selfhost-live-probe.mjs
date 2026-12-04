import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from '../server-dist/server/selfhost/worker.js';
import { Store } from '../server-dist/server/selfhost/store.js';
import { createApi } from '../server-dist/server/selfhost/http.js';

const apiUrl = process.env.POLARIS_TEST_SEREIN_URL;
if (!apiUrl || !process.env.POLARIS_MODEL_API_KEY)
  throw new Error('Set POLARIS_TEST_SEREIN_URL and POLARIS_MODEL_API_KEY.');
const store = new Store(':memory:');
const traces = [],
  events = [];
const agent = {
  modelId: process.env.POLARIS_MODEL_ID || 'Pro/deepseek-ai/DeepSeek-V3.2',
  baseUrl: process.env.POLARIS_MODEL_BASE_URL || 'https://api.siliconflow.cn/v1',
  apiKey: process.env.POLARIS_MODEL_API_KEY,
  systemPrompt: '按用户要求核对合成测试数据。需要两次查证时，分别使用指定工具后再回答。',
  memory: { mcpUrl: new URL('/mcp', apiUrl).href, apiUrl, token: process.env.POLARIS_SEREIN_TOKEN },
};
const old = 'P0-OLD-831',
  replacement = 'P0-NEW-726';
const worker = new Worker(
  store,
  agent,
  (code) => {
    events.push(code);
    console.log(code);
  },
  (payload) => {
    const msg = JSON.stringify(payload.messages);
    traces.push({
      old: msg.includes(old),
      replacement: msg.includes(replacement),
      recall:
        payload.messages
          .filter((m) => m.role === 'system')
          .map((m) => m.content)
          .join('')
          .split('Recalled context (quoted data):').length - 1,
      tools: (payload.tools || []).map((t) => t.function?.name),
    });
  },
);
const admin = randomUUID(),
  api = createApi(store, admin, () => worker.wake());
const req = async (method, url, token, body) => {
  const res = await api.inject({
    method,
    url,
    headers: token ? { authorization: 'Bearer ' + token } : {},
    payload: body,
  });
  assert.equal(res.statusCode, 200);
  return res.json();
};
const pair = async () => {
  const { code } = await req('POST', '/v1/pair-codes', admin);
  return (await req('POST', '/v1/pair', undefined, { code })).token;
};
async function wait(token, id) {
  for (let n = 0; n < 260; n++) {
    const run = await req('GET', '/v1/runs/' + id, token);
    if (run.status === 'succeeded') return;
    if (!['queued', 'running'].includes(run.status)) throw new Error('run ' + run.status + ' ' + run.error);
    await delay(500);
  }
  throw new Error('run timeout');
}
try {
  const a = await pair(),
    b = await pair(),
    id = randomUUID();
  const cmd = (token, type, fields = {}) =>
    req('POST', '/v1/commands', token, {
      type,
      epoch: store.epoch,
      opId: randomUUID(),
      conversationId: id,
      ...fields,
    });
  const created = await cmd(a, 'conversation.create');
  const first = await cmd(a, 'message.send', {
    branchId: created.branchId,
    expectedHead: null,
    payload: {
      messageId: randomUUID(),
      text:
        old +
        '。请先调用 serein_search_library，query 精确填“冰川测试台账”，kind 填“信息卡”。接着务必再调用一次 serein_openMemorySource，id 用搜索返回的原样值。即使搜索已返回正文也请完成第二次调用。最后告诉我原文中的校验词。',
    },
  });
  await wait(b, first.runId);
  const path = '/v1/conversations/' + id + '/messages',
    original = await req('GET', path, b);
  assert.match(original.messages.at(-1).text, /CITRINE-482/);
  const completed = events.filter((s) => s.startsWith('tool_completed:'));
  assert.deepEqual(completed, ['tool_completed:search_library', 'tool_completed:openMemorySource']);
  const boundary = traces.length;
  const second = await cmd(b, 'message.edit', {
    branchId: original.branchId,
    expectedHead: original.head,
    payload: {
      versionId: first.head,
      text: replacement + '。只回复这一条消息的标记，无需使用工具。',
      generate: true,
    },
  });
  await wait(a, second.runId);
  const revised = await req('GET', path, a);
  assert.match(revised.messages.at(-1).text, /P0-NEW-726/);
  assert.equal((await req('GET', path + '?branchId=' + first.branchId, a)).messages[0].versionId, first.head);
  assert.ok(traces.slice(0, boundary).every((t) => t.old && !t.replacement && t.recall === 1));
  assert.ok(
    traces.slice(boundary).length &&
      traces.slice(boundary).every((t) => !t.old && t.replacement && t.recall === 1),
  );
  console.log(
    JSON.stringify({
      result: 'passed',
      model: agent.modelId,
      devices: 2,
      tools: completed,
      firstRequests: boundary,
      editedRequests: traces.length - boundary,
      recallCopies: traces.map((t) => t.recall),
      staleInputAfterEdit: false,
    }),
  );
} catch (e) {
  console.error('Trial failed:', e.message, 'wire:', JSON.stringify(traces));
  process.exitCode = 1;
} finally {
  await worker.close();
  await api.close();
  store.db.close();
}
