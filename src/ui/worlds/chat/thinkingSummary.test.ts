import { describe, expect, it } from 'vitest';
import type { Timeline, ToolReceipt } from '../../../../shared/protocol/chat';
import { toolReceiptMessages } from '../../../app/sync/toolReceiptMessages';
import { createTranslator } from '../../../i18n';
import type { ChatMessage } from '../../../types/domain';
import { buildThinkingSessionSummary, buildThinkingSummary, createThinkingSummaryCopy } from './thinkingSummary';

const { t } = createTranslator('zh-CN');
const zhCopy = createThinkingSummaryCopy(t);

function createMessage(patch: Partial<ChatMessage> & Pick<ChatMessage, 'id' | 'role' | 'content'>): ChatMessage {
  return {
    timestamp: 0,
    ...patch
  };
}

describe('buildThinkingSessionSummary', () => {
  it('keeps soft line breaks inside the same summary item', () => {
    const items = buildThinkingSummary(
      [
        'The user sent me a file and seems to be sharing something interesting.',
        'Let me look at what this is before I decide how to respond.',
        'I should acknowledge it naturally.'
      ].join('\n')
    );

    expect(items).toHaveLength(1);
    expect(items[0]?.detail).toContain('something interesting. Let me look at what this is');
  });

  it('still splits explicit list structure into separate items', () => {
    const items = buildThinkingSummary(
      [
        'I think they might be:',
        '1. Showing me the documentation',
        '2. Asking me to look at it for fun',
        '3. Wanting my opinion on it'
      ].join('\n')
    );

    expect(items).toHaveLength(4);
    expect(items[1]?.detail).toBe('Showing me the documentation');
    expect(items[3]?.detail).toBe('Wanting my opinion on it');
  });

  it('does not truncate thought items by default', () => {
    const items = buildThinkingSummary(
      [
        '1. 先确认目标',
        '2. 再确认约束',
        '3. 然后列方案',
        '4. 再排优先级',
        '5. 处理风险',
        '6. 收束回答',
        '7. 补一句提醒'
      ].join('\n')
    );

    expect(items).toHaveLength(7);
    expect(items[6]?.detail).toBe('补一句提醒');
  });

  it('splits long sentence groups across sentence punctuation', () => {
    const items = buildThinkingSummary(
      [
        '先确认用户看到的错误，并且把截图里反复出现的错误编号和真实 message 对上，这样才能区分只是界面边界兜底还是底层数据真的出了问题。',
        '再追踪源码里的正则语法，确认它是否会在 iOS WebView 里直接抛异常，因为这种异常会在组件渲染阶段发生，用户一打开页面就会被挡住。',
        '然后保持页面可打开，不碰本地数据，也不要让用户承担清缓存这种危险动作；最后给出修复和发布边界。'
      ].join('')
    );

    expect(items.map((item) => item.detail)).toEqual([
      '先确认用户看到的错误，并且把截图里反复出现的错误编号和真实 message 对上，这样才能区分只是界面边界兜底还是底层数据真的出了问题。 再追踪源码里的正则语法，确认它是否会在 iOS WebView 里直接抛异常，因为这种异常会在组件渲染阶段发生，用户一打开页面就会被挡住。',
      '然后保持页面可打开，不碰本地数据，也不要让用户承担清缓存这种危险动作； 最后给出修复和发布边界。'
    ]);
  });

  it('builds a single thought step when the run only contains reasoning', () => {
    const summary = buildThinkingSessionSummary([
      createMessage({
        id: 'user-1',
        role: 'user',
        content: '帮我想想'
      }),
      createMessage({
        id: 'assistant-1',
        role: 'assistant',
        content: '我想好了。',
        thinkingText: '先梳理目标。\n\n再确定约束。'
      })
    ], 'assistant-1', zhCopy);

    expect(summary?.hasTools).toBe(false);
    expect(summary?.statsLabel).toBe('1 段思路');
    expect(summary?.steps).toHaveLength(1);
    expect(summary?.steps[0]).toMatchObject({
      kind: 'thinking',
      label: '这轮在想什么'
    });
    expect(summary?.rawSections).toHaveLength(1);
  });

  it('keeps multi-step runs in order across thinking and tool steps', () => {
    const summary = buildThinkingSessionSummary([
      createMessage({
        id: 'user-1',
        role: 'user',
        content: '查一下再回答'
      }),
      createMessage({
        id: 'assistant-1',
        role: 'assistant',
        content: '',
        thinkingText: '先确认要查什么，再决定往哪搜。'
      }),
      createMessage({
        id: 'tool-1',
        role: 'system',
        origin: 'tool-runtime',
        content: '已联网搜索',
        toolInvocation: {
          id: 'tool-1',
          kind: 'webSearch',
          status: 'executed',
          title: '联网搜索',
          summary: '已找到 3 条网页结果'
        }
      }),
      createMessage({
        id: 'assistant-2',
        role: 'assistant',
        content: '我整理好了。',
        thinkingText: '看完结果后，把最关键的两条收束成一句话。'
      })
    ], 'assistant-2', zhCopy);

    expect(summary?.hasTools).toBe(true);
    expect(summary?.statsLabel).toBe('2 段思路 · 1 次工具');
    expect(summary?.steps.map((step) => step.kind)).toEqual(['thinking', 'tool', 'thinking']);
    expect(summary?.steps[0]).toMatchObject({
      kind: 'thinking',
      label: '先把方向想清楚'
    });
    expect(summary?.steps[2]).toMatchObject({
      kind: 'thinking',
      label: '把结果收束成回答'
    });
    expect(summary?.rawSections).toHaveLength(2);
  });
});

