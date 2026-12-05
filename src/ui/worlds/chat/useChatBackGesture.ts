import { useRef, type TouchEvent, type WheelEvent } from 'react';

const commitDistance = 72;
const axisTolerance = 12;
const horizontalRatio = 1.5;

function ownsGesture(target: EventTarget | null, root: HTMLElement) {
  if (!(target instanceof Element) || !root.contains(target)) return true;
  if (target.closest('button, a, input, textarea, select, [contenteditable=true], [role=menu], [role=dialog], pre, code, table, audio, video, iframe')) return true;
  if (window.getSelection()?.isCollapsed === false) return true;
  for (let el: Element | null = target; el && el !== root; el = el.parentElement) {
    if (el.scrollWidth > el.clientWidth + 1 && /^(auto|scroll)$/.test(getComputedStyle(el).overflowX)) return true;
  }
  return false;
}

export function useChatBackGesture(onBack: () => void) {
  const touch = useRef<{ id: number; x: number; y: number } | null>(null);
  const wheel = useRef({ last: -Infinity, x: 0, y: 0, ignored: false });
  const cancelTouch = () => { touch.current = null; };

  function onTouchStart(event: TouchEvent<HTMLElement>) {
    cancelTouch();
    if (event.touches.length !== 1 || ownsGesture(event.target, event.currentTarget)) return;
    const point = event.touches[0];
    touch.current = { id: point.identifier, x: point.clientX, y: point.clientY };
  }

  function onTouchMove(event: TouchEvent<HTMLElement>) {
    const start = touch.current;
    if (!start) return;
    const point = event.touches[0];
    const dx = point.clientX - start.x;
    const dy = Math.abs(point.clientY - start.y);
    if (event.touches.length !== 1 || dx < -axisTolerance || (dy > axisTolerance && dy >= dx)) cancelTouch();
  }

  function onTouchEnd(event: TouchEvent<HTMLElement>) {
    const start = touch.current;
    cancelTouch();
    const point = event.changedTouches[0];
    if (!start || event.touches.length || point.identifier !== start.id) return;
    const dx = point.clientX - start.x;
    if (dx >= commitDistance && dx > Math.abs(point.clientY - start.y) * horizontalRatio &&
      !event.currentTarget.querySelector('[role=menu]') && !ownsGesture(event.target, event.currentTarget)) onBack();
  }

  function onWheel(event: WheelEvent<HTMLElement>) {
    const state = wheel.current;
    if (event.timeStamp - state.last > 200) {
      state.x = 0;
      state.y = 0;
      state.ignored = ownsGesture(event.target, event.currentTarget) || !!event.currentTarget.querySelector('[role=menu]');
    }
    state.last = event.timeStamp;
    if (event.ctrlKey || event.shiftKey || event.deltaMode !== 0) state.ignored = true;
    if (state.ignored) return;
    // A rightward finger swipe scrolls the surface towards its left edge.
    state.x -= event.deltaX;
    state.y += Math.abs(event.deltaY);
    if (state.x < -axisTolerance || (state.y > axisTolerance && state.y >= state.x)) state.ignored = true;
    if (!state.ignored && state.x >= commitDistance && state.x > state.y * horizontalRatio) {
      state.ignored = true;
      onBack();
    }
  }

  return { onTouchStart, onTouchMove, onTouchEnd, onTouchCancel: cancelTouch, onWheel };
}
