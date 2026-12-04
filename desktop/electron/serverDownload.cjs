const fs = require('node:fs');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {dialog,ipcMain} = require('electron');

function registerServerDownloads(checkCaller) {
  const active = new Map();
  function take(event,id) {
    checkCaller(event);
    const entry = active.get(id);
    if (!entry || entry.owner !== event.sender) throw Error('导出会话已结束');
    return entry;
  }
  function close(id,entry,save) {
    active.delete(id);
    try {
      fs.closeSync(entry.fd);
      if (save) fs.renameSync(entry.temp,entry.dest);
    } finally {
      fs.rmSync(entry.temp,{force:true});
      entry.owner.removeListener('destroyed',entry.cleanup);
    }
  }
  ipcMain.handle('polaris-download:begin',async(event,name)=>{
    checkCaller(event);
    if (typeof name !== 'string' || active.size >= 4) throw Error('无法创建导出会话');
    const result=await dialog.showSaveDialog({defaultPath:path.basename(name).slice(0,180)});
    if(result.canceled || !result.filePath) return null;
    checkCaller(event);
    const id=randomUUID(),dest=result.filePath,temp=dest+'.part-'+id;
    const entry={dest,temp,fd:fs.openSync(temp,'wx',0o600),owner:event.sender,cleanup:()=>close(id,entry,false)};
    active.set(id,entry);entry.owner.once('destroyed',entry.cleanup);
    return id;
  });
  ipcMain.handle('polaris-download:append',(event,id,data)=>{
    const entry=take(event,id);
    if(!(data instanceof Uint8Array) || data.byteLength>1048576)throw Error('无效的导出数据');
    for (let n=0;n<data.length;) n+=fs.writeSync(entry.fd,data,n,data.length-n);
  });
  ipcMain.handle('polaris-download:end',(event,id,save)=>close(id,take(event,id),save===true));
}
module.exports = {registerServerDownloads};
