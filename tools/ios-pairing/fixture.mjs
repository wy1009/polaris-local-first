import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { gatewayFixture } from '../serein-web-fixture.mjs';
import { WorkspaceLogin } from '../../server-dist/server/selfhost/login.js';
import https from 'node:https';
import { Store } from '../../server-dist/server/selfhost/store.js';
import { createApi } from '../../server-dist/server/selfhost/http.js';

const store = new Store(':memory:');
store.db.prepare("INSERT INTO imported_meta VALUES ('persona','fixture-collaborator',?)").run(
  JSON.stringify({ name: '顾守测试' }),
);
const events = new EventEmitter();
let phoneStage = '';
let loaded = false;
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
const gateway = await gatewayFixture('simulator-login-test');
const login = new WorkspaceLogin('https://localhost:47891', 'aru', gateway.url);
const api = createApi(store, randomBytes(32).toString('hex'), () => {}, {
  login,
  origins: ['http://localhost', 'capacitor://localhost', 'polaris://app'],
});
const backend = new URL(await api.listen({ host: '127.0.0.1', port: 47890 }));
const proxy = https.createServer(
  { cert: readFileSync(process.argv[2]), key: readFileSync(process.argv[3]) },
  (req, res) => {
    if (req.url === '/__test/phone-stage') {
      if (req.method === 'POST') {
        let value = '';
        req.on('data', chunk => { if (value.length < 160) value += chunk; });
        req.on('end', () => { phoneStage = value; console.log('Simulator UI', value); res.writeHead(204); res.end(); });
      } else { res.writeHead(200); res.end(phoneStage); }
      return;
    }
    if (req.method === 'GET' && req.url === '/__test/workspace-loaded') {
      const ready = () => { res.writeHead(200); res.end('ready'); };
      if (loaded) ready();
      else {
        events.once('loaded', ready);
        res.on('close', () => events.off('loaded', ready));
      }
      return;
    }
    console.log('HTTPS', req.method, req.url.split('?')[0].replace(/(polaris-open\/).*/, '$1…'));
    const target = req.url === '/' || req.url.startsWith('/__serein/') ? new URL(gateway.url) : backend;
    const upstream = http.request(
      {
        hostname: target.hostname,
        port: target.port,
        path: req.url,
        method: req.method,
        headers: req.headers,
      },
      (reply) => {
        console.log(
          req.method, req.url.split('?')[0].replace(/(polaris-open\/).*/, '$1…'), req.headers.origin || '(no Origin)', reply.statusCode,
          req.headers['access-control-request-headers'] || '',
        );
        if (req.url.split('?')[0] === '/v1/snapshot' && reply.statusCode === 200) {
          loaded = true;
          events.emit('loaded');
        }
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
