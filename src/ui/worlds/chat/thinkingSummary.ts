import type { ChatMessage, ToolInvocation } from '../../../types/domain';
import type { I18nTranslator } from '../../../i18n';

export type ThinkingSummaryItem = {
  id: string;
  kind: 'action' | 'note';
  title: string;
  detail: string;
};

export type ThinkingSessionThoughtStep = {
  id: string;
  kind: 'thinking';
  label: string;
  preview: string;
  items: ThinkingSummaryItem[];
  rawText: string;
};

export type ThinkingSessionToolStep = {
  id: string;
  kind: 'tool';
  tool: ToolInvocation;
  message: ChatMessage;
};

export type ThinkingSessionStep = ThinkingSessionThoughtStep | ThinkingSessionToolStep;

export type ThinkingSessionRawSection = {
  id: string;
  label: string;
  content: string;
};

export type ThinkingSessionSummary = {
  statsLabel: string;
  hasTools: boolean;
  steps: ThinkingSessionStep[];
  rawSections: ThinkingSessionRawSection[];
};

export type ThinkingSummaryCopy = {
  previewFallback: () => string;
  statsLabel: (thoughtCount: number, toolCount: number) => string;
  phaseLabel: (args: {
    phaseIndex: number;
    phaseCount: number;
    hasToolsBefore: boolean;
    hasToolsAfter: boolean;
  }) => string;
};

export function createThinkingSummaryCopy(t: I18nTranslator['t']): ThinkingSummaryCopy {
  return {
    previewFallback: () => t('chat.thinking.previewFallback'),
    statsLabel: (thoughtCount, toolCount) => {
      if (thoughtCount > 0 && toolCount > 0) {
        return t('chat.thinking.stats.thoughtAndTool', { thoughtCount, toolCount });
      }
      if (thoughtCount > 0) {
        return t('chat.thinking.stats.thought', { thoughtCount });
      }
      if (toolCount > 0) {
        return t('chat.thinking.stats.tool', { toolCount });
      }
      return t('chat.thinking.stats.run');
    },
    phaseLabel: (args) => {
      const {
        phaseIndex,
        phaseCount,
        hasToolsBefore,
        hasToolsAfter
      } = args;

      if (phaseCount <= 1) {
        if (hasToolsBefore || hasToolsAfter) return t('chat.thinking.phase.connectRun');
        return t('chat.thinking.phase.currentThought');
      }

      if (phaseIndex === 0) {
        return hasToolsAfter ? t('chat.thinking.phase.firstDirection') : t('chat.thinking.phase.firstJudgement');
      }

      if (phaseIndex === phaseCount - 1) {
        return hasToolsBefore ? t('chat.thinking.phase.finalAnswer') : t('chat.thinking.phase.finalJudgement');
      }

      return t('chat.thinking.phase.continue');
    }
  };
}

const ACTION_PATTERN = /^(解压|审视|检查|读取|查看|分析|整理|追踪|确认|提取|生成|计划|修复|定位|判断|比较|对照|汇总|梳理)/;
const LIST_ITEM_PATTERN = /^([\-*+•●○▪◦]|\d+[.)]|[A-Za-z][.)])\s+/;
const HEADING_LINE_PATTERN = /^([A-Z][A-Z\s/-]{2,}|[A-Za-z][A-Za-z\s]{0,28}|[\u4e00-\u9fff]{1,14})([:：])$/;

function normalizeThinkingText(thinkingText: string) {
  return thinkingText
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function splitSentences(text: string) {
  const sentences: string[] = [];
  let startIndex = 0;

  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (!character || !'。！？!?；;'.includes(character)) continue;

    const sentence = text.slice(startIndex, index + 1).trim();
    if (sentence) sentences.push(sentence);
    startIndex = index + 1;
  }

  const tail = text.slice(startIndex).trim();
  if (tail) sentences.push(tail);
  return sentences;
}

function splitLongSentenceGroup(paragraph: string) {
  const sentences = splitSentences(paragraph);

  if (sentences.length <= 2) return [paragraph];

  const groups: string[] = [];
  let current = '';

  sentences.forEach((sentence) => {
    const next = current ? `${current} ${sentence}` : sentence;
    if (current && next.length > 140) {
      groups.push(current);
      current = sentence;
      return;
    }
    current = next;
  });

  if (current) groups.push(current);
  return groups.length > 1 ? groups : [paragraph];
}

function splitThinkingBlock(block: string) {
  const lines = block
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length === 0) return [];
  if (lines.length === 1) return splitLongSentenceGroup(lines[0]);

  const hasExplicitStructure = lines.some((line) =>
    LIST_ITEM_PATTERN.test(line) || HEADING_LINE_PATTERN.test(line)
  );

  if (!hasExplicitStructure) {
    return splitLongSentenceGroup(lines.join(' '));
  }

  const paragraphs: string[] = [];
  let current = '';

  lines.forEach((line) => {
    if (HEADING_LINE_PATTERN.test(line)) {
      if (current) paragraphs.push(current);
      paragraphs.push(line);
      current = '';
      return;
    }

    if (LIST_ITEM_PATTERN.test(line)) {
      if (current) paragraphs.push(current);
      paragraphs.push(line);
      current = '';
      return;
    }

    current = current ? `${current} ${line}` : line;
  });

  if (current) paragraphs.push(current);
  return paragraphs;
}

function splitThinkingParagraphs(thinkingText: string) {
  const normalized = normalizeThinkingText(thinkingText);
  if (!normalized) return [];

  const paragraphs = normalized
    .split(/\n{2,}/)
    .flatMap((block) => splitThinkingBlock(block))
    .map((part) => part.replace(/^[\-\d.)、\s]+/, '').trim())
    .filter(Boolean);

  if (paragraphs.length > 0) return paragraphs;

  return splitSentences(normalized);
}

