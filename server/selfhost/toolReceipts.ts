import { randomUUID } from 'node:crypto';
import { prepareOutput } from './profileRules.js';
import type { AgentEvent } from '@earendil-works/pi-agent-core';
import type { ToolReceipt } from '../../shared/protocol/chat.js';

// Keep display text bounded. The original result still goes to Pi in full.
function excerpt(text: string, limit: number) {
  return text.length > limit ? text.slice(0, limit) + '\n…（显示已截断）' : text;
}

function resultText(result: { content?: unknown } | null | undefined) {
  if (!Array.isArray(result?.content)) return '';
  return excerpt(result.content.map(block => {
    if (block?.type === 'text' && typeof block.text === 'string') return block.text;
    if (block?.type === 'image') return '[图片]';
    return '';
  }).filter(Boolean).join('\n'), 16000);
}

export function observeToolReceipts(
  label: (name: string) => string,
  publish: (receipt: ToolReceipt, started: boolean) => void,
  thinkingOffset: () => number,
  outputRules?: string,
) {
  let round = 0;
  const active = new Map<string, ToolReceipt>();
  let precedingText = '';
  return async (event: AgentEvent) => {
    if (event.type === 'turn_start') {
      round++;
      precedingText = '';
    }
    // Pi finishes the assistant message before executing its tools. Only the
    // first call gets the prose, including when several tools run in one round.
    if (event.type === 'message_end' && event.message.role === 'assistant') {
      if (event.message.content.some(block => block.type === 'toolCall')) {
        const text = event.message.content.filter(block => block.type === 'text').map(block => block.text).join('');
        precedingText = text.trim() ? await prepareOutput(text, outputRules) : '';
      }
    }
    if (event.type === 'tool_execution_start') {
      const receipt: ToolReceipt = {
        id: randomUUID(), callId: event.toolCallId, name: event.toolName, label: label(event.toolName),
        ...(precedingText && { precedingText }),
        thinkingOffset: thinkingOffset(),
        round, startedAt: Date.now(), status: 'running',
        input: excerpt(JSON.stringify(event.args ?? {}, null, 2), 4000), output: '',
      };
      active.set(receipt.callId, receipt);
      precedingText = '';
      publish(receipt, true);
    }
    if (event.type !== 'tool_execution_update' && event.type !== 'tool_execution_end') return;
    const receipt = active.get(event.toolCallId);
    if (!receipt) return;
    if (event.type === 'tool_execution_update') {
      const output = resultText(event.partialResult);
      if (output && output !== receipt.output) {
        const update = { ...receipt, output };
        active.set(receipt.callId, update);
        publish(update, false);
      }
    } else {
      active.delete(receipt.callId);
      publish({ ...receipt, output: resultText(event.result) || receipt.output, status: event.isError ? 'failed' : 'executed' }, false);
    }
  };
}
