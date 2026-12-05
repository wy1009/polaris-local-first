"""Recover standalone recordings from the exact Aru archive already imported into a generation."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import sqlite3
import tempfile
from uuid import uuid4
import zipfile
from contextlib import closing

from aru_voice_transcripts import recover_transcripts
from archive import connect, copy_hash, require


def recover(package, root, transcripts_only=False):
    with tempfile.TemporaryDirectory(dir=root) as temp, zipfile.ZipFile(package) as archive:
        temp = Path(temp)
        package.seek(0)
        digest = hashlib.file_digest(package, 'sha256').hexdigest()
        with connect(root / 'chat.sqlite', True) as target:
            receipt = target.execute("SELECT value FROM settings WHERE name='aru_last_incremental_archive'").fetchone()
            require(receipt == (digest,), 'archive_does_not_match_import')
            owners = {row[0] for row in target.execute("""SELECT DISTINCT json_extract(r.data,'$.collaboratorId')
                FROM imported_meta r JOIN source_refs s ON s.session=r.id AND s.source='aru' WHERE r.kind='room'""")}
        manifest = json.loads(archive.read('manifest.json'))
        with archive.open(manifest['databasePath']) as src, (temp / 'catalog').open('xb') as dst:
            shutil.copyfileobj(src, dst)
        files = {PurePosixPath(i.filename).parts[1]: i for i in archive.infolist()
                 if i.filename.startswith('binaries/') and not i.is_dir() and len(PurePosixPath(i.filename).parts) >= 3}
        records = []
        with closing(sqlite3.connect((temp / 'catalog').as_uri() + '?mode=ro&immutable=1', uri=True)) as source:
            source.execute('PRAGMA trusted_schema=OFF')
            for aid, owner, name, mime, size, sha, stamp in source.execute("""
                SELECT id,collaboratorId,filename,mimeType,byteSize,sha256,createdAt FROM asset a
                WHERE NOT ? AND deletedAt IS NULL AND mimeType LIKE 'audio/%' AND NOT EXISTS
                (SELECT 1 FROM message_attachment t WHERE t.assetId=a.id)""", (transcripts_only,)):
                if owner not in owners:
                    continue
                with archive.open(files[aid]) as src, tempfile.NamedTemporaryFile(dir=temp, delete=False) as dst:
                    info = copy_hash(src, dst)
                    dst.flush()
                    os.fsync(dst.fileno())
                require(info == {'sha256': sha.lower(), 'size': size}, 'invalid_audio')
                records.append((aid, owner, PurePosixPath(name or files[aid].filename).name, mime, size,
                                info['sha256'], stamp, Path(dst.name)))
        with (root / 'projection.lock').open('a+b') as lock, connect(root / 'chat.sqlite') as db, db:
            fcntl.flock(lock, fcntl.LOCK_EX)
            db.execute('BEGIN IMMEDIATE')
            require(db.execute("SELECT value FROM settings WHERE name='aru_last_incremental_archive'").fetchone()
                    == (digest,), 'archive_changed')
            with closing(sqlite3.connect((temp / 'catalog').as_uri() + '?mode=ro&immutable=1', uri=True)) as source:
                source.execute('PRAGMA trusted_schema=OFF')
                transcripts = recover_transcripts(source, db)
            if transcripts_only:
                return {'transcripts': transcripts}
            mapping = json.loads(db.execute("SELECT data FROM imported_meta WHERE kind='assets' AND id='ids'").fetchone()[0])
            added = 0
            for aid, owner, name, mime, size, sha, stamp, source_file in records:
                target = root / 'blobs' / sha
                if target.exists():
                    with target.open('rb') as existing:
                        require(hashlib.file_digest(existing, 'sha256').hexdigest() == sha, 'blob_mismatch')
                else:
                    os.link(source_file, target)
                if aid in mapping:
                    upload = mapping[aid]
                    require(db.execute('SELECT sha256,size,mime,ready FROM uploads WHERE id=?', (upload,)).fetchone()
                            == (sha,size,mime,1), 'existing_reference_mismatch')
                else:
                    upload = mapping[aid] = str(uuid4())
                    db.execute('INSERT INTO uploads(id,name,mime,size,sha256,ready) VALUES (?,?,?,?,?,1)',
                               (upload,name,mime,size,sha))
                if not db.execute('SELECT 1 FROM version_assets WHERE assetId=?', (upload,)).fetchone():
                    data = json.dumps({'collaboratorId':owner,'createdAt':stamp})
                    added += db.execute("INSERT OR IGNORE INTO imported_meta VALUES ('standalone-audio',?,?)",
                                        (upload,data)).rowcount
            db.execute("UPDATE imported_meta SET data=? WHERE kind='assets' AND id='ids'", (json.dumps(mapping),))
            if added:
                db.execute('INSERT INTO changes(conversationId) SELECT id FROM conversations LIMIT 1')
        return {'standalone':len(records), 'added':added}


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('archive', type=argparse.FileType('rb'))
    parser.add_argument('generation', type=Path)
    parser.add_argument('--transcripts-only', action='store_true')
    args = parser.parse_args()
    print(json.dumps(recover(args.archive, args.generation.resolve(), args.transcripts_only)))
