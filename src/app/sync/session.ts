import { useSyncExternalStore } from 'react';
import type { Asset, Turn } from '../../../shared/protocol/chat';
import type { ChatMessage } from '../../types/domain';
import { SyncController } from './controller';
import { Connection, type Device } from './transport';
import { digest } from './files';
import { cached } from './cache';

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
export function needsServerLogin() {
  return !controller;
}
export function serverChat() {
  return controller;
}
export function setConversationFlag(conversationId: string, type: 'conversation.memory' | 'conversation.privateRecall' | 'conversation.qq' | 'conversation.leto', enabled: boolean) {
  const room = controller?.view?.snapshot.conversations.find(room => room.conversationId === conversationId);
  if (!controller || !room) return connectionNotice('请先连接服务器');
  void controller.submit({
    type, conversationId, branchId: room.branchId,
    expectedHead: room.head, payload: { enabled },
  }, '会话设置').catch(error => connectionNotice(error instanceof Error ? error.message : '同步失败'));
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

export async function refreshServerCapabilities(service: SyncController) {
  try {
    const data = await (await service.connection.request('/v1/capabilities')).json();
    if (service !== controller) return;
    const nextVoice = data.commands?.includes('voice.generate') === true;
    if (voice !== nextVoice) {
      voice = nextVoice;
      notify();
    }
  } catch { /* A later workspace refresh retries when connectivity returns. */ }
}
export function connectServer(device: Device) {
  const service = new SyncController(new Connection(device), notify);
  controller = service;
  void refreshServerCapabilities(service);
  const refresh = () => {
    if (!document.hidden) service.resume();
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
export async function stageProfileImage(file: File) {
  if (!controller || !file.type.startsWith('image/')) throw Error('请选择图片');
  const id = crypto.randomUUID();
  await cached(controller.scope, 'profile-upload:' + id, file);
  return serverAssetId(id);
}
async function serverAssetInfo(id: string): Promise<Asset> {
  const service = controller;
  if (!service) throw Error('请先连接服务器');
  const info = await cached<Asset>(service.scope, 'asset-info:' + id);
  if (info) return info;
  const asset: Asset = await (await service.connection.request('/v1/assets/' + encodeURIComponent(id) + '/info')).json();
  await cached(service.scope, 'asset-info:' + id, asset);
  return asset;
}
export async function readServerAssetMeta(key: string) {
  if (!controller) return null;
  const id = key.slice('server-asset:'.length);
  const file = await cached<File>(controller.scope, 'profile-upload:' + id);
  const info = file ? { name: file.name, mime: file.type, size: file.size } : await serverAssetInfo(id);
  return { id: key, name: info.name, mimeType: info.mime, size: info.size,
    kind: info.mime.startsWith('image/') ? 'image' as const : 'file' as const, createdAt: file?.lastModified ?? 0 };
}
export async function readServerAsset(key: string) {
  const service = controller;
  if (!service) throw Error('请先连接服务器');
  const id = key.slice('server-asset:'.length);
  const chatAsset = service.view?.timeline?.messages.flatMap(turn => turn.assets || []).find(a => a.id === id);
  if (!chatAsset) {
    const local = await cached<Blob>(service.scope, 'profile-upload:' + id) ?? await cached<Blob>(service.scope, 'profile-image:' + id);
    if (local) return local;
  }
  const asset = chatAsset ?? await serverAssetInfo(id);
  const blob = await (await service.connection.request('/v1/assets/' + encodeURIComponent(id))).blob();
  if (blob.size !== asset.size || (await digest(blob)) !== asset.sha256) throw Error('附件校验失败');
  const result = blob.type === asset.mime ? blob : blob.slice(0, blob.size, asset.mime);
  if (!chatAsset) await cached(service.scope, 'profile-image:' + id, result);
  return result;
}
function attachment(a: Asset) {
  return {
    id: a.id,
    assetId: serverAssetId(a.id),
    kind: /^image\/(jpeg|png|gif|webp|avif)$/i.test(a.mime) ? ('image' as const) : ('file' as const),
    name: a.name,
    mimeType: a.mime,
    size: a.size,
    transcript: a.transcript,
  };
}
export function chatMessage(turn: Turn): ChatMessage {
  // Use the immutable version in UI actions so an edit opened on another device cannot target the replacement.
  const extra = turn.native as Partial<ChatMessage> & { nativeRole?: string } | undefined;
  const mapped = turn.assets?.map(attachment) ?? [];
  const attachments = mapped.map((file, i) => {
    const legacy = extra?.attachments?.[i];
    const original = extra?.attachments?.find(a => a.assetId === file.assetId)
      ?? (legacy?.assetId?.startsWith('server-asset:') ? undefined : legacy);
    return { ...original, ...file };
  });
  return {
    ...extra,
    id: turn.versionId,
    role: turn.origin === 'trigger-runtime' || extra?.nativeRole === 'system' ? 'system' : turn.role,
    content: turn.text,
    thinkingText: turn.thinkingText,
    cardReference: turn.cardReference,
    timestamp: turn.createdAt,
    attachments,
    origin: turn.origin ?? extra?.origin ?? (turn.role === 'user' ? 'user-input' : 'assistant-reply'),
  };
}
