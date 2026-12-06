"""Stage a Polaris v1 export into a fresh server generation, preserving source IDs and original media."""
import json
import os
from pathlib import Path
import re
import sqlite3
import tempfile
import uuid
import zipfile
from archive import LIMIT, connect, copy_hash, require

from aru_reasoning import aru_catalog, recover_reasoning
from workspace_settings import store_import

def stage(source,target,template,origin,aru_archive=None):
    require(not aru_archive or origin=='aru','aru_origin_required')
    require(not target.exists(),'restore_requires_new_directory')
    target.parent.mkdir(parents=True,exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as tmp,zipfile.ZipFile(source) as z:
        root=Path(tmp)/'data';root.mkdir()
        blobs=root/'blobs';blobs.mkdir()
        extra=root/'imports';extra.mkdir()
        all_infos=z.infolist()
        names=set(z.namelist())
        require(len(all_infos)==len(names) and len(names)<100000 and sum(x.file_size for x in all_infos)<=LIMIT,'archive_limit')
        used=set()
        def read(name,max_bytes=128*1024**2):
            require(isinstance(name,str) and name in names and z.getinfo(name).file_size<=max_bytes,'invalid_json_entry')
            used.add(name)
            return json.loads(z.read(name))
        manifest=read('manifest.json',1024**2)
        require(manifest['format']=='polaris-export' and manifest['version']==1,'not_polaris_export')
        require(manifest.get('completeness') != 'partial','incomplete_backup')
        stores=manifest['stores']
        require(isinstance(stores,dict) and {'chat','persona'}<=stores.keys(),'missing_domain')
        with connect(template,True) as schema,sqlite3.connect(root/'chat.sqlite') as db:
            db.execute('PRAGMA foreign_keys=ON')
            for ddl, in schema.execute("SELECT sql FROM sqlite_schema WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid"):
                db.execute(ddl)
            db.execute('PRAGMA user_version='+str(schema.execute('PRAGMA user_version').fetchone()[0]))
            db.execute("INSERT INTO settings VALUES ('epoch',?)",(str(uuid.uuid4()),))
            asset_map={}
            library=[]
            index=read(manifest['assets']['index'])
            require(len(index)==manifest['assets']['count'],'asset_count')
            for row in index:
                old=row['id'];require(old not in asset_map,'duplicate_asset_id')
                source_path=row['filePath'];used.add(source_path)
                with z.open(source_path) as src,(blobs/'incoming').open('wb') as dst:info=copy_hash(src,dst)
                require(info['size']==row['size'],'asset_size')
                sha=info['sha256'];os.replace(blobs/'incoming',blobs/sha)
                aid=asset_map[old]=str(uuid.uuid4())
                db.execute('INSERT INTO uploads VALUES (?,?,?,?,?,1)',(aid,row['name'],row['mimeType'],info['size'],sha))
                entry={k:v for k,v in row.items() if k not in ('filePath','previewPath')}
                entry['assetId']='server-asset:'+aid
                library.append(entry)
                preview=row.get('previewPath')
                if preview:
                    require(preview in names,'missing_asset_preview')
                    used.add(preview)
                    with z.open(preview) as src,(blobs/'incoming').open('wb') as dst:info=copy_hash(src,dst)
                    os.replace(blobs/'incoming',blobs/info['sha256'])
                    pid=str(uuid.uuid4())
                    db.execute('INSERT INTO uploads VALUES (?,?,?,?,?,1)',(pid,'preview-'+row['name'],row['mimeType'],info['size'],info['sha256']))
                    entry['previewAssetId']='server-asset:'+pid
            store_import(db,extra,'assetLibrary',{'assetLibrary':library})
            if 'export-report.json' in names:
                store_import(db,extra,'export-report',read('export-report.json'))
            primary_id=None
            for key,name in stores.items():
                require(re.fullmatch(r'[A-Za-z][A-Za-z0-9_-]{0,99}',key),'unsupported_domain')
                obj=read(name)
                if key=='chat':continue
                store_import(db, extra, key, obj)
                if key=='persona':
                    primary_id=obj.get('activeCollaboratorId')
                    current=next((p for p in obj.get('personas',[]) if p.get('id')==obj.get('activeCollaboratorId')),None)
                    if current and current.get('compiledPrompt'):db.execute("INSERT INTO settings VALUES ('persona',?)",(current['compiledPrompt'],))
            chat=read(stores['chat'])
            stat={'rooms':0,'messages':0,'assets':len(index),'memory':'none','domains':sorted(stores)}
            for room in chat['conversations']:
                cid=room['id'];branch=str(uuid.uuid4());head=None
                db.execute('INSERT INTO conversations VALUES (?,?)',(cid,branch))
                db.execute('INSERT INTO titles VALUES (?,?)',(cid,room.get('title') or '对话'))
                for msg in room['messages']:
                    mid=msg['id'];vid=str(uuid.uuid4())
                    require(msg['role'] in ('user','assistant','system') and isinstance(msg.get('content'),str),'unsupported_message')
                    db.execute('INSERT INTO messages VALUES (?,?)',(mid,cid))
                    db.execute('INSERT INTO versions VALUES (?,?,?,?,?,?)',(vid,mid,head,'assistant' if msg['role']=='assistant' else 'user',msg['content'],msg['timestamp']))
                    refs=list(msg.get('attachments',[]))
                    cache = msg.get('voiceCache')
                    if cache and all(ref['assetId'] != cache['assetId'] for ref in refs):
                        refs.append(cache)
                    for i,ref in enumerate(refs):
                        db.execute('INSERT INTO version_assets VALUES (?,?,?)',(vid,i,asset_map[ref['assetId']]))
                    db.execute('INSERT INTO source_refs VALUES (?,?,?,?)',(mid,origin,cid,mid))
                    # Keep import-only metadata with its version, e.g. original voice preset or a renderer's attributes.
                    meta={k:v for k,v in msg.items() if k not in ('content','id','role','timestamp')}
                    if origin=='aru' and msg['role']=='assistant' and isinstance(meta.get('reasoning'),str):
                        reasoning=meta.pop('reasoning')
                        if reasoning.strip() and not meta.get('thinkingText'):
                            meta['thinkingText']=reasoning
                    if msg['role']=='system':meta['nativeRole']='system'
                    for item in [*meta.get('attachments',[]), meta.get('voiceCache')]:
                        if item and item.get('assetId') in asset_map:
                            item['assetId']='server-asset:'+asset_map[item['assetId']]
                    if meta:db.execute('INSERT INTO imported_meta VALUES (?,?,?)',('version',vid,json.dumps(meta,ensure_ascii=False)))
                    head=vid;stat['messages']+=1
                meta={k:v for k,v in room.items() if k not in ('messages','id','title')}
                db.execute('INSERT INTO imported_meta VALUES (?,?,?)',('room',cid,json.dumps(meta,ensure_ascii=False)))
                db.execute('INSERT INTO branches VALUES (?,?,?)',(branch,cid,head))
                db.execute('INSERT INTO changes(conversationId) VALUES (?)',(cid,))
                if room.get('kind')!='group' and (not room.get('collaboratorId') or room.get('collaboratorId')==primary_id):
                    db.execute('INSERT INTO memory_dirty VALUES (?,?)',(cid,str(uuid.uuid4())))
                stat['rooms']+=1
            db.execute('INSERT INTO imported_meta VALUES (?,?,?)',('assets','ids',json.dumps(asset_map)))
            db.execute('INSERT INTO imported_meta VALUES (?,?,?)',('chat','catalog',json.dumps({k:v for k,v in chat.items() if k!='conversations'})))
            require(not {n for n in names-used if not n.endswith('/')},'unmapped_archive_entry')
            if aru_archive:
                with aru_catalog(aru_archive) as catalog:
                    stat['thinkingRecovered']=recover_reasoning(catalog,db)
            db.commit()
        os.rename(root,target)
        return stat

if __name__=='__main__':
    import argparse
    os.umask(0o077)
    parser=argparse.ArgumentParser()
    for arg in ('source','target','template'):parser.add_argument(arg,type=Path)
    parser.add_argument('--origin',choices=['aru','polaris'],default='polaris')
    parser.add_argument('--aru-archive',type=Path,help='Original Aru backup for converted messages missing reasoning')
    opt=parser.parse_args()
    print(json.dumps(stage(opt.source,opt.target,opt.template,opt.origin,opt.aru_archive)))
