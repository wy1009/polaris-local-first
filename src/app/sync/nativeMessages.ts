import type { ChatMessage } from '../../types/domain';
import type { Command } from '../../../shared/protocol/chat';
import type { SyncController } from './controller';
import { getAssetBlob } from '../../infrastructure/assetStore';

type Splice = Extract<Command, { type: 'message.splice' }>['payload'];
export async function saveNativeMessages(
  service: SyncController,
  conversationId: string,
  before: ChatMessage[],
  after: ChatMessage[],
) {
  const timeline = service.view?.timeline;
  if (
    !timeline ||
    timeline.conversationId !== conversationId ||
    timeline.run?.status === 'running' ||
    timeline.run?.status === 'queued'
  )
    throw Error('请等这段对话加载或生成完成');
  const first = timeline.messages[0];
  if (
    (before[0]?.id ?? null) !== (first?.versionId ?? null) ||
    (before[before.length - 1]?.id ?? null) !== timeline.head
  )
    throw Error('对话已在其他设备更新，请重新打开后修改');
  const existing = new Map(before.map((m) => [m.id, m]));
  const files: { id: string; file: File }[] = [];
  const mapped = new Map<string, string>();
  async function asset(ref: string, name: string, type: string) {
    if (ref.startsWith('server-asset:')) return ref.slice('server-asset:'.length);
    const saved = mapped.get(ref);
    if (saved) return saved;
    const blob = await getAssetBlob(ref);
    if (!blob) throw Error('找不到附件 ' + name);
    const id = crypto.randomUUID();
    files.push({ id, file: new File([blob], name, { type }) });
    mapped.set(ref, id);
    return id;
  }
  let offset = 0;
  while (offset < after.length && before[offset] === after[offset]) offset++;
  const rows: Splice['rows'] = [];
  for (const message of after.slice(offset)) {
    if (existing.get(message.id) === message) {
      rows.push({ versionId: message.id });
      continue;
    }
    const { id, content, role, timestamp, ...fields } = message;
    const assetIds: string[] = [];
    for (const file of fields.attachments ?? [])
      assetIds.push(await asset(file.assetId, file.name, file.mimeType));
    const attachments = fields.attachments?.map((f, i) => ({ ...f, assetId: 'server-asset:' + assetIds[i] }));
    let voiceCache = fields.voiceCache;
    if (voiceCache) {
      const ref = await asset(voiceCache.assetId, voiceCache.name, voiceCache.mimeType);
      if (!assetIds.includes(ref)) assetIds.push(ref);
      voiceCache = { ...voiceCache, assetId: 'server-asset:' + ref };
    }
    rows.push({
      id,
      role,
      content,
      timestamp,
      assetIds,
      metadata: JSON.parse(JSON.stringify({ ...fields, attachments, voiceCache })),
    });
  }
  await service.submit(
    {
      type: 'message.splice',
      conversationId,
      branchId: timeline.branchId,
      expectedHead: timeline.head,
      payload: { parentId: before[offset - 1]?.id ?? first?.parentId ?? null, rows },
    },
    '修改对话',
    files,
  );
}
