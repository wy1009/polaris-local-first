import { randomUUID } from 'node:crypto';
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

export function observeToolReceipts(label: (name: string) => string, publish: (receipt: ToolReceipt) => void) {
  let round = 0;
  const active = new Map<string, ToolReceipt>();
  return (event: AgentEvent) => {
    if (event.type === 'turn_start') round++;
    if (event.type === 'tool_execution_start') {
      const receipt: ToolReceipt = {
        id: randomUUID(), callId: event.toolCallId, name: event.toolName, label: label(event.toolName),
        round, startedAt: Date.now(), status: 'running',
        input: excerpt(JSON.stringify(event.args ?? {}, null, 2), 4000), output: '',
      };
      active.set(receipt.callId, receipt);
      publish(receipt);
    }
    if (event.type !== 'tool_execution_update' && event.type !== 'tool_execution_end') return;
    const receipt = active.get(event.toolCallId);
    if (!receipt) return;
    if (event.type === 'tool_execution_update') {
      const output = resultText(event.partialResult);
      if (output && output !== receipt.output) {
        const update = { ...receipt, output };
        active.set(receipt.callId, update);
        publish(update);
      }
    } else {
      active.delete(receipt.callId);
      publish({ ...receipt, output: resultText(event.result) || receipt.output, status: event.isError ? 'failed' : 'executed' });
    }
  };
}
