import { z } from 'zod';

const short = z.string().max(512);
const text = z.string().max(256_000);
const list = z.array(z.string().max(8000)).max(512);
const image = z
  .string()
  .regex(/^server-asset:[0-9a-f-]{36}$/)
  .nullable();
const icon = z
  .enum([
    'openai',
    'claude',
    'deepseek',
    'gemini',
    'kimi',
    'mimo',
    'mistral',
    'perplexity',
    'qwen',
    'xai',
    'doubao',
  ])
  .nullable();
const shape = z.enum(['rounded', 'circle']);
const size = z.enum(['small', 'medium', 'large']);
const limits = (min: number, max: number, integer = false) =>
  z
    .string()
    .max(24)
    .refine(
      (v) =>
        v === '' ||
        (v.trim() !== '' &&
          Number.isFinite(Number(v)) &&
          Number(v) >= min &&
          Number(v) <= max &&
          (!integer || Number.isInteger(Number(v)))),
    );

export const ruleSchema = z
  .object({
    id: short.min(1),
    name: short,
    enabled: z.boolean(),
    schedule: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('daily'), time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/) }),
      z.object({ kind: z.literal('interval'), everyMinutes: z.number().int().min(1).max(525600) }),
    ]),
    timeZone: short.refine((v) => {
      try {
        new Intl.DateTimeFormat('en', { timeZone: v });
        return !!v;
      } catch {
        return false;
      }
    }),
    conversationId: short.nullable(),
    prompt: z.string().trim().min(1).max(64000),
    createdAt: z.number().int().nonnegative(),
  })
  .strict();

export const roomSchema = z
  .object({
    showChatAvatars: z.boolean(),
    backgroundAssetId: image,
    backgroundFit: z.enum(['contain', 'cover']),
    backgroundDim: z.number().min(0).max(1),
    backgroundOpacity: z.number().min(0).max(1),
    backgroundBlur: z.number().min(0).max(28),
    starColor: z
      .string()
      .regex(/^#[0-9a-f]{3,8}$/i)
      .nullable(),
    starOpacity: z.number().min(0).max(1),
    starGlow: z.number().min(0).max(1),
    starScale: z.number().min(0.5).max(2),
    starWarmth: z.number().min(0).max(1),
    customCSS: text,
    presetCSS: text,
    generatedCSS: text,
    activePresetId: short.nullable(),
    cssVariables: z.record(z.string().max(160), z.string().max(4096)),
  })
  .partial()
  .strict();

export const advancedSchema = z
  .object({
    snippets: list,
    regexRules: text,
    regexTriggers: text,
    providerId: short,
    modelOverride: short,
    temperature: limits(0, 2),
    topP: limits(0, 1),
    maxTokens: limits(1, 128000, true),
    contextMessageLimit: limits(1, 10000, true),
    streaming: z.boolean(),
    thinkingBudget: text,
    showThinking: z.boolean(),
  })
  .partial()
  .strict();

export const memorySchema = z
  .object({
    inheritGlobal: z.boolean(),
    crossConversationRecallEnabled: z.boolean(),
  })
  .partial()
  .strict();

export const collaboratorFields = z
  .object({
    name: short,
    description: text,
    purpose: text,
    compiledPrompt: text,
    generatedPromptMode: z.enum(['vnext', 'off']),
    baseId: z.enum(['blank', 'subject', 'null', 'living', 'executor', 'guardian', 'catgirl', 'monday', 'custom']),
    userName: short,
    messageTemplate: text,
    systemTimeContextEnabled: z.boolean(),
    advanced: advancedSchema,
    memory: memorySchema,
    mcp: z.object({ inheritGlobal: z.boolean(), serverIds: z.array(short).max(512) }).partial().strict(),
    assistantAvatarAssetId: image,
    userAvatarAssetId: image,
    assistantAvatarIconId: icon,
    userAvatarIconId: icon,
    assistantAvatarShape: shape,
    userAvatarShape: shape,
    assistantAvatarSize: size,
    userAvatarSize: size,
    relationship: z.enum(['partner', 'companion', 'assistant', 'roleplay']),
    expression: z.enum(['reserved', 'natural', 'intimate', 'unbounded']),
    tags: z.object({ temperament: list, interaction: list, expression: list, thinking: list, action: list }),
    deepDefinition: z
      .object({
        identityHint: text,
        missionHint: text,
        conflictPriority: text,
        conflictReason: text,
        avoidBecoming: text,
        correctiveAction: text,
        vulnerableFirst: text,
        vulnerableThen: text,
        hardBoundary: text,
        hardBoundaryAction: text,
      })
      .partial()
      .strict(),
    room: roomSchema,
    voice: z.object({ voiceId: short, model: short }).partial().strict(),
    rules: z
      .array(ruleSchema)
      .max(200)
      .refine((rs) => new Set(rs.map((r) => r.id)).size === rs.length),
  })
  .partial()
  .strict();

export type CollaboratorPatch = z.infer<typeof collaboratorFields>;
export type ScheduleRule = z.infer<typeof ruleSchema>;
export interface CollaboratorConfig extends CollaboratorPatch {
  defaultedFields?: string[];
  id: string;
  name: string;
  description: string;
  purpose: string;
  userName: string;
  compiledPrompt: string;
  messageTemplate: string;
}

export function mergeCollaborator<T extends CollaboratorPatch>(base: T, patch: CollaboratorPatch): T {
  const next = { ...base, ...patch };
  for (const key of ['advanced', 'memory', 'mcp', 'room', 'voice', 'deepDefinition'] as const) {
    if (patch[key]) Object.assign(next, { [key]: { ...base[key], ...patch[key] } });
  }
  return next;
}
function allowed(source: Record<string, unknown>, shape: Record<string, z.ZodType>) {
  const values: Record<string, unknown> = {};
  for (const [key, schema] of Object.entries(shape)) {
    if (source[key] === undefined) continue;
    const field = schema.safeParse(source[key]);
    if (field.success) values[key] = field.data;
  }
  return values;
}

export function safeImportedFields(source: Record<string, unknown>): CollaboratorPatch {
  const fields = allowed(source, collaboratorFields.shape);
  for (const key of ['advanced', 'memory', 'mcp'] as const) {
    const nested = allowed(
      (source[key] ?? {}) as Record<string, unknown>,
      collaboratorFields.shape[key].unwrap().shape,
    );
    if (Object.keys(nested).length) fields[key] = nested;
  }
  return fields;
}

type Fields = Record<string, unknown>;
const nested = new Set(['advanced', 'memory', 'mcp', 'room', 'voice', 'deepDefinition']);

// Copy only non-default local values into fields that the server has never configured.
// An explicit empty string, null image, or empty list must survive login on an older device.
export function missingLocalSettings(local: Fields, defaults: Fields, server: CollaboratorConfig) {
  const result: Fields = {};
  for (const [key, schema] of Object.entries(collaboratorFields.shape)) {
    const value = local[key];
    if (value === undefined) continue;
    const existing = (server as unknown as Fields)[key];
    if (nested.has(key)) {
      const fields = Object.entries(value as Fields).filter(
        ([field, item]) =>
          (existing as Fields | undefined)?.[field] === undefined &&
          JSON.stringify(item) !== JSON.stringify((defaults[key] as Fields | undefined)?.[field]),
      );
      if (fields.length) result[key] = schema.parse(Object.fromEntries(fields));
    } else if (
      (existing === undefined || server.defaultedFields?.includes(key)) &&
      JSON.stringify(value) !== JSON.stringify(defaults[key])
    ) {
      result[key] = schema.parse(value);
    }
  }
  return result as CollaboratorPatch;
}
