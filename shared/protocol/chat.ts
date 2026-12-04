// The HTTP boundary uses the same schemas as the client-side TypeScript types.
import { z } from 'zod';

const id = z.string().min(1).max(128);
const text = z
  .string()
  .min(1)
  .max(64_000)
  .refine((value) => value.trim().length > 0);
const base = z.object({ opId: id, epoch: id, conversationId: id }).strict();
export const assetId = z.string().uuid();
const branch = base.extend({ branchId: id, expectedHead: id.nullable() });
export const commandSchema = z.discriminatedUnion('type', [
  base.extend({
    type: z.literal('conversation.create'),
    payload: z
      .object({ title: z.string().trim().min(1).max(200) })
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
  branch.extend({ type: z.literal('conversation.delete') }),
  branch.extend({
    type: z.literal('message.send'),
    payload: z
      .object({ messageId: id, text: z.string().max(64000), assetIds: z.array(assetId).max(16).optional() })
      .strict()
      .refine((v) => !!v.text.trim() || !!v.assetIds?.length),
  }),
  branch.extend({
    type: z.literal('message.edit'),
    payload: z
      .object({
        versionId: id,
        text,
        generate: z.boolean(),
      })
      .strict(),
  }),
  branch.extend({ type: z.literal('message.delete'), payload: z.object({ versionId: id }).strict() }),
  branch.extend({ type: z.literal('voice.generate'), payload: z.object({ versionId: id }).strict() }),
  branch.extend({ type: z.literal('message.retry'), payload: z.object({ versionId: id }).strict() }),
  branch.extend({ type: z.literal('run.stop'), payload: z.object({ runId: id }).strict() }),
  branch.extend({ type: z.literal('branch.select'), payload: z.object({ branchId: id }).strict() }),
]);
export type Command = z.infer<typeof commandSchema>;
export interface Turn {
  versionId: string;
  messageId: string;
  parentId: string | null;
  role: 'user' | 'assistant';
  text: string;
  createdAt: number;
  assets?: Asset[];
  speech?: 'queued' | 'running' | 'failed' | 'interrupted' | 'done';
}
export interface Receipt {
  conversationId: string;
  branchId: string;
  head: string | null;
  cursor: number;
  runId?: string;
}

export interface Asset {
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
  conversationId: string;
  activeBranchId: string;
  title: string;
  branches: Branch[];
  messages: Turn[];
  before?: string;
  run: { id: string; status: string; error?: string | null; partial: string } | null;
}
export interface Snapshot {
  collaboratorName?: string;
  epoch: string;
  cursor: number;
  conversations: (Branch & {
    conversationId: string;
    title: string;
    updatedAt?: number;
    pinnedAt?: number | null;
  })[];
}
