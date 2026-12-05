import { expect, it, vi } from 'vitest';
import JSZip from 'jszip';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createApi } from './http.js';
import { Store } from './store.js';
import { unseal } from './sealed.js';
import type { WorkspaceView } from '../../shared/protocol/workspace.js';

const apiKey = 'fixture-workspace-api-key';
const route = {
  id: 'one',
  name: '服务器线路',
  protocol: 'openai-completions',
  baseUrl: 'https://example.com/v1',
  path: '/chat/completions',
  model: 'test',
  apiKey,
};

it('syncs two clients, keeps secrets bound to their destinations and commits concurrent changes atomically', async () => {
  const db = new Store(':memory:');
  const app = createApi(db, 'admin', () => {});
  const deviceHeaders = () => ({ authorization: 'Bearer ' + db.issueDevice().token });
  const one = deviceHeaders(),
    two = deviceHeaders();
  const put = (headers: typeof one, payload: object) =>
    app.inject({ method: 'PUT', url: '/v1/settings', headers, payload: { epoch: db.epoch, ...payload } });
  try {
    expect((await app.inject({ url: '/v1/settings' })).statusCode).toBe(401);
    const result = await put(one, {
      versions: {},
      values: {
        providers: [route, { ...route, id: 'two', apiKey: 'other-fixture' }],
        activeProviderId: route.id,
        mcpServers: [
          { id: 'tool', url: 'https://example.com', headers: [{ key: 'X-Application', value: apiKey }] },
        ],
        memoryVectorRetrieval: { baseUrl: route.baseUrl, apiKey },
        webdav: { endpoint: 'https://example.com/dav', username: 'user', password: apiKey },
      },
    });
    expect(result.statusCode).toBe(200);
    expect(result.body).not.toContain(apiKey);
    const first = (await app.inject({ url: '/v1/settings', headers: two })).json<WorkspaceView>();
    expect(first.configured).toMatchObject({
      providers: ['/one/apiKey', '/two/apiKey'],
      webdav: ['/password'],
      mcpServers: ['/tool/headers'],
    });
    expect((await app.inject({ url: '/v1/settings?known=' + first.revision, headers: two })).statusCode).toBe(
      204,
    );
    const access = (headers: typeof one, enabled: boolean, admin?: string) =>
      app.inject({
        method: 'POST',
        url: '/v1/settings/device-credentials',
        headers: { ...headers, ...(admin && { 'x-polaris-admin': admin }) },
        payload: { enabled },
      });
    expect((await access(two, true)).statusCode).toBe(403);
    expect((await access(two, true, 'admin')).json().values.webdav.password).toBe(apiKey);
    expect(
      (await app.inject({ url: '/v1/settings?known=' + first.revision, headers: two })).json().values
        .mcpServers[0].headers[0].value,
    ).toBe(apiKey);
    expect((await app.inject({ url: '/v1/settings', headers: one })).body).not.toContain(apiKey);
    const next = await put(two, {
      versions: first.versions,
      values: {
        providers: [
          { ...route, id: 'two', baseUrl: 'https://different.example', apiKey: 'other-fixture' },
          { ...route, model: 'updated', apiKey: '' },
        ],
        memoryVectorRetrieval: { baseUrl: route.baseUrl, model: 'new-vector' },
      },
    });
    expect(next.statusCode).toBe(200);
    expect(db.workspace.value('providers')).toEqual([
      expect.objectContaining({ id: 'two', apiKey: '' }),
      expect.objectContaining({ id: 'one', model: 'updated', apiKey }),
    ]);
    expect(db.workspace.value('memoryVectorRetrieval')).toMatchObject({ apiKey });
    expect((await access(two, false)).body).not.toContain(apiKey);
    const stale = await put(one, {
      versions: first.versions,
      values: { appLanguage: 'en', providers: [route] },
    });
    expect(stale.statusCode).toBe(409);
    expect(db.workspace.value('appLanguage')).toBeUndefined();
    const cleared = await put(one, {
      versions: next.json().versions,
      values: { providers: next.json().values.providers },
      clear: { providers: ['/one/apiKey'] },
    });
    expect(cleared.json().configured.providers).toBeUndefined();
    expect((await put(one, { epoch: 'old', versions: {}, values: {} })).statusCode).toBe(409);
  } finally {
    await app.close();
    db.db.close();
  }
});

