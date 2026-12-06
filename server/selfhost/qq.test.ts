import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QQBot, type QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs';
import { expect, it, vi } from 'vitest';
import { createApi } from './http.js';
import type { WorkspaceLogin } from './login.js';
import { QQChannel } from './qq.js';
import { Store } from './store.js';

it('binds private chat and group mentions to the selected room, replies to each origin and routes scheduled messages explicitly', async () => {
  const dir = mkdtempSync(join(tmpdir(),'polaris-qq-'));
  const file = join(dir,'qq-bot.json');
  const generation = join(dir, 'generations', 'active');
  const blobDir = join(generation, 'blobs');
  mkdirSync(blobDir, { recursive: true });
  const store = new Store(join(generation, 'chat.sqlite'));
  const credentials = {appId:'123',appSecret:'fixture_secret'};
  const bot = new QQBot(credentials);
  vi.spyOn(bot,'start').mockResolvedValue();
  vi.spyOn(bot,'connectionState','get').mockReturnValue('connected');
  const send = vi.spyOn(bot,'send').mockResolvedValue({id:'sent',timestamp:new Date().toISOString()});
  const register = vi.spyOn(bot,'on');
  const open = () => new QQChannel(store,file,blobDir,()=>{},()=>bot);
  let channel = open();
  const app = createApi(store,'admin',()=>{}, {qq:channel,login:{username:'owner',verify:async()=>true} as unknown as WorkspaceLogin});
  const api = (path: string, payload?: object) => app.inject({method:payload?'POST':'GET', url:'/v1/qq'+path,
    headers:{authorization:'Basic '+Buffer.from('owner:password').toString('base64'),'x-polaris-qq':'1'},payload});
  const epoch = store.epoch;
  function assign(id: string) {
    const {branchId} = store.command({type:'conversation.create',conversationId:id,epoch,opId:'create-'+id});
    store.command({type:'conversation.qq',conversationId:id,epoch,branchId,opId:'select-'+id,expectedHead:null,payload:{enabled:true}});
  }
  async function incoming(scope: 'c2c'|'group', targetId: string, msgId: string, content: string,
    type=scope==='c2c'?'C2C_MESSAGE_CREATE':'GROUP_AT_MESSAGE_CREATE') {
    const call = [...register.mock.calls].reverse().find(([event])=>event==='message')!;
    const listener = call[1] as (ctx:unknown,msg:Partial<QQBotInboundMessage>)=>Promise<void>;
    await listener({}, {content,rawEventType:type,author:{id:'sender',name:'朋友'},timestamp:new Date().toISOString(),
      replyTarget:{scope,targetId,msgId}});
  }
  try {
    assign('shared');
    expect((await app.inject({url:'/v1/qq/state'})).statusCode).toBe(401);
    expect((await app.inject({url:'/v1/qq/configure',method:'POST',headers:{authorization:'Basic '+Buffer.from('owner:password').toString('base64')},payload:credentials})).statusCode).toBe(403);
    expect((await api('/configure',credentials)).statusCode).toBe(200);
    expect((await api('/state')).body).not.toContain('fixture_secret');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const command = (await api('/bind',{scope:'group',label:'测试群'})).json().command;
    await incoming('c2c','stranger','1',command);
    await incoming('group','allowed-group','2','<@!123> '+command);
    await incoming('group','stranger','3',command);
    await incoming('group','stranger','4','ignore');
    await incoming('group','allowed-group','5','ignore','GROUP_MESSAGE_CREATE');
    await incoming('c2c','alice','6',channel.issue('c2c','我').command);
    expect(channel.state().peers).toHaveLength(2);
    await incoming('group','allowed-group','7','你好');
    await incoming('group','allowed-group','7','你好');
    await incoming('c2c','alice','8','接着聊');
    await channel.flush();
    const groupRun = store.claim()!;
    expect(store.isOwnerDirectRun(groupRun.id)).toBe(false);
    const groupReply = '  第一行🌙\r\n \t\n第二行\r第三行\n第四行\n第五行\n';
    store.finish(groupRun,{text:groupReply});
    await channel.flush();
    expect(send.mock.lastCall![0]).toMatchObject({content:'  第一行🌙',extra:{msg_seq:1}});
    await channel.close();
    channel=open(); channel.start();
    for (let i=0;i<4;i++) await channel.flush();
    expect(send.mock.calls.map(([message])=>message.content)).toEqual(['  第一行🌙','第二行','第三行','第四行','第五行']);
    expect(send.mock.lastCall![0]).toMatchObject({target:{scope:'group',targetId:'allowed-group',msgId:'7'},extra:{msg_seq:5}});
    await channel.flush();
    const dmRun = store.claim()!;
    expect(store.history(dmRun.input).map(m=>m.text)).toEqual(['【QQ 群聊 · 朋友】你好',groupReply,'【QQ 私聊 · 我】接着聊']);
    const longLine = '🌙'.repeat(1500);
    const dmReply = longLine + '尾\n三\n四\n五';
    store.finish(dmRun,{text:dmReply});
    for (let i=0;i<4;i++) await channel.flush();
    expect(send.mock.calls.slice(-4).map(([message])=>message.content)).toEqual([longLine,'尾','三','四\n五']);
    expect(send.mock.lastCall![0]).toMatchObject({target:{scope:'c2c',targetId:'alice',msgId:'8'},extra:{msg_seq:4}});
    expect(store.history(dmRun.id).at(-1)?.text).toBe(dmReply);
    channel.peer('select','c2c','alice');
    const room = store.snapshot().conversations.find(r=>r.conversationId==='shared')!;
    store.command({type:'message.send',epoch,opId:'schedule:test',conversationId:'shared',branchId:String(room.branchId),
      expectedHead:room.head === null ? null : String(room.head),payload:{messageId:'task',text:'定时任务'}},'trigger-runtime');
    store.finish(store.claim()!,{text:'晚安\n好梦'}); await channel.flush(); await channel.flush();
    expect(send.mock.lastCall![0]).toMatchObject({target:{scope:'c2c',targetId:'alice',msgId:undefined},content:'好梦'});
    await incoming('group','allowed-group','9','old');
    assign('next'); await channel.flush();
    expect(store.claim()).toBeUndefined();
    await incoming('group','allowed-group','10','new'); await channel.flush();
    const next = store.claim()!;
    expect(next.conversationId).toBe('next');
    expect(send).toHaveBeenCalledTimes(11);

    const upload = vi.spyOn(bot,'uploadMedia').mockResolvedValue({file_info:'qq-audio',file_uuid:'audio',ttl:3600});
    const text = '一\n二\n三\n四\n五';
    store.finish(next,{text,speech:'顾守的语音'});
    for (let i=0;i<5;i++) await channel.flush();
    expect(send.mock.calls.slice(-4).map(([m])=>m.content)).toEqual(['一','二','三','四\n五']);
    expect(upload).not.toHaveBeenCalled();
    const speech = store.claimSpeech()!;

    // Waiting for this group's recording must not block a private chat or forward a manual read-aloud.
    await incoming('c2c','alice','11','下一条'); await channel.flush();
    const privateRun = store.claim()!;
    store.finish(privateRun,{text:'手动朗读'});
    store.command({type:'voice.generate',opId:'read-aloud',epoch,conversationId:'next',
      branchId:privateRun.branchId,expectedHead:privateRun.id,payload:{versionId:privateRun.id}});
    await channel.flush();
    expect(send.mock.lastCall![0]).toMatchObject({target:{scope:'c2c',targetId:'alice'},content:'手动朗读'});

    // Three silent MPEG-1 Layer III frames exercise the real decoder and SILK encoder.
    const frame = Buffer.alloc(417); frame.set([0xff,0xfb,0x90,0xc4]);
    const mp3 = Buffer.concat([frame,frame,frame]);
    const sha256 = createHash('sha256').update(mp3).digest('hex');
    const asset = {id:'group-voice',name:'语音.mp3',mime:'audio/mpeg',size:mp3.length,sha256};
    writeFileSync(join(blobDir,sha256),mp3);
    const manual = store.claimSpeech()!;
    store.finishSpeech(manual.versionId,manual.attempt,{...asset,id:'manual-voice'});
    store.finishSpeech(speech.versionId,speech.attempt,asset);
    await channel.close(); channel=open(); channel.start();
    const original = store.history(next.id).at(-1);
    await channel.flush(); await channel.flush();
    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload.mock.calls[0][0]).toMatchObject({fileType:3,srvSendMsg:false,target:{scope:'group',targetId:'allowed-group',msgId:'10'}});
    expect(upload.mock.calls[0][0].buffer!.subarray(1,10).toString()).toBe('#!SILK_V3');
    expect(send.mock.lastCall![0]).toMatchObject({msgType:7,media:{file_info:'qq-audio'},extra:{msg_seq:5}});
    expect(store.history(next.id).at(-1)).toEqual(original);
    expect(original?.text).toBe(text);
    expect(readFileSync(join(blobDir,sha256))).toEqual(mp3);
  } finally {
    await app.close(); await channel.close(); store.db.close(); rmSync(dir,{recursive:true,force:true});
  }
});
