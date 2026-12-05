import { test, expect } from 'vitest';
import { Store } from './store.js';
import { collectionFiles, repairImportedSpeech } from './fileCatalog.js';

test('file shelf spans pages, skips discarded versions and treats an unlinked recording as a file without chat', () => {
  const store = new Store(':memory:');
  const db = store.db;
  try {
    const putMeta = db.prepare('INSERT INTO imported_meta VALUES (?,?,?)');
    db.exec("INSERT INTO conversations VALUES ('room','main'); INSERT INTO branches VALUES ('main','room',NULL)");
    putMeta.run('room','room',JSON.stringify({collaboratorId:'owner'}));
    let prev: string | null = null;
    for (let i = 0; i < 92; i++) {
      db.prepare('INSERT INTO messages VALUES (?,?)').run('m'+i,'room');
      db.prepare('INSERT INTO versions VALUES (?,?,?,?,?,?)').run('v'+i,'m'+i,prev,'assistant','text',i);
      if (i < 91) prev = 'v'+i;
    }
    db.prepare("UPDATE branches SET head=? WHERE branchId='main'").run(prev);
    for (const id of ['old','recent','discarded','standalone','unrelated']) {
      db.prepare("INSERT INTO uploads VALUES (?,?, 'audio/mpeg',1,?,1)").run(id,id+'.mp3',id);
    }
    db.exec("INSERT INTO version_assets VALUES ('v0',0,'old'),('v90',0,'recent'),('v91',0,'discarded')");
    putMeta.run('standalone-audio','standalone',JSON.stringify({collaboratorId:'owner',createdAt:4}));
    putMeta.run('assets','ids',JSON.stringify({'aru-old':'old','aru-wrong':'unrelated'}));
    putMeta.run('version','v0',JSON.stringify({voiceCache:{assetId:'aru-old',voice:'preserved'}}));
    putMeta.run('version','v90',JSON.stringify({voiceCache:{assetId:'aru-wrong'}}));
    const catalog = () => collectionFiles(db,'default');
    expect(store.conversation('room',undefined,80).messages.some(m=>m.versionId==='v0')).toBe(false);
    expect(catalog().map(f=>[f.assetId,f.messageId,f.collaboratorId])).toEqual([
      ['server-asset:recent','v90','owner'],['server-asset:standalone',null,'owner'],['server-asset:old','v0','owner'],
    ]);
    repairImportedSpeech(db);
    repairImportedSpeech(db);
    const messages = store.conversation('room').messages;
    expect(messages[0].native?.voiceCache).toEqual({assetId:'server-asset:old',voice:'preserved'});
    expect(messages.at(-1)?.native?.voiceCache).toEqual({assetId:'aru-wrong'});
    db.exec("INSERT INTO conversation_state VALUES ('room',NULL,1)");
    expect(catalog().map(f=>f.assetId)).toEqual(['server-asset:standalone']);
  } finally { db.close(); }
});
