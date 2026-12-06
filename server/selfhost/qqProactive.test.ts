import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QQBot, type QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs';
import { expect, it, vi } from 'vitest';
import { QQChannel } from './qq.js';
import { Store } from './store.js';

// A group message may feed at most one prompt. Background chatter already sent
// to the model as @reply context must not be counted (or summarized) again by
// the proactive trigger, and vice versa.
it('never feeds the same group message into two replies', async () => {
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
  const bodies = () => store.db.prepare('SELECT body FROM qq_jobs ORDER BY rowid').all() as { body: string }[];

  try {
    const epoch = store.epoch;
    const { branchId } = store.command({ type: 'conversation.create', conversationId: 'room', epoch, opId: 'create' });
    store.command({ type: 'conversation.qq', conversationId: 'room', epoch, branchId, opId: 'select', expectedHead: null, payload: { enabled: true } });
    channel.configure({ appId: '123', appSecret: 'fixture' });
    channel.setConfig({ proactiveThreshold: 3 });
    await incoming('<@!123> ' + channel.issue('group', '群').command, 'bind-1', 'GROUP_AT_MESSAGE_CREATE');

    await incoming('闲聊一', 'm1');
    await incoming('闲聊二', 'm2');
    // @mention absorbs 闲聊一/闲聊二 as its context.
    await incoming('<@!123> 机器人回答一下', 'at-1', 'GROUP_AT_MESSAGE_CREATE');

    const contextBody = bodies().find(j => j.body.includes('回答一下'))!.body;
    expect(contextBody).toContain('闲聊一');
    expect(contextBody).toContain('闲聊二');

    // Only 闲聊三 remains uncounted: the threshold must NOT be reached, and the
    // already-consumed chatter must not reappear in a proactive summary.
    await incoming('闲聊三', 'm3');
    expect(bodies().some(j => j.body.includes('消息摘要触发'))).toBe(false);

    // Two more fresh messages reach the threshold; the summary contains only
    // chatter never fed to an earlier prompt.
    await incoming('闲聊四', 'm4');
    await incoming('闲聊五', 'm5');
    const proactive = bodies().find(j => j.body.includes('消息摘要触发'));
    expect(proactive).toBeDefined();
    expect(proactive!.body).toContain('闲聊三');
    expect(proactive!.body).toContain('闲聊四');
    expect(proactive!.body).toContain('闲聊五');
    expect(proactive!.body).not.toContain('闲聊一');
    expect(proactive!.body).not.toContain('闲聊二');

    // A backlog must not become a rapid-fire trigger: after one summary only the
    // summarized threshold is retired, so the next messages need a fresh full
    // threshold before firing again.
    const before = bodies().filter(j => j.body.includes('消息摘要触发')).length;
    await incoming('闲聊六', 'm6');
    await incoming('闲聊七', 'm7');
    const after = bodies().filter(j => j.body.includes('消息摘要触发')).length;
    expect(after).toBe(before);

    // Symmetric direction: chatter already summarized proactively must not be
    // replayed as @reply context either.
    await incoming('<@!123> 第二个问题', 'at-2', 'GROUP_AT_MESSAGE_CREATE');
    const atBodies = bodies().filter(j => j.body.includes('第二个问题'));
    expect(atBodies.length).toBe(1);
    expect(atBodies[0].body).not.toContain('闲聊三');
    expect(atBodies[0].body).not.toContain('闲聊四');
    expect(atBodies[0].body).not.toContain('闲聊五');
  } finally {
    await channel.close();
    store.db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});