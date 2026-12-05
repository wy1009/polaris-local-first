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
