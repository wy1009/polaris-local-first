import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { pcmToSilk, wasmDecodeMp3ToPCM } from '@tencent-connect/qqbot-nodejs/protocol';
import { ApiError, MediaFileType, QQBot, type QQBotInboundMessage } from '@tencent-connect/qqbot-nodejs';
import { z } from 'zod';
import { Problem, type Store } from './store.js';

export const qqCredentials = z.object({ appId: z.string().regex(/^\d{1,32}$/), appSecret: z.string().trim().min(1).max(256), sandbox: z.boolean().optional() });
type Credentials = z.infer<typeof qqCredentials>;
type Scope = 'group' | 'c2c';
type Job = { id: string; room: string; scope: Scope; peer: string; msg: string | null; body: string | null;
  run: string | null; part: number; tries: number; status: string | null; answer: string | null;
  sentVoice: number | null; speechStatus: string | null; voicePart: number | null };
type Client = Pick<QQBot, 'on' | 'start' | 'stop' | 'send' | 'uploadMedia' | 'connectionState'>;
const hour = 3_600_000;
const partSize = 1500;
// Version only the transport job. The native message and operation IDs remain stable across upgrades.
const lineJobPrefix = 'lines:';

function replyBubbles(answer: string, maxBubbles: number): string[] {
  const lines = answer.split(/\r\n|[\r\n]/u).filter(line => line.trim());
  const chars = Array.from(lines.join('\n'));
  const bubbles: string[] = [];
  for (let start = 0; start < chars.length;) {
    const slotsLeft = maxBubbles - bubbles.length - 1;
    const end = Math.min(start + partSize, chars.length);
    if (slotsLeft === 0 && end < chars.length) {
      const marker = '…（完整回复在北极星会话里）';
      bubbles.push(chars.slice(start, end - Array.from(marker).length).join('') + marker);
      break;
    }
    // Prefer one line per bubble. Keep enough room in the remaining QQ replies for the full text.
    const earliestBreak = Math.max(start, chars.length - slotsLeft * partSize - 1);
    let split = end;
    if (slotsLeft > 0) {
      for (let i = earliestBreak; i < end; i++) {
        if (chars[i] === '\n') { split = i; break; }
      }
    }
    const text = chars.slice(start, split).join('');
    if (text.trim()) bubbles.push(text);
    start = chars[split] === '\n' ? split + 1 : split;
  }
  return bubbles;
}

function outgoingBubble(job: Job) {
  const fallback = '顾守这次没能生成回复。';
  if (job.id.startsWith(lineJobPrefix)) {
    // Lock the voice slot before sending the first bubble. Already-started text deliveries keep their sequence.
    const withVoice = job.voicePart !== null || (job.part === 0 && job.sentVoice === 1);
    const limit = job.msg ? (job.scope === 'c2c' ? 4 : 5) : Infinity;
    const parts = replyBubbles(job.answer || (withVoice ? '' : fallback), limit - Number(withVoice));
    const voicePart = withVoice ? job.voicePart ?? parts.length : null;
    return { content: parts[job.part], last: voicePart === null && job.part + 1 >= parts.length, voicePart };
  }
  // In-flight deliveries retain their original part boundaries and QQ sequence numbers.
  const chars = Array.from(job.answer || fallback);
  const end = (job.part + 1) * partSize;
  const part = chars.slice(job.part * partSize, end).join('');
  const clipped = job.part === 3 && end < chars.length;
  return { content: clipped ? part + '…（完整回复在北极星会话里）' : part, last: clipped || end >= chars.length, voicePart: null };
}
const makeClient = ({ appId, appSecret, sandbox }: Credentials): Client => new QQBot({
  appId, appSecret, intents: 1 << 25, // Tencent's GROUP_AND_C2C intent
  ...(sandbox && { baseUrl: 'https://sandbox.api.sgroup.qq.com' }),
});

export interface QQChannelConfig {
  atReply: boolean;
  proactiveThreshold: number; // 0 = disabled, >0 = trigger after N messages
  /** Number of JSONL lines already consumed as context. New reads skip these. */
  cursor: number;
}
const defaultConfig: QQChannelConfig = { atReply: true, proactiveThreshold: 40, cursor: 0 };

