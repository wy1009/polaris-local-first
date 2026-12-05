import { createStore } from 'zustand/vanilla';

type Surface = 'chat' | 'thinking';
type CallSource = 'follow-bottom' | 'jump-top' | 'reply-stage' | 'restore' | 'search'
  | 'anchor-delta' | 'keyboard-bottom' | 'keyboard-focus';
type Range = [number, number];
type Sample = { frames: number; top: Range; client: Range; box: Range; content: Range };
type Bucket = {
  second: number;
  chat?: Sample;
  thinking?: Sample;
  events: Record<string, number>;
  requests: Record<string, { count: number; value?: Range }>;
};

export const scrollDiagnosticStatus = createStore<'idle' | 'recording' | 'ready'>(() => 'idle');
const keepSeconds = 120;
let started = 0;
let buckets: Bucket[] = [];
let cleanup: (() => void) | undefined;

function bucket() {
  const second = Math.floor((performance.now() - started) / 1000);
  const last = buckets[buckets.length - 1];
  if (last?.second === second) return last;
  while (buckets.length && buckets[0].second <= second - keepSeconds) buckets.shift();
  const next: Bucket = { second, events: {}, requests: {} };
  buckets.push(next);
  return next;
}

function extend(range: Range, value: number) {
  range[0] = Math.min(range[0], value);
  range[1] = Math.max(range[1], value);
}

function sample(surface: Surface, el: Element) {
  const b = bucket();
  const top = el.scrollTop;
  const client = el.clientHeight;
  const box = el.getBoundingClientRect().height;
  const content = el.scrollHeight;
  const previous = b[surface];
  if (!previous) {
    b[surface] = { frames: 1, top: [top, top], client: [client, client], box: [box, box], content: [content, content] };
    return;
  }
  previous.frames++;
  extend(previous.top, top);
  extend(previous.client, client);
  extend(previous.box, box);
  extend(previous.content, content);
}

function surfaceOf(el: Element): Surface | undefined {
  if (el.matches('.thinking-summary-sheet')) return 'thinking';
  if (el.matches('.world-frame.active .chat-flow')) return 'chat';
}

// Record the intent even when the browser receives a request for its current offset.
export function noteScrollRequest(el: Element, source: CallSource, value?: number) {
  if (!cleanup) return;
  const surface = surfaceOf(el);
  if (!surface) return;
  const requests = bucket().requests;
  const key = surface + '.' + source;
  const request = requests[key] ??= { count: 0 };
  request.count++;
  if (value !== undefined) {
    if (request.value) extend(request.value, value);
    else request.value = [value, value];
  }
}

export function startScrollDiagnostics() {
  if (cleanup) return;
  started = performance.now();
  buckets = [];
  const chats = document.getElementsByClassName('chat-flow');
  const sheets = document.getElementsByClassName('thinking-summary-sheet');
  let frame: number;
  const observe = () => {
    for (const chat of chats) {
      if (surfaceOf(chat) === 'chat') sample('chat', chat);
    }
    if (sheets[0]) sample('thinking', sheets[0]);
    frame = requestAnimationFrame(observe);
  };
  const recordEvent = (event: Event) => {
    if (!(event.target instanceof Element)) return;
    const target = event.type === 'scroll' ? event.target : event.target.closest('.thinking-summary-sheet, .chat-flow');
    const surface = target && surfaceOf(target);
    if (!surface) return;
    const events = bucket().events;
    const key = surface + '.' + event.type;
    events[key] = (events[key] ?? 0) + 1;
  };
  const types = ['scroll', 'touchstart', 'touchend', 'touchcancel'];
  for (const type of types) document.addEventListener(type, recordEvent, { capture: true, passive: true });
  // In-memory capture only. Cap both the rolling report and time spent sampling.
  const timeout = window.setTimeout(stopScrollDiagnostics, 10 * 60_000);
  cleanup = () => {
    cancelAnimationFrame(frame);
    clearTimeout(timeout);
    for (const type of types) document.removeEventListener(type, recordEvent, true);
  };
  frame = requestAnimationFrame(observe);
  scrollDiagnosticStatus.setState('recording', true);
}

export function stopScrollDiagnostics() {
  if (!cleanup) return;
  cleanup();
  cleanup = undefined;
  scrollDiagnosticStatus.setState('ready', true);
}

export function getScrollReport() {
  return [
    'Polaris scroll diagnostics v1',
    'Seconds since start. Ranges are min/max in CSS pixels. top=scrollTop, client=clientHeight, box=bounding height, content=scrollHeight.',
    'requests count app calls (anchor-delta is relative). events count DOM scroll and touch events.',
    ...buckets.map(b => JSON.stringify(b))
  ].join('\n');
}
