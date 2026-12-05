import { useEffect } from 'react';
import {
  missingLocalSettings,
  safeImportedFields,
  type CollaboratorConfig,
} from '../../../shared/protocol/collaborator';
import { createPersonaTemplate, DEFAULT_PERSONAS } from '../../config/persona/personaBuilder';
import { getAssetBlob, getAssetMeta } from '../../infrastructure/assetStore';
import { usePersonaStore } from '../../stores/personaStore';
import { useRuntimeStore } from '../../stores/runtimeStore';
import { useSpaceStore } from '../../stores/spaceStore';
import { createDefaultCollaboratorThemeSession } from '../../stores/spaceStoreCollaboratorThemes';
import { roomValues } from './roomConfig';
import { subscribeServer, stageProfileImage, useServerChat } from './session';
import type { SyncController } from './controller';

async function seedLocalSettings(service: SyncController, config: CollaboratorConfig, alreadySeeded: boolean) {
  const persona = usePersonaStore.getState().personas.find((p) => p.id === config.id);
  if (!persona) return;
  const template =
    DEFAULT_PERSONAS.find((p) => p.id === persona.id) ??
    createPersonaTemplate({ id: persona.id, name: '', description: '' });
  const defaults = {
    ...safeImportedFields({ ...template }),
    room: roomValues(createDefaultCollaboratorThemeSession()),
  };
  if (alreadySeeded) {
    // A previously paired device only needs to fill the two newly supported native prompt fields.
    const patch = missingLocalSettings(
      { baseId: persona.baseId, generatedPromptMode: persona.generatedPromptMode }, defaults, config,
    );
    if (Object.keys(patch).length) service.profile.edit(patch);
    return true;
  }
  const space = useSpaceStore.getState();
  const room = space.frontstageCollaboratorId === persona.id ? space : space.collaboratorThemes[persona.id];
  const local = safeImportedFields({ ...persona });
  if (room) local.room = roomValues(room);
  const runtime = useRuntimeStore.getState();
  const voice = runtime.voiceGeneration;
  if (voice.enabled && voice.providerType === 'elevenlabs') {
    local.voice = {
      ...(voice.voice && { voiceId: voice.voice }),
      ...(voice.model && { model: voice.model }),
    };
  }
  const rules = runtime.triggerRules.filter(
    (r) => r.source === 'schedule' && r.target.collaboratorId === persona.id,
  );
  if (rules.length)
    local.rules = rules.map((r) => ({
      id: r.id,
      name: r.name,
      enabled: r.enabled,
      schedule: r.schedule,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      conversationId: r.target.conversationMode === 'fixed' ? r.target.conversationId : null,
      prompt: r.action.prompt,
      createdAt: r.createdAt,
    }));

  // Old asset IDs are scoped to the original device. Stage those files only when their server slot is vacant.
  const background = local.room?.backgroundAssetId;
  if (local.room) delete local.room.backgroundAssetId;
  const images = new Map<string, Promise<string>>();
  const copyImage = (id: string) => {
    if (!images.has(id))
      images.set(
        id,
        (async () => {
          const [blob, meta] = await Promise.all([getAssetBlob(id), getAssetMeta(id)]);
          if (!blob) throw Error('找不到本机图片原件，可在协作者设置中重新选图。');
          return stageProfileImage(
            new File([blob], meta?.name || 'image', { type: meta?.mimeType || blob.type }),
          );
        })(),
      );
    return images.get(id)!;
  };
  const apply = () => {
    const current = service.profile.config;
    if (current?.id !== config.id || service.profile.conflict || service.profile.pending) return false;
    const patch = missingLocalSettings(local, defaults, current);
    if (Object.keys(patch).length) service.profile.edit(patch);
    return true;
  };
  try {
    for (const field of ['assistantAvatarAssetId', 'userAvatarAssetId'] as const) {
      const id = persona[field];
      if (config[field] === undefined && id && !id.startsWith('server-asset:'))
        local[field] = await copyImage(id);
    }
    if (
      background &&
      !background.startsWith('server-asset:') &&
      config.room?.backgroundAssetId === undefined
    ) {
      (local.room ??= {}).backgroundAssetId = await copyImage(background);
    }
  } catch (error) {
    apply();
    throw error;
  }
  return apply();
}

export function useExistingLocalProfile(ready: boolean) {
  const service = useServerChat();
  useEffect(() => {
    if (!ready || !service) return;
    let busy = false;
    let cancelled = false;
    let retryAfter = 0;
    const check = () => {
      const config = service.profile.config;
      if (
        cancelled ||
        busy ||
        Date.now() < retryAfter ||
        !config ||
        !service.view?.snapshot.collaboratorWritable ||
        service.profile.pending ||
        !usePersonaStore.getState().hydrated ||
        !useRuntimeStore.getState().hydrated
      )
        return;
      const key = 'polaris.profile.migrated.' + service.scope + '.' + config.id;
      const version = localStorage.getItem(key);
      if (version === '2') return;
      busy = true;
      void seedLocalSettings(service, config, version === '1')
        .then((done) => {
          if (done !== false) localStorage.setItem(key, '2');
          service.profile.migrationIssue('');
        })
        .catch((e) => {
          retryAfter = Date.now() + 30_000;
          service.profile.migrationIssue(
            '本机旧设置尚未全部同步。' + (e instanceof Error ? e.message : '连接后会重试。'),
          );
        })
        .finally(() => {
          busy = false;
        });
    };
    check();
    const stop = subscribeServer(check);
    const timer = setInterval(check, 30_000);
    return () => {
      cancelled = true;
      stop();
      clearInterval(timer);
    };
  }, [ready, service]);
}
