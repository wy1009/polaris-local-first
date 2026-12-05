import type { DatabaseSync } from 'node:sqlite';

// Old Aru imports rewrote version_assets but left the native replay pointer in the source namespace.
// Match both the import map and this exact version before changing any replay metadata.
export function repairImportedSpeech(db: DatabaseSync) {
  db.exec(`WITH mapped AS MATERIALIZED (
    SELECT j.key AS original, j.value AS upload FROM imported_meta i, json_each(i.data) j
    WHERE i.kind='assets' AND i.id='ids'
  )
  UPDATE imported_meta AS meta
  SET data=json_set(meta.data,'$.voiceCache.assetId','server-asset:' || mapped.upload)
  FROM mapped JOIN version_assets va ON va.assetId=mapped.upload
    JOIN uploads u ON u.id=va.assetId AND u.ready=1 AND u.mime LIKE 'audio/%'
  WHERE meta.kind='version' AND meta.id=va.versionId
    AND json_extract(meta.data,'$.voiceCache.assetId')=mapped.original`);
}

export function collectionFiles(db: DatabaseSync, defaultOwner: string) {
  // Walk the selected head per room, including inherited versions in forks. Only return
  // ready file metadata; fetching a list must never read message bodies or media bytes.
  return db.prepare(`WITH RECURSIVE history(room,version) AS (
    SELECT c.id,b.head FROM conversations c JOIN branches b ON c.selected=b.branchId
    LEFT JOIN conversation_state s ON s.conversationId=c.id
    LEFT JOIN imported_meta r ON r.kind='room' AND r.id=c.id
    WHERE coalesce(s.deleted,0)=0 AND coalesce(json_extract(r.data,'$.kind'),'direct')!='group'
    UNION ALL SELECT h.room,v.parentId FROM history h JOIN versions v ON v.versionId=h.version
      WHERE v.parentId IS NOT NULL
  ), attached AS (
    SELECT h.room AS conversationId,coalesce(t.title,'') AS conversationTitle,
      coalesce(json_extract(r.data,'$.collaboratorId'),?) AS collaboratorId,
      h.version AS messageId, a.assetId AS attachmentId, v.createdAt AS updatedAt,
      json_extract(m.data,'$.attachments[' || a.position || ']') AS native
    FROM history h JOIN version_assets a ON a.versionId=h.version JOIN versions v ON v.versionId=h.version
    LEFT JOIN titles t ON t.conversationId=h.room
    LEFT JOIN imported_meta r ON r.kind='room' AND r.id=h.room
    LEFT JOIN imported_meta m ON m.kind='version' AND m.id=h.version
  ), files AS (
    SELECT conversationId,conversationTitle,collaboratorId,messageId,attachmentId,updatedAt,
      json_extract(native,'$.textContent') AS preview FROM attached
    WHERE coalesce(json_extract(native,'$.clearedAt'),0)=0
    UNION ALL SELECT NULL,'',json_extract(data,'$.collaboratorId'),NULL,id,json_extract(data,'$.createdAt'),NULL
    FROM imported_meta WHERE kind='standalone-audio'
  )
  SELECT coalesce(conversationId || ':' || messageId || ':','standalone:') || u.id AS id,
    'server-asset:' || u.id AS assetId, attachmentId,conversationId,conversationTitle,collaboratorId,messageId,
    u.name,u.mime AS mimeType,u.size,substr(preview,1,1024) AS textPreview,updatedAt
  FROM files JOIN uploads u ON u.id=attachmentId AND u.ready=1
  WHERE lower(u.mime) NOT IN ('image/jpeg','image/png','image/gif','image/webp','image/avif')
  ORDER BY updatedAt DESC,id`).all(defaultOwner);
}
