import { randomUUID } from 'node:crypto';
import { afterEach, expect, test, vi } from 'vitest';
import { Store } from './store.js';
import { BarkNotifications, sendBark } from './bark.js';
import { createApi } from './http.js';
import { deliverRule, legacyRuleRows } from './schedules.js';
import type { ScheduleRule } from '../../shared/protocol/collaborator.js';

afterEach(() => vi.unstubAllGlobals());

test('routes authenticated replies and scheduled replies only to the intended device, including old rules', async () => {
  const store = new Store(':memory:');
  const api = createApi(store, randomUUID(), () => {});
  const a = store.issueDevice(), b = store.issueDevice();
  const request = (token: string, method: 'GET' | 'PUT' | 'POST', url: string, payload?: object) =>
    api.inject({ method, url, headers: { authorization: 'Bearer ' + token }, payload });
  const push = vi.fn<typeof sendBark>().mockResolvedValue(undefined);
  const sender = new BarkNotifications(store.db, push);
  const drain = async () => {
    store.db.exec('UPDATE bark_jobs SET due=0 WHERE version IS NOT NULL');
    await Promise.all([sender.flush(store.epoch, () => '顾守'), sender.flush(store.epoch, () => '顾守')]);
  };
  const send = (token: string, cmd: object) => request(token, 'POST', '/v1/commands', {
    epoch: store.epoch, opId: randomUUID(), conversationId: 'room', ...cmd,
  });
  try {
    expect((await request('no-session', 'GET', '/v1/bark')).statusCode).toBe(401);
    expect((await request(a.token, 'PUT', '/v1/bark', { key: 'https://unrelated.invalid/secret-key' })).statusCode).toBe(422);
    await request(a.token, 'PUT', '/v1/bark', { key: 'https://api.day.app/device-key-A/title/body' });
    await request(b.token, 'PUT', '/v1/bark', { key: 'device-key-B' });
    expect((await request(a.token, 'GET', '/v1/bark')).json()).toEqual({ enabled: true, rules: [] });
    const room = (await send(a.token, { type: 'conversation.create' })).json();
    const turn = async (token: string, label: string) => {
      const cmd = { opId: randomUUID(), type: 'message.send', branchId: room.branchId, expectedHead: store.conversation('room').head,
        payload: { messageId: randomUUID(), text: label } };
      const result = (await send(token, cmd)).json();
      expect((await send(token, cmd)).json()).toEqual(result);
      return store.claim()!;
    };
    const first = await turn(a.token, 'one');
    store.finish(first, { text: 'first reply' });
    const firstVersion = store.conversation('room').head!;
    await request(b.token, 'POST', '/v1/bark/seen', { id: firstVersion });
    await sender.flush(store.epoch, () => '顾守');
    expect(push).not.toHaveBeenCalled();
    await drain();
    expect(push).toHaveBeenCalledExactlyOnceWith('device-key-A', {
      id: firstVersion, title: '顾守', body: 'first reply', url: 'polaris://conversation?id=room&epoch=' + store.epoch,
    });
    push.mockClear();
    store.finish(await turn(b.token, 'two'), { text: 'second reply' });
    await request(b.token, 'POST', '/v1/bark/seen', { id: store.conversation('room').head });
    store.finish(await turn(a.token, 'error'), { error: 'generation_failed' });
    await drain();
    expect(push).not.toHaveBeenCalled();

    const rule: ScheduleRule = { id: 'daily', name: '早安', prompt: 'hello', enabled: true, createdAt: 100,
      schedule: { kind: 'interval', everyMinutes: 60 }, timeZone: 'Asia/Shanghai', conversationId: 'room' };
    const old = { ...rule, id: 'old' };
    const owner = store.collaborator().config.id;
    store.updateWorkspace({ epoch: store.epoch, versions: {}, values: { triggerRules: legacyRuleRows([old], owner, [], 1000) } });
    store.updateWorkspace({ epoch: store.epoch, versions: store.workspace.view().versions, values: {
      triggerRules: legacyRuleRows([old,rule], owner, [], 1000),
    } }, false, b.deviceId);
    expect(store.bark.owner(rule.id)).toBe(b.deviceId);
    expect(store.bark.owner(old.id)).toBeUndefined();
    expect((await request(a.token, 'PUT', '/v1/bark/rules/daily', { enabled: true })).statusCode).toBe(409);
    expect((await request(a.token, 'PUT', '/v1/bark/rules/old', { enabled: true })).statusCode).toBe(204);
    for (const item of [rule, old]) {
      deliverRule(store, item, 'slot', owner);
      store.finish(store.claim()!, { text: item.id });
      await drain();
    }
    expect(push.mock.calls.map(([k, m]) => [k, m.body])).toEqual([['device-key-B','daily'], ['device-key-A','old']]);

    push.mockClear();
    store.finish(await turn(a.token, 'retry delivery'), { text: 'saved first' });
    push.mockRejectedValueOnce(Error('transient'));
    await drain();
    expect(store.db.prepare('SELECT attempts FROM bark_jobs').get()?.attempts).toBe(1);
    await drain();
    expect(push.mock.calls[0]).toEqual(push.mock.calls[1]);
    push.mockClear();
    store.finish(await turn(b.token, 'disable delivery'), { text: 'private' });
    await request(b.token, 'PUT', '/v1/bark', { key: null });
    await drain();
    expect(push).not.toHaveBeenCalled();
    store.revoke(a.deviceId);
    expect(store.bark.owner(old.id)).toBeUndefined();
  } finally { await api.close(); store.db.close(); }
});

test('uses the official JSON POST endpoint and checks the Bark response', async () => {
  const http = vi.fn().mockResolvedValueOnce(Response.json({ code: 200 })).mockResolvedValueOnce(Response.json({ code: 400 }));
  vi.stubGlobal('fetch', http);
  await sendBark('device-key', { title: '北极星', body: 'hello' });
  expect(http.mock.calls[0][0]).toBe('https://api.day.app/push');
  expect(JSON.parse(http.mock.calls[0][1].body)).toEqual({ title:'北极星', body:'hello', device_key:'device-key' });
  await expect(sendBark('device-key', { title: '北极星', body: 'hello' })).rejects.toThrow('bark_delivery_failed');
});
