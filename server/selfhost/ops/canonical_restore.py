"""Import a validated, portable snapshot into the existing SQLite inode on activation."""
import contextlib
import json
import os
import re
import shutil
import sqlite3
import tempfile
import uuid
import zipfile
from pathlib import Path

from memory_location import canonical_database

PENDING = '.pending-serein.zip'
RECEIPT = 'polaris_last_memory_restore'
AUX = ('index.sqlite', 'serein.db.passages.sqlite')


def check_schema(source, live):
    # A portable archive can predate additive migrations. Never execute schema
    # objects from the uploaded database that aren't in the local installation.
    def objects(db):
        return {row[:2]: row[2:] for row in db.execute(
            "SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'")}
    available = objects(live)
    supplied = objects(source)
    if not supplied or any(available.get(key) != definition for key, definition in supplied.items()):
        raise ValueError('unsupported_memory_schema')


def open_db(path, mode):
    return contextlib.closing(sqlite3.connect(path.as_uri()+'?mode='+mode, uri=True, timeout=30))


def stage_memory(memory, target):
    live = canonical_database()
    with open_db(memory/'serein.db', 'ro') as source, open_db(live, 'ro') as dest:
        check_schema(source, dest)
        source.execute('SELECT name,value_json FROM background_state LIMIT 0')
    for name in AUX:
        snapshot = memory/name
        if snapshot.exists() and (live.parent/name).exists():
            with open_db(snapshot,'ro') as source, open_db(live.parent/name,'ro') as dest:
                check_schema(source, dest)
    with zipfile.ZipFile(target/PENDING, 'x', allowZip64=True) as out:
        for path in sorted(memory.rglob('*')):
            if path.is_file():
                out.write(path, path.relative_to(memory).as_posix())
    shutil.rmtree(memory)


def install(root):
    package = root/PENDING
    if not package.exists():
        return
    live = canonical_database()
    if not live:
        raise ValueError('canonical_memory_unavailable')
    token = str(uuid.UUID(root.name))
    with open_db(live, 'rw') as dest:
        row = dest.execute("SELECT value_json FROM background_state WHERE name=?", (RECEIPT,)).fetchone()
        if not row or json.loads(row[0]) != token:
            with tempfile.TemporaryDirectory(dir=root) as directory:
                temp = Path(directory)
                with zipfile.ZipFile(package) as archive:
                    for member in archive.infolist():
                        rel = Path(member.filename)
                        if (rel.is_absolute() or '..' in rel.parts or not rel.parts or
                            (rel.as_posix() not in ('serein.db', *AUX) and rel.parts[0] != 'files')):
                            raise ValueError('invalid_memory_entry')
                        path = temp/rel
                        path.parent.mkdir(parents=True, exist_ok=True)
                        with archive.open(member) as source, path.open('xb') as output:
                            shutil.copyfileobj(source, output)
                with open_db(temp/'serein.db', 'rw') as source:
                    source.execute('PRAGMA trusted_schema=OFF')
                    check_schema(source, dest)
                    if source.execute('PRAGMA quick_check').fetchone()[0] != 'ok':
                        raise ValueError('memory_integrity')
                    # Portable snapshots intentionally strip provider credentials and
                    # OAuth sessions. Keep the live installation's control records.
                    control = "(name='deployment_settings' OR lower(name) LIKE '%oauth%' OR lower(name) LIKE '%gateway_key%')"
                    with source:
                        source.execute('DELETE FROM background_state WHERE '+control)
                        source.executemany('INSERT INTO background_state(name,value_json) VALUES (?,?)',
                            dest.execute('SELECT name,value_json FROM background_state WHERE '+control))
                        for (table,) in dest.execute("SELECT name FROM sqlite_schema WHERE type='table'"):
                            if not re.fullmatch(r'(?:serein_)?oauth_[a-z_]+', table):
                                continue
                            if not source.execute('SELECT 1 FROM sqlite_schema WHERE name=?',(table,)).fetchone():
                                continue
                            source.execute('DELETE FROM '+table)
                            rows = dest.execute('SELECT * FROM '+table)
                            marks = ','.join('?' for _ in rows.description)
                            source.executemany('INSERT INTO '+table+' VALUES ('+marks+')', rows)
                        source.execute('INSERT OR REPLACE INTO background_state(name,value_json) VALUES (?,?)',
                                       (RECEIPT,json.dumps(token)))
                    for name in AUX:
                        incoming, active = temp/name, live.parent/name
                        # Only load derived index schemas known to this installation.
                        # A new installation can rebuild its indexes from the primary DB.
                        if active.exists():
                            with open_db(incoming,'rwc') as src, open_db(active,'rwc') as dst:
                                if incoming.stat().st_size and dst.execute('SELECT count(*) FROM sqlite_schema').fetchone()[0]:
                                    check_schema(src, dst)
                                src.backup(dst)
                    # Install external attachments before publishing their references.
                    files = temp/'files'
                    if files.exists():
                        for item in files.rglob('*'):
                            if item.is_file():
                                final = live.parent/'files'/item.relative_to(files)
                                final.parent.mkdir(parents=True,exist_ok=True)
                                with tempfile.NamedTemporaryFile(dir=final.parent,delete=False) as out, item.open('rb') as src:
                                    shutil.copyfileobj(src,out)
                                os.replace(out.name,final)
                    # SQLite's online backup commits atomically, including our retry
                    # marker, without replacing a file other Serein processes have open.
                    source.backup(dest)
    package.unlink()


if __name__ == '__main__':
    import sys
    install(Path(sys.argv[1]).resolve())
