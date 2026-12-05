"""Extend the installed library's original-reader with active Polaris sources."""
from serein.compat.germany.raw_events import strip_raw_client_context
from serein.compat.originals import READABLE
from serein_library import store

def register_sources():
    if getattr(store, "POLARIS_BOUND_ORIGINALS", False):
        return
    original_rows = store.original_rows
    def rows(db, *, number=None, message=None):
        yield from original_rows(db,number=number,message=message)
        if not db.execute("SELECT 1 FROM sqlite_schema WHERE name='polaris_bindings'").fetchone():
            return
        sql = """SELECT r.id,r.role,r.text,r.event_hash,r.created_at,o.text AS exported,o.stamp,o.session,o.seq
                 FROM (SELECT * FROM raw_events WHERE source='polaris' AND """+READABLE+""") r
                 JOIN polaris_bindings b ON (b.source,b.session,b.mid)=(r.source,r.session_id,r.source_event_id)
                 JOIN aru_scope a ON a.session=b.session AND a.allowed=1
                 JOIN aru_original o ON (o.source,o.session,o.mid,o.role)=(b.source,b.session,b.mid,r.role)"""
        values=()
        if number is not None:
            sql+=' WHERE r.id=?'
            values=(number,)
        elif message is not None:
            sql+=' WHERE r.session_id=? AND r.source_event_id=?'
            values=message
        for row in db.execute(sql+' ORDER BY r.id',values):
            if row['text']==row['exported'] or row['text']==strip_raw_client_context(row['exported']):
                yield row
    store.original_rows = rows
