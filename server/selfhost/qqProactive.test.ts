import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QQBot, type QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs';
import { expect, it, vi } from 'vitest';
import { QQChannel } from './qq.js';
import { Store } from './store.js';

// Group history has exactly one state per message: consumed or not.
// Which reply consumed it is irrelevant, and leftovers keep counting.
it('consumes each group message once, regardless of which reply used it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polaris-qq-consume-'));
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
  async function incoming(content: string, msgId: string, type = 'GROUP_MESSAGE_CREATE') {
    await listener()({}, {
      content, rawEventType: type, author: { id: 'u', name: '群友' }, timestamp: new Date().toISOString(),
      replyTarget: { scope: 'group', targetId: 'g', msgId },
    });
  }
  const bodies = () => store.db.prepare('SELECT body FROM qq_jobs ORDER BY rowid').all() as { body: string }[];
  const summaries = () => bodies().filter(j => j.body.includes('消息摘要触发'));

  try {
    const epoch = store.epoch;
    const { branchId } = store.command({ type: 'conversation.create', conversationId: 'room', epoch, opId: 'create' });
    store.command({ type: 'conversation.qq', conversationId: 'room', epoch, branchId, opId: 'select', expectedHead: null, payload: { enabled: true } });
    channel.configure({ appId: '123', appSecret: 'fixture' });
    channel.setConfig({ proactiveThreshold: 3 });
    await incoming('<@!123> ' + channel.issue('group', '群').command, 'bind-1', 'GROUP_AT_MESSAGE_CREATE');

    await incoming('闲聊一', 'm1');
    await incoming('闲聊二', 'm2');

    // An @mention consumes 闲聊一/闲聊二 as context.
    await incoming('<@!123> 第一个问题', 'at-1', 'GROUP_AT_MESSAGE_CREATE');
    const at1 = bodies().find(j => j.body.includes('第一个问题'))!;
    expect(at1.body).toContain('闲聊一');
    expect(at1.body).toContain('闲聊二');
    expect(summaries().length).toBe(0);

    // Only one unconsumed message remains, so the counter must stay below 3
    // even though the channel saw five group messages in total.
    await incoming('闲聊三', 'm3');
    expect(summaries().length).toBe(0);

    // Two more fresh messages reach the threshold. The summary covers exactly
    // the leftover chatter, never the already-consumed ones.
    await incoming('闲聊四', 'm4');
    await incoming('闲聊五', 'm5');
    const summary = summaries()[0];
    expect(summary).toBeDefined();
    expect(summary.body).toContain('闲聊三');
    expect(summary.body).toContain('闲聊四');
    expect(summary.body).toContain('闲聊五');
    expect(summary.body).not.toContain('闲聊一');
    expect(summary.body).not.toContain('闲聊二');

    // A backlog does not turn into rapid fire: the counter was reset to zero.
    await incoming('闲聊六', 'm6');
    await incoming('闲聊七', 'm7');
    expect(summaries().length).toBe(1);

    // And the reverse direction: chatter already summarized must not be
    // replayed as @reply context.
    await incoming('<@!123> 第二个问题', 'at-2', 'GROUP_AT_MESSAGE_CREATE');
    const at2 = bodies().find(j => j.body.includes('第二个问题'))!;
    expect(at2.body).not.toContain('闲聊三');
    expect(at2.body).not.toContain('闲聊四');
    expect(at2.body).not.toContain('闲聊五');
    // 闲聊六/闲聊七 were never consumed, so they are legitimate context.
    expect(at2.body).toContain('闲聊六');
    expect(at2.body).toContain('闲聊七');
  } finally {
    await channel.close();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// The @message is answered by its own reply, so it must not linger in the
// unconsumed pool and resurface later as "background chatter" in a summary.
it('counts only never-consumed chatter, @message included', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'polaris-qq-at-'));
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

  const listener = () => ([...register.mock.calls].reverse().find(([event]) => event === 'message')![1]) as
    (ctx: unknown, msg: Partial<QQBotInboundMessage>) => Promise<void>;
  async function incoming(content: string, msgId: string, type = 'GROUP_MESSAGE_CREATE') {
    await listener()({}, {
      content, rawEventType: type, author: { id: 'u', name: '群友' }, timestamp: new Date().toISOString(),
      replyTarget: { scope: 'group', targetId: 'g', msgId },
    });
  }
  const summaries = () => (store.db.prepare('SELECT body FROM qq_jobs ORDER BY rowid').all() as { body: string }[])
    .filter(j => j.body.includes('消息摘要触发'));

  try {
    const epoch = store.epoch;
    const { branchId } = store.command({ type: 'conversation.create', conversationId: 'room', epoch, opId: 'create' });
    store.command({ type: 'conversation.qq', conversationId: 'room', epoch, branchId, opId: 'select', expectedHead: null, payload: { enabled: true } });
    channel.configure({ appId: '123', appSecret: 'fixture' });
    channel.setConfig({ proactiveThreshold: 3 });
    await incoming('<@!123> ' + channel.issue('group', '群').command, 'bind-1', 'GROUP_AT_MESSAGE_CREATE');

    // Bare @ first, with no prior chatter: there is no preamble, yet the
    // @message itself is still answered and must be consumed.
    await incoming('<@!123> 裸问一句', 'at-0', 'GROUP_AT_MESSAGE_CREATE');

    await incoming('消息一', 'a1');
    await incoming('消息二', 'a2');
    await incoming('<@!123> 问题一', 'at-1', 'GROUP_AT_MESSAGE_CREATE');
    await incoming('消息三', 'a3');
    await incoming('消息四', 'a4');

    // 消息三/消息四 are the only unconsumed messages: below the threshold.
    // Neither @message nor the consumed chatter may pad the counter.
    expect(summaries().length).toBe(0);

    await incoming('消息五', 'a5');
    const summary = summaries()[0];
    expect(summary).toBeDefined();
    expect(summary.body).toContain('消息三');
    expect(summary.body).toContain('消息四');
    expect(summary.body).toContain('消息五');
    expect(summary.body).not.toContain('裸问一句');
    expect(summary.body).not.toContain('问题一');
    expect(summary.body).not.toContain('消息一');
    expect(summary.body).not.toContain('消息二');
  } finally {
    await channel.close();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});