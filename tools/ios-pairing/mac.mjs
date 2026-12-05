import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

// Exercise the packaged renderer, its real origin, and Electron's credential bridge.
const root = await mkdtemp(join(tmpdir(), 'polaris-mac-test-'));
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
const base = 'http://127.0.0.1:47890';
for (let i=0; i<180 && !(await fetch(base+'/health').then(r=>r.ok).catch(()=>false)); i++) await delay(1000);
try {
  await launch(async page=>{
    await page.getByLabel('服务地址').fill(base);
    await page.getByLabel('网关密码').fill('simulator-login-test');
    await page.getByRole('button',{name:'登录',exact:true}).click();
    await page.getByRole('button',{name:'协作者设置',exact:true}).click();
    await page.getByRole('button',{name:'打开 顾守测试 的信息页'}).click();
    const nickname=page.getByPlaceholder('比如 旅人、创作者、同伴…');
    await page.waitForFunction(() => document.querySelector('input[placeholder*="旅人"]')?.value.endsWith('phone-sync-fixture'),undefined,{timeout:180000});
    await nickname.fill('mac-sync-fixture');
    await nickname.blur();
    await page.waitForTimeout(4000);
    console.log('PASS Mac read the iPhone change in original collaborator settings and edited it.');
  });
} finally {
  await rm(root,{recursive:true,force:true});
}
