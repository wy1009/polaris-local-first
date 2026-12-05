import { createHash, randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { Problem, type Store } from './store.js';

const defaultBase = 'https://ilinkai.weixin.qq.com';
const info = {channel_version: '2.4.8', bot_agent: 'Polaris/2.0'};
type Account = {bot: string; owner: string; token: string; base: string};
type Login = {code: string; content: string; base: string; status: string};
const accountSchema = z.object({
  ilink_bot_id: z.string().min(1), ilink_user_id: z.string().min(1), bot_token: z.string().min(1),
  baseurl: z.string().default(defaultBase),
});
const messageSchema = z.object({
  from_user_id: z.string(), to_user_id: z.string().optional(), group_id: z.string().optional(),
  message_type: z.literal(1), message_id: z.string().optional(), client_id: z.string().optional(),
  seq: z.union([z.number(), z.string()]).optional(), context_token: z.string().optional(),
  item_list: z.array(z.object({type: z.number(), text_item: z.object({text: z.string()}).optional(),
    voice_item: z.object({text: z.string().optional()}).optional()})),
});
function apiOrigin(raw: string) {
  const url = new URL(raw);
  if (url.protocol !== 'https:' || !url.hostname.endsWith('.weixin.qq.com') || url.port ||
      url.username || url.password) throw new Problem(502, 'weixin_invalid_host');
  return url.origin;
}
class ILinkError extends Error {
  constructor(readonly code: number) { super('weixin_request_failed'); }
}
function key(parts: string[]) {
  return 'wx-' + createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}
function nextTextBubble(reply: string, offset: number | null, part: number) {
  if (offset === null) {
    // Keep the original part boundaries and client IDs for deliveries queued before the upgrade.
    const chars = Array.from(reply);
    const end = (part + 1) * 1800;
    return {text: chars.slice(part * 1800, end).join(''), nextOffset: null, last: end >= chars.length};
  }
  // A Unicode match counts code points for the wire limit. lastIndex is a position in the original string.
  const lines = /[^\r\n]{1,1800}/gu;
  lines.lastIndex = offset;
  let match: RegExpExecArray | null;
  while ((match = lines.exec(reply))) {
    if (match[0].trim()) return {text: match[0], nextOffset: lines.lastIndex, last: lines.lastIndex === reply.length};
  }
}
export class Weixin {
  private readonly db: DatabaseSync;
  private readonly stop = new AbortController();
  private login?: Login;
  private binding = false;
  private polling = false;
  private loops: Promise<void>[] = [];
  constructor(private readonly store: Store, private readonly room: string, path: string,
    private readonly wake: () => void, private readonly request: typeof fetch = fetch) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS binding(id INTEGER PRIMARY KEY CHECK(id=1),account TEXT NOT NULL,cursor TEXT NOT NULL,expired INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS inbox(id TEXT PRIMARY KEY,epoch TEXT NOT NULL,bot TEXT NOT NULL,
        body TEXT,context TEXT,part INTEGER NOT NULL DEFAULT 0,done INTEGER NOT NULL DEFAULT 0);
      CREATE INDEX IF NOT EXISTS pending ON inbox(bot,done);`);
    if (!this.db.prepare('PRAGMA table_info(inbox)').all().some(column => column.name === 'nextOffset'))
      this.db.exec('ALTER TABLE inbox ADD COLUMN nextOffset INTEGER');
  }
  private account(): Account | undefined {
    const row = this.db.prepare('SELECT account FROM binding WHERE id=1 AND expired=0').get();
    return row && JSON.parse(String(row.account));
  }
  state() {
    const binding = this.db.prepare('SELECT expired FROM binding').get();
    const status = binding && !binding.expired ? 'connected' : this.login?.status ??
      (binding ? 'session_expired' : 'unbound');
    return {status, content: ['wait','scaned','scaned_but_redirect'].includes(status) ? this.login?.content : undefined};
  }
  private async api(base: string, path: string, body?: object, token?: string) {
    const headers: Record<string,string> = {'iLink-App-Id':'bot', 'iLink-App-ClientVersion':String(0x020408)};
    if (body) Object.assign(headers, {'Content-Type':'application/json', AuthorizationType:'ilink_bot_token',
      'X-WECHAT-UIN':Buffer.from(String(randomBytes(4).readUInt32BE())).toString('base64')});
    if (token) headers.Authorization = 'Bearer ' + token;
    const response = await this.request(apiOrigin(base) + '/ilink/bot/' + path, {
      method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body), redirect: 'error',
      signal: AbortSignal.any([this.stop.signal, AbortSignal.timeout(40_000)]),
    });
    if (!response.ok) throw new ILinkError(response.status);
    // iLink may return a 64-bit message ID as a JSON number. Preserve its wire value.
    const data = JSON.parse(await response.text(), (k, v, ctx?: {source?: string}) =>
      (k === 'message_id' || k === 'seq') && typeof v === 'number' ? ctx?.source ?? String(v) : v);
    if (data.ret || data.errcode) throw new ILinkError(Number(data.errcode || data.ret));
    return data;
  }
  async begin() {
    if (this.account() || this.binding || this.polling) return this.state();
    this.binding = true;
    try {
      const qr = await this.api(defaultBase, 'get_bot_qrcode?bot_type=3', {local_token_list: []});
      if (!qr.qrcode || typeof qr.qrcode_img_content !== 'string') throw new Problem(502, 'weixin_qr_unavailable');
      this.login = {code: qr.qrcode, content: qr.qrcode_img_content, base: defaultBase, status: 'wait'};
      return this.state();
    } finally { this.binding = false; }
  }
  async poll(pin?: string) {
    const login = this.login;
    if (!login || this.polling || this.binding) return this.state();
    this.polling = true;
    try {
      const query = new URLSearchParams({qrcode: login.code});
      if (pin) query.set('verify_code', pin);
      let res;
      try { res = await this.api(login.base, 'get_qrcode_status?' + query); }
      catch (err) {
        if (err instanceof Error && err.name === 'TimeoutError') return this.state();
        throw err;
      }
      if (res.status === 'confirmed') {
        const a = accountSchema.parse(res);
        const account: Account = {bot:a.ilink_bot_id, owner:a.ilink_user_id, token:a.bot_token, base:apiOrigin(a.baseurl)};
        const prev = this.db.prepare('SELECT account FROM binding').get();
        if (prev && JSON.parse(String(prev.account)).owner !== account.owner) throw new Problem(409,'weixin_owner_mismatch');
        this.db.prepare(`INSERT INTO binding VALUES (1,?,'',0) ON CONFLICT(id) DO UPDATE SET
          cursor=CASE WHEN json_extract(account,'$.bot')=? THEN cursor ELSE '' END,
          account=excluded.account,expired=0`).run(JSON.stringify(account),account.bot);
        this.login = undefined;
      } else {
        if (res.status === 'scaned_but_redirect') login.base = apiOrigin('https://' + res.redirect_host);
        login.status = String(res.status);
      }
      return this.state();
    } finally { this.polling = false; }
  }
  private expire(err: unknown) {
    if (err instanceof ILinkError && [-14,401].includes(err.code))
      this.db.exec('UPDATE binding SET expired=1');
  }
  async receive() {
    const account = this.account();
    if (!account) return;
    const cursor = this.db.prepare('SELECT cursor FROM binding').get()!.cursor;
    let data;
    try { data = await this.api(account.base, 'getupdates', {get_updates_buf:cursor,base_info:info}, account.token); }
    catch (err) { this.expire(err); throw err; }
    if (!Array.isArray(data.msgs ?? [])) throw new Error('weixin_invalid_batch');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const raw of data.msgs ?? []) {
        const parsed = messageSchema.safeParse(raw);
        if (!parsed.success) continue;
        const m = parsed.data;
        if (m.from_user_id !== account.owner || m.group_id || (m.to_user_id && m.to_user_id !== account.bot)) continue;
        const externalId = m.message_id || m.client_id || m.seq;
        if (!externalId) continue;
        const id = key([account.bot,account.owner,String(externalId)]);
        const body = m.item_list.map(i => i.type === 1 ? i.text_item?.text : i.type === 3 ? i.voice_item?.text : '')
          .filter(Boolean).join('\n').trim();
        this.db.prepare('INSERT OR IGNORE INTO inbox(id,epoch,bot,body,context,nextOffset) VALUES (?,?,?,?,?,0)')
          .run(id,this.store.epoch,account.bot,body,m.context_token ?? '');
      }
      if (typeof data.get_updates_buf === 'string' && data.get_updates_buf)
        this.db.prepare('UPDATE binding SET cursor=?').run(data.get_updates_buf);
      this.db.exec('COMMIT');
    } catch (err) { this.db.exec('ROLLBACK'); throw err; }
  }
  async deliver() {
    const account = this.account();
    if (!account) return;
    const item = this.db.prepare('SELECT * FROM inbox WHERE bot=? AND done=0 ORDER BY rowid LIMIT 1').get(account.bot);
    if (!item) return;
    const done = () => this.db.prepare('UPDATE inbox SET done=1,body=NULL,context=NULL WHERE id=?').run(item.id);
    if (item.epoch !== this.store.epoch) { done(); return; }
    let reply = '这条消息没有可读文字。你可以发文字，或发带微信转写的语音。';
    if (item.body && String(item.body).length <= 64000) {
      const turn = this.store.weixinTurn(this.room,String(item.id),String(item.body));
      if (turn.status === 'queued' || turn.status === 'running') { this.wake(); return; }
      if (turn.status === 'cancelled') { done(); return; }
      reply = turn.status === 'succeeded' && turn.text.trim() ? turn.text : '顾守这次没能生成回复，可以在北极星主对话里查看。';
    } else if (item.body) reply = '这条消息太长了，请分开发送。';
    const bubble = nextTextBubble(reply, item.nextOffset === null ? null : Number(item.nextOffset), Number(item.part));
    if (!bubble?.text) { done(); return; }
    try {
      await this.api(account.base, 'sendmessage', {base_info:info, msg:{from_user_id:'',to_user_id:account.owner,
        client_id:key([String(item.id),String(item.part)]),message_type:2,message_state:2,
        context_token:item.context || undefined,item_list:[{type:1,text_item:{text:bubble.text}}]}},account.token);
    } catch (err) {
      this.expire(err);
      // A permanently rejected message must not block subsequent conversations.
      if (err instanceof ILinkError && ![-14,401,408,429].includes(err.code) && err.code < 500) {
        done(); console.warn('weixin_send_rejected', err.code); return;
      }
      throw err;
    }
    if (bubble.last) done();
    else this.db.prepare('UPDATE inbox SET part=part+1,nextOffset=? WHERE id=?').run(bubble.nextOffset,item.id);
  }
  start() {
    const loop = async (action: () => Promise<void>, idle: number) => {
      let failures = 0;
      while (!this.stop.signal.aborted) {
        let ms = idle;
        try { await action(); failures = 0; }
        catch { if (++failures === 1 && !this.stop.signal.aborted) console.warn('weixin_channel_temporarily_unavailable');
          ms = Math.min(60000, 1000 * 2 ** Math.min(failures,6)); }
        if (!this.stop.signal.aborted) await delay(ms,undefined,{signal:this.stop.signal}).catch(()=>{});
      }
    };
    this.loops = [loop(()=>this.receive(),1000),loop(()=>this.deliver(),850)];
  }
  async close() { this.stop.abort(); await Promise.all(this.loops); this.db.close(); }
}
