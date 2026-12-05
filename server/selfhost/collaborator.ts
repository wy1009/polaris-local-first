import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { collaboratorFields, mergeCollaborator, safeImportedFields, type CollaboratorPatch, type CollaboratorConfig } from '../../shared/protocol/collaborator.js';

export const defaultSystemPrompt = 'You are a conversational assistant.';

function profile(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stringField(value: unknown, fallback: string) {
  return typeof value === 'string' ? value : fallback;
}

// Native Polaris imports keep the active profile in the generation's domain file.
// Aru can additionally supply corrected fields in SQLite after the initial import.
export function importedCollaborator(databasePath: string) {
  const path = join(dirname(databasePath), 'imports', 'persona.json');
  if (!existsSync(path)) return {};
  let domain: Record<string, unknown>;
  try {
    domain = profile(JSON.parse(readFileSync(path, 'utf8')));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return {};
  }
  if (typeof domain.activeCollaboratorId !== 'string' || !Array.isArray(domain.personas)) return {};
  const source = profile(domain.personas.find(persona => profile(persona).id === domain.activeCollaboratorId));
  return { ...safeImportedFields(source), id: domain.activeCollaboratorId, legacyEntries: profile(source.memory).personalMemories,
    assistantAvatarAssetId: source.assistantAvatarAssetId, userAvatarAssetId: source.userAvatarAssetId };

}

// Freeze the pre-Serein list before a client updates another preference. The empty marker
// survives restores so deleted entries cannot be re-seeded from an older native archive.
export function stageLegacyEntryMemories(db: DatabaseSync, imported: Record<string, unknown>) {
  const row = db.prepare("SELECT value FROM settings WHERE name='collaboratorOverrides'").get();
  const overrides = row ? JSON.parse(String(row.value)) : {};
  const legacy = overrides.memory?.personalMemories ?? imported.legacyEntries;
  if (Array.isArray(legacy)) {
    const entries = legacy.filter((item): item is string => typeof item === 'string' && !!item.trim());
    db.prepare("INSERT OR IGNORE INTO settings VALUES ('sereinEntryImport',?)").run(JSON.stringify(entries));
  }
  if (overrides.memory && 'personalMemories' in overrides.memory) {
    delete overrides.memory.personalMemories;
    db.prepare("UPDATE settings SET value=? WHERE name='collaboratorOverrides'").run(JSON.stringify(overrides));
  }
}

export function storedOverrides(db: DatabaseSync): CollaboratorPatch {
  const row = db.prepare("SELECT value FROM settings WHERE name='collaboratorOverrides'").get();
  return row ? collaboratorFields.parse(JSON.parse(String(row.value))) : {};
}

export function profileImageIds(config: CollaboratorConfig) {
  return [config.assistantAvatarAssetId, config.userAvatarAssetId, config.room?.backgroundAssetId]
    .filter((id): id is string => !!id).map(id => id.slice('server-asset:'.length));
}

export function collaboratorConfig(db: DatabaseSync, imported: Record<string, unknown>, epoch: string, fallbackPrompt = defaultSystemPrompt) {
  const activeId = typeof imported.id === 'string' ? imported.id : null;
  const row = db.prepare(`SELECT id,data FROM imported_meta WHERE kind='persona' AND json_valid(data)
    AND (? IS NULL OR id=?) ORDER BY rowid LIMIT 1`).get(activeId, activeId);
  const meta = row ? profile(JSON.parse(String(row.data))) : {};
  const field = (key: string, fallback = '') => stringField(meta[key], stringField(imported[key], fallback));
  const extras = safeImportedFields(imported);
  for (const key of ['assistantAvatarAssetId', 'userAvatarAssetId'] as const) {
    if (typeof imported[key] !== 'string') continue;
    const asset = db.prepare("SELECT u.id FROM imported_meta m,json_each(m.data) j JOIN uploads u ON u.id=j.value WHERE m.kind='assets' AND m.id='ids' AND j.key=? AND u.ready=1 AND u.mime LIKE 'image/%'").get(imported[key]);
    if (asset) extras[key] = 'server-asset:' + asset.id;
  }
  const overrides = storedOverrides(db);
  const saved = db.prepare("SELECT value FROM settings WHERE name='persona'").get();
  const hasPersona = activeId || row || overrides.baseId !== undefined || overrides.generatedPromptMode !== undefined;
  const compiledPrompt = stringField(saved?.value, field('compiledPrompt', hasPersona ? '' : fallbackPrompt));
  // Native archives can store whitespace verbatim. An empty SQLite value otherwise records a manual clear.
  const cleared = saved && !compiledPrompt.trim() && (compiledPrompt === '' || compiledPrompt !== imported.compiledPrompt);
  const base: CollaboratorConfig = {
    ...extras,
    id: stringField(row?.id, stringField(imported.id, 'server:' + epoch)),
    name: field('name', '服务端协作者'),
    description: field('description'),
    purpose: field('purpose'),
    userName: field('userName'),
    messageTemplate: field('messageTemplate', '{{ message }}'),
    compiledPrompt,
    ...(cleared && { generatedPromptMode: 'off' as const }),
  };
  const config = mergeCollaborator(base, overrides);
  // A new device may fill missing fields, but a deliberately cleared field is authoritative.
  const missing = (['name', 'description', 'purpose', 'userName', 'messageTemplate'] as const)
    .filter(key => overrides[key] === undefined && typeof meta[key] !== 'string' && typeof imported[key] !== 'string') as string[];
  if (!saved && typeof meta.compiledPrompt !== 'string' && typeof imported.compiledPrompt !== 'string')
    missing.push('compiledPrompt');
  if (missing.length) config.defaultedFields = missing;
  return { config, revision: createHash('sha256').update(JSON.stringify(config)).digest('hex') };
}
