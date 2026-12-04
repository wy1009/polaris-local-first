"""Recover the active collaborator's actual compiled prompt from a native Aru backup."""
import argparse
import json
import os
import shutil
import sqlite3
import tempfile
import zipfile
from pathlib import Path
from archive import connect, require, LIMIT

def import_persona(archive, root):
    persona = json.loads((root/'imports/persona.json').read_text())
    active = persona['activeCollaboratorId']
    with tempfile.TemporaryDirectory(dir=root.parent) as tmp, zipfile.ZipFile(archive) as z:
        m = json.loads(z.read('manifest.json'))
        require(m['format']=='polaris-native-archive' and m['version']==19, 'unsupported_aru_version')
        entry = z.getinfo(m['databasePath'])
        require(0 < entry.file_size <= LIMIT, 'invalid_source_database')
        dbfile = Path(tmp)/'source.sqlite'
        with z.open(entry) as src, dbfile.open('xb') as dst:
            shutil.copyfileobj(src,dst,1024**2)
        with connect(dbfile,True) as aru:
            rows=aru.execute("""SELECT c.name,c.systemPrompt,p.compiledPrompt,p.messageTemplate,p.userName
                    FROM collaborator c LEFT JOIN collaborator_prompt p ON p.collaboratorId=c.id AND p.deletedAt IS NULL
                    WHERE c.id=? AND c.deletedAt IS NULL""",(active,)).fetchall()
        require(len(rows)==1,'collaborator_mismatch')
        name,fallback,compiled,template,user_name=rows[0]
        prompt=compiled or fallback
        require(isinstance(prompt,str) and prompt.strip(),'source_persona_empty')
        with connect(root/'chat.sqlite') as db, db:
            existing=db.execute("SELECT value FROM settings WHERE name='persona'").fetchone()
            require(not existing or existing[0] in ('',prompt),'existing_persona_conflict')
            db.execute("INSERT OR REPLACE INTO settings VALUES ('persona',?)",(prompt,))
            db.execute("INSERT OR REPLACE INTO imported_meta VALUES ('persona',?,?)",
                       (active,json.dumps({'name':name,'messageTemplate':template,'userName':user_name},ensure_ascii=False)))
        return {'source':'compiledPrompt' if compiled else 'systemPrompt','characters':len(prompt)}

if __name__=='__main__':
    os.umask(0o077)
    parser=argparse.ArgumentParser()
    parser.add_argument('archive',type=Path)
    parser.add_argument('generation',type=Path)
    opts=parser.parse_args()
    print(json.dumps(import_persona(opts.archive,opts.generation)))