it('imports native settings and restores both credential-free and administrator-encrypted backups', async () => {
  const root = mkdtempSync(join(tmpdir(), 'polaris-workspace-'));
  const template = join(root, 'template.sqlite');
  new Store(template).db.close();
  const native = new JSZip();
  const stores = {
    runtime: 'stores/runtime.json',
    space: 'stores/space.json',
    chat: 'stores/chat.json',
    persona: 'stores/persona.json',
  };
  native.file(
    'manifest.json',
    JSON.stringify({
      format: 'polaris-export',
      version: 1,
      stores,
      assets: { index: 'assets/index.json', count: 0 },
    }),
  );
  native.file('assets/index.json', '[]');
  native.file('export-report.json', '{"issues":[]}');
  native.file(
    stores.runtime,
    JSON.stringify({
      providers: [route],
      activeProviderId: 'one',
      taskModeEnabled: true,
      voiceGeneration: { apiKey, enabled: true },
    }),
  );
  native.file(stores.space, JSON.stringify({ appLanguage: 'en' }));
  native.file(stores.chat, '{"conversations":[]}');
  native.file(stores.persona, '{"personas":[]}');
  const src = join(root, 'native.zip'),
    active = join(root, 'active');
  writeFileSync(src, await native.generateAsync({ type: 'nodebuffer' }));
  function python(script: string, ...args: string[]) {
    const result = spawnSync('python3', ['server/selfhost/ops/' + script, ...args], {
      encoding: 'utf8',
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
    });
    expect(result.status, result.stderr).toBe(0);
  }
  try {
    python('import_polaris.py', src, active, template);
    const db = new Store(join(active, 'chat.sqlite'));
    expect(db.workspace.value('providers')).toEqual([route]);
    expect(db.workspace.view().values.taskModeEnabled).toBe(true);
    expect(readFileSync(join(active, 'imports/runtime.json'), 'utf8')).not.toContain(apiKey);
    const app = createApi(db, 'fixture-admin', () => {}, {
      backup: { root: active, base: root, memory: 'none', activate: () => {} },
    });
    try {
      const headers = { authorization: 'Bearer ' + db.issueDevice().token };
      const start = (payload: object, admin?: string) =>
        app.inject({
          method: 'POST',
          url: '/v1/backups',
          headers: { ...headers, ...(admin && { 'x-polaris-admin': admin }) },
          payload,
        });
      const deviceId = db.deviceForToken(headers.authorization.slice(7))!;
      db.workspace.setDeviceAccess(deviceId, true);
      const password = 'fixture-archive-password';
      expect((await start({ includeCredentials: true }, 'fixture-admin')).statusCode).toBe(422);
      expect((await start({ includeCredentials: true, password })).statusCode).toBe(403);
      for (const includeCredentials of [false, true]) {
        const job = (
          await start(includeCredentials ? { includeCredentials, password } : {}, 'fixture-admin')
        ).json();
        await vi.waitFor(
          async () =>
            expect((await app.inject({ url: '/v1/backups/' + job.id, headers })).json().status).toBe('ready'),
          { timeout: 10000 },
        );
        const file = await app.inject({ url: '/v1/backups/' + job.id + '/file', headers });
        expect(file.statusCode).toBe(200);
        const zip = join(root, 'export-' + includeCredentials + '.zip');
        if (includeCredentials) {
          const sealed = zip + '.pbackup';
          writeFileSync(sealed, file.rawPayload);
          expect(file.rawPayload.includes(Buffer.from(apiKey))).toBe(false);
          await unseal(sealed, zip, password);
        } else {
          writeFileSync(zip, file.rawPayload);
          const archive = await JSZip.loadAsync(file.rawPayload);
          for (const item of Object.values(archive.files))
            expect((await item.async('nodebuffer')).includes(Buffer.from(apiKey))).toBe(false);
        }
        const target = join(root, 'restore-' + includeCredentials);
        python('archive.py', 'restore', zip, target, template);
        const restored = new Store(join(target, 'chat.sqlite'));
        try {
          expect(restored.workspace.value('appLanguage')).toBe('en');
          expect(restored.workspace.deviceAccess(deviceId)).toBe(false);
          expect(restored.workspace.value('providers')).toEqual([
            { ...route, apiKey: includeCredentials ? apiKey : '' },
          ]);
        } finally {
          restored.db.close();
        }
      }
    } finally {
      await app.close();
      db.db.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

it('keeps the active screen per device while sharing its editable documents', () => {
  const store=new Store(':memory:');
  try {
    const write=(id:string,world:string)=>store.updateWorkspace({epoch:store.epoch,versions:{},values:{activeWorld:world}},false,id);
    write('phone','chat');
    write('mac','collection');
    store.updateWorkspace({epoch:store.epoch,versions:{},values:{workspaceReferenceDocs:[{id:'doc',content:'shared'}]}},false,'phone');
    expect(store.workspace.view(false,'phone').values.activeWorld).toBe('chat');
    expect(store.workspace.view(false,'mac').values).toMatchObject({activeWorld:'collection',workspaceReferenceDocs:[{id:'doc',content:'shared'}]});
  } finally {store.db.close();}
});

it('preserves initial starter content when multiple devices hydrate the same empty workspace', () => {
  const store = new Store(':memory:');
  const starter = (at: number) => ({
    cards: [{ id: 'card', title: 'Lighthouse', code: '<h1>Hello</h1>', createdAt: at, updatedAt: at }],
    roomProjects: [{ id: 'project', title: 'Workbench', createdAt: at, updatedAt: at }],
    projectFiles: [{ id: 'file', content: 'First file', projectId: 'project', createdAt: at, updatedAt: at }],
  });
  const write = (values: ReturnType<typeof starter>) =>
    store.updateWorkspace({ epoch: store.epoch, versions: {}, values });
  try {
    const original = write(starter(20));
    const second = write(starter(30));
    expect(second.versions).toEqual(original.versions);
    expect(second.values).toMatchObject(starter(20));

    const changed = starter(30);
    changed.projectFiles[0].content = 'Edited on another device';
    expect(() => write(changed)).toThrow();
    expect(store.workspace.value('projectFiles')).toEqual(starter(20).projectFiles);
  } finally {
    store.db.close();
  }
});
