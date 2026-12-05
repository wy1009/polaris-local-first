import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { createApi } from '../server-dist/server/selfhost/http.js';
import { gatewayFixture } from './serein-web-fixture.mjs';
import { WorkspaceLogin } from '../server-dist/server/selfhost/login.js';
import { Store } from '../server-dist/server/selfhost/store.js';

// Exercise the packaged renderer, its real origin, and Electron's credential bridge.
const root = await mkdtemp(join(tmpdir(), 'polaris-mac-test-'));
const store = new Store(':memory:');
const password = randomBytes(24).toString('hex');
const gateway = await gatewayFixture(password, { macFramePolicy: true });
const login = new WorkspaceLogin(gateway.url);
const api = createApi(store, randomBytes(32).toString('hex'), () => {}, {
  root,
  login,
  origins: ['polaris://app'],
});
const base = await api.listen({ host: '127.0.0.1', port: 0 });
const fixture = 'Desktop sync fixture';
store.command({
  type: 'conversation.create',
  epoch: store.epoch,
  opId: 'fixture',
  conversationId: 'fixture',
  payload: { title: fixture },
});
async function launch(action) {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const child = spawn(process.argv[2], ['--no-background', '--user-data-dir=' + join(root, 'app')], {
    env: {
      ...process.env,
      POLARIS_DESKTOP_DEVTOOLS: '1',
      POLARIS_DESKTOP_REMOTE_DEBUGGING_PORT: String(port),
    },
    stdio: 'ignore',
  });
  const done = once(child, 'exit');
  let browser;
  try {
    for (let n = 0; n < 80; n++) {
      if (child.exitCode !== null) throw Error('packaged Mac app exited early');
      try {
        browser = await chromium.connectOverCDP('http://127.0.0.1:' + port, { timeout: 1200 });
        break;
      } catch {
        await delay(250);
      }
    }
    assert.ok(browser, 'packaged Mac app must open its test debug port');
    const context = browser.contexts()[0];
    const page = context.pages()[0] || (await context.waitForEvent('page', { timeout: 15000 }));
    await page.waitForURL('polaris://app/**', { timeout: 20000 });
    await action(page);
  } finally {
    await browser?.close().catch(() => {});
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
      try {
        await done;
      } finally {
        clearTimeout(timer);
      }
    }
  }
}
try {
  await launch(async (page) => {
    // An unpaired fresh install opens the regular connection settings.
    await page.getByLabel('服务地址').fill(base);
    await page.getByLabel('网关密码').fill(password);
    await page.getByRole('button', { name: '登录', exact: true }).click();
    await page.locator('.desktop-sidebar-threads').getByText(fixture, { exact: true }).click();
    await page.locator('.chat-composer textarea').waitFor();
  });
  await launch(async (page) => {
    await page.locator('.desktop-sidebar-threads').getByText(fixture, { exact: true }).click();
    await page.locator('.chat-composer textarea').waitFor();
    await page.getByRole('button', { name: '协作者设置', exact: true }).click();
    await page.getByRole('button', { name: '打开 服务端协作者 的信息页' }).click();
    await page.getByRole('button', { name: '记忆', exact: true }).click();
    await page.frameLocator('iframe[title="Serein 后台"]').getByRole('button', { name: '条目记忆' }).waitFor();
    assert.equal(store.db.prepare('SELECT count(*) AS n FROM devices').get().n, 1);
  });
  console.log('PASS packaged Mac app logged in and reopened the same server workspace');
} finally {
  gateway.close();
  await api.close();
  store.db.close();
  await rm(root, { recursive: true, force: true });
}
