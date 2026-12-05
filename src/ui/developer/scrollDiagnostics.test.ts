import { afterEach, expect, it, vi } from 'vitest';
import { getScrollReport, noteScrollRequest, scrollDiagnosticStatus, startScrollDiagnostics, stopScrollDiagnostics } from './scrollDiagnostics';

afterEach(() => {
  stopScrollDiagnostics();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('distinguishes same-offset requests from motion and keeps a bounded local report after stopping', () => {
  vi.useFakeTimers();
  let nextFrame = () => {};
  let time = 0;
  const chat = {
    scrollTop: 12.25, clientHeight: 400, scrollHeight: 1000,
    getBoundingClientRect: () => ({ height: 400.5 }),
    matches: (selector: string) => selector.includes('.chat-flow')
  } as Element;
  const doc = Object.assign(new EventTarget(), {
    getElementsByClassName: (name: string) => name === 'chat-flow' ? [chat] : []
  });
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', globalThis);
  vi.stubGlobal('performance', { now: () => time });
  vi.stubGlobal('requestAnimationFrame', (fn: () => void) => { nextFrame = fn; return 1; });
  vi.stubGlobal('cancelAnimationFrame', vi.fn());

  startScrollDiagnostics();
  nextFrame();
  noteScrollRequest(chat, 'keyboard-bottom', 12.25);
  nextFrame();
  const lastBucket = () => JSON.parse(getScrollReport().split('\n').pop()!);
  expect(lastBucket().chat.top).toEqual([12.25, 12.25]);
  expect(lastBucket().requests['chat.keyboard-bottom']).toEqual({ count: 1, value: [12.25, 12.25] });
  expect(lastBucket().events).toEqual({});
  chat.scrollTop += 0.125;
  nextFrame();
  expect(lastBucket().chat.top).toEqual([12.25, 12.375]);
  time = 120_000;
  nextFrame();
  expect(getScrollReport()).not.toContain('keyboard-bottom');
  vi.advanceTimersByTime(600_000);
  expect(scrollDiagnosticStatus.getState()).toBe('ready');
  const stopped = getScrollReport();
  noteScrollRequest(chat, 'restore', 0);
  expect(getScrollReport()).toBe(stopped);
});
