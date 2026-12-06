import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { QQChannel, qqCredentials, type QQChannelConfig } from './qq.js';
import { Problem } from './store.js';

const page = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#f7f7fb" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#191922" media="(prefers-color-scheme: dark)">
<title>QQ 机器人 · 顾守</title>
<style>
:root{--page:#f7f7fb;--surface:#fff;--ink:#25233b;--muted:#646477;--line:#dfdeea;--accent:#63549c;--hover:#f4f1fc;--danger:#c0392b;--success:#27ae60}
@media(prefers-color-scheme:dark){:root{--page:#191922;--surface:#23232f;--ink:#efedf9;--muted:#b7b6c9;--line:#3d3c4c;--accent:#c5b7ff;--hover:#2d293c;--danger:#e74c3c;--success:#2ecc71}}
*{box-sizing:border-box}
body{margin:0;background:var(--page);color:var(--ink);font:16px/1.5 "Inter",-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif}
main{max-width:38rem;margin:0 auto;padding:clamp(1.75rem,6vw,4.5rem) 1.25rem}
h1{display:flex;align-items:center;gap:.55em;margin:0 0 .25em;font-size:clamp(1.75rem,4vw,2.5rem)}
.star{color:var(--accent);font-size:.78em}
.back{font-size:.875rem;color:var(--muted);text-decoration:none;margin-bottom:1.5rem;display:inline-block}
.back:hover{color:var(--accent)}
h2{margin:0 0 .75rem;font-size:1rem;font-weight:600}
.card{background:var(--surface);border:1px solid var(--line);border-radius:1rem;padding:1.25rem;margin-bottom:1rem}
.card h2{margin-top:0}
label{display:block;margin:.5rem 0;font-size:.9rem}
input,select{font:inherit;padding:.4rem .6rem;border:1px solid var(--line);border-radius:.5rem;background:var(--page);color:var(--ink);width:100%}
input[type=checkbox]{width:auto;margin-right:.4rem}
input[type=number]{width:5rem}
button{font:inherit;padding:.45rem 1rem;border:none;border-radius:.5rem;background:var(--accent);color:#fff;cursor:pointer;margin:.25rem .25rem .25rem 0}
button:hover{opacity:.88}
button.secondary{background:transparent;border:1px solid var(--line);color:var(--ink)}
button.danger{background:transparent;border:1px solid var(--danger);color:var(--danger)}
output{display:block;overflow-wrap:anywhere;margin:.5rem 0;font-size:.9rem}
#status{padding:.6rem 1rem;border-radius:.75rem;font-size:.9rem;margin-bottom:1rem}
#status.connected{background:color-mix(in srgb,var(--success) 12%,var(--surface));border:1px solid color-mix(in srgb,var(--success) 30%,var(--line))}
#status.error{background:color-mix(in srgb,var(--danger) 12%,var(--surface));border:1px solid color-mix(in srgb,var(--danger) 30%,var(--line))}
#status.neutral{background:var(--surface);border:1px solid var(--line)}
.peer-row{display:flex;align-items:center;justify-content:space-between;gap:.5rem;padding:.6rem 0;border-bottom:1px solid var(--line);flex-wrap:wrap}
.peer-row:last-child{border-bottom:none}
.peer-info{font-size:.9rem}
.peer-actions{display:flex;gap:.35rem;flex-wrap:wrap}
.peer-actions button{font-size:.8rem;padding:.3rem .7rem;margin:0}
#error{color:var(--danger);font-weight:500}
#code{color:var(--accent);font-weight:500}
details summary{cursor:pointer;font-weight:600;padding:.5rem 0}
.threshold-row{display:flex;align-items:center;gap:.5rem}
@media(max-width:36rem){.peer-row{flex-direction:column;align-items:flex-start}.peer-actions{margin-top:.35rem}}
</style>
</head>
<body>
<main>
<h1><span class="star" aria-hidden="true">✦</span>QQ 机器人</h1>
<a class="back" href="/">← 返回导航</a>
<div id="status" role="status" class="neutral">加载中…</div>

<details id="settings" class="card"><summary>机器人凭据</summary><form id="credentials">
<label>AppID <input name="appId" required inputmode="numeric"></label>
<label>AppSecret <input name="appSecret" required type="password" autocomplete="new-password"></label>
<label><input name="sandbox" type="checkbox"> 使用 QQ 开放平台沙箱</label>
<button>保存并连接</button></form></details>

<div class="card"><h2>绑定 QQ 聊天</h2>
<p style="font-size:.9rem;color:var(--muted);margin:0 0 .75rem">已绑定的私聊和群共用北极星指定的「QQ 会话」。群成员可以通过 @顾守 和他聊天。</p>
<form id="binding">
<label>聊天类型 <select name="scope"><option value="group">群聊</option><option value="c2c">私聊</option></select></label>
<label>备注 <input name="label" maxlength="40" required placeholder="填一个能认出这段聊天的名字"></label>
<button>生成绑定口令</button></form>
<output id="code"></output></div>

<div class="card"><h2>已绑定的聊天</h2><div id="peers"></div></div>

<div class="card"><h2>回复策略</h2><form id="config">
<label><input name="atReply" type="checkbox"> 接受群内 @机器人 时回复</label>
<label><input name="proactiveEnabled" type="checkbox"> 累计 N 条群消息后主动回复</label>
<label class="threshold-row">触发阈值 <input name="proactiveThreshold" type="number" min="1" max="500" step="1"> 条</label>
<button>保存配置</button></form></div>

<output id="error" role="alert"></output>
</main>
<script>
const el=id=>document.getElementById(id);
async function api(path,body){
 const r=await fetch(location.pathname.replace(/\\\\/$/,'')+'/'+path,body===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json','X-Polaris-QQ':'1'},body:JSON.stringify(body)});
 if(!r.ok)throw Error('操作失败（'+r.status+'）');return r.json();
}
function btn(label,fn,cls){const b=document.createElement('button');b.textContent=label;b.className=cls||'';b.onclick=()=>run(fn);return b}
async function refresh(){
 const s=await api('state');const labels={idle:'未连接',connecting:'正在连接…',connected:'✓ 已连接',resuming:'正在重连…',disconnected:'已断开'};
 const st=el('status');
 st.textContent=(labels[s.status]||s.status)+(s.lastError?' · '+s.lastError:'')+(s.roomSelected?'':' · 请先在北极星会话列表指定 QQ 会话');
 st.className=s.status==='connected'?'connected':(s.lastError||s.status==='disconnected'?'error':'neutral');
 if(!s.appId)el('settings').open=true;
 el('credentials').elements.appId.value=s.appId;el('credentials').elements.sandbox.checked=s.sandbox;
 const cfg=s.config||{atReply:true,proactiveThreshold:40};
 el('config').elements.atReply.checked=cfg.atReply;
 const proactiveOn=cfg.proactiveThreshold>0;
 el('config').elements.proactiveEnabled.checked=proactiveOn;
 el('config').elements.proactiveThreshold.value=proactiveOn?cfg.proactiveThreshold:40;
 el('config').elements.proactiveThreshold.disabled=!proactiveOn;
 el('peers').replaceChildren();
 if(!s.peers.length){el('peers').innerHTML='<p style="color:var(--muted);font-size:.9rem">尚未绑定。</p>';}
 for(const p of s.peers){
  const row=document.createElement('div');row.className='peer-row';
  const info=document.createElement('span');info.className='peer-info';
  info.textContent=(p.scope==='group'?'👥 群聊':'💬 私聊')+' · '+p.label+(p.proactive?' · 📨 接收主动消息':'');
  const actions=document.createElement('div');actions.className='peer-actions';
  const act=async kind=>{await api('peer',{action:kind,scope:p.scope,peer:p.peer});await refresh()};
  actions.append(btn(p.proactive?'关闭主动':'主动消息',()=>act(p.proactive?'mute':'select'),'secondary'),btn('解绑',()=>act('remove'),'danger'));
  row.append(info,actions);el('peers').append(row);
 }
}
async function run(fn){try{el('error').textContent='';await fn()}catch(e){el('error').textContent=e.message}}
el('credentials').onsubmit=e=>{e.preventDefault();const f=e.target;run(async()=>{await api('configure',{appId:f.elements.appId.value,appSecret:f.elements.appSecret.value,sandbox:f.elements.sandbox.checked});f.elements.appSecret.value='';el('settings').open=false;el('code').textContent='';await refresh()})};
el('binding').onsubmit=e=>{e.preventDefault();const f=e.target;run(async()=>{const r=await api('bind',Object.fromEntries(new FormData(f)));el('code').textContent=(f.elements.scope.value==='group'?'在目标群 @机器人 后发送':'在机器人私聊中发送')+'「'+r.command+'」。口令 10 分钟有效。'})};
el('config').elements.proactiveEnabled.onchange=e=>{el('config').elements.proactiveThreshold.disabled=!e.target.checked};
el('config').onsubmit=e=>{e.preventDefault();const f=e.target;run(async()=>{const t=f.elements.proactiveEnabled.checked?Math.max(1,Math.min(500,parseInt(f.elements.proactiveThreshold.value)||40)):0;await api('config',{atReply:f.elements.atReply.checked,proactiveThreshold:t});await refresh()})};
run(refresh);
const rb=btn('刷新状态',refresh,'secondary');rb.style.marginTop='.5rem';el('peers').parentElement.append(rb);
</script>
</body></html>`;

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
