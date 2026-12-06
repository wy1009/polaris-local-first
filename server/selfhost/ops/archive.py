"""Portable server backup and isolated restore. No paths or SQL from the manifest are executed."""
from memory_location import canonical_database, memory_database
from canonical_restore import stage_memory
import argparse
import contextlib
import fcntl
import hashlib
import json
import os
import re
import shutil
import sqlite3
import tempfile
import uuid
import zipfile
from pathlib import Path
from datetime import datetime,timezone

LIMIT = 32 * 1024**3
CHUNK = 1024**2
def require(condition, reason):
    if not condition:
        raise ValueError(reason)

def connect(path, readonly=False):
    db=sqlite3.connect(path.resolve().as_uri()+('?mode=ro' if readonly else '?mode=rw'),uri=True,timeout=12)
    db.execute('PRAGMA trusted_schema=OFF')
    return contextlib.closing(db)

def copy_hash(reader,writer):
    digest=hashlib.sha256()
    size=0
    for part in iter(lambda:reader.read(CHUNK),b''):
        writer.write(part)
        digest.update(part)
        size+=len(part)
    return {'size':size,'sha256':digest.hexdigest()}

def sqlite_copy(db,path):
    with contextlib.closing(sqlite3.connect(path)) as out:
        db.backup(out)
        out.execute('PRAGMA journal_mode=DELETE')
        require(out.execute('PRAGMA quick_check').fetchone()[0]=='ok','snapshot_integrity')

