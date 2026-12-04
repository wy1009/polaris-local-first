import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { createApi } from './http.js';
import { WorkspaceLogin } from './login.js';
import { Store } from './store.js';

test('password login persists outside the chat database and issues independently revocable sessions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'polaris-login-'));
  const file = join(root, 'login');
  const admin = 'only-for-this-test';
  const store = new Store(':memory:');
  const api = createApi(store, admin, () => {}, { login: new WorkspaceLogin(file) });
  const post = (url: string, password?: string, token?: string) => api.inject({
    method: 'POST', url, payload: password ? { password } : undefined,
    headers: token ? { authorization: 'Bearer ' + token } : {},
  });
  try {
    const password = 'only this test workspace';
    expect((await post('/v1/login', password)).statusCode).toBe(503);
    expect((await post('/v1/login-password', password)).statusCode).toBe(401);
    expect((await post('/v1/login-password', password, admin)).statusCode).toBe(204);
    expect(await readFile(file, 'utf8')).not.toContain(password);
    await new WorkspaceLogin(file).verify(password, 'second-process');
    expect((await post('/v1/login', 'incorrect')).statusCode).toBe(401);
    const a = (await post('/v1/login', password)).json(), b = (await post('/v1/login', password)).json();
    expect(a.token).toBeTruthy();
    expect(a.token).not.toEqual(b.token);
    expect((await post('/v1/login-password', 'unauthorized replacement', a.token)).statusCode).toBe(401);
    store.workspace.setDeviceAccess(a.deviceId, true);
    expect((await post('/v1/logout', undefined, a.token)).statusCode).toBe(204);
    expect(store.authenticated(a.token)).toBe(false);
    expect(store.workspace.deviceAccess(a.deviceId)).toBe(false);
    expect(store.authenticated(b.token)).toBe(true);
    expect((await post('/v1/login-password', 'replacement password', admin)).statusCode).toBe(204);
    for (let i = 0; i < 8; i++) expect((await post('/v1/login', password)).statusCode).toBe(401);
    expect((await post('/v1/login', password)).statusCode).toBe(429);
  } finally {
    await api.close();
    store.db.close();
    await rm(root, { recursive: true, force: true });
  }
});
