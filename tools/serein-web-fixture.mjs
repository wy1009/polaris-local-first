// Synthetic gateway for device tests. Mimics gateway login, the one-use handoff and the dashboard.
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';

export async function gatewayFixture(password, { macFramePolicy = false } = {}) {
  const tickets = new Set();
  const basic = 'Basic ' + Buffer.from('aru:' + password).toString('base64');
  const server = createServer((req, res) => {
    if (
      req.url === '/__serein/polaris-session' &&
      req.method === 'POST' &&
      req.headers.authorization === basic
    ) {
      const ticket = randomBytes(32).toString('base64url');
      tickets.add(ticket);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ticket }));
      return;
    }
    if (req.url.startsWith('/__serein/polaris-open/') && tickets.delete(req.url.split('/').at(-1))) {
      res.writeHead(303, {
        Location: '/#materials',
        'Set-Cookie': 'fixtureSession=1; Path=/; HttpOnly; Secure; SameSite=None; Partitioned',
      });
      res.end();
      return;
    }
    if (
      req.url === '/' &&
      (req.headers.authorization === basic || req.headers.cookie?.includes('fixtureSession=1'))
    ) {
      if (macFramePolicy) {
        res.setHeader('X-Frame-Options', 'SAMEORIGIN');
        res.setHeader('Content-Security-Policy', "frame-ancestors 'self' polaris://app");
      }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<html><body><h1>Serein 资料</h1><button>条目记忆</button>
        <button onclick="if(confirm('删除测试条目？')) this.textContent='已删除'">删除测试条目</button></body></html>`);
      return;
    }
    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Serein"' });
    res.end();
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { url: 'http://127.0.0.1:' + server.address().port, close: () => server.close() };
}
