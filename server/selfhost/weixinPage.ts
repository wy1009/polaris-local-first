import type { FastifyInstance } from 'fastify';
import QRCode from 'qrcode';
import { z } from 'zod';
import { Problem } from './store.js';
import type { Weixin } from './weixin.js';

const page = `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>连接个人微信 · 北极星</title><style>
body{font:17px/1.6 system-ui,sans-serif;color:#222b3b;background:#f5f6fa;margin:0}
main{margin:10vh auto;padding:1.7rem;max-width:25rem;background:white;border-radius:1rem}
h1{font-size:1.6rem}button,input{font:inherit;padding:.45rem .85rem}
img{max-width:100%;width:230px;display:block} [hidden]{display:none}</style>
<main><h1>连接个人微信</h1><p>用自己的微信扫码，和顾守在北极星「主对话」里接着聊。</p>
<p role="status" id="status">正在读取绑定状态…</p><img id="qr" alt="微信绑定二维码" hidden>
<form id="pinForm" hidden><label>微信显示的验证码 <input id="pin" inputmode="numeric" autocomplete="one-time-code" required pattern="[0-9]{1,12}"></label><button>确认</button></form>
<button id="start" hidden>获取绑定二维码</button></main><script>
const statusEl=document.querySelector('#status'), qr=document.querySelector('#qr'), start=document.querySelector('#start'), form=document.querySelector('#pinForm');
async function api(path,data) {
 const r=await fetch(location.pathname+'/'+path,data===undefined?{}:{method:'POST',headers:{'Content-Type':'application/json','X-Polaris-Weixin':'1'},body:JSON.stringify(data)});
 if(!r.ok)throw Error('请求失败（'+r.status+'）。请刷新重试。');return r.json()
}
async function show(result) {
 qr.hidden=!result.qr; if(result.qr)qr.src=result.qr;
 const s=result.status, needsPin=s.includes('need_verifycode');
 form.hidden=!needsPin; start.hidden=true;
 if(s==='connected'){statusEl.textContent='已连接。打开微信里的「微信 ClawBot」，给顾守发条消息即可。';return}
 if(needsPin){statusEl.textContent='请填写微信扫码后显示的验证码。';return}
 if(['wait','scaned','scaned_but_redirect'].includes(s)){
   statusEl.textContent=s==='wait'?'请用微信扫一扫。':'已扫码，请在微信里确认。';
   setTimeout(()=>run('poll',{}),500); return
 }
 start.hidden=false;
 statusEl.textContent=({unbound:'尚未绑定',session_expired:'微信登录已过期，请重新绑定。',expired:'二维码已过期，请重新获取。',verify_code_blocked:'验证码尝试次数过多，请重新获取二维码。',binded_redirect:'微信未返回新凭据，请在微信中解除旧绑定后重试。'})[s]||'请重新获取二维码。'
}
async function run(path,data){start.disabled=true;try{await show(await api(path,data))}
catch(e){statusEl.textContent=e.message;start.hidden=false}finally{start.disabled=false}}
start.onclick=()=>run('begin',{}); form.onsubmit=e=>{e.preventDefault();const p=document.querySelector('#pin');form.hidden=true;run('poll',{pin:p.value});p.value=''};
run('state');</script></html>`;

export function weixinRoutes(app: FastifyInstance, channel: Weixin) {
  const base = '/v1/weixin';
  app.get(base, (_,reply) => reply.header('X-Frame-Options','DENY').header('Referrer-Policy','no-referrer')
    .header('Content-Security-Policy',"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
    .type('text/html; charset=utf-8').send(page));
  const publicState = async (result: ReturnType<Weixin['state']>) => ({status:result.status,
    qr:result.content && await QRCode.toDataURL(result.content,{width:320,margin:4})});
  app.get(base+'/state', () => publicState(channel.state()));
  for (const action of ['begin','poll'] as const) app.post(base+'/'+action, async req => {
    if (req.headers['x-polaris-weixin'] !== '1') throw new Problem(403,'weixin_management_required');
    const {pin} = z.object({pin:z.string().regex(/^\d{1,12}$/).optional()}).strict().parse(req.body);
    return publicState(await (action === 'begin' ? channel.begin() : channel.poll(pin)));
  });
}
