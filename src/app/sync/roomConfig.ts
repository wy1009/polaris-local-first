import { applyingWorkspaceSettings } from './workspaceSettings';
import { useEffect } from 'react';
import { useSpaceStore, type SpaceState } from '../../stores/spaceStore';
import { resolvePersistableCollaboratorTheme } from '../../stores/spaceStoreCollaboratorThemes';
import { useServerChat, subscribeServer } from './session';
import type { CollaboratorPatch } from '../../../shared/protocol/collaborator';

const themeKeys = ['customCSS', 'presetCSS', 'generatedCSS', 'activePresetId', 'cssVariables'] as const;
const styleKeys = [
  'showChatAvatars',
  'backgroundAssetId',
  'backgroundFit',
  'backgroundOpacity',
  'backgroundBlur',
  'backgroundDim',
  'starColor',
  'starOpacity',
  'starGlow',
  'starScale',
  'starWarmth',
] as const;

export function roomValues(
  state: Pick<SpaceState, 'theme' | 'customization'> & Partial<Pick<SpaceState, 'activeThemePreview'>>,
) {
  const theme = resolvePersistableCollaboratorTheme(state);
  return {
    ...Object.fromEntries(themeKeys.map((key) => [key, theme[key]])),
    ...Object.fromEntries(styleKeys.map((key) => [key, state.customization[key]])),
  } as NonNullable<CollaboratorPatch['room']>;
}
export function useServerRoomConfig(ready: boolean) {
  const service = useServerChat();
  useEffect(() => {
    if (!service || !ready) return;
    let applying = false;
    const apply = () => {
      const room = service.profile.config?.room;
      if (!room) return;
      const state = useSpaceStore.getState();
      if (state.activeThemePreview ||
          (state.frontstageCollaboratorId && state.frontstageCollaboratorId !== service.profile.config?.id)) return;
      const theme = { ...state.theme },
        customization = { ...state.customization };
      for (const key of themeKeys) if (room[key] !== undefined) Object.assign(theme, { [key]: room[key] });
      for (const key of styleKeys)
        if (room[key] !== undefined) Object.assign(customization, { [key]: room[key] });
      if (
        themeKeys.every((k) => JSON.stringify(theme[k]) === JSON.stringify(state.theme[k])) &&
        styleKeys.every((k) => customization[k] === state.customization[k])
      )
        return;
      applying = true;
      try {
        useSpaceStore.setState({ theme, customization });
      } finally {
        applying = false;
      }
    };
    const stop = useSpaceStore.subscribe((next, prev) => {
      if (applying || applyingWorkspaceSettings() || !service.view?.snapshot.collaboratorWritable || next.activeThemePreview) return;
      if (next.frontstageCollaboratorId && next.frontstageCollaboratorId !== service.profile.config?.id) return;
      if (next.frontstageCollaboratorId !== prev.frontstageCollaboratorId) {
        apply();
        return;
      }
      if (next.theme === prev.theme && next.customization === prev.customization && !prev.activeThemePreview)
        return;
      const after = roomValues(next),
        before = roomValues(prev);
      const room = Object.fromEntries(
        Object.entries(after).filter(
          ([k, v]) => JSON.stringify(v) !== JSON.stringify(before[k as keyof typeof before]),
        ),
      );
      if (Object.keys(room).length) service.profile.edit({ room });
      else if (prev.activeThemePreview) apply();
    });
    apply();
    const unsub = subscribeServer(apply);
    return () => {
      stop();
      unsub();
    };
  }, [ready, service]);
}
