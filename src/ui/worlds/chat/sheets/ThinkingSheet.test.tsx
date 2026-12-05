import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { ChatMessage } from '../../../../types/domain';
import { ThinkingSheet } from './ThinkingSheet';

it('keeps the details of repeated calls on their respective thinking cards', () => {
  const answer: ChatMessage = { id: 'answer', role: 'assistant', timestamp: 3, content: 'Done', thinkingText: 'Check sources' };
  const calls: ChatMessage[] = ['first', 'second'].map((result, i) => ({
    id: result, role: 'system', origin: 'tool-runtime', content: 'Search', timestamp: i,
    toolInvocation: {
      id: result, kind: 'invokeMcpTool', title: 'Search', summary: 'Search', status: 'executed',
      detailText: `query ${i}\n\n${result} result`, originMessageId: answer.id,
    },
  }));
  const markup = renderToStaticMarkup(<ThinkingSheet message={answer} messages={[...calls, answer]} assistantName="Polaris" onClose={() => {}} />);
  const cards = Array.from(markup.matchAll(/<details\b[^>]*>([\s\S]*?)<\/details>/g), match => match[1]);
  expect(cards).toHaveLength(2);
  for (const [i, result] of ['first', 'second'].entries()) {
    expect(cards[i]).toMatch(/<summary>.*Search.*<\/summary>/s);
    expect(cards[i]).toContain(`query ${i}\n\n${result} result`);
  }
});