function summarizeTitle(paragraph: string) {
  const compact = paragraph.replace(/\s+/g, ' ').trim();
  const firstClause = compact.split(/[，。！？!?；;:：]/)[0]?.trim() ?? compact;
  if (firstClause.length <= 26) return firstClause;
  return `${firstClause.slice(0, 24)}...`;
}

function detectKind(text: string): ThinkingSummaryItem['kind'] {
  return ACTION_PATTERN.test(text) ? 'action' : 'note';
}

export function buildThinkingSummary(thinkingText: string, limit?: number): ThinkingSummaryItem[] {
  const paragraphs = splitThinkingParagraphs(thinkingText);
  const visibleParagraphs =
    typeof limit === 'number' && Number.isFinite(limit)
      ? paragraphs.slice(0, Math.max(0, Math.floor(limit)))
      : paragraphs;

  return visibleParagraphs
    .map((paragraph, index) => ({
      id: `thinking-${index}`,
      kind: detectKind(paragraph),
      title: summarizeTitle(paragraph),
      detail: paragraph
    }));
}

export function buildThinkingPreview(thinkingText: string, copy: ThinkingSummaryCopy) {
  const first = buildThinkingSummary(thinkingText, 1)[0];
  if (!first) return copy.previewFallback();
  return first.detail.length <= 80 ? first.detail : `${first.detail.slice(0, 80)}...`;
}

function breaksThinkingSession(message: ChatMessage) {
  return (message.role === 'user' && !message.toolInvocation)
    || (message.role === 'system' && message.origin !== 'tool-runtime');
}

// Older clients store a reply's tool messages immediately after it.
function thinkingSessionEnd(messages: ChatMessage[], index: number) {
  let end = index + 1;
  while (messages[end]?.origin === 'tool-runtime' && messages[end].toolInvocation?.originMessageId === messages[index].id) {
    end++;
  }
  return end;
}

// A sheet covers earlier calls in this turn and any trailing receipts owned by its reply.
export function toolMessageIdsInThinking(messages: ChatMessage[]): ReadonlySet<string> {
  const ids = new Set<string>();
  let hasThinkingAhead = false;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (breaksThinkingSession(message)) hasThinkingAhead = false;
    else if (message.toolInvocation) {
      if (hasThinkingAhead) ids.add(message.id);
    } else if (message.role === 'assistant' && message.thinkingText?.trim()) {
      hasThinkingAhead = true;
      const end = thinkingSessionEnd(messages, index);
      for (let trailing = index + 1; trailing < end; trailing++) ids.add(messages[trailing].id);
    }
  }
  return ids;
}

function collectThinkingSessionMessages(messages: ChatMessage[], activeMessageId: string) {
  const activeIndex = messages.findIndex((message) => message.id === activeMessageId);
  if (activeIndex < 0) return [];

  let startIndex = activeIndex;
  for (let index = activeIndex - 1; index >= 0; index -= 1) {
    const message = messages[index];

    if (breaksThinkingSession(message)) break;

    startIndex = index;
  }

  return messages.slice(startIndex, thinkingSessionEnd(messages, activeIndex));
}

export function buildThinkingSessionSummary(
  messages: ChatMessage[],
  activeMessageId: string,
  copy: ThinkingSummaryCopy,
  itemLimit?: number
): ThinkingSessionSummary | null {
  const sessionMessages = collectThinkingSessionMessages(messages, activeMessageId);
  if (sessionMessages.length === 0) return null;

  const thoughtMessages = sessionMessages.filter((message) =>
    message.role === 'assistant'
    && !message.toolInvocation
    && Boolean(message.thinkingText?.trim())
  );
  const toolMessages = sessionMessages.filter((message) => Boolean(message.toolInvocation));
  const thoughtMessageIds = new Set(thoughtMessages.map((message) => message.id));
  let thoughtPhaseIndex = 0;

  const steps = sessionMessages.flatMap<ThinkingSessionStep>((message, sessionIndex) => {
    if (message.toolInvocation) {
      return [{
        id: message.id,
        kind: 'tool',
        tool: message.toolInvocation,
        message
      }];
    }

    if (!thoughtMessageIds.has(message.id) || !message.thinkingText?.trim()) {
      return [];
    }

    const phaseIndex = thoughtPhaseIndex;
    thoughtPhaseIndex += 1;
    const hasToolsBefore = sessionMessages
      .slice(0, sessionIndex)
      .some((candidate) => Boolean(candidate.toolInvocation));
    const hasToolsAfter = sessionMessages
      .slice(sessionIndex + 1)
      .some((candidate) => Boolean(candidate.toolInvocation));

    return [{
      id: message.id,
      kind: 'thinking',
      label: copy.phaseLabel({
        phaseIndex,
        phaseCount: thoughtMessages.length,
        hasToolsBefore,
        hasToolsAfter
      }),
      preview: buildThinkingPreview(message.thinkingText, copy),
      items: buildThinkingSummary(message.thinkingText, itemLimit),
      rawText: message.thinkingText
    }];
  });

  if (steps.length === 0) return null;

  const rawSections = steps.flatMap<ThinkingSessionRawSection>((step) =>
    step.kind === 'thinking'
      ? [{
          id: `${step.id}-raw`,
          label: step.label,
          content: step.rawText
        }]
      : []
  );
  const hasTools = toolMessages.length > 0;

  return {
    statsLabel: copy.statsLabel(thoughtMessages.length, toolMessages.length),
    hasTools,
    steps,
    rawSections
  };
}
