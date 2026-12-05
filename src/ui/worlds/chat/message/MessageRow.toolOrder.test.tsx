import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { ChatMessage } from '../../../../types/domain';
import { toolMessageIdsInThinking } from '../thinkingSummary';
import { buildTimelineRenderItems } from '../timeline/messageTimelineItems';
import { MessageRow, type MessageRowActions, type MessageLifecycleState } from './MessageRow';

const assistant: ChatMessage = { id: 'answer', role: 'assistant', content: 'Final paragraph', timestamp: 1 };
function receipt(id: string, precedingText?: string): ChatMessage {
  return {
    id, role: 'system', origin: 'tool-runtime', content: id, timestamp: 1,
    toolInvocation: { id, kind: 'invokeMcpTool', title: id, summary: id, status: 'executed', precedingText },
  };
}

function renderRow(message: ChatMessage, tools: ChatMessage[], lifecycle: MessageLifecycleState, showThinking = false, thinkingToolIds?: ReadonlySet<string>, showChatAvatars = false) {
  return renderToStaticMarkup(
    <MessageRow
      message={message} toolMessages={tools} actions={new Proxy({} as MessageRowActions, { get: () => vi.fn() })}
      fallbackAssistantName="Polaris" showThinking={showThinking} thinkingToolIds={thinkingToolIds} showChatAvatars={showChatAvatars}
      assistantAvatarUrl={null} assistantAvatarIconId={null} assistantAvatarShape="circle" assistantAvatarSize="small"
      assistantSigilSeed={null} userAvatarUrl={null} userAvatarIconId={null} userAvatarShape="circle" userAvatarSize="small"
      codeCardsById={{}} state={{ lifecycle, editing: null, isFocused: false, isThinkingCollapsed: false,
        isCodeExpanded: false, canEdit: false, canEditAssistant: false, canRetry: false,
        codeCardActionMode: 'hidden', codeCardProgress: null, messageCycleIndex: null }}
    />,
  );
}

it.each(['streaming-live', 'rest'] as const)('renders interleaved paragraphs and receipts in execution order (%s)', lifecycle => {
  const tools = [receipt('SearchTool', 'First paragraph'), receipt('OpenTool', 'Second paragraph'), receipt('ReadTool')];
  const html = renderRow(assistant, tools, lifecycle);
  expect(html.match(/First paragraph|Second paragraph|Final paragraph|SearchTool|OpenTool|ReadTool/g)).toEqual([
    'First paragraph', 'SearchTool', 'Second paragraph', 'OpenTool', 'ReadTool', 'Final paragraph',
  ]);
});

it('shows legacy receipts above the answer and keeps interrupted tool activity readable on its own', () => {
  expect(renderRow(assistant, [receipt('SearchTool')], 'rest')).toMatch(/SearchTool.*Final paragraph/s);
  expect(renderRow(receipt('SearchTool', 'First paragraph'), [], 'rest')).toMatch(/First paragraph.*SearchTool/s);
});

function renderTimeline(messages: ChatMessage[], showThinking: boolean, lifecycle: MessageLifecycleState = 'rest') {
  const covered = showThinking ? toolMessageIdsInThinking(messages) : undefined;
  return buildTimelineRenderItems(messages, covered)
    .map(item => renderRow(item.message, item.toolMessages, lifecycle, showThinking, covered)).join('');
}

it.each(['streaming-live', 'rest'] as const)('shows each receipt in only one place while preserving the interleaved reply (%s)', lifecycle => {
  const answer = { ...assistant, thinkingText: 'Check results' };
  const calls = [receipt('SearchTool', 'First paragraph'), receipt('OpenTool', 'Second paragraph')];
  for (const call of calls) call.toolInvocation!.originMessageId = answer.id;
  const messages = [...calls, answer];
  const active = renderTimeline(messages, true, lifecycle);
  expect(active).toContain('thinking-inline-trigger');
  expect(active).not.toContain('tool-product-stack');
  expect(active.match(/First paragraph|Second paragraph|Final paragraph/g)).toEqual(['First paragraph', 'Second paragraph', 'Final paragraph']);
  for (const html of [renderTimeline(messages, false, lifecycle), renderTimeline([...calls, assistant], true, lifecycle)]) {
    expect(html.match(/SearchTool|OpenTool/g)).toEqual(['SearchTool', 'OpenTool']);
  }
});

