import Fastify from 'fastify';
import { resolve } from 'node:path';
import { expect, test } from 'vitest';
import { createApi } from './http.js';
import { WorkspaceLogin } from './login.js';
import { Store } from './store.js';

test('page, script and file authorization use the same Polaris workspace credentials', async () => {
  const identity = Fastify();
  const basic = 'Basic ' + Buffer.from('example:test:password').toString('base64');
  identity.post('/__serein/polaris-session', async (req, reply) =>
    req.headers.authorization === basic ? { ticket: 'x'.repeat(43) } : reply.code(401).send());
  const url = await identity.listen({ host: '127.0.0.1', port: 0 });
  const store = new Store(':memory:');
  const api = createApi(store, 'test-admin', () => {}, {
    login: new WorkspaceLogin(url, 'example'),
    downloadPageDir: resolve('tools/client-downloads'),
  });
  try {
    for (const path of ['/downloads/', '/downloads/app.js', '/downloads/authorize']) {
      const denied = await api.inject({ url: path, headers: { cookie: 'old_session=example' } });
      expect(denied.statusCode).toBe(401);
      expect(denied.headers['www-authenticate']).toContain('Polaris downloads');
    }
    const get = (path: string, auth: string) => api.inject({ url: path, headers: { authorization: auth } });
    expect((await get('/downloads/', 'Basic ' + Buffer.from('example:wrong').toString('base64'))).statusCode).toBe(401);
    expect((await get('/downloads/', basic)).body).toContain('同步最新安装包');
    expect((await get('/downloads/app.js', basic)).headers['content-type']).toContain('javascript');
    expect((await get('/downloads/authorize', basic)).statusCode).toBe(204);
    expect(store.db.prepare('SELECT count(*) AS n FROM devices').get()?.n).toBe(0);

    const device = store.issueDevice();
    expect((await get('/downloads/authorize', 'Bearer ' + device.token)).statusCode).toBe(204);
    store.revoke(device.deviceId);
    expect((await get('/downloads/authorize', 'Bearer ' + device.token)).statusCode).toBe(401);
  } finally {
    await api.close();
    await identity.close();
    store.db.close();
  }
});

test('downloads reuse a verified 30-day browser session without opening the API or creating devices', async () => {
  const identity = Fastify();
  const cookie = '__Secure-aru_web=' + 'A'.repeat(43);
  let status = 204;
  const checked: string[] = [];
  identity.get('/check', async (req, reply) => {
    checked.push(req.headers.cookie ?? '');
    expect(req.headers.authorization).toBeUndefined();
    expect(req.headers['x-forwarded-proto']).toBe('https');
    return reply.code(req.headers.cookie === cookie ? status : 401).send();
  });
  identity.post('/__serein/polaris-session', async (_req, reply) => reply.code(401).send());
  const url = await identity.listen({ host: '127.0.0.1', port: 0 });
  const store = new Store(':memory:');
  const api = createApi(store, 'test-admin', () => {}, {
    login: new WorkspaceLogin(url, 'aru', url, url + '/check'),
    downloadPageDir: resolve('tools/client-downloads'),
  });
  const get = (path: string, headers = {}) => api.inject({ url: path, headers: { accept: 'text/html', 'x-forwarded-proto': 'https', ...headers } });
  try {
    expect((await get('/downloads/')).headers.location).toBe('/aru-backup/polaris-download-login');
    expect((await get('/downloads/?session=1')).statusCode).toBe(401);
    expect((await get('/downloads/?session=1', { cookie })).headers.location).toBe('./');
    expect((await get('/downloads/', { cookie })).statusCode).toBe(200);
    expect((await get('/downloads/app.js', { cookie })).statusCode).toBe(200);
    expect((await get('/downloads/authorize', { cookie: cookie + '; unrelated=private' })).statusCode).toBe(204);
    expect((await get('/downloads/authorize', { cookie, authorization: 'Bearer invalid' })).statusCode).toBe(401);
    expect((await get('/downloads/authorize', { cookie, authorization: 'Basic aW52YWxpZA==' })).statusCode).toBe(401);
    expect((await get('/downloads/authorize', { cookie, 'x-forwarded-proto': 'http' })).statusCode).toBe(401);
    expect((await get('/v1/snapshot', { cookie })).statusCode).toBe(401);
    expect((await get('/logs', { cookie })).statusCode).toBe(401);
    expect(checked).toEqual([cookie, cookie, cookie, cookie]);
    status = 401;
    expect((await get('/downloads/authorize', { cookie })).statusCode).toBe(401);
    expect((await get('/downloads/', { cookie })).statusCode).toBe(303);
    status = 503;
    expect((await get('/downloads/authorize', { cookie })).statusCode).toBe(503);
    expect(store.db.prepare('SELECT count(*) AS n FROM devices').get()?.n).toBe(0);
  } finally {
    await api.close();
    await identity.close();
    store.db.close();
  }
});
