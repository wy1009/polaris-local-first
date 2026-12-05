import { EventEmitter } from 'node:events';
import { EventSource } from 'eventsource';
import {
  parseJsonRpcMessage,
  type JsonRpcMessage,
  type McpFetch,
  type McpTransport,
  type McpTransportCloseListener,
  type McpTransportErrorListener,
  type McpTransportMessageListener,
  type McpTransportSendOptions,
} from '@earendil-works/pi-mcp';

// The legacy transport receives its POST endpoint and JSON-RPC replies on a single SSE stream.
export class LegacyMcpTransport implements McpTransport {
  private readonly events = new EventEmitter();
  private stream?: EventSource;
  private endpoint?: URL;

  constructor(
    private url: string,
    private headers: Record<string, string>,
    private fetch: McpFetch,
  ) {}
  onMessage(fn: McpTransportMessageListener) {
    this.events.on('rpc', fn);
    return () => this.events.off('rpc', fn);
  }
  onError(fn: McpTransportErrorListener) {
    this.events.on('fault', fn);
    return () => this.events.off('fault', fn);
  }
  onClose(fn: McpTransportCloseListener) {
    this.events.on('close', fn);
    return () => this.events.off('close', fn);
  }

  async start() {
    const stream = new EventSource(this.url, {
      maxBufferSize: 4 * 1024 * 1024,
      fetch: (url, init) =>
        this.fetch(url, { ...init, headers: { ...this.headers, Accept: 'text/event-stream' } }),
    });
    this.stream = stream;
    await new Promise<void>((resolve, reject) => {
      const fail = () => {
        const err = Error('mcp_sse_disconnected');
        this.events.emit('fault', err);
        void this.close();
        reject(err);
      };
      const timer = setTimeout(fail, 8000);
      stream.addEventListener('endpoint', (event) => {
        clearTimeout(timer);
        try {
          const endpoint = new URL(String(event.data), this.url);
          if (endpoint.origin !== new URL(this.url).origin || endpoint.username || endpoint.password)
            throw Error();
          this.endpoint = endpoint;
          resolve();
        } catch {
          fail();
        }
      });
      stream.onmessage = (event) => {
        try {
          this.events.emit('rpc', parseJsonRpcMessage(JSON.parse(event.data)));
        } catch {
          fail();
        }
      };
      stream.onerror = () => {
        clearTimeout(timer);
        fail();
      };
    });
  }
  async send(message: JsonRpcMessage, options?: McpTransportSendOptions) {
    if (!this.endpoint) throw Error('mcp_sse_endpoint_missing');
    const res = await this.fetch(this.endpoint, {
      method: 'POST',
      headers: { ...this.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(message),
      signal: options?.signal,
    });
    await res.body?.cancel();
    if (!res.ok) throw Error('mcp_sse_http_' + res.status);
  }
  async close() {
    if (!this.stream) return;
    this.stream.close();
    this.stream = undefined;
    this.events.emit('close');
  }
}
