import { createStore } from 'zustand/vanilla';
import type { StoredAssetMeta } from '../../infrastructure/assetStore';

export type AssetEntry = StoredAssetMeta & { assetId: string; previewAssetId?: string };
export const assetLibrary = createStore<{ entries: AssetEntry[]; hydrated: boolean }>(() => ({
  entries: [],
  hydrated: false,
}));
let enabled = false;
export function enableAssetSync() {
  enabled = true;
}
export function assetSyncEnabled() {
  return enabled;
}
export const libraryAsset = (id: string) =>
  assetLibrary.getState().entries.find((a) => a.id === id || a.assetId === id);
export function recordAsset(meta: StoredAssetMeta, preview: boolean) {
  if (!enabled) return;
  const item = { ...meta, assetId: meta.id, ...(preview && { previewAssetId: 'native-preview:' + meta.id }) };
  assetLibrary.setState(({ entries }) => ({ entries: [...entries.filter((a) => a.id !== meta.id), item] }));
}
