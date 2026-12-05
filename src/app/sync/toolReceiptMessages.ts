import type { Timeline, ToolReceipt } from '../../../shared/protocol/chat';
import type { I18nTranslator } from '../../i18n';
import type { ChatMessage } from '../../types/domain';

// Expand receipts only for presentation. Edits, forks and model requests still address real versions.
export function toolReceiptMessages(messages: ChatMessage[], timeline: Timeline | null, t: I18nTranslator['t']) {
  if (!timeline) return messages;
  const byOwner = new Map<string, ToolReceipt[]>();
  for (const turn of timeline.messages) {
    if (turn.toolReceipts?.length) byOwner.set(turn.versionId, turn.toolReceipts);
  }
  const run = timeline.run;
  if (run?.toolReceipts?.length) byOwner.set(run.id, run.toolReceipts);
  if (!byOwner.size) return messages;
  return messages.flatMap(message => {
    const receipts = byOwner.get(message.id);
    if (!receipts) return [message];
    const toolMessages: ChatMessage[] = receipts.map(receipt => {
      const id = 'receipt:' + receipt.id;
      const summary = receipt.label;
      const detailText = [
        t('chat.toolReceipt.round', { round: receipt.round, name: receipt.name }),
        receipt.input && t('chat.toolReceipt.input', { text: receipt.input }),
        receipt.output && t('chat.toolReceipt.output', { text: receipt.output }),
      ].filter(Boolean).join('\n\n');
      return {
        id, role: 'system', origin: 'tool-runtime', content: summary, timestamp: receipt.startedAt,
        toolInvocation: {
          id, kind: 'invokeMcpTool', toolName: receipt.name, toolCallId: receipt.callId,
          originMessageId: message.role === 'assistant' ? message.id : undefined,
          precedingText: receipt.precedingText, thinkingOffset: receipt.thinkingOffset,
          title: receipt.label, summary, detailText, status: receipt.status,
        },
      };
    });
    return message.role === 'assistant' ? [...toolMessages, message] : [message, ...toolMessages];
  });
}
