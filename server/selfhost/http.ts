import Fastify from 'fastify';
import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { commandSchema } from '../../shared/protocol/chat.js';
import { Store, Problem } from './store.js';

export function createApi(store: Store, adminToken: string, wake: () => void) {
  const app = Fastify({ logger: false, bodyLimit: 300_000 });
  const digest = (s: string) => createHash('sha256').update(s).digest();
  const admin = digest(adminToken);
  const byId = z.object({ id: z.string().min(1).max(128) });
  app.addHook('onRequest', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const route = req.routeOptions.url;
    if (route === '/v1/pair' || route === '/health') return;
    const token = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization || '')?.[1];
    if (!token) throw new Problem(401, 'unauthorized');
    const management = route === '/v1/pair-codes' || route === '/v1/devices/:id';
    if (!(management ? timingSafeEqual(digest(token), admin) : store.authenticated(token)))
      throw new Problem(401, 'unauthorized');
  });
  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof Problem) return reply.code(err.status).send({ error: err.code, current: err.current });
    if (err instanceof z.ZodError) return reply.code(422).send({ error: 'invalid_request' });
    const status =
      err instanceof Error && 'statusCode' in err && typeof err.statusCode === 'number'
        ? err.statusCode
        : 500;
    return reply.code(status).send({ error: status >= 500 ? 'internal_error' : 'invalid_request' });
  });
  app.get('/health', async () => ({ ok: true }));
  app.post('/v1/pair-codes', async () => store.pairCode());
  app.post('/v1/pair', async (req) =>
    store.pair(z.object({ code: z.string().min(1).max(64) }).parse(req.body).code),
  );
  app.delete('/v1/devices/:id', async (req, reply) => {
    store.revoke(byId.parse(req.params).id);
    return reply.code(204).send();
  });
  app.get('/v1/capabilities', async () => ({
    protocol: 1,
    epoch: store.epoch,
    commands: ['conversation.create', 'message.send', 'message.edit', 'branch.select'],
    media: false,
    backups: false,
  }));
  app.get('/v1/snapshot', async () => store.snapshot());
  app.get('/v1/changes', async (req) => {
    const { epoch, after } = z
      .object({ epoch: z.string(), after: z.coerce.number().int().nonnegative().safe() })
      .parse(req.query);
    if (epoch !== store.epoch) throw new Problem(409, 'epoch_changed', store.epoch);
    return store.changes(after);
  });
  app.get('/v1/conversations/:id/messages', async (req) =>
    store.conversation(
      byId.parse(req.params).id,
      z.object({ branchId: z.string().optional() }).parse(req.query).branchId,
    ),
  );
  app.get('/v1/runs/:id', async (req) => store.run(byId.parse(req.params).id));
  app.post('/v1/commands', async (req) => {
    const receipt = store.command(commandSchema.parse(req.body));
    wake();
    return receipt;
  });
  return app;
}
