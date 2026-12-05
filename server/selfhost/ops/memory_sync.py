"""Project confirmed server branches into an explicitly co-located Serein copy."""
import fcntl
import sqlite3
import sys
from pathlib import Path
from time import time

def project(root, config):
    from conversation_memory import SCHEMA as SCOPE_SCHEMA, pause_room, resume_room
    from managed_settings import memory_settings
    from memory_location import memory_database
    from serein.core.store import Store
    from serein.compat.raw_archive import raw_archive
    from aru_serein_store import SCHEMA, put_original, remove_original
    settings = memory_settings(root, config)
    if settings.database.resolve() != memory_database(root).resolve() or not settings.writable:
        raise ValueError('memory_database_mismatch')
    with (root / 'projection.lock').open('a+b') as lock, sqlite3.connect(root / 'chat.sqlite', timeout=10) as chat:
        fcntl.flock(lock, fcntl.LOCK_EX)
        chat.row_factory = sqlite3.Row
        for scope in chat.execute('SELECT conversationId,generation FROM memory_dirty ORDER BY rowid').fetchall():
            cid, generation = scope
            chat.execute('BEGIN')
            try:
                excluded = chat.execute('SELECT 1 FROM memory_excluded_rooms WHERE conversationId=?',(cid,)).fetchone()
                rows = [] if excluded else chat.execute('''WITH RECURSIVE path(v,n) AS (
                  SELECT head,0 FROM branches JOIN conversations ON branchId=selected WHERE conversations.id=?
                  UNION ALL SELECT parentId,n+1 FROM path JOIN versions ON versionId=v WHERE parentId IS NOT NULL)
                  SELECT versions.*,coalesce(source,'polaris') AS origin, coalesce(session,?) AS session,
                    coalesce(mid,versions.messageId) AS mid FROM path JOIN versions ON versionId=v
                    LEFT JOIN source_refs ON source_refs.messageId=versions.messageId
                    WHERE NOT EXISTS (SELECT 1 FROM imported_meta WHERE kind='version' AND id=versions.versionId
                      AND json_extract(data,'$.origin')='trigger-runtime')
                    ORDER BY n DESC''',(cid,cid)).fetchall()
                imported = chat.execute('SELECT source,session,mid FROM source_refs JOIN messages ON messages.id=source_refs.messageId WHERE messages.conversationId=?',(cid,)).fetchall()
            finally:
                chat.rollback()
            archive = raw_archive(settings)
            with Store(settings.database) as st:
                db = st.conn
                db.executescript(SCHEMA + SCOPE_SCHEMA)
                db.execute('CREATE TABLE IF NOT EXISTS polaris_bindings(room TEXT,source TEXT,session TEXT,mid TEXT,version TEXT,PRIMARY KEY(room,source,session,mid))')
                db.execute('BEGIN IMMEDIATE')
                try:
                    previous = {(r[0],r[1],r[2]):r[3] for r in db.execute('SELECT source,session,mid,version FROM polaris_bindings WHERE room=?',(cid,))}
                    db.execute('INSERT OR IGNORE INTO aru_scope(session,allowed) VALUES (?,1)',(cid,))
                    for ident in imported:
                        previous.setdefault(tuple(ident),'')
                    if excluded:
                        pause_room(db, cid, previous)
                    else:
                        resume_room(db, cid)
                        wanted = set()
                        for position, row in enumerate(rows):
                            if not row['text'].strip():
                                continue
                            ident = row['origin'],row['session'],row['mid']
                            wanted.add(ident)
                            if previous.get(ident) == row['versionId']:
                                continue
                            put_original(st,archive,*ident,row['role'],row['text'],row['createdAt'],position,int(time()*1000))
                            db.execute('INSERT OR REPLACE INTO polaris_bindings VALUES (?,?,?,?,?)',(cid,*ident,row['versionId']))
                        for ident in previous.keys() - wanted:
                            remove_original(st,*ident)
                            db.execute('DELETE FROM polaris_bindings WHERE room=? AND source=? AND session=? AND mid=?',(cid,*ident))
                    db.commit()
                except BaseException:
                    db.rollback()
                    raise
            with chat:
                chat.execute('DELETE FROM memory_dirty WHERE conversationId=? AND generation=?',(cid,generation))

if __name__=='__main__':
    project(Path(sys.argv[1]).resolve(),Path(sys.argv[2]).resolve())