it('uses the same session boundaries as the sheet and keeps interrupted calls accessible', () => {
  const past = receipt('BeforeUser');
  const user: ChatMessage = { id: 'user', role: 'user', content: 'Go', timestamp: 2 };
  const trigger: ChatMessage = { id: 'trigger', role: 'system', origin: 'trigger-runtime', content: '', timestamp: 3 };
  const first = receipt('Standalone');
  const answer = { ...assistant, thinkingText: 'Check results' };
  const trailing = receipt('LegacyTrailing');
  trailing.toolInvocation!.originMessageId = answer.id;
  const interrupted = receipt('Interrupted');
  interrupted.toolInvocation!.originMessageId = 'missing-answer';
  const messages = [past, user, first, answer, trailing, trigger, interrupted];
  expect([...toolMessageIdsInThinking(messages)].sort()).toEqual(['LegacyTrailing', 'Standalone']);
  const html = renderTimeline(messages, true);
  expect(html.match(/>(BeforeUser|Standalone|LegacyTrailing|Interrupted)</g)).toEqual(['>BeforeUser<', '>Interrupted<']);
  expect(html).not.toContain('assistant-leading-tool-list');
});

it('makes the waiting star a thinking button only when the user shows thinking', () => {
  const waiting = { ...assistant, content: '' };
  expect(renderRow(waiting, [], 'streaming-stage', true)).toMatch(/<button[^>]*class="assistant-stage-live"/);
  expect(renderRow(waiting, [], 'streaming-stage', false)).toMatch(/<div class="assistant-stage-live"/);
  const received = renderRow({ ...waiting, thinkingText: 'First thought' }, [], 'streaming-stage', true);
  expect(received).toContain('thinking-inline-trigger');
  expect(received).not.toContain('class="assistant-stage-live"');
});

it.each(['rest', 'streaming-live'] as const)('splits only displayed assistant prose at blank lines (%s)', lifecycle => {
  const message = { ...assistant, content: 'first\r\nsecond\r\n\r\n  \r\nthird\n\n' };
  const split = renderRow(message, [], lifecycle, false, undefined, true);
  const normal = renderRow(message, [], lifecycle);
  expect(split.match(/class="bubble assistant"/g)).toHaveLength(2);
  expect(split.match(/data-message-id="answer"/g)).toHaveLength(1);
  expect(split.split('class="bubble assistant"')[1]).toMatch(/first.*second/s);
  expect(split.split('class="bubble assistant"')[2]).toContain('third');
  expect(normal.match(/class="bubble assistant /g)).toHaveLength(1);
});

it('keeps voice transcripts in their player and shows a tool receipt only once between text bubbles', () => {
  const clip = { id: 'clip', kind: 'file' as const, name: 'voice.mp3', mimeType: 'audio/mpeg',
    size: 1, assetId: 'clip', transcript: { text: 'first\n\nsecond', kind: 'sent' as const, replacesBody: true } };
  const message = { ...assistant, content: clip.transcript.text, attachments: [clip] };
  const html = renderRow(message, [receipt('SearchTool', 'before1\n\nbefore2')], 'rest', false, undefined, true);
  expect(html.match(/class="bubble assistant"/g)).toHaveLength(2);
  expect(html.match(/<audio/g)).toHaveLength(1);
  expect(html.match(/before1|before2|SearchTool|first|second/g)).toEqual(['before1','before2','SearchTool','first','second']);
});

it.each([true, false])('keeps audio separate when avatar layout is %s', avatars => {
  const clip = { id: 'voice', assetId: 'asset', kind: 'file' as const, mimeType: 'application/octet-stream', name: 'old.M4A', size: 1 };
  for (const role of ['assistant', 'user'] as const) {
    const message = { ...assistant, role, content: '', attachments: [clip] };
    const voiceOnly = renderRow(message, [], 'rest', false, undefined, avatars);
    expect(voiceOnly).toContain('class="chat-voice-play"');
    expect(voiceOnly).not.toMatch(/class="bubble (assistant|user)|chat-voice-transcript-toggle/);
    const mixed = renderRow({ ...message, content: '独立的文字' }, [], 'rest', false, undefined, avatars);
    expect(mixed).toMatch(/独立的文字.*class="chat-voice-play"/s);
  }
});
