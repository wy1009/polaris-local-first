"""Restore attached transcripts from the Aru catalog used for this import."""
import json


def recover_transcripts(source, target):
    changed_rooms = set()
    updated = 0
    for room, mid, role, body, sha, transcript in source.execute("""
        SELECT m.conversationId,m.id,m.role,m.content,a.sha256,json_extract(t.metadataJSON,'$.transcript')
        FROM message_attachment t JOIN message m ON m.id=t.messageId JOIN asset a ON a.id=t.assetId
        WHERE m.deletedAt IS NULL AND t.deletedAt IS NULL AND a.deletedAt IS NULL AND a.mimeType LIKE 'audio/%'
        AND (t.messageGenerationId IS NULL OR t.messageGenerationId=m.generationId)
        AND json_valid(t.metadataJSON) AND json_type(t.metadataJSON,'$.transcript')='text'"""):
        if not transcript.strip() or role not in ('assistant', 'user'):
            continue
        versions = target.execute("""
            SELECT v.versionId,v.text,u.id,u.name,u.mime,u.size,meta.data
            FROM source_refs r JOIN versions v USING(messageId) JOIN version_assets va USING(versionId)
            JOIN uploads u ON u.id=va.assetId
            LEFT JOIN imported_meta meta ON meta.kind='version' AND meta.id=v.versionId
            WHERE r.source='aru' AND r.session=? AND r.mid=? AND v.role=? AND u.ready=1 AND u.sha256=?
            AND u.mime LIKE 'audio/%'""", (room, mid, role, sha.lower())).fetchall()
        for vid, text, aid, name, mime, size, data in versions:
            meta = json.loads(data) if data else {}
            attachments = meta.setdefault('attachments', [])
            ref = 'server-asset:' + aid
            item = next((item for item in attachments if item.get('assetId') == ref), None)
            if item is None:
                item = dict(id=aid, assetId=ref, name=name, mimeType=mime, size=size, kind='file')
                attachments.append(item)
            voice = dict(kind='sent' if role == 'assistant' else 'received', text=transcript,
                         replacesBody=text == transcript and (not (body or '').strip() or role == 'user'))
            if item.get('transcript') == voice:
                continue
            item['transcript'] = voice
            target.execute("INSERT OR REPLACE INTO imported_meta VALUES ('version',?,?)",
                           (vid, json.dumps(meta, ensure_ascii=False)))
            updated += 1
            changed_rooms.add(room)
    target.executemany("INSERT INTO changes(conversationId) VALUES (?)", [(room,) for room in changed_rooms])
    return updated
