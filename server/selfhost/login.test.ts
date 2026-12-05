import Fastify from 'fastify';
import { randomBytes } from 'node:crypto';
import { expect, test } from 'vitest';
import { createApi } from './http.js';
import { WorkspaceLogin } from './login.js';
import { Store } from './store.js';

test('the gateway password opens independently revocable clients and each dashboard handoff checks it again', async () => {
  const gateway = Fastify();
  let password = 'synthetic:口令';
  let healthy = true;
  gateway.post('/__serein/polaris-session', (req, reply) => {
    if (!healthy) return reply.code(503).send();
    if (req.headers.authorization !== 'Basic ' + Buffer.from('aru:' + password).toString('base64'))
      return reply.code(401).send();
    return { ticket: randomBytes(32).toString('base64url') };
  });
  const internal = await gateway.listen({ host: '127.0.0.1', port: 0 });
  const dashboard = 'https://dashboard.example/__serein/';
  const store = new Store(':memory:');
  const api = createApi(store, 'admin', () => {}, { login: new WorkspaceLogin(dashboard, 'aru', internal) });
  const post = (url: string, value?: string, token?: string) =>
    api.inject({
      method: 'POST',
      url,
      payload: value ? { password: value } : undefined,
      headers: token ? { authorization: 'Bearer ' + token } : {},
    });
  try {
    expect((await post('/v1/login', 'incorrect')).statusCode).toBe(401);
    healthy = false;
    expect((await post('/v1/login', password)).statusCode).toBe(503);
    healthy = true;
    const a = (await post('/v1/login', password)).json(),
      b = (await post('/v1/login', password)).json();
    expect(a.token).toBeTruthy();
    expect(a.token).not.toEqual(b.token);
    expect(a).toMatchObject({ dashboard, gatewayUser: 'aru' });
    for (const url of ['/v1/pair-codes', '/v1/pair']) {
      expect((await post(url)).statusCode).toBe(404);
      expect((await post(url, undefined, a.token)).statusCode).toBe(404);
    }
    expect((await post('/v1/login-password', 'another', a.token)).statusCode).toBe(404);
    expect((await post('/v1/serein/session', password)).statusCode).toBe(401);
    expect((await post('/v1/serein/session', 'wrong', a.token)).statusCode).toBe(401);
    expect((await post('/v1/serein/session', password, a.token)).json().url).toMatch(
      /^https:\/\/dashboard\.example\/__serein\/polaris-open\/[\w-]{43}$/,
    );
    store.workspace.setDeviceAccess(a.deviceId, true);
    expect((await post('/v1/logout', undefined, a.token)).statusCode).toBe(204);
    expect(store.authenticated(a.token)).toBe(false);
    expect(store.workspace.deviceAccess(a.deviceId)).toBe(false);
    expect(store.authenticated(b.token)).toBe(true);
    password = 'rotated password';
    for (let i = 0; i < 8; i++) expect((await post('/v1/login', 'synthetic:口令')).statusCode).toBe(401);
    expect((await post('/v1/login', password)).statusCode).toBe(429);
  } finally {
    await api.close();
    await gateway.close();
    store.db.close();
  }
});
