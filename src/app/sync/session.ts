import { createPersonaTemplate } from '../../config/persona/personaBuilder';
import { useMemo, useSyncExternalStore } from 'react';
import type { Asset, Turn } from '../../../shared/protocol/chat';
import type { ChatMessage } from '../../types/domain';
import { SyncController } from './controller';
import { Connection, type Device } from './transport';
import { digest } from './files';

const listeners = new Set<() => void>();
let revision = 0;
let controller: SyncController | null = null;
let voice = false;
let serverBacked = false;
export function useServerRepository() { serverBacked = true; }
export function hasServerRepository() { return serverBacked; }
let notice = '';
let vaultProblem = '';

function notify() {
  revision++;
  listeners.forEach((listener) => listener());
}
export function connectionNotice(text: string) {
  notice = text;
  notify();
}
export function serverNotice() {
  return notice || controller?.issue || vaultProblem;
}
export function credentialError(text: string) {
  vaultProblem = text;
}
export function wantsPairing() {
  return !controller;
}
export function serverChat() {
  return controller;
}
export function hasServerSpeech() {
  return voice;
}
export function subscribeServer(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export function useServerChat() {
  useSyncExternalStore(subscribeServer, () => revision);
  return controller;
}

export function useServerPersona() {
  const service = useServerChat();
  const name = service?.view?.snapshot.collaboratorName || '服务端协作者';
  return useMemo(
    () =>
      service
        ? createPersonaTemplate({
            id: service.view?.snapshot.collaboratorId || 'server:' + service.connection.device.epoch,
            name,
            description: '服务端协作者',
          })
        : null,
    [service, name, service?.view?.snapshot.collaboratorId],
  );
}
export function connectServer(device: Device) {
  const service = new SyncController(new Connection(device), notify);
  controller = service;
  void service.connection
    .request('/v1/capabilities')
    .then((r) => r.json())
    .then((c) => {
      voice = c.commands?.includes('voice.generate') === true;
      notify();
    })
    .catch(() => {});
  const refresh = () => {
    if (!document.hidden) void service.refresh();
  };
  window.addEventListener('online', refresh);
  document.addEventListener('visibilitychange', refresh);
  return service;
}

export function draftKey(id: string) {
  return 'polaris.draft.' + controller!.scope + '.' + id;
}
export function commandTarget(id: string | null) {
  const timeline = controller?.view?.timeline;
  if (!timeline || timeline.conversationId !== id) throw Error('请等待这段对话加载完成');
  return {
    conversationId: timeline.conversationId,
    branchId: timeline.branchId,
    expectedHead: timeline.head,
  };
}
export function serverAssetId(id: string) {
  return 'server-asset:' + id;
}
export async function readServerAsset(key: string) {
  const id = key.slice('server-asset:'.length);
  const asset = controller?.view?.timeline?.messages
    .flatMap((turn) => turn.assets || [])
    .find((a) => a.id === id);
  if (!controller || !asset) throw Error('附件已不在当前对话');
  const blob = await (await controller.connection.request('/v1/assets/' + encodeURIComponent(id))).blob();
  if (blob.size !== asset.size || (await digest(blob)) !== asset.sha256) throw Error('附件校验失败');
  return blob.type === asset.mime ? blob : blob.slice(0, blob.size, asset.mime);
}
function attachment(a: Asset) {
  return {
    id: a.id,
    assetId: serverAssetId(a.id),
    kind: /^image\/(jpeg|png|gif|webp|avif)$/i.test(a.mime) ? ('image' as const) : ('file' as const),
    name: a.name,
    mimeType: a.mime,
    size: a.size,
  };
}
export function chatMessage(turn: Turn): ChatMessage {
  // Use the immutable version in UI actions so an edit opened on another device cannot target the replacement.
  return {
    id: turn.versionId,
    role: turn.role,
    content: turn.text,
    cardReference: turn.cardReference,
    timestamp: turn.createdAt,
    attachments: turn.assets?.map(attachment),
    origin: turn.role === 'user' ? 'user-input' : 'assistant-reply',
  };
}
