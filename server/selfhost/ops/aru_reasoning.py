"""Carry Aru's saved assistant reasoning into the matching Polaris reply version."""
import json
import shutil
import tempfile
import zipfile
from contextlib import contextmanager
from pathlib import Path

from archive import LIMIT, connect, require


@contextmanager
def aru_catalog(archive):
    with tempfile.TemporaryDirectory() as tmp, zipfile.ZipFile(archive) as backup:
        manifest = json.loads(backup.read('manifest.json'))
        require(manifest.get('format') == 'polaris-native-archive', 'not_aru_archive')
        entry = backup.getinfo(manifest['databasePath'])
        require(0 < entry.file_size <= LIMIT, 'invalid_source_database')
        path = Path(tmp) / 'catalog.sqlite'
        with backup.open(entry) as src, path.open('xb') as dst:
            shutil.copyfileobj(src, dst)
        with connect(path, True) as db:
            yield db


def recover_reasoning(source, target):
    updated = 0
    rooms = set()
    rows = target.execute("""
        SELECT r.session, r.mid, v.versionId, v.text, v.createdAt
        FROM source_refs r JOIN messages m ON m.id=r.messageId AND m.conversationId=r.session
        JOIN versions v ON v.messageId=m.id
        LEFT JOIN imported_meta meta ON meta.kind='version' AND meta.id=v.versionId
        WHERE r.source='aru' AND v.role='assistant'
          AND coalesce(json_extract(meta.data,'$.thinkingText'),'')=''""")
    for room, mid, vid, body, stamp in rows.fetchall():
        current = source.execute("""SELECT content, reasoning, generationId FROM message
            WHERE conversationId=? AND id=? AND role='assistant' AND createdAt=? AND deletedAt IS NULL""",
                                 (room, mid, stamp)).fetchone()
        if not current:
            continue
        revisions = source.execute("""SELECT content, reasoning, generationId FROM message_revision
            WHERE messageId=? AND role='assistant'""", (mid,))
        candidates = set()
        for text, thought, generation in [current, *revisions]:
            if text != body:
                # A voice-only reply can be stored as its transcript in Polaris.
                if text or not body:
                    continue
                recordings = source.execute("""SELECT lower(a.sha256)
                    FROM message_attachment t JOIN asset a ON a.id=t.assetId
                    WHERE t.messageId=? AND t.deletedAt IS NULL AND a.deletedAt IS NULL
                      AND a.mimeType LIKE 'audio/%' AND (t.messageGenerationId=? OR
                          (t.messageGenerationId IS NULL AND ? IS ?))
                      AND json_valid(t.metadataJSON) AND json_extract(t.metadataJSON,'$.transcript')=?""",
                                            (mid, generation, generation, current[2], body))
                hashes = {row[0] for row in recordings}
                assets = target.execute("""SELECT u.sha256 FROM version_assets va JOIN uploads u ON u.id=va.assetId
                    WHERE va.versionId=? AND u.ready=1 AND u.mime LIKE 'audio/%'""", (vid,))
                if not any(sha in hashes for sha, in assets):
                    continue
            candidates.add(thought)
        if len(candidates) != 1:
            continue
        thought = candidates.pop()
        if not isinstance(thought, str) or not thought.strip():
            continue
        target.execute("""INSERT INTO imported_meta(kind,id,data) VALUES ('version',?,json_object('thinkingText',?))
            ON CONFLICT(kind,id) DO UPDATE SET data=json_set(imported_meta.data,'$.thinkingText',?)""",
                       (vid, thought, thought))
        rooms.add(room)
        updated += 1
    target.executemany('INSERT INTO changes(conversationId) VALUES (?)', [(room,) for room in rooms])
    return updated
