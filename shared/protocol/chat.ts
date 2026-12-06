// The HTTP boundary uses the same schemas as the client-side TypeScript types.
import { z } from 'zod';

const id = z.string().min(1).max(128);
const base = z.object({ opId: id, epoch: id, conversationId: id }).strict();
export const assetId = z.string().uuid();
const cardReference = z.object({
  id, title: z.string().max(512), cardNote: z.string().max(8000).optional(),
  language: z.string().max(128), code: z.string().max(64000),
  cardFaceCss: z.string().max(32000).optional(), mode: z.enum(['reference', 'continue']),
});
const branch = base.extend({ branchId: id, expectedHead: id.nullable() });
const flagPayload = z.object({ enabled: z.boolean() }).strict();
export const commandSchema = z.discriminatedUnion('type', [
  base.extend({
    type: z.literal('conversation.create'),
    payload: z
      .object({ title: z.string().trim().min(1).max(200).optional(), collaboratorId: id.nullable().optional(), activeProjectId: id.nullable().optional() })
      .strict()
      .optional(),
  }),
  branch.extend({
    type: z.literal('conversation.rename'),
    payload: z.object({ title: z.string().trim().min(1).max(200), previous: z.string() }).strict(),
  }),
  branch.extend({
    type: z.literal('conversation.pin'),
    payload: z.object({ pinned: z.boolean(), previous: z.boolean() }).strict(),
  }),
  branch.extend({ type: z.literal('conversation.memory'), payload: flagPayload }),
  branch.extend({ type: z.literal('conversation.privateRecall'), payload: flagPayload }),
  branch.extend({ type: z.literal('conversation.qq'), payload: flagPayload }),
  branch.extend({ type: z.literal('conversation.leto'), payload: flagPayload }),
  branch.extend({ type: z.literal('conversation.delete') }),
  branch.extend({ type: z.literal('conversation.fork'), payload: z.object({ versionId: id, newId: id }).strict() }),
  branch.extend({
    type: z.literal('message.send'),
    payload: z
      .object({ messageId: id, text: z.string().max(64000), cardReference: cardReference.optional(), assetIds: z.array(assetId).max(16).optional() })
      .strict()
      .refine((v) => !!v.text.trim() || !!v.assetIds?.length || !!v.cardReference),
  }),
  branch.extend({
    type: z.literal('message.edit'),
    payload: z
      .object({
        versionId: id,
        text: z.string().max(64000),
        assetIds: z.array(assetId).max(16).optional(),
        keepFollowing: z.boolean().optional(),
        generate: z.boolean(),
      })
      .strict(),
  }),
  branch.extend({
    type: z.literal('message.splice'),
    payload: z.object({
      // The original timeline may have older, unloaded pages. Only replace the suffix after this anchor.
      parentId: id.nullable(),
      rows: z.array(z.union([
        z.object({ versionId: id }).strict(),
        z.object({
          id, role: z.enum(['user','assistant','system']), content: z.string(), timestamp: z.number().int().nonnegative(),
          metadata: z.record(z.string(), z.json()), assetIds: z.array(assetId),
        }).strict(),
      ])),
    }).strict(),
  }),
  branch.extend({ type: z.literal('conversation.contextStart'), payload: z.object({ versionId: id.nullable() }).strict() }),
  branch.extend({ type: z.literal('message.delete'), payload: z.object({ versionId: id, scope: z.enum(['turn', 'reply']).optional() }).strict() }),
  branch.extend({ type: z.literal('voice.generate'), payload: z.object({ versionId: id }).strict() }),
  branch.extend({ type: z.literal('conversation.undo'), payload: z.object({ versionId: id }).strict() }),
  branch.extend({
    type: z.literal('message.retry'),
    payload: z.object({ versionId: id, instruction: z.string().trim().min(1).max(64000).optional() }).strict(),
  }),
  branch.extend({ type: z.literal('run.stop'), payload: z.object({ runId: id }).strict() }),
  branch.extend({ type: z.literal('branch.select'), payload: z.object({ branchId: id }).strict() }),
]);
export type Command = z.infer<typeof commandSchema>;
// A display receipt belongs to one execution, even when the provider reuses a tool call ID.
export interface ToolReceipt {
  id: string;
  callId: string;
  round: number;
  name: string;
  label: string;
  status: 'running' | 'executed' | 'failed';
  startedAt: number;
  precedingText?: string;
  // UTF-16 offset in this reply's thinkingText when execution started.
  thinkingOffset?: number;
  input: string;
  output: string;
}
export interface Turn {
  versionId: string;
  messageId: string;
  parentId: string | null;
  role: 'user' | 'assistant';
  origin?: 'trigger-runtime';
  text: string;
  createdAt: number;
  versionBranches?: string[];
  assets?: Asset[];
  cardReference?: z.infer<typeof cardReference>;
  native?: Record<string, unknown>;
  thinkingText?: string;
  toolReceipts?: ToolReceipt[];
  speech?: 'queued' | 'running' | 'failed' | 'interrupted' | 'done';
}
export interface Receipt {
  conversationId: string;
  branchId: string;
  head: string | null;
  cursor: number;
  runId?: string;
}

export interface AudioTranscript {
  callId?: string;
  text: string;
  kind: 'sent' | 'received' | 'readAloud';
  // Older imports put a voice-only message's transcript in its body.
  replacesBody: boolean;
}

export interface Asset {
  transcript?: AudioTranscript;
  id: string;
  name: string;
  mime: string;
  size: number;
  sha256: string;
}
export interface Branch {
  branchId: string;
  head: string | null;
}
export interface Timeline extends Branch {
  contextStartMessageId?: string | null;
  historyRevision?: string | null;
  conversationId: string;
  activeBranchId: string;
  title: string;
  branches: Branch[];
  messages: Turn[];
  before?: string;
  run: { id: string; status: string; error?: string | null; partial: string; thinkingText?: string | null; toolReceipts?: ToolReceipt[] } | null;
}
import type { CollaboratorConfig } from './collaborator.js';
export type { CollaboratorConfig } from './collaborator.js';
export interface Snapshot {
  collaborator?: CollaboratorConfig;
  collaboratorRevision?: string;
  collaboratorWritable?: boolean;
  collaboratorName?: string;
  collaboratorId?: string;
  epoch: string;
  cursor: number;
  conversations: (Branch & {
    conversationId: string;
    title: string;
    collaboratorId?: string | null;
    activeProjectId?: string | null;
    updatedAt?: number;
    pinnedAt?: number | null;
    memoryEnabled?: boolean;
    privateRecallEnabled?: boolean;
    qqConversation?: boolean;
  })[];
}
