import assert from 'node:assert/strict';
import { gatewayFixture } from './serein-web-fixture.mjs';
import { spawn } from 'node:child_process';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import Fastify from 'fastify';
import JSZip from 'jszip';
import { chromium } from 'playwright';

// Independent browser profiles, actual HTTP/SSE and on-disk processes. All inputs are synthetic.
const root = await mkdtemp(join(tmpdir(), 'polaris-device-check-'));
const admin = randomBytes(32).toString('hex'),
  children = [],
  contexts = [];
const provider = Fastify();
let browser;
const password = randomUUID();
const gateway = await gatewayFixture(password);
async function spin(check) {
  let last;
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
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
async function runCheck() {
  const systemPrompts = [];
  const userInputs = [];
  const histories = [];
  const beforeFirstText = Promise.withResolvers();
  const afterFirstText = Promise.withResolvers();
  const modelBodyOptions = [];
  const customBody = '{\n  "fixture_option": "from-phone"\n}';
  let savedRouteUsed = false;
  provider.post('/v1/chat/completions', async (req, reply) => {
    if (req.body.model === 'saved-model' && req.headers.authorization === 'Bearer rotated-fixture-key')
      savedRouteUsed = true;
    modelBodyOptions.push(req.body.fixture_option);
    systemPrompts.push(req.body.messages.find((message) => message.role === 'system')?.content);
    const msg = req.body.messages.filter((m) => m.role === 'user').at(-1)?.content;
    userInputs.push(msg);
    histories.push(req.body.messages);
    const firstResponse = histories.length === 1;
    if (firstResponse) await beforeFirstText.promise;
    const answer = 'Confirmed ' + (typeof msg === 'string' ? msg.replace(/^<([^\n]*)>/, '$1') : 'attachment');
    const content = process.argv.includes('--chat-back')
      ? answer + '\n\n| Code | Value |\n| --- | --- |\n| example | ' + '0123456789'.repeat(25) + ' |'
      : answer;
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
      if (firstResponse && part === 'Confirmed ') await afterFirstText.promise;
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
      POLARIS_SEREIN_WEB_URL: gateway.url,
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
  const initialPrompt = 'fixture instructions for {{user}}';
  const revisedPrompt = 'updated instructions for {{user}}';
  const fixtureDb = () => new DatabaseSync(join(root, 'one', 'chat.sqlite'));
  const seed = fixtureDb();
  try {
    seed.prepare("INSERT INTO imported_meta VALUES ('persona','test-collaborator',?)").run(
      JSON.stringify({ name: '测试协作者', userName: '测试称呼', messageTemplate: '<{{message}}>' }),
    );
    seed.prepare("INSERT INTO settings VALUES ('persona',?)").run(initialPrompt);
    seed.prepare("INSERT INTO settings VALUES ('collaboratorOverrides',?)").run(JSON.stringify({
      deepDefinition: { hardBoundary: 'generated-only boundary fixture' },
      memory: { inheritGlobal: false, crossConversationRecallEnabled: false },
    }));
  } finally {
    seed.close();
  }
  await start(
    process.execPath,
    [
      'node_modules/vite/bin/vite.js',
      ...(process.argv.includes('--native-data') ? [] : ['preview']),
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
  let firstReads = 0;
  let releaseFirstReads;
  const bothRead = new Promise(resolve => { releaseFirstReads = resolve; });
  async function device(width) {
    const ctx = await browser.newContext({ viewport: { width, height: 850 }, hasTouch: width < 800 });
    contexts.push(ctx);
    const page = await ctx.newPage();
    page.setDefaultTimeout(12000);
    // Two fresh devices can both read the empty workspace before either initializes it.
    await page.route(vps + '/v1/settings', async route => {
      const response = await route.fetch();
      if (++firstReads === 2) releaseFirstReads();
      await bothRead;
      await route.fulfill({response});
    }, {times: 1});
    if (process.env.POLARIS_CHECK_DEBUG) page.on('response', async response => {
      if (response.url().includes('/v1/settings') && response.status() >= 400)
        console.error('Fixture settings HTTP', width, response.status(), await response.text().catch(() => ''));
    });
    const desktop = width >= 800;
    await page.goto(desktop ? ui + '/?surface=desktop' : ui);
    await page.getByLabel('服务地址').fill(vps);
    await page.getByLabel('网关密码').fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    return { ctx, page };
  }
  const [a, b] = await Promise.all([device(400), device(1100)]);
  if (process.argv.includes('--native-data')) {
    await (await import('./selfhost-native-data-check.mjs')).nativeDataCheck(a.page, b.page);
    return;
  }
  await b.page.waitForFunction(
    () => !!sessionStorage.getItem('polaris.selfhost.device.v1') && !document.querySelector('.menu-overlay'),
  );
  if (process.argv.includes('--stale-starter')) {
    const page = b.page;
    const device = await page.evaluate(() => JSON.parse(sessionStorage.getItem('polaris.selfhost.device.v1')));
    const settings = () => request(vps, '/v1/settings', device.token);
    await spin(async () => (await settings()).values.roomProjects?.some(row => row.id === 'project-pocket-phone-starter'));
    // Stage a journal written by an older client, without a running app in this tab.
    const blank = ui + '/journal-fixture';
    await page.route(blank, route => route.fulfill({ contentType: 'text/html', body: '<html></html>' }));
    const stage = async substantive => {
      await page.goto(blank);
      const view = await settings();
      const rows = view.values.roomProjects.map(row => row.id !== 'project-pocket-phone-starter' ? row : {
        ...row, updatedAt: row.updatedAt + 100,
        ...(substantive && {title: 'real offline project edit'}),
      });
      const journal = {
        roomProjects: { version: 'previous-version', value: rows },
        voiceGeneration: { version: view.versions.voiceGeneration, value: {
          ...view.values.voiceGeneration, model: substantive ? 'held-change' : 'resumed-fixture',
        } },
      };
      await page.evaluate(({id, journal}) => new Promise((resolve, reject) => {
        const open = indexedDB.open('polaris-server-client-v1');
        open.onerror = reject;
        open.onsuccess = () => {
          const tx = open.result.transaction('device-state', 'readwrite');
          tx.objectStore('device-state').put(journal, [id, 'workspace-edits']);
          tx.oncomplete = () => { open.result.close(); resolve(); };
          tx.onabort = reject;
        };
      }), {id: device.deviceId, journal});
      return view;
    };
    const before = await stage(false);
    await Promise.all([page.goto(ui + '/?surface=desktop'), a.page.reload()]);
    await spin(async () => (await settings()).values.voiceGeneration?.model === 'resumed-fixture');
    assert.deepEqual((await settings()).values.roomProjects, before.values.roomProjects);
    await stage(true);
    const conflict = page.waitForResponse(r => r.url() === vps + '/v1/settings' && r.status() === 409);
    await page.goto(ui + '/?surface=desktop');
    await conflict;
    assert.equal((await settings()).values.voiceGeneration.model, 'resumed-fixture');
    assert.deepEqual((await settings()).values.roomProjects, before.values.roomProjects);
    console.log('PASS two clients reopen, old timestamp-only journal resumes unrelated edits, real project conflicts stay protected');
    return;
  }
  if (process.argv.includes('--credential-fields')) {
    const phone = a.page, desktop = b.page;
    await phone.getByRole('tab', { name: '协作者', exact: true }).click();
    await phone.locator('.topbar-settings-btn').click();
    await desktop.locator('.desktop-sidebar-settings').click();
    for (const page of [phone, desktop]) {
      await page.getByText('语音', { exact: true }).first().click();
    }
    const key = page => page.locator('.toolbox-inline-config input[type=password]');
    const waitVoice = (page, check) => page.waitForResponse(response => {
      if (response.url() !== vps + '/v1/settings' || response.request().method() !== 'PUT' || !response.ok()) return false;
      const value = response.request().postDataJSON().values.voiceGeneration;
      return !!value && check(value);
    });
    const save = async (page, write, check) => {
      const [ack] = await Promise.all([waitVoice(page, check), write()]);
      const view = await ack.json();
      assert.equal(view.values.voiceGeneration.apiKey, '');
      return view;
    };
    await phone.locator('.ps-toggle-sw').click();
    const remoteModel = desktop.getByPlaceholder('例如 tts-1 / gpt-4o-mini-tts');
    await remoteModel.waitFor();
    const fresh = key(phone);
    const baseUrl = phone.getByPlaceholder('例如 https://api.openai.com/v1');
    const path = phone.locator('label').filter({ hasText: /^接口路径$/ }).locator('+ input');
    await baseUrl.fill(model + '/v1');
    await phone.getByPlaceholder('例如 tts-1 / gpt-4o-mini-tts').fill('fixture-voice-model');
    await path.fill('/audio/speech?signature=fixture');
    await save(phone, () => fresh.fill('fixture-first'), voice => voice.apiKey === 'fixture-first');
    await spin(async () => await fresh.inputValue() === 'fixture-first');
    await fresh.press('End');
    await save(phone, () => fresh.pressSequentially('-continued'), voice => voice.apiKey === 'fixture-first-continued');
    assert.equal(await fresh.inputValue(), 'fixture-first-continued');
    const hidden = key(desktop);
    await spin(async () => await hidden.getAttribute('placeholder') === '服务端已保存，输入新值可替换');
    assert.equal(await hidden.inputValue(), '');
    // The other device has a normalized default at the masked signed path.
    // Neither that default nor a blank key can replace the saved values.
    await save(desktop, () => remoteModel.fill('fixture-other-model'), voice => voice.model === 'fixture-other-model');
    const db = fixtureDb();
    const readVoice = () => JSON.parse(db.prepare("SELECT value FROM settings WHERE name IN ('private/voiceGeneration','public/voiceGeneration') ORDER BY name LIMIT 1").get().value);
    try {
      assert.equal(readVoice().apiKey, 'fixture-first-continued');
      assert.equal(readVoice().path, '/audio/speech?signature=fixture');
      await spin(async () => await fresh.inputValue() === '' && await fresh.getAttribute('placeholder') === '服务端已保存，输入新值可替换');
      await save(phone, () => path.fill('/audio/speech'), voice => voice.path === '/audio/speech');
      assert.equal(await hidden.inputValue(), '');
      assert.equal(readVoice().apiKey, '');
      const last = await save(phone, () => fresh.fill('fixture-replacement'), voice => voice.apiKey === 'fixture-replacement');
      // Exercise the preview's real fetch path after the masked acknowledgement.
      const playback = phone.waitForRequest(req => req.method() === 'POST' &&
        (req.url().includes('/api/provider-audio') || req.url().includes('/audio/speech')));
      await phone.route(/\/(?:api\/provider-audio|audio\/speech)(?:\?|$)/, route =>
        route.fulfill({ status: 200, contentType: 'audio/wav', body: Buffer.alloc(44) }));
      await phone.locator('.voice-preview-button').click();
      const request = await playback;
      const header = request.postDataJSON().headers?.Authorization ?? request.headers()['authorization'];
      assert.equal(header, 'Bearer fixture-replacement');
      await spin(async () => await hidden.getAttribute('placeholder') === '服务端已保存，输入新值可替换');
      await desktop.waitForFunction(version => Object.keys(localStorage).some(k =>
        k.startsWith('polaris.workspace.') && k.endsWith('.versions') &&
        JSON.parse(localStorage[k]).voiceGeneration === version), last.versions.voiceGeneration);
      await save(desktop, () => hidden.locator('xpath=following-sibling::button[1]').click(), voice => !voice.apiKey);
      assert.equal(readVoice().apiKey, '');
      await spin(async () => await fresh.inputValue() === '' && await fresh.getAttribute('placeholder') === '填写语音供应商的 API Key');
    } finally { db.close(); }
    await phone.locator('.menu-sheet-back:visible').click();
    await phone.getByText('服务器连接', {exact: true}).click();
    const bark = phone.locator('details').filter({has: phone.getByText(/^Bark 回复通知/)});
    await bark.locator('summary').click();
    const barkKey = bark.locator('input[type=password]');
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    await phone.route('**/v1/bark', async route => {
      if (route.request().method() !== 'PUT') return route.fallback();
      started.resolve();
      await release.promise;
      await route.fulfill({status: 200, contentType: 'application/json', body: '{}'});
    });
    await barkKey.fill('fixture-bark-first');
    await bark.getByRole('button', {name: '保存', exact:true}).click();
    await started.promise;
    await barkKey.fill('fixture-bark-next');
    release.resolve();
    await bark.getByRole('status').filter({hasText:'已保存'}).waitFor();
    assert.equal(await barkKey.inputValue(), 'fixture-bark-next');
    console.log('PASS phone and desktop voice editors, acknowledged typing, signed path preservation, route change, preview, cross-device replace and clear, in-flight Bark replacement');
    return;
  }
  // Open both original settings surfaces from the aggregate room. The server ID has no local persona.
  await b.page.getByRole('button', { name: '协作者设置', exact: true }).click();
  await a.page.getByRole('tab', { name: '协作者', exact: true }).click();
  for (const { page } of [a, b]) {
    await page.getByRole('button', { name: '打开 测试协作者 的信息页' }).click();
    await spin(async () => (await page.getByPlaceholder('比如 旅人、创作者、同伴…').inputValue({timeout: 500})) === '测试称呼');
    assert.equal(await page.getByText('关系、性格与行为边界', { exact: true }).count(), 0);
    await page.getByRole('button', { name: '请求', exact: true }).click();
    await page.getByRole('button', { name: '自定义请求', exact: true }).click();
    const body = page.locator('.request-settings-section textarea').last();
    if (page === a.page) {
      const saveBody = async (value, write = () => body.fill(value)) => {
        const saved = page.waitForResponse(response => {
          if (response.url() !== vps + '/v1/settings' || response.request().method() !== 'PUT' || !response.ok()) return false;
          return response.request().postDataJSON().values.personas?.some(row => row.id === 'test-collaborator' && row.advanced.customBody === value);
        });
        await write();
        const ack = await (await saved).json();
        assert.equal(ack.values.personas.find(row => row.id === 'test-collaborator').advanced.customBody, '');
        // Opening the same editor again also waits for React to apply the save acknowledgement.
        await page.getByRole('button', { name: '生成参数', exact: true }).click();
        await page.getByRole('button', { name: '自定义请求', exact: true }).click();
        assert.equal(await body.inputValue(), value, 'the phone must keep its own input after settings sync');
        return ack;
      };
      await saveBody('{');
      await body.press('End');
      await saveBody('{"fixture_option":"replace-me"}', () => body.pressSequentially('"fixture_option":"replace-me"}'));
      const cleared = await saveBody('');
      assert.ok(!cleared.configured.personas?.includes('/test-collaborator/advanced/customBody'));
      await saveBody(customBody);
    } else {
      await spin(async () => (await body.getAttribute('placeholder')).includes('服务端已保存'));
      assert.equal(await body.inputValue(), '');
    }
    await page.getByRole('button', { name: '生成参数', exact: true }).click();
    assert.equal(await page.getByText('ElevenLabs 音色 ID', { exact: true }).count(), 0);
    await page.getByRole('button', { name: '记忆', exact: true }).click();
    await page.frameLocator('iframe[title="Serein 后台"]').getByRole('button', { name: '条目记忆' }).waitFor();
    if (page === a.page) {
      const original = page.viewportSize();
      for (const width of [440, original.width]) {
        await page.setViewportSize({ ...original, width });
        await spin(async () => {
          const bounds = await page.locator('.serein-dashboard').boundingBox();
          const tabs = await page.locator('.collaborator-info-nav').boundingBox();
          const panel = await page.locator('.collection-shelf-page--info').boundingBox();
          assert.ok(Math.abs(bounds.x) <= 1 && Math.abs(bounds.width - width) <= 1,
            'phone memory dashboard must use the full viewport width');
          assert.ok(Math.abs(bounds.y - (tabs.y + tabs.height)) <= 1 &&
            Math.abs(bounds.y + bounds.height - (panel.y + panel.height)) <= 1,
            'phone memory dashboard must fill the available height below the tabs');
          return true;
        });
      }
    }
    assert.equal(await page.getByText('沿用服务端记忆设置', { exact: true }).count(), 0);
    assert.equal(await page.getByText('协作者设置已与服务端同步', { exact: true }).count(), 0);
    assert.equal(await page.getByRole('textbox', { name: '协作者记忆（每行一条）' }).count(), 0);
    await page.getByRole('button', { name: '提示词', exact: true }).click();
    await page.getByRole('tab', { name: '消息', exact: true }).click();
    assert.equal(await page.getByPlaceholder('{{ message }}').inputValue(), '<{{message}}>');
    await page.getByRole('tab', { name: '提示词', exact: true }).click();
    const prompt = page.getByPlaceholder('定义 TA 的核心人格、行为边界…');
    await prompt.focus();
    assert.equal(await prompt.inputValue(), initialPrompt);
    assert.equal(await prompt.isEditable(), true);
  }
  // The phone writes the instruction offline. Reconnect, then edit a different field on desktop.
  await a.ctx.setOffline(true);
  await a.page.getByPlaceholder('定义 TA 的核心人格、行为边界…').fill(revisedPrompt);
  await a.page.getByPlaceholder('定义 TA 的核心人格、行为边界…').blur();
  await a.ctx.setOffline(false);
  await spin(async () => (await b.page.getByPlaceholder('定义 TA 的核心人格、行为边界…').inputValue()) === revisedPrompt);
  await b.page.getByRole('tab', { name: '调性', exact: true }).click();
  await b.page.getByPlaceholder('添加语气偏好…').fill('tone fixture');
  await b.page.getByPlaceholder('添加语气偏好…').press('Enter');
  await a.page.getByRole('tab', { name: '调性', exact: true }).click();
  await a.page.getByText('tone fixture', { exact: true }).waitFor();
  for (const { page } of [a, b]) await page.getByRole('tab', { name: '世界书', exact: true }).click();
  await a.page.getByRole('button', { name: '+ 关键词设定' }).click();
  await a.page.getByPlaceholder('角色名|地点名|章节关键词').fill('first fixture');
  await a.page.getByPlaceholder('输入设定正文').fill('world book fixture');
  await a.page.getByRole('button', { name: '保存条目' }).click();
  await b.page.getByText('world book fixture', { exact: true }).waitFor();

  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jKZkAAAAASUVORK5CYII=',
    'base64',
  );
  const background = Buffer.concat([png, Buffer.from('room-background')]);
  for (const { page } of [a, b]) await page.getByRole('button', { name: '主题', exact: true }).click();
  await b.ctx.setOffline(true);
  await b.page.locator('.room-background-settings input[type=file]').setInputFiles({
    name: 'room-background.png', mimeType: 'image/png', buffer: background,
  });
  await b.page.locator('.room-background-settings').getByText(/room-background.png/).waitFor();
  const streamReopened = b.page.waitForRequest(request => new URL(request.url()).pathname === '/v1/events');
  await b.ctx.setOffline(false);
  await streamReopened;
  await a.page.locator('.room-background-settings').getByText(/room-background.png/).waitFor();
  // Start from an empty workspace using the original phone composer.
  await a.page.getByRole('button',{name:'切换到对话',exact:true}).click();
  await a.page.locator('.chat-composer textarea').fill('first fixture');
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

  await a.page.locator('.chat-composer input[type=file]:last-of-type').setInputFiles([
    { name: 'sample.wav', mimeType: 'audio/wav', buffer: fileData },
    { name: 'pixel.png', mimeType: 'image/png', buffer: png },
  ]);
  await a.page.locator('.chat-composer .send-btn').click();
  await b.page.locator('.desktop-sidebar-thread').first().click();
  try {
    for (const { page } of [a, b]) {
      const row = page.locator('.msg-row:has(.assistant-stage-live)');
      await row.waitFor();
      const gap = await row.evaluate(el => {
        const name = el.querySelector('.message-identity-name');
        const star = el.querySelector('.assistant-stage-live');
        return star.getBoundingClientRect().top - name.getBoundingClientRect().bottom;
      });
      assert.ok(gap >= -2 && gap < 22, 'Unexpected name-to-star gap: ' + gap);
      console.log('Name-to-star gap at width', page.viewportSize().width, gap);
    }
  } finally {
    beforeFirstText.resolve();
  }
  try {
    for (const { page } of [a, b]) {
      const row = page.locator('.msg-row[data-row-state="streaming-live"]');
      await row.getByText('Confirmed', { exact: true }).waitFor();
      assert.equal(await row.locator('.assistant-stage-live, .assistant-streaming-hint').count(), 0);
    }
  } finally {
    afterFirstText.resolve();
  }
  await b.page
    .locator('.msg-row .bubble.assistant')
    .filter({ hasText: 'Confirmed first fixture' })
    .waitFor({ timeout: 30000 }).catch(async error => {
      const db = fixtureDb();
      try {
        console.error('Fixture runs', db.prepare('SELECT status,error FROM runs').all(), 'model calls', userInputs);
        console.error('Messages', await a.page.locator('.msg-row').allTextContents(), await b.page.locator('.msg-row').allTextContents());
      } finally { db.close(); }
      throw error;
    });
  assert.ok(systemPrompts[0].includes('updated instructions for 测试称呼'));
  assert.ok(!systemPrompts[0].includes('generated-only boundary fixture'));
  assert.ok(systemPrompts[0].includes('tone fixture'));
  assert.ok(systemPrompts[0].includes('world book fixture'));
  assert.ok(userInputs[0].includes('<first fixture>'));
  assert.equal(modelBodyOptions[0], 'from-phone');
  const attachment = b.page.locator('.msg-row audio');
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
  if (process.argv.includes('--chat-back')) {
    const flow = a.page.locator('.chat-frame.active .chat-flow');
    const name = flow.locator('.message-identity-name').first();
    const draft = a.page.locator('.chat-composer textarea');
    await draft.fill('unsent swipe fixture');
    await draft.blur();
    const touch = await a.ctx.newCDPSession(a.page);
    async function swipe(from, dx, dy) {
      await from.scrollIntoViewIfNeeded();
      const box = await from.boundingBox();
      const x = Math.max(22, Math.min(230, box.x + 12));
      const y = box.y + Math.min(box.height / 2, 12);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      for (let step = 1; step <= 4; step++) {
        await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx * step / 4, y: y + dy * step / 4 }] });
      }
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    }
    await swipe(name, 4, -65);
    await flow.waitFor();
    await swipe(name, 30, 2);
    await flow.waitFor();
    await swipe(flow.locator('table').first(), 110, 3);
    await flow.waitFor();
    await swipe(name, 110, 3);
    const list = a.page.locator('.collection-frame.active .collection-shelf-page--dialogue');
    await list.locator('.conversation-card').first().waitFor();
    await a.page.locator('.app-shell:not(.world-switching) .collection-frame.active').waitFor();
    await a.page.getByRole('button', { name: '切换到对话', exact: true }).click();
    await flow.waitFor();
    await spin(async () => (await draft.inputValue()) === 'unsent swipe fixture');
    await touch.detach();
    const desktopName = b.page.locator('.chat-frame.active .message-identity-name').first();
    await desktopName.hover();
    await b.page.mouse.wheel(0, 140);
    await desktopName.waitFor();
    await wait(250);
    await desktopName.hover();
    await b.page.mouse.wheel(-120, 2);
    await b.page.locator('.collection-frame.active .collection-shelf-page--dialogue .conversation-card').first().waitFor();
    console.log('PASS phone swipe and desktop trackpad return to the dialogue list, preserve the draft and ignore vertical, short and table gestures');
    return;
  }
  const snapshot = await request(vps, '/v1/snapshot', localDevice.token);
  const cid = snapshot.conversations[0].conversationId;
  await b.page.getByRole('button', { name: '更多回答操作' }).first().click();
  await b.page.getByRole('button', { name: '从这条开始上下文' }).click();
  await a.page.getByRole('separator', { name: '上下文从这里开始' }).waitFor();
  await a.ctx.setOffline(true);
  await a.page.locator('.chat-composer textarea').fill('offline fixture');
  await a.page.locator('.chat-composer .send-btn').click();
  await a.page.getByText(/待提交 · offline fixture/).waitFor();
  await a.ctx.setOffline(false);
  await b.page
    .locator('.msg-row .bubble.assistant')
    .filter({ hasText: 'Confirmed offline fixture' })
    .waitFor();
  assert.equal(
    await b.page.locator('.msg-row .bubble.user').filter({ hasText: 'offline fixture' }).count(),
    1,
  );
  assert.ok(histories[1].some(m => m.role === 'assistant' && typeof m.content === 'string' && m.content.includes('Confirmed first fixture')));
  assert.equal(histories[1].filter(m => m.role === 'user').length, 1);
  await a.page.getByRole('button', { name: '更多回答操作' }).first().click();
  await a.page.getByRole('button', { name: '恢复全部历史' }).click();
  await b.page.getByRole('separator', { name: '上下文从这里开始' }).waitFor({ state: 'hidden' });
  const touch = await a.ctx.newCDPSession(a.page);
  const phoneBubble = a.page.locator('.bubble.user').filter({ hasText: 'offline fixture' });
  await phoneBubble.scrollIntoViewIfNeeded();
  const box = await phoneBubble.boundingBox();
  const point = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ ...point, x: point.x + 3 }] });
  const phoneMenu = a.page.getByRole('menu', { name: '消息操作' });
  await phoneMenu.waitFor();
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await touch.detach();
  assert.equal(await phoneMenu.evaluate(el => getComputedStyle(el).flexDirection), 'column');
  const items = phoneMenu.getByRole('menuitem');
  assert.equal(await items.count(), await items.locator('svg[width="14"]').count());
  const userDelete = items.last();
  assert.equal(await userDelete.innerText(), '删除');
  assert.equal(await userDelete.evaluate(el => getComputedStyle(el).minHeight), '44px');
  assert.equal(await userDelete.evaluate(el => getComputedStyle(el).color), 'rgb(189, 90, 90)');

  await a.page.locator('.bubble.assistant').last().click();
  await phoneMenu.waitFor({ state: 'hidden' });
  await a.page.getByRole('button', { name: '更多回答操作' }).last().click();
  const phoneSheet = a.page.getByRole('dialog', { name: '回答操作' });
  const actions = phoneSheet.getByRole('button');
  assert.equal(await actions.count(), await actions.locator('svg[width="18"]').count());
  const replyDelete = actions.last();
  assert.equal(await replyDelete.innerText(), '删除回答');
  const danger = await replyDelete.evaluate(el => getComputedStyle(el).color);
  assert.notEqual(danger, await actions.first().evaluate(el => getComputedStyle(el).color));
  assert.equal(danger, await replyDelete.locator('svg').evaluate(el => getComputedStyle(el).color));
  await a.page.keyboard.press('Escape');
  await b.page.locator('.bubble-frame.user').first().click({ button: 'right' });
  await b.page.getByRole('menuitem', { name: '编辑并重发' }).click();
  await b.page.locator('.message-edit-input').fill('revised fixture');
  await b.page.locator('.message-edit-panel button.active').click();
  await a.page
    .locator('.msg-row .bubble.assistant')
    .filter({ hasText: 'Confirmed revised fixture' })
    .waitFor();
  const old = snapshot.conversations[0].branchId;
  await b.page.getByRole('button', { name: '上一版问题' }).click();
  await a.page
    .locator('.msg-row .bubble.assistant')
    .filter({ hasText: 'Confirmed offline fixture' })
    .waitFor();
  // Reroll through the original assistant action sheet and compare an independently refreshed phone.
  const more = b.page
    .locator('.bubble.assistant')
    .last()
    .locator('xpath=ancestor::div[contains(@class,"msg-row")][1]')
    .getByRole('button', { name: '更多回答操作' });
  await more.click();
  await b.page
    .locator('.assistant-message-action-btn')
    .filter({ hasText: /刷新|重新生成|重试/ })
    .click();
  await spin(async () => {
    const tree = await request(vps, '/v1/conversations/' + cid + '/messages', localDevice.token);
    return (
      tree.branches.length === 3 &&
      tree.messages.at(-1)?.role === 'assistant' &&
      tree.branchId !== old &&
      (await a.page.locator('[data-message-id]').all()).length > 0 &&
      (await a.page.locator('[data-message-id]').last().getAttribute('data-message-id')) === tree.messages.at(-1)?.versionId
    );
  });
  await a.page.getByRole('button', { name: '上一版回答' }).click();
  await spin(
    async () =>
      (await request(vps, '/v1/conversations/' + cid + '/messages', localDevice.token)).branchId === old,
  );
  if (process.argv.includes('--chat-actions')) {
    const laterReply = b.page.locator('.bubble.assistant').filter({ hasText: 'Confirmed offline fixture' });
    await b.page.getByRole('button', { name: '更多回答操作' }).first().click();
    b.page.once('dialog', dialog => dialog.accept());
    await b.page.getByRole('button', { name: '删除回答' }).click();
    await a.page.getByText('Confirmed first fixture', { exact: true }).waitFor({ state: 'hidden' });
    await laterReply.waitFor();
    const question = b.page.locator('.bubble-frame.user').first();
    await question.click({ button: 'right' });
    b.page.once('dialog', dialog => dialog.accept());
    await b.page.getByRole('menuitem', { name: '删除', exact: true }).click();
    await spin(async () => {
      const timeline = await request(vps, '/v1/conversations/' + cid + '/messages', localDevice.token);
      return timeline.messages.map(m => m.text).join('|') === 'offline fixture|Confirmed offline fixture';
    });
    await a.page.getByText('Confirmed offline fixture', { exact: true }).waitFor();
    console.log('PASS streaming, message menus, inclusive model context, question and reply versions, deletion across devices');
    return;
  }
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
      (await fetch(restored + '/v1/snapshot', { headers: { authorization: 'Bearer ' + d.token } }))
        .status === 401,
  );
  const fresh = await pair(restored),
    tree = await request(restored, '/v1/conversations/' + cid + '/messages', fresh.token);
  const restoredProfile = (await request(restored, '/v1/snapshot', fresh.token)).collaborator;
  assert.equal(restoredProfile.compiledPrompt, revisedPrompt);
  assert.ok(restoredProfile.advanced.regexTriggers.includes('world book fixture'));
  const backgroundId = restoredProfile.room.backgroundAssetId.slice('server-asset:'.length);
  const restoredImage = await fetch(restored + '/v1/assets/' + backgroundId, { headers: { authorization: 'Bearer ' + fresh.token } });
  assert.equal(restoredImage.status, 200);
  assert.deepEqual(Buffer.from(await restoredImage.arrayBuffer()), background);
  assert.equal(tree.branches.length, 3);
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
  await b.page.locator('.bubble-frame.user').last().click({ button: 'right' });
  b.page.once('dialog', (dialog) => dialog.accept());
  await b.page.getByRole('menuitem', { name: '删除', exact: true }).click();
  await spin(
    async () =>
      !(await request(vps, '/v1/conversations/' + cid + '/messages', localDevice.token)).messages.some(
        (m) => m.text === 'offline fixture',
      ),
  );
  await a.page
    .locator('.bubble.user')
    .filter({ hasText: 'offline fixture' })
    .waitFor({ state: 'detached' });
  async function slash(value) {
    await b.page.locator('.chat-composer textarea').fill(value);
    await b.page.locator('.chat-composer .send-btn').click();
  }
  await slash('/retry concise');
  await a.page.locator('.bubble.assistant').filter({ hasText: 'concise' }).waitFor();
  await slash('/undo');
  await a.page.locator('.bubble.assistant').filter({ hasText: 'concise' }).waitFor({ state: 'detached' });
  await slash('/fork');
  await spin(async () => (await request(vps, '/v1/snapshot', localDevice.token)).conversations.length === 2);
  // Import native settings into the running room, then rotate its key in the other client.
  await b.page.locator('.desktop-sidebar-settings').click();
  await b.page.getByText('备份与恢复', { exact: true }).click();
  const native = new JSZip();
  native.file(
    'manifest.json',
    JSON.stringify({
      format: 'polaris-export',
      version: 1,
      stores: { runtime: 'stores/runtime.json', space: 'stores/space.json' },
    }),
  );
  native.file(
    'stores/runtime.json',
    JSON.stringify({
      providers: [
        {
          id: 'workspace-line',
          name: '设备测试线路',
          baseUrl: model + '/v1',
          path: '/chat/completions',
          protocol: 'openai-completions',
          model: 'saved-model',
          apiKey: 'imported-fixture-key',
        },
      ],
      activeProviderId: 'workspace-line',
      taskModeEnabled: true,
    }),
  );
  native.file('stores/space.json', JSON.stringify({ screenshotDebugOverlayEnabled: false }));
  b.page.once('dialog', (dialog) => dialog.accept());
  await b.page
    .getByLabel('导入北极星全局设置')
    .setInputFiles({
      name: 'settings.zip',
      mimeType: 'application/zip',
      buffer: await native.generateAsync({ type: 'nodebuffer' }),
    });
  await b.page.getByText('已读入 4 项全局设置。').waitFor().catch(async err => { console.error(await b.page.locator('[role=status],[role=alert]').allTextContents()); throw err; });
  await b.page.getByText('全局设置已与服务端同步').waitFor();
  await b.page.locator('.menu-sheet-back:visible').click();
  await b.page.locator('.menu-sheet-root-back').click();
  await a.page.setViewportSize({ width: 1100, height: 850 });
  await a.page.goto(ui + '/?surface=desktop');
  await a.page.locator('.desktop-sidebar-settings').click();
  await a.page.getByText('API / 供应商', { exact: true }).click();
  await a.page.locator('.api-provider-list-row').filter({ hasText: '设备测试线路' }).click();
  const keyInput = a.page.getByPlaceholder('服务端已保存，输入新值可替换');
  assert.equal(await keyInput.inputValue(), '');
  await keyInput.fill('rotated-fixture-key');
  const saved = a.page.waitForResponse(
    (r) => r.url() === vps + '/v1/settings' && r.request().method() === 'PUT' && r.ok(),
  );
  await keyInput.press('Enter');
  const receipt = await (await saved).text();
  assert.ok(!receipt.includes('rotated-fixture-key'));
  await slash('使用刚保存的线路');
  await b.page.locator('.bubble.assistant').filter({ hasText: '使用刚保存的线路' }).waitFor();
  assert.ok(
    savedRouteUsed,
    'model request must use the selected model and the key saved on the other device',
  );
  await b.page.locator('.desktop-sidebar-settings').click();
  await b.page.getByText('备份与恢复', { exact: true }).click();
  const trusted = b.page
    .locator('details')
    .filter({ has: b.page.getByText('本机功能使用服务端凭据', { exact: true }) });
  await trusted.locator('summary').click();
  await trusted.getByLabel('管理员凭据').fill(admin);
  await trusted.getByRole('button', { name: '授权此设备同步凭据' }).click();
  await trusted.getByRole('button', { name: '关闭本机凭据同步' }).waitFor();
  const browserSettings = (page) =>
    page.evaluate(async (server) => {
      const device = JSON.parse(sessionStorage.getItem('polaris.selfhost.device.v1'));
      const response = await fetch(server + '/v1/settings', {
        headers: { authorization: 'Bearer ' + device.token },
      });
      const { values } = await response.json();
      return [values.providers[0].apiKey, values.personas.find(row => row.id === 'test-collaborator').advanced.customBody];
    }, vps);
  assert.deepEqual(await browserSettings(b.page), ['rotated-fixture-key', customBody]);
  assert.deepEqual(await browserSettings(a.page), ['', '']);
  await trusted.getByRole('button', { name: '关闭本机凭据同步' }).click();
  await trusted.getByRole('button', { name: '授权此设备同步凭据' }).waitFor();
  assert.deepEqual(await browserSettings(b.page), ['', '']);
  // The offline journal survives a reload with the settings API still unreachable.
  await a.page.route('**/v1/settings*', (route) => route.abort());
  await a.page.getByPlaceholder('例如 OpenAI / OpenRouter / 本地网关').fill('离线改名');
  await spin(() =>
    a.page.evaluate(
      () =>
        new Promise((resolve, reject) => {
          const open = indexedDB.open('polaris-server-client-v1');
          open.onerror = reject;
          open.onsuccess = () => {
            const scope = JSON.parse(sessionStorage.getItem('polaris.selfhost.device.v1')).deviceId;
            const req = open.result
              .transaction('device-state')
              .objectStore('device-state')
              .get([scope, 'workspace-edits']);
            req.onsuccess = () => {
              open.result.close();
              resolve(req.result?.providers?.value?.[0]?.name === '离线改名');
            };
            req.onerror = reject;
          };
        }),
    ),
  );
  await a.page.reload();
  await a.page.unroute('**/v1/settings*');
  await spin(
    async () =>
      (await request(vps, '/v1/settings', localDevice.token)).values.providers[0].name === '离线改名',
  );
  console.log(
    'PASS two browser clients, native settings import, provider edits and saved model credentials, collaborator config updates, model prompt, SSE, offline outbox, edit and branch, original audio, server backup, fresh restore, revocation and continued chat',
  );
}
try {
  await runCheck();
} finally {
  gateway.close();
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
