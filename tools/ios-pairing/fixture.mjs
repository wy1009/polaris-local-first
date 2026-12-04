import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { Store } from '../../server-dist/server/selfhost/store.js';
import { createApi } from '../../server-dist/server/selfhost/http.js';

const store = new Store(':memory:');
const base = { epoch: store.epoch, conversationId: 'fixture' };
const room = store.command({
  ...base,
  opId: 'create',
  type: 'conversation.create',
  payload: { title: 'Mobile fixture room' },
});
store.command({
  ...base,
  opId: 'send',
  branchId: room.branchId,
  expectedHead: null,
  type: 'message.send',
  payload: { text: 'Mobile fixture question', messageId: 'input' },
});
store.finish(store.claim(), { text: 'Confirmed on the server' });
const api = createApi(store, randomBytes(32).toString('hex'), () => {}, {
  origins: ['http://localhost', 'capacitor://localhost'],
});
const backend = new URL(await api.listen({ host: '127.0.0.1', port: 0 }));
const proxy = https.createServer(
  { cert: readFileSync(process.argv[2]), key: readFileSync(process.argv[3]) },
  (req, res) => {
    if (req.url === '/fixture-code' && req.method === 'GET') {
      res.setHeader('Cache-Control', 'no-store');
      res.end(store.pairCode().code);
      return;
    }
    const upstream = http.request(
      {
        hostname: backend.hostname,
        port: backend.port,
        path: req.url,
        method: req.method,
        headers: req.headers,
      },
      (reply) => {
        console.log(
          req.method, req.url.split('?')[0], req.headers.origin || '(no Origin)', reply.statusCode,
          req.headers['access-control-request-headers'] || '',
        );
        res.writeHead(reply.statusCode, reply.headers);
        reply.pipe(res);
      },
    );
    upstream.on('error', () => {
      res.writeHead(502);
      res.end();
    });
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  },
);
proxy.listen(47891, '127.0.0.1');