def portable_memory(path):
    def redact(value):
        if isinstance(value, dict):
            out = {}
            for key, data in value.items():
                label = re.sub('[^a-z]', '', key.lower())
                if label in ('apikey','token','accesstoken','refreshtoken','password','secret','clientsecret','authorization','gatewaykey'):
                    out[key] = ''
                else:
                    out[key] = redact(data)
            return out
        return [redact(item) for item in value] if isinstance(value, list) else value
    with connect(path) as db:
        tables = {r[0] for r in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
        with db:
            if 'background_state' in tables:
                row=db.execute("SELECT value_json FROM background_state WHERE name='deployment_settings'").fetchone()
                if row:
                    db.execute("UPDATE background_state SET value_json=? WHERE name='deployment_settings'",(json.dumps(redact(json.loads(row[0]))),))
                db.execute("DELETE FROM background_state WHERE lower(name) LIKE '%oauth%' OR lower(name) LIKE '%gateway_key%'")
            for name in tables:
                if re.fullmatch(r'(?:serein_)?oauth_[a-z_]+',name):
                    db.execute('DELETE FROM "'+name+'"')
        db.execute('VACUUM')

def extra_files(root):
    result={}
    for directory, base in [('imports',root/'imports'), ('memory/files',memory_database(root).parent/'files')]:
        if base.exists():
            for f in base.rglob('*'):
                require(not f.is_symlink(),'unexpected_symlink')
                if f.is_file():result[directory+'/'+f.relative_to(base).as_posix()]=f
    return result

def export(root,target,memory_mode,include_credentials=False):
    require(not target.exists(),'backup_exists')
    target.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as temp, contextlib.ExitStack() as ctx:
        tmp=Path(temp)
        lock=ctx.enter_context((root/'projection.lock').open('a+b'))
        fcntl.flock(lock,fcntl.LOCK_EX)
        chat=ctx.enter_context(connect(root/'chat.sqlite',True))
        chat.execute('BEGIN')
        cursor=chat.execute('SELECT coalesce(max(cursor),0) FROM changes').fetchone()[0]
        files=extra_files(root)
        # Imported domain files from older installations can still contain native credentials.
        if not include_credentials:
            from workspace_settings import portable
            for index, (name, source) in enumerate(list(files.items())):
                if name.startswith('imports/') and name.endswith('.json'):
                    original=json.loads(source.read_text(encoding='utf8'))
                    redacted=portable(original)
                    if redacted != original:
                        dest=tmp/('portable-'+str(index)+'.json')
                        dest.write_text(json.dumps(redacted,ensure_ascii=False), encoding='utf8')
                        files[name]=dest
        if memory_mode=='external':raise ValueError('external_memory_snapshot_required')
        if memory_mode=='managed':
            require(not chat.execute('SELECT 1 FROM memory_dirty LIMIT 1').fetchone(),'memory_projection_pending')
            mem=ctx.enter_context(connect(memory_database(root),True))
            mem.execute('BEGIN')
            mem.execute('SELECT count(*) FROM sqlite_schema').fetchone()
            sqlite_copy(mem,tmp/'memory.sqlite')
            for name in ('index.sqlite','serein.db.passages.sqlite'):
                aux=memory_database(root).parent/name
                if aux.is_file():
                    with connect(aux,True) as index:
                        sqlite_copy(index,tmp/name)
                    files['memory/'+name]=tmp/name
            portable_memory(tmp/'memory.sqlite')
            files['memory/serein.db']=tmp/'memory.sqlite'
        sqlite_copy(chat,tmp/'chat.sqlite')
        chat.rollback()
        fcntl.flock(lock,fcntl.LOCK_UN)
        with connect(tmp/'chat.sqlite') as clean:
            clean_schema=clean.execute('PRAGMA user_version').fetchone()[0]
            with clean:
                for table in ('bark_jobs','bark_rules','bark_devices','run_thinking','qq_jobs','qq_peers'):
                    if clean.execute("SELECT 1 FROM sqlite_schema WHERE name=?",(table,)).fetchone():
                        clean.execute('DELETE FROM '+table)
                clean.execute('DELETE FROM devices')
                clean.execute('DROP TABLE IF EXISTS pairing')
                clean.execute("DELETE FROM settings WHERE name LIKE 'credentials-device/%'")
                if not include_credentials:
                    clean.execute("DELETE FROM settings WHERE name LIKE 'private/%' OR name LIKE 'configured/%'")
                clean.execute("DELETE FROM uploads WHERE ready=0 OR (id NOT IN (SELECT assetId FROM version_assets) AND id NOT IN (SELECT j.value FROM imported_meta,json_each(imported_meta.data) j WHERE imported_meta.kind='assets'))")
            clean.execute('VACUUM')
            for sha,size in clean.execute('SELECT DISTINCT sha256,size FROM uploads'):
                require(re.fullmatch('[0-9a-f]{64}',sha),'invalid_blob')
                f=root/'blobs'/sha
                require(f.is_file() and not f.is_symlink() and f.stat().st_size==size,'blob_missing')
                files['blobs/'+sha]=f
        files['state/chat.sqlite']=tmp/'chat.sqlite'
        manifest={'format':'polaris-server-backup','version':1,'createdAt':datetime.now(timezone.utc).isoformat(),'chatSchema':clean_schema,'cursor':cursor,'memory':memory_mode,'files':{}}
        with zipfile.ZipFile(tmp/'archive.zip','x',allowZip64=True) as out:
            for name,path in sorted(files.items()):
                with path.open('rb') as src,out.open(name,'w',force_zip64=True) as dst:
                    info=copy_hash(src,dst)
                if name.startswith('blobs/'):require(name=='blobs/'+info['sha256'],'stored_blob_corrupt')
                manifest['files'][name]=info
            out.writestr('manifest.json',json.dumps(manifest,separators=(',',':')))
        os.replace(tmp/'archive.zip',target)

def schema(db):
    return set(db.execute("SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%'"))

def check_chat(path,template):
    with connect(path) as db,connect(template,True) as model:
        want=schema(model)
        legacy_pairing=('table','pairing','pairing','CREATE TABLE pairing (digest TEXT PRIMARY KEY, expires INTEGER NOT NULL)')
        if legacy_pairing in schema(db):
            require(not db.execute('SELECT 1 FROM pairing LIMIT 1').fetchone(),'portable_credentials_forbidden')
            db.execute('DROP TABLE pairing')
        # Accept only exact known predecessors and install DDL from the trusted local template.
        version=db.execute('PRAGMA user_version').fetchone()[0]
        additions={2:{'speech_jobs','conversation_state'},3:{'conversation_state'}}.get(version,set())
        bark_tables={'bark_jobs','bark_rules','bark_devices'}
        if not any(r[1] in bark_tables for r in schema(db)):
            additions=additions|bark_tables
        qq_schema={'qq_peers','qq_proactive','qq_jobs','qq_pending'}
        if not any(r[1] in qq_schema for r in schema(db)):
            additions=additions|qq_schema
        thinking_schema={'run_thinking','clear_run_thinking'}
        if not any(r[1] in thinking_schema for r in schema(db)):
            additions=additions|thinking_schema
        missing={r for r in want if r[1] in additions}
        if missing and schema(db)==want-missing:
            for row in sorted(missing,key=lambda row:row[0]!='table'):db.execute(row[3])
            db.execute('PRAGMA user_version='+str(model.execute('PRAGMA user_version').fetchone()[0]))
        require(schema(db)==want,'unsupported_database_schema')
        require(db.execute('PRAGMA quick_check').fetchone()[0]=='ok','chat_integrity')
        require(not db.execute('PRAGMA foreign_key_check').fetchone(),'broken_reference')
        # Versions are append-only. Each parent must predate its child and belong to the same conversation.
        invalid=db.execute('''SELECT 1 FROM versions v JOIN versions p ON p.versionId=v.parentId
            JOIN messages m ON v.messageId=m.id JOIN messages pm ON p.messageId=pm.id
            WHERE p.rowid>=v.rowid OR pm.conversationId<>m.conversationId LIMIT 1''').fetchone()
        require(not invalid,'invalid_parent_chain')
        require(not db.execute('''SELECT 1 FROM conversations c LEFT JOIN branches b ON c.selected=b.branchId
            WHERE b.conversationId IS NOT c.id LIMIT 1''').fetchone(),'invalid_selected_branch')
        require(not db.execute('''SELECT 1 FROM branches b JOIN versions v ON b.head=v.versionId JOIN messages m ON m.id=v.messageId
            WHERE m.conversationId<>b.conversationId LIMIT 1''').fetchone(),'invalid_branch_head')
        require(not db.execute('SELECT 1 FROM uploads WHERE ready<>1 OR size<1 LIMIT 1').fetchone(),'invalid_upload')
        require(not db.execute('SELECT 1 FROM devices LIMIT 1').fetchone(),'portable_credentials_forbidden')
        with db:
            db.execute("UPDATE settings SET value=? WHERE name='epoch'",(str(uuid.uuid4()),))
            db.execute("UPDATE runs SET status='failed',error='restored_interrupted' WHERE status IN ('running','queued')")
            if any(r[1]=='speech_jobs' for r in want):
                db.execute("UPDATE speech_jobs SET status='interrupted',attempt=NULL WHERE status IN ('queued','running')")
            db.execute("UPDATE runs SET status='needs_review',error='tool_outcome_unknown' WHERE id IN (SELECT id FROM run_tools WHERE status='started')")
        return dict(db.execute('SELECT sha256,size FROM uploads'))

def restore(archive,target,template):
    require(not target.exists(),'restore_requires_new_directory')
    target.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as temp,zipfile.ZipFile(archive) as z:
        stage=Path(temp)/'data'
        stage.mkdir()
        infos=z.infolist()
        require(len(infos)<=100000 and sum(i.file_size for i in infos)<=LIMIT,'archive_limit')
        names={i.filename for i in infos}
        require(len(names)==len(infos) and 'manifest.json' in names and z.getinfo('manifest.json').file_size<=16*CHUNK,'invalid_manifest')
        manifest=json.loads(z.read('manifest.json'))
        require(manifest.get('format')=='polaris-server-backup' and manifest.get('version')==1,'unsupported_format')
        require(manifest.get('memory') in ('none','managed'),'unknown_memory_mode')
        files=manifest['files']
        require(set(files)==names-{'manifest.json'} and 'state/chat.sqlite' in files,'manifest_entries')
        require(('memory/serein.db' in files)==(manifest['memory']=='managed'),'memory_manifest')
        for name,info in files.items():
            parts=name.split('/')
            extra=name.startswith(('imports/','memory/files/')) and all(re.fullmatch(r'[\w.-]{1,200}',p) and p not in ('.','..') for p in parts)
            require(extra or name in ('state/chat.sqlite','memory/serein.db','memory/index.sqlite','memory/serein.db.passages.sqlite') or re.fullmatch('blobs/[0-9a-f]{64}',name),'invalid_entry')
            dest=stage/('chat.sqlite' if name=='state/chat.sqlite' else name)
            dest.parent.mkdir(exist_ok=True,parents=True)
            require(info['size']==z.getinfo(name).file_size,'size_mismatch')
            with z.open(name) as src,dest.open('xb') as dst:require(copy_hash(src,dst)==info,'checksum_mismatch')
        blobs=check_chat(stage/'chat.sqlite',template)
        require({'blobs/'+key for key in blobs}=={p for p in files if p.startswith('blobs/')},'blob_set_mismatch')
        for key,size in blobs.items():require(files['blobs/'+key]=={'sha256':key,'size':size},'invalid_blob_reference')
        if manifest['memory']=='managed':
            with connect(stage/'memory/serein.db',True) as db:
                require(db.execute('PRAGMA quick_check').fetchone()[0]=='ok','memory_integrity')
                required={'documents','raw_events'}
                require(required<=set(r[0] for r in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")),'memory_schema')
            if canonical_database():
                stage_memory(stage/'memory',stage)
        with connect(stage/'chat.sqlite',True) as check:
            counts = {table:check.execute('SELECT count(*) FROM '+table).fetchone()[0] for table in ('conversations','messages','versions','branches')}
            counts['blobs']=len(blobs)
        os.rename(stage,target)
        print(json.dumps({'cursor':manifest['cursor'],'blobs':len(blobs),'memory':manifest['memory'],'counts':counts}))

if __name__=='__main__':
    os.umask(0o077)
    parser=argparse.ArgumentParser()
    sub=parser.add_subparsers(dest='action',required=True)
    save=sub.add_parser('export')
    save.add_argument('root',type=Path);save.add_argument('target',type=Path)
    save.add_argument('--include-credentials', action='store_true')
    save.add_argument('--memory',choices=['none','managed','external'],required=True)
    load=sub.add_parser('restore')
    load.add_argument('archive',type=Path);load.add_argument('target',type=Path);load.add_argument('template',type=Path)
    args=parser.parse_args()
    if args.action=='export':export(args.root,args.target,args.memory,args.include_credentials)
    else:restore(args.archive,args.target,args.template)
