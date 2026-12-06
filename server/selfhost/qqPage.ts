import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { QQChannel, qqCredentials, type QQChannelConfig } from './qq.js';
import { Problem } from './store.js';

const page = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>QQ 机器人 · 北极星</title><style>body{font:16px/1.5 system-ui,sans-serif;margin:2rem auto;padding:0 1rem;max-width:34rem}label{display:block;margin:.5rem 0}input,select,button{font:inherit;padding:.35rem .5rem}button{margin:.25rem}output{display:block;overflow-wrap:anywhere}section{margin:1.5rem 0}</style>
<main><h1>QQ 机器人</h1><p id="status" role="status"></p>
<details id="settings"><summary>机器人凭据</summary><form id="credentials">
<label>AppID <input name="appId" required inputmode="numeric"></label><label>AppSecret <input name="appSecret" required type="password" autocomplete="new-password"></label>
<label><input name="sandbox" type="checkbox"> 使用 QQ 开放平台沙箱</label><button>保存并连接</button></form></details>
<section><h2>绑定 QQ 聊天</h2><p>已绑定的私聊和群共用北极星指定的「QQ 会话」。群成员可以通过 @顾守 和他聊天。</p>
<form id="binding"><label>聊天类型 <select name="scope"><option value="group">群聊</option><option value="c2c">私聊</option></select></label>
<label>备注 <input name="label" maxlength="40" required placeholder="填一个能认出这段聊天的名字"></label><button>生成绑定口令</button></form>
<output id="code"></output></section><section><h2>已绑定的聊天</h2><div id="peers"></div></section>
<section><h2>回复策略</h2><form id="config">
<label><input name="atReply" type="checkbox"> 接受群内 @机器人 时回复</label>
<label><input name="proactiveEnabled" type="checkbox"> 累计 N 条群消息后主动回复</label>
<label>触发阈值 <input name="proactiveThreshold" type="number" min="1" max="500" step="1" style="width:5rem"> 条</label>
<button>保存配置</button></form></section>
<output id="error" role="alert"></output></main>
<script>
const el=id=>document.getElementById(id);
async function api(path,body){
 const r=await fetch(location.pathname.replace(/\\/$/,'')+'/'+path,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json','X-Polaris-QQ':'1'},body:JSON.stringify(body)});
 if(!r.ok)throw Error('操作失败（'+r.status+'）');return r.json();
}
function button(label,fn){const b=document.createElement('button');b.textContent=label;b.onclick=()=>run(fn);return b}
async function refresh(){
 const s=await api('state');const labels={idle:'未连接',connecting:'正在连接',connected:'已连接',resuming:'正在重连',disconnected:'已断开'};
 el('status').textContent=(labels[s.status]||s.status)+(s.lastError?' · '+s.lastError:'')+(s.roomSelected?'':' · 请先在北极星会话列表指定 QQ 会话');
 if(!s.appId)el('settings').open=true;
 el('credentials').elements.appId.value=s.appId;el('credentials').elements.sandbox.checked=s.sandbox;
 const cfg=s.config||{atReply:true,proactiveThreshold:40};
 el('config').elements.atReply.checked=cfg.atReply;
 const proactiveOn=cfg.proactiveThreshold>0;
 el('config').elements.proactiveEnabled.checked=proactiveOn;
 el('config').elements.proactiveThreshold.value=proactiveOn?cfg.proactiveThreshold:40;
 el('config').elements.proactiveThreshold.disabled=!proactiveOn;
 el('peers').replaceChildren();
 if(!s.peers.length)el('peers').textContent='尚未绑定。';
 for(const p of s.peers){
  const row=document.createElement('p');row.append((p.scope==='group'?'群聊':'私聊')+' · '+p.label+(p.proactive?' · 接收主动消息':''));
  const action=async kind=>{await api('peer',{action:kind,scope:p.scope,peer:p.peer});await refresh()};
  row.append(button(p.proactive?'关闭主动消息':'主动消息发到这里',()=>action(p.proactive?'mute':'select')),button('解除绑定',()=>action('remove')));
  el('peers').append(row);
 }
}
async function run(fn){try{el('error').textContent='';await fn()}catch(e){el('error').textContent=e.message}}
el('credentials').onsubmit=e=>{e.preventDefault();const form=e.target;run(async()=>{await api('configure',{appId:form.elements.appId.value,appSecret:form.elements.appSecret.value,sandbox:form.elements.sandbox.checked});form.elements.appSecret.value='';el('settings').open=false;el('code').textContent='';await refresh()})};
el('binding').onsubmit=e=>{e.preventDefault();const form=e.target;run(async()=>{const r=await api('bind',Object.fromEntries(new FormData(form)));el('code').textContent=(form.elements.scope.value==='group'?'在目标群 @机器人 后发送':'在机器人私聊中发送')+'「'+r.command+'」。口令 10 分钟有效。'})};
el('config').elements.proactiveEnabled.onchange=e=>{el('config').elements.proactiveThreshold.disabled=!e.target.checked};
el('config').onsubmit=e=>{e.preventDefault();const form=e.target;run(async()=>{const threshold=form.elements.proactiveEnabled.checked?Math.max(1,Math.min(500,parseInt(form.elements.proactiveThreshold.value)||40)):0;await api('config',{atReply:form.elements.atReply.checked,proactiveThreshold:threshold});await refresh()})};
run(refresh);el('peers').after(button('刷新状态',refresh));
</script></html>`;

export function qqRoutes(app: FastifyInstance, channel: QQChannel) {
  const base = '/v1/qq';
  app.get(base, (_req,reply) => reply.header('Referrer-Policy','no-referrer').header('X-Frame-Options','DENY')
    .header('Content-Security-Policy',"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
    .type('text/html; charset=utf-8').send(page));
  app.get(base+'/state', () => channel.state());
  const scope = z.enum(['c2c','group']);
  app.register(async routes => {
    routes.addHook('preHandler', async req => {
      if (req.headers['x-polaris-qq'] !== '1') throw new Problem(403,'qq_management_required');
    });
    routes.post(base+'/configure', req => { channel.configure(qqCredentials.strict().parse(req.body)); return {ok:true}; });
    routes.post(base+'/bind', req => {
      const data = z.object({scope,label:z.string().trim().min(1).max(40)}).parse(req.body);
      return channel.issue(data.scope,data.label);
    });
    routes.post(base+'/config', req => {
      const data = z.object({
        atReply: z.boolean(),
        proactiveThreshold: z.number().int().min(0).max(500),
      }).parse(req.body);
      channel.setConfig(data);
      return {ok:true};
    });
    routes.post(base+'/peer', req => {
      const data = z.object({scope,peer:z.string().min(1),action:z.enum(['remove','select','mute'])}).parse(req.body);
      channel.peer(data.action,data.scope,data.peer);
      return {ok:true};
    });
  });
}
