"""Reversible source exclusions. A held original keeps its identity, evidence and review history."""
import json
from serein.extensions.pipeline_tracks import scope_for

SCHEMA = """
CREATE TABLE IF NOT EXISTS raw_processing(raw_id INTEGER PRIMARY KEY,operation_id TEXT NOT NULL,outcome TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS memory_source_exclusions (
    room TEXT, source_key TEXT, raw_id INTEGER, scope TEXT NOT NULL,
    PRIMARY KEY(room,source_key));
CREATE INDEX IF NOT EXISTS memory_source_exclusions_key ON memory_source_exclusions(source_key);
CREATE INDEX IF NOT EXISTS memory_source_exclusions_id ON memory_source_exclusions(raw_id);
CREATE TABLE IF NOT EXISTS polaris_paused_rooms (room TEXT PRIMARY KEY);
"""

def pause_room(db, room, identities):
    if db.execute('SELECT 1 FROM polaris_paused_rooms WHERE room=?', (room,)).fetchone():
        return
    db.execute('INSERT INTO polaris_paused_rooms VALUES (?)', (room,))
    scopes = set()
    for source, session, mid in identities:
        raw = db.execute('SELECT id FROM raw_events WHERE source=? AND session_id=? AND source_event_id=?',
                         (source,session,mid)).fetchone()
        scope = scope_for(source, session)
        scopes.add(scope)
        key = json.dumps([source,session,mid], ensure_ascii=False, separators=(',',':'))
        db.execute('INSERT INTO memory_source_exclusions VALUES (?,?,?,?)',
                   (room,key,raw[0] if raw else None,scope))
    # Preserve prior skip/settlement decisions. Only pending originals get a temporary hold.
    db.execute("""INSERT OR IGNORE INTO raw_processing(raw_id,operation_id,outcome)
        SELECT raw_id,'polaris_room_hold','excluded' FROM memory_source_exclusions
        WHERE room=? AND raw_id IS NOT NULL""",(room,))
    # The native original readers already honor discarded. Only remove flags we set ourselves.
    db.execute("""UPDATE raw_events SET metadata_json=json_set(metadata_json,'$.discarded',1,'$.polaris_room_hold',1)
        WHERE id IN (SELECT raw_id FROM memory_source_exclusions WHERE room=?)
        AND coalesce(json_extract(metadata_json,'$.discarded'),0) IN (0,'')""",(room,))
    for scope in scopes:
        set_pipeline_hold(db, scope, True)

def resume_room(db, room):
    if not db.execute('DELETE FROM polaris_paused_rooms WHERE room=?',(room,)).rowcount:
        return
    scopes = [r[0] for r in db.execute('SELECT DISTINCT scope FROM memory_source_exclusions WHERE room=?',(room,))]
    db.execute('DELETE FROM memory_source_exclusions WHERE room=?',(room,))
    db.execute("""DELETE FROM raw_processing WHERE operation_id='polaris_room_hold' AND NOT EXISTS
        (SELECT 1 FROM memory_source_exclusions h WHERE h.raw_id=raw_processing.raw_id)""")
    db.execute("""UPDATE raw_events SET metadata_json=json_remove(metadata_json,'$.discarded','$.polaris_room_hold')
        WHERE json_extract(metadata_json,'$.polaris_room_hold')=1 AND NOT EXISTS
        (SELECT 1 FROM memory_source_exclusions h WHERE h.raw_id=raw_events.id)""")
    for scope in scopes:
        if not db.execute('SELECT 1 FROM memory_source_exclusions WHERE scope=? LIMIT 1',(scope,)).fetchone():
            set_pipeline_hold(db, scope, False)

def set_pipeline_hold(db, scope, held):
    # Frozen jobs can already own these originals. Park their native state, including
    # unfinished writer work. The guard rejects a late worker's settlement atomically.
    for table, states in [('pipeline_batches', ('pending','needs_repair','retry_wait','routing_only','paused_failure','waiting_materials')),
                          ('pipeline_pending_materials', ('open','running'))]:
        if not db.execute('SELECT 1 FROM sqlite_schema WHERE type=\'table\' AND name=?',(table,)).fetchone():
            continue
        if held:
            db.execute(f"""CREATE TRIGGER IF NOT EXISTS polaris_hold_{table}
                BEFORE UPDATE OF status ON {table} WHEN OLD.status GLOB 'polaris_hold:*' AND
                NEW.status<>OLD.status AND EXISTS(SELECT 1 FROM memory_source_exclusions WHERE scope=OLD.scope)
                BEGIN SELECT RAISE(ABORT,'Conversation excluded from memory'); END""")
            placeholders = ','.join('?' for _ in states)
            db.execute(f"UPDATE {table} SET status='polaris_hold:'||status WHERE scope=? AND status IN ({placeholders})",
                       (scope,*states))
        else:
            db.execute(f"UPDATE {table} SET status=substr(status,length('polaris_hold:')+1) WHERE scope=? AND status GLOB 'polaris_hold:*'",
                       (scope,))
