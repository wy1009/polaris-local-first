import type { WorkspaceKey } from '../../../shared/protocol/workspace';
import {
  STARTER_WORKBENCH_PROJECT_ID,
  STARTER_WORKBENCH_PROJECT_INDEX_FILE_ID,
  STARTER_WORKBENCH_PROJECT_STYLE_FILE_ID,
  STARTER_WORKBENCH_PROJECT_APP_FILE_ID,
  STARTER_WORKBENCH_PROJECT_README_FILE_ID,
} from '../../content/bundledCollection/starterWorkbenchProject/ids';

const starterFiles = new Set([
  STARTER_WORKBENCH_PROJECT_INDEX_FILE_ID, STARTER_WORKBENCH_PROJECT_STYLE_FILE_ID,
  STARTER_WORKBENCH_PROJECT_APP_FILE_ID, STARTER_WORKBENCH_PROJECT_README_FILE_ID,
]);

// Older clients refreshed timestamps on every startup. Discard only stale writes
// whose entire content already exists on the server. List order on these screens
// is derived from updatedAt, so a timestamp refresh may also move a starter row.
export function matchesSavedStarterSettings(key: WorkspaceKey, local: unknown, remote: unknown) {
  if (key !== 'roomProjects' && key !== 'projectFiles') return false;
  if (!Array.isArray(local) || !Array.isArray(remote) || local.length !== remote.length) return false;
  const isRow = (v: unknown): v is Record<string, unknown> & { id: string } =>
    !!v && typeof v === 'object' && 'id' in v && typeof v.id === 'string';
  if (!local.every(isRow) || !remote.every(isRow)) return false;
  const byId = new Map(remote.map(row => [row.id, row]));
  if (byId.size !== remote.length || new Set(local.map(row => row.id)).size !== local.length) return false;
  const isStarter = (id: string) => key === 'roomProjects' ? id === STARTER_WORKBENCH_PROJECT_ID : starterFiles.has(id);
  const manualIds = (rows: typeof local) => rows.filter(row => !isStarter(row.id)).map(row => row.id);
  if (JSON.stringify(manualIds(local)) !== JSON.stringify(manualIds(remote))) return false;
  return local.every(row => {
    const saved = byId.get(row.id);
    if (!saved) return false;
    return [...new Set([...Object.keys(row), ...Object.keys(saved)])].every(field =>
      (field === 'updatedAt' && isStarter(row.id)) ||
      row[field] === saved[field] || JSON.stringify(row[field]) === JSON.stringify(saved[field]));
  });
}
