"""Consolidate the Polaris projection of a shared Aru baseline into its Serein database.

Run with both writers quiescent. The source is read-only. Stable raw ids and
evidence remain valid. Divergent authored records require explicit reconciliation.
"""
import argparse
import contextlib
import sqlite3
from pathlib import Path

BINDINGS = '''CREATE TABLE IF NOT EXISTS polaris_bindings(room TEXT,source TEXT,session TEXT,mid TEXT,version TEXT,PRIMARY KEY(room,source,session,mid))'''


def require(value, message):
    if not value:
        raise ValueError(message)


def merge(source, target):
    require(not source.samefile(target), 'databases_must_be_distinct')
    with contextlib.closing(sqlite3.connect(target.resolve().as_uri()+'?mode=rw', uri=True, timeout=30)) as db:
        db.execute('ATTACH DATABASE ? AS previous',(source.resolve().as_uri()+'?mode=ro',))
        db.execute('PRAGMA foreign_keys=ON')
        db.execute('BEGIN IMMEDIATE')
        with db:
            # Never silently discard memory authored only in the retiring instance.
            for t in ('documents','revisions','fact_events','fact_event_sources','sources',
                      'evidence_bindings','comments','companion_material','companion_material_history'):
                require(not db.execute(f'SELECT * FROM previous.{t} EXCEPT SELECT * FROM main.{t} LIMIT 1').fetchone(),
                        'divergent_'+t)
            require(not db.execute("""SELECT source,session,mid,role,text FROM previous.aru_original WHERE source<>'polaris'
              EXCEPT SELECT source,session,mid,role,text FROM main.aru_original LIMIT 1""").fetchone(), 'divergent_baseline')
            require(not db.execute("""SELECT 1 FROM previous.raw_events p JOIN main.raw_events m ON m.id=p.id
              WHERE (p.source,p.session_id,p.source_event_id,p.event_hash,p.role,p.text)
              IS NOT (m.source,m.session_id,m.source_event_id,m.event_hash,m.role,m.text) LIMIT 1""").fetchone(),
                    'raw_id_conflict')
            require(not db.execute("""SELECT 1 FROM previous.aru_original p JOIN main.aru_original m USING(source,session,mid)
              WHERE (p.role,p.text) IS NOT (m.role,m.text) LIMIT 1""").fetchone(), 'conflicting_original')
            db.execute(BINDINGS)
            require(not db.execute("""SELECT 1 FROM previous.polaris_bindings p JOIN main.polaris_bindings m USING(room,source,session,mid)
                WHERE m.version IS NOT p.version LIMIT 1""").fetchone(),'binding_conflict')
            db.execute("""CREATE TEMP TABLE incoming AS SELECT p.* FROM previous.raw_events p
              WHERE p.source='polaris' AND NOT EXISTS(SELECT 1 FROM main.raw_events m WHERE m.id=p.id)""")
            added = db.execute('SELECT count(*) FROM incoming').fetchone()[0]
            db.execute('INSERT INTO main.raw_events SELECT * FROM incoming')
            db.execute("""INSERT INTO main.raw_events_fts(rowid,text,source,conversation_id,session_id)
              SELECT id,text,source,conversation_id,session_id FROM incoming""")
            db.execute("INSERT OR IGNORE INTO main.aru_original SELECT * FROM previous.aru_original WHERE source='polaris'")
            db.execute("INSERT OR IGNORE INTO main.aru_scope SELECT * FROM previous.aru_scope")
            db.execute("INSERT OR IGNORE INTO main.polaris_bindings SELECT * FROM previous.polaris_bindings")
            db.execute("""INSERT INTO main.aru_source_revision SELECT * FROM previous.aru_source_revision WHERE source='polaris'
                ON CONFLICT(source,session,mid) DO UPDATE SET revision=max(revision,excluded.revision)""")
            db.execute("INSERT OR IGNORE INTO main.companion_private SELECT * FROM previous.companion_private")
            db.execute("""INSERT INTO main.index_outbox(document_id)
              SELECT document_id FROM previous.index_outbox EXCEPT SELECT document_id FROM main.index_outbox""")
            for table,columns in [('aru_original','source,session,mid,role,text'),('raw_events','id,source,session_id,source_event_id,role,text,event_hash'),
                                  ('polaris_bindings','*'),('companion_private','*')]:
                require(not db.execute(f'SELECT {columns} FROM previous.{table} EXCEPT SELECT {columns} FROM main.{table} LIMIT 1').fetchone(),
                        'incomplete_'+table)
            require(not db.execute('PRAGMA main.foreign_key_check').fetchone(),'broken_memory_reference')
        return added


if __name__=='__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source',type=Path)
    parser.add_argument('target',type=Path)
    args = parser.parse_args()
    print('Polaris originals merged:',merge(args.source,args.target))
