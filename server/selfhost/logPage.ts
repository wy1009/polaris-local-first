import { escapeLogHtml as e, renderLogRequest } from './logRequest.js';
import type { FastifyReply } from 'fastify';
import { z } from 'zod';
import { GatewayLogs, readRequest, weekMs, type RecallSummary } from './gatewayLogs.js';
const tabs = { recall: '召回简报', gateway: '完整请求', usage: '模型用量' };
const periods = { today: '今天', week: '近七天', month: '本月', all: '累计' };
const states: Record<string, string> = {
  pending: '请求中',
  stop: '已完成',
  toolUse: '调用工具',
  length: '达到输出上限',
  aborted: '已取消',
  error: '请求失败',
  interrupted: '已中断',
};
const querySchema = z.object({
  feed: z.enum(['recall', 'gateway', 'usage']).default('recall'),
  id: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
  page: z.coerce.number().int().min(1).max(1_000_000).default(1),
  view: z.enum(['blocks', 'raw']).default('blocks'),
  period: z.enum(['today', 'week', 'month', 'all']).default('today'),
});
const date = new Intl.DateTimeFormat('zh-CN', {
  timeZone: 'Asia/Shanghai',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hour12: false,
});
const numbers = new Intl.NumberFormat('zh-CN');
const stamp = (n: unknown) => date.format(Number(n));
const pre = (v: string) => '<pre>' + e(v) + '</pre>';
const link = (query: string, label: string, current = false) =>
  '<a href="?' + e(query) + '"' + (current ? ' aria-current="page"' : '') + '>' + e(label) + '</a>';
const section = (title: string, body: string) => '<section><h2>' + e(title) + '</h2>' + body + '</section>';
const line = (text: string) => '<p>' + e(text) + '</p>';
const labelStatus = (state: unknown, http: unknown) =>
  (states[String(state)] ?? '未知状态') + (Number(http) >= 400 ? ' · HTTP ' + Number(http) : '');

function recall(logs: GatewayLogs, cutoff: number, id?: number): string | null {
  const rows = logs.db.prepare('SELECT id,at FROM recalls WHERE at>? ORDER BY id DESC LIMIT 10').all(cutoff);
  if (!rows.length && !id) return line('还没有聊天请求。');
  const row = logs.db
    .prepare('SELECT at,summary FROM recalls WHERE at>? AND id=?')
    .get(cutoff, id ?? rows[0].id);
  if (!row) return null;
  const key = id ?? Number(rows[0].id);
  const s: RecallSummary = JSON.parse(String(row.summary));
  const memories = [
    ['条目记忆', s.entries],
    ['事件记忆', s.events],
    ['资料', s.materials],
  ]
    .filter(([, content]) => content)
    .map(([name, content]) => '<h3>' + name + '</h3>' + pre(content))
    .join('');
  let body =
    line(stamp(row.at) + ' · 北京时间') +
    section('本轮注入的记忆', s.notices.map(line).join('') + (memories || line('本轮没有注入记忆。')));
  const calls = logs.db
    .prepare(
      `SELECT calls.id,model,status,http,reply FROM calls JOIN bodies USING(id)
    WHERE recall=? AND bodies.at>? ORDER BY calls.id`,
    )
    .all(key, cutoff);
  const dialogue = [...s.dialogue];
  for (const call of calls) {
    const reply =
      call.reply &&
      (JSON.parse(String(call.reply)) as { text?: string }[])
        .map((p) => p.text)
        .filter(Boolean)
        .join('');
    if (reply) dialogue.push({ role: 'assistant', text: String(reply) });
  }
  body += section(
    '最近的聊天消息',
    dialogue
      .slice(-10)
      .map(
        (message, i, list) =>
          '<details' +
          (i === list.length - 1 ? ' open' : '') +
          '><summary>' +
          (message.role === 'user' ? '你' : '协作者') +
          '</summary>' +
          pre(message.text) +
          '</details>',
      )
      .join('') || line('本轮没有可显示的聊天消息。'),
  );
  if (calls.length)
    body += section(
      '本轮完整请求',
      calls
        .map((c, i) =>
          lineLink(
            'feed=gateway&id=' + c.id,
            '第 ' + (i + 1) + ' 次 · ' + c.model + ' · ' + labelStatus(c.status, c.http),
          ),
        )
        .join(''),
    );
  return (
    body +
    section(
      '切换最近请求',
      '<nav>' +
        rows.map((r) => link('feed=recall&id=' + r.id, stamp(r.at), Number(r.id) === key)).join(' ') +
        '</nav>',
    )
  );
}
function lineLink(query: string, label: string) {
  return '<p>' + link(query, label) + '</p>';
}

function requestStatus(row: Record<string, unknown>) {
  const { input, hit, status, http } = row;
  const valid = typeof input === 'number' && typeof hit === 'number' && hit >= 0 && input >= hit;
  const miss = valid ? numbers.format(input - hit) + ' token' : status === 'pending' ? '待回执' : '未提供';
  return labelStatus(status, http) + ' · 未命中缓存的输入 ' + miss;
}

