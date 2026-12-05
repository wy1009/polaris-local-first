import { useEffect, useRef, useState } from 'react';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { useServerChat } from './session';

type Rect = { x: number; y: number; width: number; height: number };
const native = registerPlugin<{
  layout(args: { id: string; url: string; rect: Rect; clip: Rect; viewport: number }): Promise<void>;
  close(args: { id: string }): Promise<void>;
}>('SereinDashboard');

export function SereinDashboard() {
  const service = useServerChat();
  const host = useRef<HTMLDivElement>(null);
  const [frame, setFrame] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    if (!service || !host.current) return;
    const { connection } = service;
    const { dashboard, gatewayPassword } = connection.device;
    setFrame('');
    setError('');
    if (!dashboard || !gatewayPassword) {
      setError('请在「服务器连接」用网关密码重新登录一次。');
      return;
    }
    const controller = new AbortController();
    connection
      .request('/v1/serein/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: gatewayPassword }),
        signal: controller.signal,
      })
      .then((r) => r.json())
      .then((data) => {
        const url = new URL(data.url);
        if (
          url.origin !== new URL(dashboard).origin ||
          url.username ||
          url.password ||
          url.search ||
          url.hash ||
          !/^\/__serein\/polaris-open\/[A-Za-z0-9_-]{43}$/.test(url.pathname)
        )
          throw Error('invalid_gateway_address');
        if (!controller.signal.aborted) setFrame(url.href);
      })
      .catch(() => {
        if (!controller.signal.aborted) setError('无法打开 Serein，请检查网关连接和登录密码。');
      });
    return () => controller.abort();
  }, [service]);

  useEffect(() => {
    if (!frame || !host.current || Capacitor.getPlatform() !== 'ios') return;
    const element = host.current;
    // An isolated, first-party WKWebView works on iOS versions that block cookies in third-party frames.
    const id = crypto.randomUUID();
    let scheduled = 0,
      last = '',
      active = true;
    const layout = () => {
      scheduled = 0;
      const { x, y, width, height } = element.getBoundingClientRect();
      let left = Math.max(0, x),
        top = Math.max(0, y);
      let right = Math.min(window.innerWidth, x + width),
        bottom = Math.min(window.innerHeight, y + height);
      for (let p = element.parentElement; p; p = p.parentElement) {
        const style = getComputedStyle(p),
          box = p.getBoundingClientRect();
        if (style.overflowX !== 'visible') {
          left = Math.max(left, box.left);
          right = Math.min(right, box.right);
        }
        if (style.overflowY !== 'visible') {
          top = Math.max(top, box.top);
          bottom = Math.min(bottom, box.bottom);
        }
      }
      const visible =
        right > left &&
        bottom > top &&
        element.contains(document.elementFromPoint((left + right) / 2, (top + bottom) / 2));
      const args = {
        id,
        url: frame,
        rect: { x, y, width, height },
        viewport: window.innerWidth,
        clip: { x: left, y: top, width: visible ? right - left : 0, height: visible ? bottom - top : 0 },
      };
      const key = JSON.stringify(args);
      if (key === last) return;
      last = key;
      void native.layout(args).catch(() => {
        if (active) setError('无法打开 Serein，请重新登录网关。');
      });
    };
    const queue = () => {
      if (!scheduled) scheduled = requestAnimationFrame(layout);
    };
    const resize = new ResizeObserver(queue),
      changes = new MutationObserver(queue);
    resize.observe(element);
    changes.observe(document.body, { childList: true, attributes: true, subtree: true });
    window.addEventListener('resize', queue);
    window.addEventListener('scroll', queue, true);
    queue();
    return () => {
      active = false;
      cancelAnimationFrame(scheduled);
      resize.disconnect();
      changes.disconnect();
      window.removeEventListener('resize', queue);
      window.removeEventListener('scroll', queue, true);
      void native.close({ id });
    };
  }, [frame]);
  return (
    <div className="serein-dashboard" ref={host}>
      {error ? (
        <p role="alert">{error}</p>
      ) : (
        frame &&
        Capacitor.getPlatform() !== 'ios' && (
          <iframe
            title="Serein 后台"
            src={frame}
            referrerPolicy="no-referrer"
            allow="clipboard-write"
            sandbox="allow-forms allow-scripts allow-same-origin allow-modals allow-downloads"
          />
        )
      )}
    </div>
  );
}
