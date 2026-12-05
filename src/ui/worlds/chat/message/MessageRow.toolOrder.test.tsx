import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { ChatMessage } from '../../../../types/domain';
import { MessageRow, type MessageRowActions, type MessageLifecycleState } from './MessageRow';

const assistant: ChatMessage = { id: 'answer', role: 'assistant', content: 'Final paragraph', timestamp: 1 };
function receipt(id: string, precedingText?: string): ChatMessage {
  return {
    id, role: 'system', origin: 'tool-runtime', content: id, timestamp: 1,
    toolInvocation: { id, kind: 'invokeMcpTool', title: id, summary: id, status: 'executed', precedingText },
  };
}

function renderRow(message: ChatMessage, tools: ChatMessage[], lifecycle: MessageLifecycleState) {
  return renderToStaticMarkup(
    <MessageRow
      message={message} toolMessages={tools} actions={new Proxy({} as MessageRowActions, { get: () => vi.fn() })}
      fallbackAssistantName="Polaris" showThinking={false} showChatAvatars={false}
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
