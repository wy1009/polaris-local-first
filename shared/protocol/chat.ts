// The HTTP boundary uses the same schemas as the client-side TypeScript types.
import { z } from 'zod';

const id = z.string().min(1).max(128);
const text = z
  .string()
  .min(1)
  .max(64_000)
  .refine((value) => value.trim().length > 0);
const base = z.object({ opId: id, epoch: id, conversationId: id }).strict();
const branch = base.extend({ branchId: id, expectedHead: id.nullable() });
export const commandSchema = z.discriminatedUnion('type', [
  base.extend({ type: z.literal('conversation.create') }),
  branch.extend({ type: z.literal('message.send'), payload: z.object({ messageId: id, text }).strict() }),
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
}
export interface Receipt {
  conversationId: string;
  branchId: string;
  head: string | null;
  cursor: number;
  runId?: string;
}
