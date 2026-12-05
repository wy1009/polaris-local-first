import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect,it } from 'vitest';
import { createApi } from './http.js';
import { Store } from './store.js';
import { Weixin } from './weixin.js';
import type { WorkspaceLogin } from './login.js';

it('binds the owner and delivers the precise native turn across restarts and duplicate iLink updates',async()=>{
  const dir = mkdtempSync(join(tmpdir(),'polaris-weixin-'));
  const store = new Store(':memory:');
  store.command({type:'conversation.create',epoch:store.epoch,opId:'create',conversationId:'main'});
  const output: any[] = [];
  const cursors: unknown[] = [];
  const ownerMessage = {message_type:1, from_user_id:'owner', to_user_id:'bot', message_id:'100',context_token:'ctx',
    item_list:[{type:1,text_item:{text:'hello'}}]};
  let invalidSend = true;
  const api: typeof fetch = async (url,options) => {
    const path = new URL(String(url)).pathname;
    const body = options?.body && JSON.parse(String(options.body));
    if (path.endsWith('/get_bot_qrcode')) return Response.json({qrcode:'code',qrcode_img_content:'https://example.test/qr'});
    if (path.endsWith('/get_qrcode_status')) return Response.json({status:'confirmed',ilink_user_id:'owner',ilink_bot_id:'bot',bot_token:'credential'});
    expect((options?.headers as Record<string,string>).Authorization).toBe('Bearer credential');
    if (path.endsWith('/getupdates')) {
      cursors.push(body.get_updates_buf);
      return Response.json({get_updates_buf:'cursor',msgs:[ownerMessage,{...ownerMessage,message_id:'101',from_user_id:'stranger'},
        {...ownerMessage,message_id:'102',group_id:'group'},{...ownerMessage,message_type:2,message_id:'103'}]});
    }
    expect(path).toMatch(/\/sendmessage$/);
    output.push(body.msg);
    if (invalidSend) {invalidSend=false;throw new Error('connection dropped');}
    return Response.json({ret:0});
  };
  const open = () => new Weixin(store,'main',join(dir,'channel.sqlite'),()=>{},api);
  let channel = open();
  try {
    await channel.begin(); await channel.poll();
    expect(channel.state().status).toBe('connected');
    await channel.receive();
    await channel.deliver();
    const run = store.claim()!;
    expect(store.isOwnerDirectRun(run.id)).toBe(true);
    store.finish(run,{text:'reply from Gu Shou'});
    await channel.close(); channel = open();
    await channel.receive();
    await expect(channel.deliver()).rejects.toThrow('connection dropped');
    await channel.deliver(); await channel.deliver();
    expect(store.conversation('main').messages.map(m=>m.text)).toEqual(['hello','reply from Gu Shou']);
    expect(cursors).toEqual(['','cursor']);
    expect(output).toHaveLength(2);
    expect(output[0]).toEqual(output[1]);
    expect(output[1]).toMatchObject({to_user_id:'owner',context_token:'ctx',item_list:[{text_item:{text:'reply from Gu Shou'}}]});
  } finally {await channel.close();store.db.close();rmSync(dir,{recursive:true,force:true});}
});

it('protects the binding page with workspace login and prevents cross-site bind actions',async()=>{
  const store = new Store(':memory:');
  const channel = new Weixin(store,'main',':memory:',()=>{},async()=>Response.json({qrcode:'id',qrcode_img_content:'https://example.test/scan'}));
  const app = createApi(store,'secret',()=>{},{weixin:channel,login:{username:'owner',verify:async()=>true} as unknown as WorkspaceLogin});
  const headers={authorization:'Basic '+Buffer.from('owner:test').toString('base64')};
  try {
    expect((await app.inject('/v1/weixin')).statusCode).toBe(401);
    expect((await app.inject({url:'/v1/weixin',headers})).body).toContain('连接个人微信');
    expect((await app.inject({url:'/v1/weixin/begin',method:'POST',headers,payload:{}})).statusCode).toBe(403);
    const qr=await app.inject({url:'/v1/weixin/begin',method:'POST',headers:{...headers,'x-polaris-weixin':'1'},payload:{}});
    expect(qr.json()).toEqual({status:'wait',qr:expect.stringMatching(/^data:image\/png;base64,/)});
  } finally {await app.close();await channel.close();store.db.close();}
});