function requests(logs: GatewayLogs, cutoff: number, page: number, view: 'blocks' | 'raw', id?: number): string | null {
  if (id) {
    const row = logs.db
      .prepare(
        `SELECT calls.*,request,reply FROM bodies JOIN calls USING(id)
      WHERE id=? AND bodies.at>?`,
      )
      .get(id, cutoff);
    if (!row) return null;
    const request = readRequest(row.request as Uint8Array);
    const base = 'feed=gateway&page=' + page + '&id=' + id;
    const views = '<nav class="rq-views" aria-label="请求体显示方式">' +
      link(base, '分块阅读', view === 'blocks') + link(base + '&view=raw', '原始 JSON', view === 'raw') + '</nav>';
    const pretty = (v: unknown) => pre(JSON.stringify(JSON.parse(String(v)), null, 2));
    return (
      line(stamp(row.at) + ' · ' + row.host + ' / ' + row.model + ' · ' + requestStatus(row)) +
      lineLink('feed=gateway&page=' + page, '返回请求列表') +
      section('发给模型的请求体', views + (view === 'raw' ? pre(JSON.stringify(request, null, 2)) : renderLogRequest(request))) +
      section('模型回复与工具调用', row.reply ? pretty(row.reply) : line('尚无可见回复或工具调用。'))
    );
  }
  const limit = 20;
  const rows = logs.db
    .prepare(
      `SELECT id,bodies.at,model,status,http,input,hit FROM bodies JOIN calls USING(id)
    WHERE bodies.at>? ORDER BY bodies.at DESC,id DESC LIMIT ? OFFSET ?`,
    )
    .all(cutoff, limit + 1, (page - 1) * limit);
  return (
    line('最近 7 天 · 北京时间') +
    (rows.length
      ? '<ul>' +
        rows
          .slice(0, limit)
          .map(
            (r) =>
              '<li>' +
              link('feed=gateway&page=' + page + '&id=' + r.id, stamp(r.at) + ' · ' + r.model) +
              '<small>' +
              e(requestStatus(r)) +
              '</small></li>',
          )
          .join('') +
        '</ul>'
      : line('还没有请求记录。')) +
    '<nav>' +
    (page > 1 ? link('feed=gateway&page=' + (page - 1), '上一页') : '') +
    (rows.length > limit ? link('feed=gateway&page=' + (page + 1), '下一页') : '') +
    '</nav>'
  );
}

function usage(logs: GatewayLogs, period: keyof typeof periods, now: number) {
  const day = 86400_000,
    bj = 8 * 3600_000;
  const today = Math.floor((now + bj) / day) * day - bj;
  const month = new Date(today + bj);
  const start = {
    today,
    week: today - 6 * day,
    month: Date.UTC(month.getUTCFullYear(), month.getUTCMonth(), 1) - bj,
    all: 0,
  }[period];
  const rows = logs.db
    .prepare(
      `SELECT host,model,count(*) n,count(input) inputs,count(output) outputs,
    sum(input) prompt,sum(output) completion,
    sum(hit) FILTER (WHERE input>=hit) hits,sum(input-hit) FILTER (WHERE input>=hit) misses,
    count(*) FILTER (WHERE input>=hit) splits,count(nanoyuan) priced,sum(nanoyuan) cost
    FROM calls WHERE at BETWEEN ? AND ? AND http BETWEEN 200 AND 299 GROUP BY host,model ORDER BY n DESC,host,model`,
    )
    .all(start, now);
  const format = (n: unknown) => numbers.format(Number(n));
  const money = (n: unknown) => '¥' + (Number(n) / 1e9).toFixed(6);
  let body =
    '<nav>' +
    Object.entries(periods)
      .map(([k, v]) => link('feed=usage&period=' + k, v, k === period))
      .join('') +
    '</nav>';
  if (!rows.length) return body + line('这个时段还没有模型调用。');
  const priced = rows.reduce((sum, r) => sum + Number(r.priced), 0);
  if (priced)
    body += line(
      '已估价 ' +
        format(priced) +
        ' 次，合计 ' +
        money(rows.reduce((sum, r) => sum + Number(r.cost), 0)) +
        '。',
    );
  for (const r of rows) {
    const splitInput = Number(r.hits) + Number(r.misses);
    const ratio = splitInput ? '（' + ((100 * Number(r.hits)) / splitInput).toFixed(1) + '%）' : '';
    const tokenLine = (name: string, tokens: unknown, covered: unknown) =>
      line(
        name +
          ' · ' +
          (tokens === null
            ? '未返回'
            : format(tokens) + ' token' + (covered !== r.n ? '（' + format(covered) + ' 次有回执）' : '')),
      );
    body += section(
      String(r.model),
      line(r.host + ' · 调用 ' + format(r.n) + ' 次') +
        tokenLine('输入', r.prompt, r.inputs) +
        tokenLine('输出', r.completion, r.outputs) +
        (r.hits === null
          ? ''
          : line(
              '缓存命中 ' +
                format(r.hits) +
                ' · 未命中 ' +
                format(r.misses) +
                ' token' +
                ratio +
                (r.splits === r.n ? '' : '（' + format(r.splits) + ' 次有回执）'),
            )) +
        line(
          (r.priced ? '估算 ' + money(r.cost) : '待估价') +
            (r.n !== r.priced ? ' · 缺少用量或价格 ' + format(Number(r.n) - Number(r.priced)) + ' 次' : ''),
        ),
    );
  }
  return body + line('按北京时间统计上游已接收的聊天调用，包含工具续接。费用按记录时的参考单价估算。');
}