it('interleaves live and stored server receipts with exactly the thoughts available at execution', () => {
  const first = '先看🌟。\n\n同一段里的空行。';
  const second = '再读原文。';
  const combined = first + '\n\n' + second;
  const reply: ChatMessage = { id: 'reply', role: 'assistant', content: '', timestamp: 0 };
  const timeline: Timeline = { conversationId: 'c', title: '', branchId: 'b', activeBranchId: 'b',
    branches: [], head: null, run: null, messages: [] };
  const receipt = (id: string, round: number, thinkingOffset?: number): ToolReceipt => ({
    id, callId: id, name: id, label: id, startedAt: round, round, thinkingOffset,
    status: 'executed', input: '{}', output: 'done'
  });
  const calls = [receipt('a', 1, first.length), receipt('b', 1, first.length), receipt('c', 2, combined.length)];
  const sequence = () => {
    const display = toolReceiptMessages([reply], timeline, t);
    const summary = buildThinkingSessionSummary(display, reply.id, zhCopy);
    return summary?.steps.map(step => step.kind === 'tool' ? step.tool.toolName : step.rawText);
  };
  reply.thinkingText = first;
  timeline.run = { id: reply.id, status: 'running', partial: '', toolReceipts: calls.slice(0, 1) };
  expect(sequence()).toEqual([first, 'a']);
  reply.thinkingText = combined;
  timeline.run.toolReceipts = calls;
  expect(sequence()).toEqual([first, 'a', 'b', second, 'c']);
  reply.thinkingText += '\n\n可以回答了。';
  const expected = [first, 'a', 'b', second, 'c', '可以回答了。'];
  expect(sequence()).toEqual(expected);
  timeline.run = null;
  const turn = { versionId: reply.id, messageId: 'm', parentId: null, role: 'assistant' as const,
    text: '答复', createdAt: 1, thinkingText: reply.thinkingText, toolReceipts: calls };
  timeline.messages = [turn];
  expect(sequence()).toEqual(expected);
  turn.toolReceipts = [receipt('immediate', 1, 0)];
  expect(sequence()).toEqual(['immediate', reply.thinkingText]);
  turn.toolReceipts = [receipt('legacy', 1)];
  expect(sequence()).toEqual(['legacy', reply.thinkingText]);
});
