import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import type { CollaboratorConfig } from '../../shared/protocol/chat.js';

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
  return profile(domain.personas.find(persona => profile(persona).id === domain.activeCollaboratorId));
}

export function storedPrompt(db: DatabaseSync, fallback: string) {
  return stringField(db.prepare("SELECT value FROM settings WHERE name='persona'").get()?.value, fallback);
}

export function collaboratorConfig(db: DatabaseSync, imported: Record<string, unknown>, epoch: string) {
  const activeId = typeof imported.id === 'string' ? imported.id : null;
  const row = db.prepare(`SELECT id,data FROM imported_meta WHERE kind='persona' AND json_valid(data)
    AND (? IS NULL OR id=?) ORDER BY rowid LIMIT 1`).get(activeId, activeId);
  const meta = row ? profile(JSON.parse(String(row.data))) : {};
  const field = (key: string, fallback = '') => stringField(meta[key], stringField(imported[key], fallback));
  const config: CollaboratorConfig = {
    id: stringField(row?.id, stringField(imported.id, 'server:' + epoch)),
    name: field('name') || '服务端协作者',
    description: field('description'),
    purpose: field('purpose'),
    userName: field('userName'),
    messageTemplate: field('messageTemplate', '{{ message }}'),
    compiledPrompt: storedPrompt(db, defaultSystemPrompt),
  };
  return { config, revision: createHash('sha256').update(JSON.stringify(config)).digest('hex') };
}
