// Render only the audited JSON already stored by the gateway.
type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
type Fields = { [key: string]: Json };

export const escapeLogHtml = (value: unknown) =>
  String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');

const esc = escapeLogHtml;
const record = (value: Json | undefined): value is Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function literal(value: Exclude<Json, Json[] | Fields>) {
  if (typeof value !== 'string') return '<code class="rq-literal">' + esc(value) + '</code>';
  if (value === '') return '<span class="rq-empty">空字符串</span>';
  const ambiguous = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/.test(value) || !value.trim();
  return '<span class="rq-text">' + esc(value) + '</span>' +
    (ambiguous ? ' <small class="rq-count">字符串</small>' : '');
}

const metadata = new Set(['role', 'type', 'name', 'id', 'tool_call_id', 'call_id', 'tool_use_id']);
function inHeading(key: string, value: Json) {
  return metadata.has(key) && typeof value === 'string' && value.length > 0 &&
    value.length <= 160 && !/[\r\n]/.test(value);
}
function badge(key: string, value: Json) {
  return '<span class="rq-meta"><span>' + esc(key) + '</span> ' + esc(value) + '</span>';
}
function fieldName(key: string) {
  return key === '' ? '<i>空键名</i>' : esc(key);
}

function arrayBlock(items: Json[], key: string, latestAnchor = false): string {
  if (!items.length) return '<span class="rq-empty">空数组 · 0 项</span>';
  const noun = key === 'messages' ? '消息' : key === 'tools' ? '工具' : '项';
  return '<div class="rq-array">' + items.map((item, i) => {
    const obj = record(item);
    const details = obj ? Object.entries(item).filter(([k, v]) => inHeading(k, v)) : [];
    let badges = details.map(([k,v]) => badge(k,v)).join('');
    if (obj && record(item.function) && inHeading('name', item.function.name))
      badges += badge('function.name', item.function.name);
    const title = noun + ' ' + (i+1);
    // Keep long instructions and tool schemas skimmable, with their full contents in the block.
    const background = obj && (item.role === 'system' || item.role === 'developer' || item.role === 'tool');
    const open = key !== 'tools' && !(key === 'messages' && background && i !== items.length-1);
    const body = obj ? fields(item, true) : valueHtml(item, '');
    const heading = '<strong>' + title + '</strong>' + badges;
    const anchor = latestAnchor && i === items.length - 1 ? ' id="rq-latest"' : '';
    if (!body) return '<div class="rq-item rq-head"' + anchor + '>' + heading + '</div>';
    return '<details class="rq-item"' + anchor + (open ? ' open' : '') + '><summary>' + heading +
      '</summary><div class="rq-body">' + body + '</div></details>';
  }).join('') + '</div>';
}

function valueHtml(value: Json, key: string, encoded = false): string {
  if (Array.isArray(value)) return arrayBlock(value,key);
  if (record(value)) return fields(value);
  if (encoded && typeof value === 'string' && /^\s*[\[{]/.test(value)) {
    let parsed: Json;
    try { parsed = JSON.parse(value); } catch { return literal(value); }
    return valueHtml(parsed,'') + '<details class="rq-source"><summary>查看字段原文（字符串）</summary>' +
      literal(value) + '</details>';
  }
  return literal(value);
}

function fields(obj: Fields, omitHeading = false): string {
  const entries = Object.entries(obj);
  if (!entries.length) return '<span class="rq-empty">空对象 · 0 个字段</span>';
  const rows = entries.filter(([key,value]) => !omitHeading || !inHeading(key,value)).map(([key,value]) => {
    const encoded = key === 'arguments' || (key === 'content' && (obj.role === 'tool' || obj.role === 'function' || obj.type === 'tool_result'));
    const fullWidth = typeof value === 'object' && value !== null ||
      typeof value === 'string' && (value.length > 96 || value.includes('\n') ||
        ['content','text','description','arguments'].includes(key));
    const count = Array.isArray(value) && value.length ? ' <span class="rq-count">' + value.length + ' 项</span>' : '';
    return '<div class="rq-row' + (fullWidth ? ' rq-wide' : '') + '"><dt>' + fieldName(key) + count +
      '</dt><dd>' + valueHtml(value,key,encoded) + '</dd></div>';
  });
  return rows.length ? '<dl class="rq-fields">' + rows.join('') + '</dl>' : '';
}

export function renderLogRequest(value: Json) {
  if (!record(value)) return '<div class="rq">' + valueHtml(value,'') + '</div>';
  const {messages, tools, ...other} = value;
  const collections = Object.entries({messages, tools}).filter(([,v]) => v !== undefined);
  const links = collections.map(([key]) => '<a href="#rq-' + key + '">' + (key === 'tools' ? '工具' : '消息') + '</a>');
  if (Array.isArray(messages) && messages.length > 1) links.splice(1,0,'<a href="#rq-latest">最新一条消息</a>');
  const jump = links.length > 1 ? '<nav class="rq-jump">' + links.join('') + '</nav>' : '';
  let html = Object.keys(other).length || !collections.length ? fields(other) : '';
  for (const [key, data] of collections) {
    html += '<div class="rq-group" id="rq-' + key + '"><h3>' + (key === 'tools' ? '工具' : '消息') +
      ' <code>' + key + '</code>' + (Array.isArray(data) ? ' <span class="rq-count">' + data.length + ' 项</span>' : '') +
      '</h3>' + (Array.isArray(data) ? arrayBlock(data,key,key === 'messages') : valueHtml(data!,key)) + '</div>';
  }
  return '<div class="rq">' + jump + html + '</div>';
}
