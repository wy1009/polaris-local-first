import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { once } from 'node:events';
import Fastify from 'fastify';
import { chromium } from 'playwright';

// Independent browser profiles, actual HTTP/SSE and on-disk processes. All inputs are synthetic.
const root = await mkdtemp(join(tmpdir(), 'polaris-device-check-'));
const admin = randomBytes(32).toString('hex'),
  children = [],
  contexts = [];
const provider = Fastify();
let browser;
async function spin(check) {
  let last;
  for (let n = 0; n < 160; n++) {
    try {
      const v = await check();
      if (v) return v;
    } catch (e) {
      last = e;
    }
    await wait(150);
  }
  throw last || Error('condition timed out');
}
async function start(command, args, env) {
  const p = spawn(command, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(p);
  p.stdout.on('data', () => {});
  p.stderr.on('data', (s) => {
    if (process.env.POLARIS_CHECK_DEBUG) process.stderr.write(s);
  });
  return p;
}
const port = () =>
  new Promise((resolve, reject) =>
    import('node:net').then(({ createServer }) => {
      const srv = createServer();
      srv.on('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        let p = srv.address().port;
        srv.close(() => resolve(p));
      });
    }),
  );
async function request(base, path, token, body, method) {
  const r = await fetch(base + path, {
    method: method || (body === undefined ? 'GET' : 'POST'),
    headers: {
      ...(token ? { authorization: 'Bearer ' + token } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!r.ok) throw Error(path + ' ' + r.status + ' ' + (await r.text()));
  return r.json();
}
try {
  provider.post('/v1/chat/completions', async (req, reply) => {
    const msg = req.body.messages.filter((m) => m.role === 'user').at(-1)?.content;
    const content = 'Confirmed ' + (typeof msg === 'string' ? msg : 'attachment');
    reply.hijack();
    reply.raw.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const part of ['Confirmed ', content.slice(10)]) {
      reply.raw.write(
        'data: ' +
          JSON.stringify({
            id: 'f',
            object: 'chat.completion.chunk',
            created: 1,
            model: 'fixture',
            choices: [{ index: 0, delta: { content: part }, finish_reason: null }],
          }) +
          '\n\n',
      );
      await wait(150);
    }
    reply.raw.end(
      'data: ' +
        JSON.stringify({
          id: 'f',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'fixture',
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        }) +
        '\n\ndata: [DONE]\n\n',
    );
  });
  const model = await provider.listen({ host: '127.0.0.1', port: 0 }),
    uiPort = await port(),
    ui = 'http://127.0.0.1:' + uiPort;
  async function server(name) {
    const p = await port();
    const url = 'http://127.0.0.1:' + p;
    await start(process.execPath, ['server-dist/server/selfhost/server.js'], {
      POLARIS_STATE_DIR: join(root, name),
      POLARIS_PORT: String(p),
      POLARIS_ADMIN_TOKEN: admin,
      POLARIS_MODEL_API_KEY: 'fixture',
      POLARIS_MODEL_BASE_URL: model + '/v1',
      POLARIS_MODEL_ID: 'fixture',
      POLARIS_CLIENT_ORIGINS: ui,
    });
    await spin(async () => (await fetch(url + '/health')).ok);
    return url;
  }
  const vps = await server('one');
  await start(
    process.execPath,
    [
      'node_modules/vite/bin/vite.js',
      'preview',
      '--host',
      '127.0.0.1',
      '--port',
      String(uiPort),
      '--strictPort',
    ],
    {},
  );
  await spin(async () => (await fetch(ui)).ok);
  browser = await chromium.launch({
    headless: true,
    ...(process.env.POLARIS_CHROMIUM ? { executablePath: process.env.POLARIS_CHROMIUM } : {}),
  });
  async function device(width) {
    const ctx = await browser.newContext({ viewport: { width, height: 850 } });
    contexts.push(ctx);
    const page = await ctx.newPage();
    page.setDefaultTimeout(12000);
    await page.goto(ui + '/?server');
    await page.getByLabel('服务地址').fill(vps);
    await page.getByLabel('一次性配对码').fill((await request(vps, '/v1/pair-codes', admin, {})).code);
    await page.getByRole('button', { name: '配对设备' }).click();
    return { ctx, page };
  }
  const a = await device(400),
    b = await device(1100);
  await a.page.getByRole('button', { name: '会话', exact: true }).click();
  await a.page.getByRole('button', { name: /新建对话/ }).click();
  await a.page.getByRole('textbox', { name: '消息' }).fill('first fixture');
  const fileData = Buffer.alloc(44 + 8000, 128);
  fileData.write('RIFF');
  fileData.writeUInt32LE(fileData.length - 8, 4);
  fileData.write('WAVEfmt ', 8);
  fileData.writeUInt32LE(16, 16);
  fileData.writeUInt16LE(1, 20);
  fileData.writeUInt16LE(1, 22);
  fileData.writeUInt32LE(8000, 24);
  fileData.writeUInt32LE(8000, 28);
  fileData.writeUInt16LE(1, 32);
  fileData.writeUInt16LE(8, 34);
  fileData.write('data', 36);
  fileData.writeUInt32LE(8000, 40);
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jKZkAAAAASUVORK5CYII=',
    'base64',
  );
  await a.page.locator('.remote-compose input[type=file]').setInputFiles([
    { name: 'sample.wav', mimeType: 'audio/wav', buffer: fileData },
    { name: 'pixel.png', mimeType: 'image/png', buffer: png },
  ]);
  await a.page.getByRole('button', { name: '发送', exact: true }).click();
  await b.page.locator('article.assistant p').filter({ hasText: 'Confirmed first fixture' }).waitFor();
  const attachment = b.page.locator('audio');
  await attachment.waitFor();
  await spin(() => attachment.evaluate((a) => a.duration === 1));
  await spin(() => b.page.getByAltText('pixel.png').evaluate((img) => img.naturalWidth === 1));
  assert.deepEqual(
    Buffer.from(
      await attachment.evaluate(async (a) => [...new Uint8Array(await (await fetch(a.src)).arrayBuffer())]),
    ),
    fileData,
  );
  const localDevice = await b.page.evaluate(() =>
    JSON.parse(sessionStorage.getItem('polaris.selfhost.device.v1')),
  );
  const snapshot = await request(vps, '/v1/snapshot', localDevice.token);
  const cid = snapshot.conversations[0].conversationId;
  await a.ctx.setOffline(true);
  await a.page.getByRole('textbox', { name: '消息' }).fill('offline fixture');
  await a.page.getByRole('button', { name: '发送', exact: true }).click();
  await a.page.getByText(/待提交 · offline fixture/).waitFor();
  await a.ctx.setOffline(false);
  await b.page.locator('article.assistant p').filter({ hasText: 'Confirmed offline fixture' }).waitFor();
  assert.equal(await b.page.locator('article.user p').filter({ hasText: 'offline fixture' }).count(), 1);
  await b.page.locator('article.user').first().getByRole('button', { name: '编辑' }).click();
  await b.page.getByRole('textbox', { name: '消息' }).fill('revised fixture');
  await b.page.getByRole('button', { name: '保存并重新生成' }).click();
  await a.page.locator('article.assistant p').filter({ hasText: 'Confirmed revised fixture' }).waitFor();
  const old = snapshot.conversations[0].branchId;
  await b.page.getByLabel('对话分支').selectOption(old);
  await a.page.locator('article.assistant p').filter({ hasText: 'Confirmed offline fixture' }).waitFor();
  const job = await request(vps, '/v1/backups', localDevice.token, {});
  await spin(async () => {
    const j = await request(vps, '/v1/backups/' + job.id, localDevice.token);
    if (j.status === 'failed') throw Error(j.error);
    return j.status === 'ready';
  });
  const archive = Buffer.from(
    await (
      await fetch(vps + '/v1/backups/' + job.id + '/file', {
        headers: { authorization: 'Bearer ' + localDevice.token },
      })
    ).arrayBuffer(),
  );
  const restored = await server('fresh');
  const pair = async (url) =>
    request(url, '/v1/pair', null, { code: (await request(url, '/v1/pair-codes', admin, {})).code });
  const d = await pair(restored),
    aid = randomUUID(),
    sha256 = createHash('sha256').update(archive).digest('hex');
  const { partSize } = await request(restored, '/v1/uploads', d.token, {
    id: aid,
    size: archive.length,
    sha256,
    mime: 'application/zip',
    name: 'restore.zip',
  });
  for (let i = 0; i < archive.length; i += partSize)
    assert.equal(
      (
        await fetch(restored + '/v1/uploads/' + aid + '/parts/' + i / partSize, {
          method: 'PUT',
          headers: { authorization: 'Bearer ' + d.token, 'content-type': 'application/octet-stream' },
          body: archive.subarray(i, i + partSize),
        })
      ).status,
      200,
    );
  await request(restored, '/v1/uploads/' + aid + '/complete', d.token, {});
  const restore = await request(restored, '/v1/restores', d.token, { assetId: aid });
  await spin(async () => {
    const s = await request(restored, '/v1/restores/' + restore.id, d.token);
    if (s.status === 'failed') throw Error(s.error);
    return s.status === 'ready';
  });
  await request(restored, '/v1/restores/' + restore.id + '/activate', admin, { epoch: d.epoch, cursor: 0 });
  await spin(
    async () =>
      (await fetch(restored + '/v1/snapshot', { headers: { authorization: 'Bearer ' + d.token } })).status ===
      401,
  );
  const fresh = await pair(restored),
    tree = await request(restored, '/v1/conversations/' + cid + '/messages', fresh.token);
  assert.equal(tree.branches.length, 2);
  assert.equal(tree.messages.at(-1).text, 'Confirmed offline fixture');
  const a1 = tree.messages[0].assets[0];
  const bytes = await fetch(restored + '/v1/assets/' + a1.id, {
    headers: { authorization: 'Bearer ' + fresh.token, range: 'bytes=2-6' },
  });
  assert.equal(bytes.status, 206);
  assert.deepEqual(Buffer.from(await bytes.arrayBuffer()), fileData.subarray(2, 7));
  await request(restored, '/v1/commands', fresh.token, {
    type: 'message.send',
    epoch: fresh.epoch,
    opId: randomUUID(),
    conversationId: cid,
    branchId: tree.branchId,
    expectedHead: tree.head,
    payload: { messageId: randomUUID(), text: 'after restore' },
  });
  await spin(
    async () =>
      (await request(restored, '/v1/conversations/' + cid + '/messages', fresh.token)).messages.at(-1)
        ?.text === 'Confirmed after restore',
  );
  console.log(
    'PASS two browser clients, SSE, offline outbox, edit and branch, original audio, server backup, fresh restore, revocation and continued chat',
  );
} finally {
  for (const ctx of contexts) await ctx.close();
  await browser?.close();
  for (const p of children) {
    if (p.exitCode === null && p.signalCode === null) {
      const exit = once(p, 'exit');
      p.kill('SIGTERM');
      await Promise.race([exit, wait(2500)]);
      if (p.exitCode === null && p.signalCode === null) p.kill('SIGKILL');
    }
  }
  await provider.close();
  await rm(root, { recursive: true, force: true });
}