const style = `
*{box-sizing:border-box}body{margin:0;background:#f6f7f5;color:#202825;font:16px/1.6 system-ui,sans-serif}
main{max-width:54rem;margin:auto;padding:clamp(1rem,4vw,2rem)}h1{font-size:1.65rem;margin:0 0 .7rem}h2{font-size:1.15rem}h3{font-size:1rem}
a{color:#245d4b;text-underline-offset:.2em}nav{display:flex;gap:.45rem 1rem;flex-wrap:wrap}nav a{padding:.35rem 0}
nav a[aria-current]{color:#15251e;text-decoration-thickness:3px;font-weight:700}.tabs{border-bottom:1px solid #b8c5bc;margin-bottom:1rem}
section,ul{padding:.75rem 1rem;background:#fff;border:1px solid #d6ded8;border-radius:.55rem;margin:1rem 0}
section h2{margin:.1rem 0 .65rem}p,pre{margin:.5rem 0}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#f3f5f2;padding:.65rem;font: .94rem/1.55 ui-monospace,monospace}
summary{cursor:pointer;padding:.4rem 0}ul{list-style:none}li{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:.65rem;padding:.55rem 0}li+li,details+details{border-top:1px solid #e0e5e1}small{flex:none;color:#4c5b54}main{overflow-wrap:anywhere}
.rq-views{border-bottom:1px solid #d6ded8;margin-bottom:.7rem}.rq-jump{float:right;font-size:.85rem}
.rq-group{clear:both;margin-top:1.3rem;scroll-margin-top:1rem}.rq-group h3{display:flex;align-items:baseline;gap:.55rem}
.rq-group h3 code,.rq-count,.rq-empty{font-size:.82rem;color:#52635a;font-weight:400}.rq-empty{font-style:italic}
.rq-fields{margin:0}.rq-row{display:grid;grid-template-columns:minmax(6em,10em) minmax(0,1fr);gap:.2rem .7rem;padding:.22rem 0}
.rq-wide{display:block}.rq-row dt{font:.84rem/1.5 ui-monospace,monospace;color:#46594e;white-space:pre-wrap}.rq-row dd{margin:0;min-width:0}
.rq-wide>dd{margin:.18rem 0 .35rem}.rq-row dd>.rq-fields{border-left:2px solid #e1e7e2;padding-left:.7rem}
.rq-item{margin:.45rem 0;border:1px solid #d6ded8;border-radius:.45rem;background:white}
.rq-item>summary,.rq-head{background:#f2f5f2;padding:.45rem .65rem;border-radius:.4rem;color:#244d39}
.rq-item strong{font-size:.88rem}.rq-meta{display:inline-block;margin-left:.65rem;font:.83rem/1.5 ui-monospace,monospace;white-space:pre-wrap}
.rq-meta span,.rq-source>summary{color:#54645b}.rq-body{padding:.45rem .7rem;min-width:0}
.rq-text{white-space:pre-wrap;overflow-wrap:anywhere;tab-size:4}.rq-literal{color:#754318}.rq-source>summary{font-size:.83rem}
@media(max-width:36rem){.rq-body{padding:.3rem .42rem}.rq-row dd>.rq-fields{padding-left:.35rem}.rq-row{grid-template-columns:minmax(5em,35%) minmax(0,1fr)}}
`;
export function renderLogPage(logs: GatewayLogs, query: unknown, reply: FastifyReply) {
  const { feed, id, page, period, view } = querySchema.parse(query);
  const now = Date.now();
  const body =
    feed === 'recall'
      ? recall(logs, now - weekMs, id)
      : feed === 'gateway'
        ? requests(logs, now - weekMs, page, view, id)
        : usage(logs, period, now);
  return reply
    .code(body === null ? 404 : 200)
    .header('Cache-Control', 'private, no-store')
    .header('Referrer-Policy', 'no-referrer')
    .header(
      'Content-Security-Policy',
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    )
    .type('text/html; charset=utf-8')
    .send(
      '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width,initial-scale=1"><title>' +
        tabs[feed] +
        ' · 北极星网关日志</title><style>' +
        style +
        '</style></head><body><main><h1>北极星网关日志</h1><nav class="tabs">' +
        Object.entries(tabs)
          .map(([k, v]) => link('feed=' + k, v, k === feed))
          .join('') +
        '</nav>' +
        (body ?? line('这条记录已过期或不存在。')) +
        '</main></body></html>',
    );
}
