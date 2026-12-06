import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QQBot, type QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs';
import { expect, it, vi } from 'vitest';
import { QQChannel } from './qq.js';
import { Store } from './store.js';

// Verifies the @reply cursor and the proactive counter are independent:
// an @mention must not reset the non-@ message count, and proactive
// triggers must not steal the @reply history context.
it('keeps @reply history cursor and proactive counter independent', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polaris-qq-proactive-'));
  const file = join(dir, 'qq-bot.json');
  const generation = join(dir, 'generations', 'active');
  const blobDir = join(generation, 'blobs');
  mkdirSync(blobDir, { recursive: true });
  const store = new Store(join(generation, 'chat.sqlite'));
  const bot = new QQBot({ appId: '123', appSecret: 'fixture' });
  vi.spyOn(bot, 'start').mockResolvedValue();
  vi.spyOn(bot, 'connectionState', 'get').mockReturnValue('connected');
  vi.spyOn(bot, 'send').mockResolvedValue({ id: 'sent', timestamp: new Date().toISOString() });
  const register = vi.spyOn(bot, 'on');
  const channel = new QQChannel(store, file, blobDir, () => {}, () => bot);
  channel.start();

  function listener() {
    const call = [...register.mock.calls].reverse().find(([event]) => event === 'message')!;
    return call[1] as (ctx: unknown, msg: Partial<QQBotInboundMessage>) => Promise<void>;
  }
  async function incoming(content: string, msgId = String(Math.random()), type = 'GROUP_MESSAGE_CREATE') {
    await listener()({}, {
      content, rawEventType: type, author: { id: 'u', name: '群友' }, timestamp: new Date().toISOString(),
      replyTarget: { scope: 'group', targetId: 'g', msgId },
    });
  }

  try {
    const epoch = store.epoch;
    const { branchId } = store.command({ type: 'conversation.create', conversationId: 'room', epoch, opId: 'create' });
    store.command({ type: 'conversation.qq', conversationId: 'room', epoch, branchId, opId: 'select', expectedHead: null, payload: { enabled: true } });
    channel.configure({ appId: '123', appSecret: 'fixture' });
    channel.setConfig({ proactiveThreshold: 3 });
    await incoming('<@!123> ' + channel.issue('group', '群').command, 'bind-1', 'GROUP_AT_MESSAGE_CREATE');

    await incoming('闲聊一');
    await incoming('闲聊二');
    // @mention in between: must NOT reset the proactive count
    await incoming('<@!123> 机器人回答一下', 'at-1', 'GROUP_AT_MESSAGE_CREATE');
    // third plain message reaches the threshold
    await incoming('闲聊三');

    // Both a proactive job and the @mention job must exist.
    // Inspect before flush(): deliver() clears body once a run starts.
    const proactiveJobs = store.db.prepare("SELECT body FROM qq_jobs WHERE id LIKE '%proactive%'").all() as { body: string }[];
    expect(proactiveJobs.length).toBe(1);
    expect(proactiveJobs[0].body).toContain('闲聊一');
    expect(proactiveJobs[0].body).toContain('闲聊二');
    expect(proactiveJobs[0].body).toContain('闲聊三');

    // The @mention got its own job whose body includes prior chatter as context,
    // proving the proactive consumption did not starve the @reply history.
    const atJobs = store.db.prepare("SELECT body FROM qq_jobs WHERE body LIKE '%回答一下%'").all() as { body: string }[];
    expect(atJobs.length).toBe(1);
    expect(atJobs[0].body).toContain('闲聊一');
    expect(atJobs[0].body).toContain('闲聊二');
    await channel.flush();
  } finally {
    await channel.close();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});