/** One line in the group messages JSONL file. */
export interface GroupMessageEntry {
  /** Epoch ms when the message was sent. */
  ts: number;
  /** Sender display name (truncated). */
  sender: string;
  /** Sender openid / member_openid. */
  senderId: string;
  /** Message text content (@ prefix stripped). */
  content: string;
  /** Original QQ message id. */
  msgId: string;
  /** Whether this entry has been counted toward a proactive reply. Independent of @reply cursor. */
  proactive?: boolean;
  /** True when the message @-mentioned the bot. Such messages are explicit requests, not background chatter. */
  at?: boolean;
}
const threeDaysMs = 3 * 24 * 3_600_000;

export class QQChannel {
  private client?: Client;
  private appId = '';
  private sandbox = false;
  private timer?: NodeJS.Timeout;
  private restart?: NodeJS.Timeout;
  private pending?: Promise<void>;
  private ticket?: { code: string; scope: Scope; label: string; until: number };
  private lastError = '';
  constructor(private store: Store, private file: string, private blobDir: string, private wake: () => void,
    private createClient = makeClient) {}
  private get account() { return this.store.epoch + '/' + (this.sandbox ? 'sandbox/' : 'live/') + this.appId; }
  start() {
    if (existsSync(this.file)) {
      try { this.connect(qqCredentials.parse(JSON.parse(readFileSync(this.file, 'utf8')))); }
      catch { this.lastError = '无法读取已保存的机器人凭据，请重新填写。'; }
    }
    this.timer = setInterval(() => { void this.flush().catch(() => { this.lastError = '处理 QQ 消息失败'; }); }, 1000).unref();
  }
  configure(config: Credentials) {
    writeFileSync(this.file + '.tmp', JSON.stringify(config), { mode: 0o600, flush: true });
    renameSync(this.file + '.tmp', this.file);
    this.connect(config);
  }
  private connect(config: Credentials) {
    clearTimeout(this.restart);
    this.client?.stop();
    this.ticket = undefined;
    this.lastError = '';
    this.appId = config.appId;
    this.sandbox = config.sandbox === true;
    const client = this.client = this.createClient(config);
    client.on('message', (_ctx, msg) => { if (this.client === client) this.receive(msg); });
    const launch = () => {
      void client.start().catch(() => {
        if (this.client !== client) return;
        this.lastError = 'QQ 连接失败，请检查机器人凭据和平台的 IP 白名单。';
        this.restart = setTimeout(launch, 30_000).unref();
      });
    };
    client.on('ready', () => { if (this.client === client) this.lastError = ''; });
    launch();
  }
  state() {
    const cfg = this.getConfig();
    return { appId: this.appId, sandbox: this.sandbox, status: this.client?.connectionState ?? 'idle', roomSelected: !!this.store.qqConversationId(),
      lastError: this.lastError, config: cfg,
      peers: this.store.db.prepare('SELECT scope,peer,label FROM qq_peers WHERE account=? ORDER BY rowid').all(this.account) };
  }
  private get configFile() { return join(dirname(this.file), 'qq-config.json'); }
  getConfig(): QQChannelConfig {
    try {
      if (!existsSync(this.configFile)) return defaultConfig;
      const parsed = JSON.parse(readFileSync(this.configFile, 'utf8'));
      return {
        atReply: typeof parsed.atReply === 'boolean' ? parsed.atReply : defaultConfig.atReply,
        proactiveThreshold: typeof parsed.proactiveThreshold === 'number' && parsed.proactiveThreshold >= 0 ? parsed.proactiveThreshold : defaultConfig.proactiveThreshold,
        cursor: typeof parsed.cursor === 'number' && parsed.cursor >= 0 ? parsed.cursor : defaultConfig.cursor,
      };
    } catch { return defaultConfig; }
  }
  setConfig(partial: Partial<QQChannelConfig>) {
    const current = this.getConfig();
    const merged: QQChannelConfig = { ...current, ...partial };
    const tmp = this.configFile + '.tmp';
    writeFileSync(tmp, JSON.stringify(merged, null, 2), { mode: 0o644, flush: true });
    renameSync(tmp, this.configFile);
  }
  // ── Group message log (JSONL, 3-day rolling) ──────────────────────────
  private get groupMsgFile() { return join(dirname(this.file), 'qq-group-messages.jsonl'); }
  /** Append one group message to the JSONL log and prune entries older than 3 days. */
  appendGroupMessage(entry: GroupMessageEntry) {
    try {
      appendFileSync(this.groupMsgFile, JSON.stringify(entry) + '\n', { mode: 0o644 });
      this.pruneGroupMessages();
    } catch { /* best-effort logging, never block message processing */ }
  }
  /** Count non-empty lines in the JSONL file (total entries including expired). */
  private countJsonlLines(): number {
    try {
      if (!existsSync(this.groupMsgFile)) return 0;
      const raw = readFileSync(this.groupMsgFile, 'utf8');
      return raw.split('\n').filter(l => l.trim()).length;
    } catch { return 0; }
  }
  /**
   * Read unconsumed group messages (lines after cursor) that are within the 3-day window.
   * Returns entries and the new cursor position (total lines in file) to advance to after consuming.
   */
  readUnconsumedGroupMessages(cursor: number): { entries: GroupMessageEntry[]; newCursor: number } {
    try {
      if (!existsSync(this.groupMsgFile)) return { entries: [], newCursor: 0 };
      const cutoff = Date.now() - threeDaysMs;
      const lines = readFileSync(this.groupMsgFile, 'utf8').split('\n').filter(l => l.trim());
      const totalLines = lines.length;
      const entries: GroupMessageEntry[] = [];
      for (let i = cursor; i < totalLines; i++) {
        try {
          const entry = JSON.parse(lines[i]) as GroupMessageEntry;
          if (typeof entry.ts === 'number' && entry.ts >= cutoff) entries.push(entry);
        } catch { /* skip malformed lines */ }
      }
      return { entries, newCursor: totalLines };
    } catch { return { entries: [], newCursor: cursor }; }
  }
  /** Advance the cursor in config to mark messages as consumed. */
  private advanceCursor(newCursor: number) {
    const cfg = this.getConfig();
    if (newCursor <= cfg.cursor) return; // nothing new consumed
    this.setConfig({ ...cfg, cursor: newCursor });
  }
  /**
   * Read group messages not yet counted toward a proactive reply (proactive !== true),
   * within the 3-day window. @messages are excluded: they are explicit requests handled
   * by the @reply path, not background chatter. Independent of the @reply cursor.
   */
  readUncountedForProactive(): GroupMessageEntry[] {
    try {
      if (!existsSync(this.groupMsgFile)) return [];
      const cutoff = Date.now() - threeDaysMs;
      const entries: GroupMessageEntry[] = [];
      for (const line of readFileSync(this.groupMsgFile, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line) as GroupMessageEntry;
          if (typeof entry.ts === 'number' && entry.ts >= cutoff && entry.proactive !== true && entry.at !== true) entries.push(entry);
        } catch { /* skip malformed lines */ }
      }
      return entries;
    } catch { return []; }
  }
  /** Mark the given messages as counted toward a proactive reply (matched by msgId). */
  private markProactiveConsumed(entries: GroupMessageEntry[]) {
    if (!entries.length) return;
    const ids = new Set(entries.map(e => e.msgId));
    try {
      if (!existsSync(this.groupMsgFile)) return;
      const lines = readFileSync(this.groupMsgFile, 'utf8').split('\n');
      const out: string[] = [];
      for (const line of lines) {
        if (!line.trim()) continue;
        try {
          const entry = JSON.parse(line) as GroupMessageEntry;
          if (ids.has(entry.msgId)) entry.proactive = true;
          out.push(JSON.stringify(entry));
        } catch { out.push(line); }
      }
      const tmp = this.groupMsgFile + '.tmp';
      writeFileSync(tmp, out.length ? out.join('\n') + '\n' : '', { mode: 0o644, flush: true });
      renameSync(tmp, this.groupMsgFile);
    } catch { /* best-effort */ }
  }
  /** Rewrite the JSONL file keeping only entries within the 3-day window. Adjust cursor accordingly. */
  private pruneGroupMessages() {
    try {
      if (!existsSync(this.groupMsgFile)) return;
      const cutoff = Date.now() - threeDaysMs;
      const lines = readFileSync(this.groupMsgFile, 'utf8').split('\n').filter(l => l.trim());
      const kept: string[] = [];
      let prunedBeforeCursor = 0;
      const cfg = this.getConfig();
      for (let i = 0; i < lines.length; i++) {
        try {
          const entry = JSON.parse(lines[i]) as GroupMessageEntry;
          if (typeof entry.ts === 'number' && entry.ts >= cutoff) {
            kept.push(lines[i]);
          } else if (i < cfg.cursor) {
            prunedBeforeCursor++;
          }
        } catch { /* drop malformed lines during prune */ }
      }
      const tmp = this.groupMsgFile + '.tmp';
      writeFileSync(tmp, kept.length ? kept.join('\n') + '\n' : '', { mode: 0o644, flush: true });
      renameSync(tmp, this.groupMsgFile);
      // Adjust cursor: subtract the number of expired lines that were before the old cursor
      if (prunedBeforeCursor > 0) {
        this.setConfig({ ...cfg, cursor: Math.max(0, cfg.cursor - prunedBeforeCursor) });
      }
    } catch { /* best-effort */ }
  }
  issue(scope: Scope, label: string) {
    if (!this.appId || !this.store.qqConversationId()) throw new Problem(409, 'qq_setup_incomplete');
    this.ticket = { scope, label, code: randomBytes(9).toString('hex'), until: Date.now() + 10 * 60_000 };
    return { command: '绑定 ' + this.ticket.code };
  }
  removePeer(scope: Scope, peer: string) {
    const db = this.store.db;
    if (!db.prepare('SELECT 1 FROM qq_peers WHERE account=? AND scope=? AND peer=?').get(this.account, scope, peer))
      throw new Problem(404, 'qq_peer_unknown');
    db.prepare('DELETE FROM qq_peers WHERE account=? AND scope=? AND peer=?').run(this.account, scope, peer);
    db.prepare('UPDATE qq_jobs SET done=1,body=NULL WHERE account=? AND scope=? AND peer=?').run(this.account, scope, peer);
  }
  private receive(m: QQBotInboundMessage) {
    if (m.author.isBot) return;
    // When full-message permission is enabled, @messages arrive as GROUP_MESSAGE_CREATE instead of GROUP_AT_MESSAGE_CREATE.
    const isGroupMsg = m.rawEventType === 'GROUP_AT_MESSAGE_CREATE' || m.rawEventType === 'GROUP_MESSAGE_CREATE';
    const isC2C = m.rawEventType === 'C2C_MESSAGE_CREATE';
    if (!isGroupMsg && !isC2C) return;
    const {targetId: peer, msgId: msg} = m.replyTarget;
    const scope = m.replyTarget.scope;
    // Detect @bot mention: explicit event type, mentions array with bot=true, or content prefix
    const isAt = scope === 'group' && (
      m.rawEventType === 'GROUP_AT_MESSAGE_CREATE' ||
      (Array.isArray(m.mentions) && m.mentions.some((x: Record<string,unknown>) => x.bot === true)) ||
      /^<@!?[\w-]+>/u.test(m.content || '')
    );
    if (!peer || !msg || (scope !== 'group' && scope !== 'c2c')) return;
    const room = this.store.qqConversationId();
    if (!room) return;
    const cfg = this.getConfig();
    // @reply gate: skip group @messages when atReply is disabled
    if (scope === 'group' && isAt && !cfg.atReply) return;
    const raw = (m.content || '').trim();
    const content = scope === 'group' ? raw.replace(/^<@!?[\w-]+>\s*/u, '').trim() : raw;
    const db = this.store.db;
    if (/^绑定\s+[a-f0-9]{18}$/u.test(content)) {
      const ticket = this.ticket;
      if (ticket && ticket.scope === scope && ticket.until > Date.now() && content === '绑定 ' + ticket.code) {
        db.prepare(`INSERT INTO qq_peers(account,scope,peer,label) VALUES (?,?,?,?)
          ON CONFLICT(account,scope,peer) DO UPDATE SET label=excluded.label`).run(this.account, scope, peer, ticket.label);
        this.ticket = undefined;
      }
      return;
    }
    const allowed = db.prepare('SELECT label FROM qq_peers WHERE account=? AND scope=? AND peer=?').get(this.account, scope, peer);
    if (!allowed || !content || content.length > 63_800) return;
    const sent = Date.parse(m.timestamp);
    if (!Number.isFinite(sent) || sent + hour <= Date.now()) return;
    const author = scope === 'group' ? (m.author.name || m.author.id.slice(-8)).slice(0,60) : String(allowed.label);
    // Log every group message to JSONL file (for proactive counting + future LLM context)
    if (scope === 'group') {
      this.appendGroupMessage({ ts: sent, sender: author, senderId: m.author.id, content, msgId: msg, at: isAt });
      // Non-@ group messages: only count for proactive threshold, never trigger a reply job
      if (!isAt) {
        if (cfg.proactiveThreshold > 0) {
          const uncounted = this.readUncountedForProactive();
          if (uncounted.length >= cfg.proactiveThreshold) {
            const batch = uncounted.slice(-cfg.proactiveThreshold);
            this.markProactiveConsumed(batch);
            const proactiveId = 'qq-proactive-' + Date.now();
            const summaryLines = batch.map(e => e.sender + ': ' + e.content).join('\n');
            const proactiveBody = '【QQ 群聊 · 消息摘要触发】最近 ' + cfg.proactiveThreshold + ' 条群消息：\n' + summaryLines;
            db.prepare('INSERT OR IGNORE INTO qq_jobs(id,account,room,scope,peer,msg,body,due,expires) VALUES (?,?,?,?,?,NULL,?,?,?)')
              .run(lineJobPrefix + proactiveId, this.account, room, scope, peer, proactiveBody, Date.now(), Date.now() + hour);
          }
        }
        return;
      }
    }
    // Normal @reply or c2c message
    const id = 'qq-' + createHash('sha256').update(JSON.stringify([this.account,scope,peer,msg])).digest('hex');
    let body = '【QQ ' + (scope === 'group' ? '群聊' : '私聊') + ' · ' + author + '】' + content;
    // Attach unconsumed group history as context when @-mentioned in a group
    if (scope === 'group' && isAt) {
      const latestCfg = this.getConfig();
      const { entries: history, newCursor } = this.readUnconsumedGroupMessages(latestCfg.cursor);
      // Exclude the current message (last entry) from history context
      const contextEntries = history.length > 0 ? history.slice(0, -1) : [];
      if (contextEntries.length > 0) {
        const historyText = contextEntries.map(e => e.sender + ': ' + e.content).join('\n');
        body = '【群聊上下文 · 最近 ' + contextEntries.length + ' 条消息】\n' + historyText + '\n\n' + body;
      }
      // Advance cursor past all messages including the current one
      this.advanceCursor(newCursor);
    }
    db.prepare('INSERT OR IGNORE INTO qq_jobs(id,account,room,scope,peer,msg,body,due,expires) SELECT ?,?,?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM qq_jobs WHERE id=?)')
      .run(lineJobPrefix + id, this.account, room, scope, peer, msg, body, Date.now(), Math.min(sent, Date.now()) + hour, id);
  }
  private async voiceBuffer(version: string) {
    // finishSpeech appends the generated MP3 last. Read only the attachment on this exact reply.
    const asset = this.store.db.prepare(`SELECT u.sha256 FROM version_assets va JOIN uploads u ON u.id=va.assetId
      WHERE va.versionId=? AND u.ready=1 AND u.mime='audio/mpeg' AND u.name='语音.mp3'
      ORDER BY va.position DESC LIMIT 1`).get(version);
    const hash = String(asset?.sha256);
    if (!/^[a-f0-9]{64}$/.test(hash)) throw Error('qq_voice_missing');
    const mp3 = await readFile(join(this.blobDir, hash));
    const pcm = await wasmDecodeMp3ToPCM(mp3, 24_000);
    if (!pcm?.length) throw Error('qq_voice_decode_failed');
    return (await pcmToSilk(pcm, 24_000)).silkBuffer;
  }
  flush() {
    if (!this.pending) this.pending = this.deliver().finally(() => { this.pending = undefined; });
    return this.pending;
  }
  private async deliver() {
    const client = this.client;
    if (client?.connectionState !== 'connected') return;
    const db = this.store.db, now = Date.now();
    db.prepare('DELETE FROM qq_jobs WHERE expires<=?').run(now);
    const room = this.store.qqConversationId() ?? '';
    db.prepare('UPDATE qq_jobs SET done=1,body=NULL WHERE done=0 AND account=? AND room!=?').run(this.account, room);
    const job = db.prepare(`SELECT j.*,r.status,v.text AS answer,
      json_extract(meta.data,'$.sentVoice') AS sentVoice,s.status AS speechStatus FROM qq_jobs j
      JOIN qq_peers p USING(account,scope,peer) LEFT JOIN runs r ON r.id=j.run LEFT JOIN versions v ON v.versionId=r.id
      LEFT JOIN imported_meta meta ON meta.kind='version' AND meta.id=r.id
      LEFT JOIN speech_jobs s ON s.versionId=r.id
      WHERE j.account=? AND j.room=? AND j.done=0 AND j.due<=? AND (j.msg IS NOT NULL OR j.body IS NOT NULL OR j.run IS NOT NULL)
      AND (r.status IS NULL OR r.status NOT IN ('queued','running'))
      AND (j.run IS NOT NULL OR NOT EXISTS (SELECT 1 FROM runs WHERE conversationId=j.room AND status IN ('queued','running')))
      AND (j.voicePart IS NULL OR j.part!=j.voicePart OR coalesce(s.status,'') NOT IN ('queued','running'))
      ORDER BY j.rowid LIMIT 1`).get(this.account,room,now) as Job | undefined;
    if (!job) return;
    if (job.body && !job.run) {
      const eventId = job.id.startsWith(lineJobPrefix) ? job.id.slice(lineJobPrefix.length) : job.id;
      const run = this.store.startQQTurn(room,eventId,job.body);
      if (run) {
        db.prepare('UPDATE qq_jobs SET run=?,body=NULL WHERE id=?').run(run,job.id);
        this.wake();
      }
      return;
    }
    const finish = () => db.prepare('UPDATE qq_jobs SET done=1,body=NULL WHERE id=?').run(job.id);
    if (job.status === 'cancelled' || (!job.msg && job.status !== 'succeeded')) { finish(); return; }
    const { content, last, voicePart } = outgoingBubble(job);
    if (voicePart !== job.voicePart)
      db.prepare('UPDATE qq_jobs SET voicePart=? WHERE id=?').run(voicePart, job.id);
    const sendingVoice = job.part === voicePart;
    if (sendingVoice && (job.speechStatus === 'queued' || job.speechStatus === 'running')) return;
    if (sendingVoice ? job.speechStatus !== 'done' : !content) { finish(); return; }

    const target = { scope: job.scope, targetId: job.peer, msgId: job.msg ?? undefined };
    const extra = { msg_seq: job.part + 1 };
    let sendStarted = false;
    try {
      let media: { file_info: string } | undefined;
      if (sendingVoice) {
        const stillActive = () => this.client === client && this.store.qqConversationId() === room &&
          db.prepare('SELECT 1 FROM qq_jobs WHERE id=? AND done=0 AND expires>?').get(job.id, Date.now());
        const buffer = await this.voiceBuffer(job.run!);
        if (!stillActive()) return;
        const upload = await client.uploadMedia({ target, fileType: MediaFileType.VOICE,
          buffer, fileName: 'voice.silk', srvSendMsg: false });
        if (!stillActive()) return;
        media = { file_info: upload.file_info };
      }
      // Uploads do not deliver messages. Only the final proactive send has an ambiguous outcome on failure.
      if (!job.msg) finish();
      sendStarted = true;
      await client.send(media ? { target, extra, msgType: 7, media } : { target, extra, msgType: 0, content });
    } catch (error) {
      const retry = (error instanceof ApiError && error.httpStatus === 429) ||
        ((!sendStarted || !!job.msg) && (!(error instanceof ApiError) || !error.httpStatus || error.httpStatus >= 500));
      if (retry && job.tries < 5) db.prepare('UPDATE qq_jobs SET done=0,tries=tries+1,due=? WHERE id=?')
        .run(Date.now() + 1000 * 2 ** (job.tries+1),job.id);
      else finish();
      this.lastError = error instanceof ApiError ? 'QQ 发送失败（' + (error.bizCode || error.httpStatus) + '）' : sendStarted ? '未收到 QQ 发送回执' : 'QQ 语音处理或上传失败';
      return;
    }
    if (last || sendingVoice) finish();
    else db.prepare('UPDATE qq_jobs SET part=part+1,done=0,tries=0 WHERE id=?').run(job.id);
  }
  async close() {
    clearInterval(this.timer);
    clearTimeout(this.restart);
    const client = this.client;
    this.client = undefined;
    client?.stop();
    await this.pending;
  }
}
