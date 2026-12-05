import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import type { ChatMessage } from '../../../../types/domain';
import { ThinkingSheet } from './ThinkingSheet';

const toolActions = { saveImageAttachment: vi.fn(), applyToolPreview: vi.fn(), saveToolPreview: vi.fn(), rollbackToolPreview: vi.fn(), openToolbox: vi.fn() };

it('keeps the details of repeated calls on their respective thinking cards', () => {
  const answer: ChatMessage = { id: 'answer', role: 'assistant', timestamp: 3, content: 'Done', thinkingText: 'Check sources' };
  const calls: ChatMessage[] = ['first', 'second'].map((result, i) => ({
    id: result, role: 'system', origin: 'tool-runtime', content: 'Search', timestamp: i,
    toolInvocation: {
      id: result, kind: 'invokeMcpTool', title: 'Search', summary: 'Search', status: 'executed',
      detailText: `query ${i}\n\n${result} result`, originMessageId: answer.id,
    },
  }));
  const markup = renderToStaticMarkup(<ThinkingSheet message={answer} messages={[...calls, answer]} toolActions={toolActions} assistantName="Polaris" onClose={() => {}} />);
  const cards = Array.from(markup.matchAll(/<details\b[^>]*>([\s\S]*?)<\/details>/g), match => match[1]);
  expect(cards).toHaveLength(2);
  for (const [i, result] of ['first', 'second'].entries()) {
    expect(cards[i]).toMatch(/<summary>.*Search.*<\/summary>/s);
    expect(cards[i]).toContain(`query ${i}\n\n${result} result`);
  }
});

it('keeps the original preview controls available inside thinking', () => {
  const answer: ChatMessage = { id: 'answer', role: 'assistant', timestamp: 1, content: '', thinkingText: 'Choose a theme' };
  const tool: ChatMessage = {
    id: 'call', role: 'system', origin: 'tool-runtime', timestamp: 2, content: '',
    toolInvocation: { id: 'call', kind: 'applyPreset', originMessageId: answer.id, status: 'preview', title: 'Theme preview', summary: 'Try the new colors' }
  };
  const html = renderToStaticMarkup(<ThinkingSheet message={answer} messages={[answer, tool]} toolActions={toolActions} assistantName="Polaris" onClose={() => {}} />);
  expect(html).toContain('Theme preview');
  expect(html).toContain('tool-event-actions');
});

it('can open before the first chunk, and only shows an empty waiting state while streaming', () => {
  const reply: ChatMessage = { id: 'run', role: 'assistant', timestamp: 1, content: '' };
  const render = (streaming: boolean) => renderToStaticMarkup(<ThinkingSheet message={reply} messages={[reply]}
    streaming={streaming} toolActions={toolActions} assistantName="Polaris" onClose={() => {}} />);
  expect(render(true)).toContain('role="status"');
  expect(render(false)).toBe('');
  reply.thinkingText = 'First thought';
  expect(render(true)).toContain('First thought');
  expect(render(false)).toContain('First thought');
});
