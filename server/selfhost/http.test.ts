import { afterEach, expect, test } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { InjectOptions } from 'fastify';
import { createApi } from './http.js';
import { Store } from './store.js';

const dir = mkdtempSync(join(tmpdir(), 'polaris-commands-'));
const path = join(dir, 'chat.sqlite');
const store = new Store(path);
const admin = randomUUID();
const api = createApi(store, admin, () => {});
const request = (method: InjectOptions['method'], url: string, token?: string, payload?: object) =>
  api.inject({ method, url, headers: token ? { authorization: 'Bearer ' + token } : {}, payload });
afterEach(async () => {
  await api.close();
  store.db.close();
  rmSync(dir, { recursive: true, force: true });
});

test('two paired devices converge, stale edits conflict and late work cannot overwrite a selected branch', async () => {
  const pair = async () => {
    const { code } = (await request('POST', '/v1/pair-codes', admin)).json();
    const payload = { code };
    const device = (await request('POST', '/v1/pair', undefined, payload)).json();
    expect((await request('POST', '/v1/pair', undefined, payload)).statusCode).toBe(401);
    return device;
  };
  const a = await pair(),
    b = await pair();
  expect((await request('GET', '/v1/snapshot', admin)).statusCode).toBe(401);
  const conversationId = 'trial';
  const base = { opId: 'create', epoch: a.epoch, conversationId };
  const command = (body: object, token: string = a.token) => request('POST', '/v1/commands', token, body);
  const created = (await command({ ...base, type: 'conversation.create' })).json();
  const send = {
    ...base,
    opId: 'send',
    type: 'message.send',
    branchId: created.branchId,
    expectedHead: null,
    payload: { messageId: 'm', text: 'old draft' },
  };
  const first = (await command(send)).json();
  expect(first.runId).toBeTruthy();
  expect((await command(send)).json()).toEqual(first);
  expect((await command({ ...send, payload: { ...send.payload, text: 'different' } })).statusCode).toBe(409);
  const job = store.claim()!;
  const receipt = {
    id: randomUUID(), callId: 'call1', round: 1, name: 'serein_search_library', label: 'search_library',
    thinkingOffset: 7, precedingText: 'Checking.', status: 'running' as const, startedAt: Date.now(), input: '{}', output: '',
  };
  store.progress(job, 'Checking.');
  store.toolProgress(job, receipt, true);
  const timeline = async (token: string) => (await request('GET', '/v1/conversations/trial/messages', token)).json();
  for (const device of [a,b]) expect((await timeline(device.token)).run).toMatchObject({ partial: '', toolReceipts: [receipt] });
  const edit = {
    ...base,
    opId: 'edit',
    type: 'message.edit',
    branchId: first.branchId,
    expectedHead: first.head,
    payload: { versionId: first.head, text: 'revised draft', generate: true },
  };
  const revised = (await command(edit, b.token)).json();
  expect((await command({ ...edit, opId: 'competing' })).statusCode).toBe(409);
  store.finish(job, { text: 'late obsolete reply' });
  expect(store.run(job.id).status).toBe('cancelled');
  const second = store.claim()!;
  const done = { ...receipt, id: randomUUID(), status: 'executed' as const, output: 'private tool fixture' };
  store.toolProgress(second, { ...done, status: 'running', output: '' });
  store.toolProgress(second, done);
  store.finish(second, { text: 'fresh reply' });
  for (const device of [a,b]) expect((await timeline(device.token)).messages.at(-1).toolReceipts).toEqual([done]);
  const active = (await request('GET', '/v1/conversations/trial/messages', a.token)).json();
  expect(active.messages.map((t: { text: string }) => t.text)).toEqual(['revised draft', 'fresh reply']);
  expect(active.messages[0].messageId).toBe('m');
  expect(JSON.stringify(store.modelHistory(active.head))).not.toContain('private tool fixture');
  const previous = (
    await request('GET', '/v1/conversations/trial/messages?branchId=' + first.branchId, b.token)
  ).json();
  expect(previous.messages[0].toolReceipts).toMatchObject([{ id: receipt.id, status: 'failed' }]);
  expect(previous.messages.map((t: { text: string }) => t.text)).toEqual(['old draft']);
  const changes = (
    await request('GET', '/v1/changes?epoch=' + a.epoch + '&after=' + first.cursor, b.token)
  ).json();
  const snap = (await request('GET', '/v1/snapshot', a.token)).json();
  expect(changes.cursor).toBe(snap.cursor);
  expect(snap.conversations[0].head).toBe(active.head);
  expect(revised.branchId).toBe(active.branchId);
  expect((await command({ ...edit, opId: 'restore', epoch: 'older' })).json().error).toBe('epoch_changed');
  // Open the same durable state with a fresh connection, including replay and the old path.
  const reopened = new Store(path);
  try {
    expect(reopened.conversation(conversationId).messages.at(-1)?.toolReceipts).toEqual([done]);
    expect(reopened.epoch).toBe(a.epoch);
    expect(reopened.conversation(conversationId, first.branchId).head).toBe(first.head);
    expect(reopened.run(second.id).status).toBe('succeeded');
  } finally {
    reopened.db.close();
  }
  expect((await request('DELETE', '/v1/devices/' + a.deviceId, admin)).statusCode).toBe(204);
  expect((await request('GET', '/v1/snapshot', a.token)).statusCode).toBe(401);
  expect((await request('GET', '/v1/snapshot', b.token)).statusCode).toBe(200);
});
