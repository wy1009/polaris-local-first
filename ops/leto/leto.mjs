import { createHash, randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { deliverToPolaris } from './transport.mjs';

// The upstream run() reuses its wake object on retries. Some notifications
// (for example friend requests) have no invocation ID and may repeat verbatim.
export function createDelivery(send = deliverToPolaris, options = {}) {
  const deliveries = new WeakMap();
  return async (_injector, wake) => {
    let id = deliveries.get(wake);
    if (!id) {
      // The upstream recovery notice uses the same server-generated ID line as
      // the live mention. Quoted group text can span several preceding lines.
      const calls = wake.reason === 'leto_mention'
        ? [...wake.message.matchAll(/^调用编号：(inv_[A-Za-z0-9_-]+)（北京时间 [0-9]{2}:[0-9]{2} 前有效）\r?$/gm)]
        : [];
      const invocation = calls.at(-1)?.[1];
      if (invocation) {
        const bytes = createHash('sha256').update('leto:invocation:' + invocation).digest();
        bytes[6] = (bytes[6] & 15) | 128;
        bytes[8] = (bytes[8] & 63) | 128;
        const hex = bytes.subarray(0, 16).toString('hex');
        id = [hex.slice(0,8), hex.slice(8,12), hex.slice(12,16), hex.slice(16,20), hex.slice(20)].join('-');
      } else {
        id = randomUUID();
      }
      deliveries.set(wake, id);
    }
    return send(wake.message, id, options);
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { loadConfig, run } = await import('./bridge.mjs');
    // run() requires an injector name; the delivery hook ignores its argument
    // and forwards the wake straight to Polaris.
    const config = loadConfig({ ...process.env, LETO_INJECTOR_EXECUTABLE: 'polaris' });
    await run(config, {
      deliver: createDelivery(deliverToPolaris, {}),
      log: line => console.log(line.replaceAll(config.token, '[redacted]')),
    });
  } catch (err) {
    const detail = String(err.message).replace(/lmt_[A-Za-z0-9_-]+/g, '[redacted]');
    console.error(detail);
    process.exitCode = 1;
  }
}