import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';

export function downloadPageRoutes(app: FastifyInstance, directory: string) {
  // Caddy calls this before forwarding a mirror request or serving a package.
  // Authentication also applies to the two browser routes in the main API hook.
  app.get('/downloads/authorize', async (_req, reply) => reply.code(204).send());
  for (const [route, file, mime] of [
    ['/downloads/', 'index.html', 'text/html; charset=utf-8'],
    ['/downloads/app.js', 'app.js', 'text/javascript; charset=utf-8'],
  ]) {
    app.get(route, async (_req, reply) =>
      reply
        .header('X-Content-Type-Options', 'nosniff')
        .header('Referrer-Policy', 'no-referrer')
        .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
        .type(mime)
        .send(await readFile(join(directory, file))),
    );
  }
}
