import { retiredLibraryTools } from './memory.js';
import { collectionFiles } from './fileCatalog.js';
import type { GatewayLogs } from './gatewayLogs.js';
import { renderLogPage } from './logPage.js';
import { McpHttpError } from '@earendil-works/pi-mcp';
import { mcpRow, openMcpCatalog, socialConnections, type SocialConnection, type SocialTarget } from './socialMcp.js';
import { changeSchema } from './workspace.js';
import type { PolarisTriggerRule } from '../../src/types/domain/companion.js';
import { deliverRule, scheduleFromNative } from './schedules.js';
import { randomUUID } from 'node:crypto';
import { collaboratorFields } from '../../shared/protocol/collaborator.js';
import { archiveRoutes, type ArchiveOptions } from './backups.js';
import { mediaRoutes } from './media.js';
import Fastify, { type FastifyRequest } from 'fastify';
import { createHash, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { commandSchema } from '../../shared/protocol/chat.js';
import { authorizeDownloadPage, authorizeWorkspacePage, type WorkspaceLogin } from './login.js';
import { downloadPageRoutes } from './downloadPage.js';
import { qqRoutes } from './qqPage.js';
import type { QQChannel } from './qq.js';
import { weixinRoutes } from './weixinPage.js';
import { wakeRoutes, type WakeOptions } from './wake.js';
import type { Weixin } from './weixin.js';
import { Store, Problem } from './store.js';

export function createApi(
  store: Store,
  adminToken: string,
  wake: () => void,
  options: {
    weixin?: Weixin;
  wake?: WakeOptions;
    qq?: QQChannel;
    mcpTargets?: SocialTarget[];
    sereinCatalog?: SocialConnection;
    root?: string;
    origins?: string[];
    backup?: ArchiveOptions;
    flushMemory?: () => Promise<boolean>;
    frozen?: () => boolean;
    speech?: () => boolean;
    defaultVoice?: () => boolean;
    voiceProvider?: () => boolean;
    login?: WorkspaceLogin;
    logs?: GatewayLogs;
    downloadPageDir?: string;
  } = {},
) {
  const app = Fastify({ logger: false, bodyLimit: 300_000, trustProxy: 'loopback' });
  const digest = (s: string) => createHash('sha256').update(s).digest();
  const admin = digest(adminToken);
  const byId = z.object({ id: z.string().min(1).max(128) });
  app.addHook('onRequest', async (req, reply) => {
    reply.header('Cache-Control', 'no-store');
    const origin = req.headers.origin;
    if (origin && options.origins?.includes(origin)) {
      reply
        .header('Vary', 'Origin')
        .header('Access-Control-Allow-Origin', origin)
        .header(
          'Access-Control-Allow-Headers',
          'Authorization,Content-Type,Range,If-None-Match,X-Polaris-Admin',
        )
        .header('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS')
        .header('Access-Control-Expose-Headers', 'Content-Range,Content-Length');
    }
    if (options.frozen?.()) throw new Problem(503, 'workspace_switching');
    if (req.method === 'OPTIONS') return reply.code(204).send();
    const route = req.routeOptions.url;
    if (route === '/v1/qq' || route?.startsWith('/v1/qq/'))
      return authorizeWorkspacePage(req, reply, options.login, 'Polaris QQ');
    if (route === '/v1/weixin' || route?.startsWith('/v1/weixin/'))
      return authorizeWorkspacePage(req, reply, options.login, 'Polaris Weixin');
    if (route === '/v1/wake') return;
    if (route === '/logs') return authorizeWorkspacePage(req, reply, options.login, 'Polaris logs');
    if (route?.startsWith('/downloads/')) {
      const bearer = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization || '');
      if (bearer && store.authenticated(bearer[1])) return;
      return authorizeDownloadPage(req, reply, options.login);
    }
    if (!route || route === '/v1/login' || route === '/health') return;
    const token = /^Bearer ([^\s]+)$/i.exec(req.headers.authorization || '')?.[1];
    if (!token) throw new Problem(401, 'unauthorized');
    const management = route === '/v1/devices/:id' || route === '/v1/restores/:id/activate';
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
  app.options('/*', async (_req, reply) => reply.code(204).send());
  if (options.backup)
    archiveRoutes(app, store, options.backup, (token) => timingSafeEqual(digest(token), admin));
  if (options.downloadPageDir) downloadPageRoutes(app, options.downloadPageDir);
  if (options.wake) wakeRoutes(app, store, options.wake);
  if (options.qq) qqRoutes(app, options.qq);
  if (options.weixin) weixinRoutes(app, options.weixin);
  if (options.root) mediaRoutes(app, store, options.root);
  app.get('/logs', (req, reply) => {
    if (!options.logs) throw new Problem(503, 'gateway_logs_unavailable');
    return renderLogPage(options.logs, req.query, reply);
  });
  app.get('/health', async () => ({ ok: true }));
  async function gatewayLogin(req: FastifyRequest) {
    if (!options.login) throw new Problem(503, 'login_not_configured');
    const { password } = z.object({ password: z.string().min(1).max(256) }).parse(req.body);
    return options.login.verify(password, req.ip);
  }
  app.post('/v1/login', async (req) => {
    await gatewayLogin(req);
    return {
      ...store.issueDevice(),
      dashboard: options.login!.dashboard,
      gatewayUser: options.login!.username,
    };
  });
  app.post('/v1/serein/session', async (req) => ({ url: await gatewayLogin(req) }));
  app.post('/v1/logout', async (req, reply) => {
    store.logout(req.headers.authorization!.slice(7));
    return reply.code(204).send();
  });
  app.delete('/v1/devices/:id', async (req, reply) => {
    store.revoke(byId.parse(req.params).id);
    return reply.code(204).send();
  });
  app.get('/v1/capabilities', async () => ({
    protocol: 1,
    sereinDashboard: options.login?.dashboard,
    epoch: store.epoch,
    commands: [
      'conversation.create',
      'conversation.rename',
      'conversation.pin',
      'conversation.memory',
      'conversation.privateRecall',
      'conversation.qq',
      'conversation.delete',
      'conversation.fork',
      'conversation.undo',
      'message.send',
      'message.edit',
      'message.delete',
      'conversation.contextStart',
      'message.retry',
      'run.stop',
      'branch.select',
      ...(options.speech?.() ? ['voice.generate'] : []),
    ],
    defaultVoice: options.defaultVoice?.(),
    voiceProvider: options.voiceProvider?.(),
    media: !!options.root,
    backups: !!options.backup,
  }));
  function settingsDevice(req: FastifyRequest) {
    const id = store.deviceForToken((req.headers.authorization || '').slice(7));
    if (!id) throw new Problem(401, 'unauthorized');
    return id;
  }
  app.get('/v1/bark', async req => store.bark.view(settingsDevice(req), store.notificationRules()));
  app.put('/v1/bark', async (req, reply) => {
    const { key } = z.object({ key: z.string().max(2048).nullable() }).strict().parse(req.body);
    store.bark.configure(settingsDevice(req), key);
    return reply.code(204).send();
  });
  app.put('/v1/bark/rules/:id', async (req, reply) => {
    const { id } = byId.parse(req.params);
    if (!store.notificationRules().some(rule => rule.id === id)) throw new Problem(404, 'rule_not_found');
    const { enabled } = z.object({ enabled: z.boolean() }).strict().parse(req.body);
    store.bark.setRule(id, settingsDevice(req), enabled);
    return reply.code(204).send();
  });
  app.post('/v1/bark/test', async (req, reply) => {
    await store.bark.test(settingsDevice(req));
    return reply.code(204).send();
  });
  app.post('/v1/bark/seen', async (req, reply) => {
    store.bark.seen(settingsDevice(req), byId.parse(req.body).id);
    return reply.code(204).send();
  });
  app.post('/v1/settings/device-credentials', async (req) => {
    const id = settingsDevice(req);
    const { enabled } = z.object({ enabled: z.boolean() }).strict().parse(req.body);
    if (enabled && !timingSafeEqual(digest(String(req.headers['x-polaris-admin'] ?? '')), admin))
      throw new Problem(403, 'admin_required');
    store.workspace.setDeviceAccess(id, enabled);
    return store.workspace.view(enabled, id);
  });
  app.get('/v1/settings', async (req, reply) => {
    const id = settingsDevice(req);
    const include = store.workspace.deviceAccess(id);
    const revision = store.workspace.revisionForDevice(include,id);
    if ((req.query as { known?: string }).known === revision) return reply.code(204).send();
    return req.headers['if-none-match'] === '"' + revision + '"'
      ? reply.code(304).send()
      : reply
          .header('ETag', '"' + revision + '"')
          .header('Cache-Control', 'no-store')
          .send(store.workspace.view(include,id));
  });
  app.put('/v1/settings', { bodyLimit: 16 * 1024 * 1024 }, async (req) => {
    const id = settingsDevice(req);
    return store.updateWorkspace(changeSchema.parse(req.body), store.workspace.deviceAccess(id), id);
  });
  app.post('/v1/settings/mcp/catalog', { bodyLimit: 512_000 }, async (req) => {
    settingsDevice(req);
    const { server, clearHeaders } = z.object({
      server: mcpRow, clearHeaders: z.boolean().default(false)
    }).parse(req.body);
    const draft = store.workspace.mcpDraft({ ...server, isActive: true }, clearHeaders);
    const [connection] = socialConnections([draft], options.mcpTargets ?? [], undefined, options.sereinCatalog);
    if (!connection) throw new Problem(422, 'mcp_endpoint_invalid');
    try {
      const { client, catalog } = await openMcpCatalog(connection, 12_000);
      try {
        const visible = connection.service === 'serein'
          ? catalog.filter(tool => !retiredLibraryTools.has(tool.name))
          : catalog;
        return { tools: visible.map((tool) => ({
          name: tool.name, description: tool.description || '', inputSchema: tool.inputSchema,
          enabled: !connection.disabled.has(tool.name),
          ...(connection.restrictedTools?.has(tool.name) && { serverRestricted: true }),
        })) };
      } finally { await client.close(); }
    } catch (error) {
      if (error instanceof McpHttpError && [401,403].includes(error.status))
        throw new Problem(422, 'mcp_auth_required');
      throw new Problem(502, 'mcp_catalog_unavailable');
    }
  });
  app.get('/v1/snapshot', async (req) => {
    const { knownCollaborator } = z
      .object({ knownCollaborator: z.string().max(64).optional() })
      .parse(req.query);
    return store.snapshot(knownCollaborator);
  });
  app.put('/v1/collaborator', { bodyLimit: 3 * 1024 * 1024 }, async (req) => {
    const body = z
      .object({
        epoch: z.string(),
        id: z.string(),
        revision: z.string().length(64),
        patch: collaboratorFields,
      })
      .strict()
      .parse(req.body);
    return store.updateCollaborator(body.epoch, body.id, body.revision, body.patch, settingsDevice(req));
  });
  app.post('/v1/collaborator/rules/:id/test', async (req, reply) => {
    const { id } = byId.parse(req.params);
    const args = z.object({prompt:z.string().trim().min(1).max(64000).optional(), slot:z.string().max(160).optional()}).strict().parse(req.body ?? {});
    const rows = store.workspace.value('triggerRules') as PolarisTriggerRule[] | undefined;
    const row = rows?.find(r => r.id === id);
    const parsed = row && scheduleFromNative(row);
    const rule = rows ? parsed?.data : store.collaborator().config.rules?.find(r => r.id === id);
    if (!rule) throw new Problem(404, 'rule_not_found');
    deliverRule(store, {...rule, prompt:args.prompt ?? rule.prompt}, args.slot ?? randomUUID(), row?.target.collaboratorId);
    wake();
    return reply.code(204).send();
  });
  app.get('/v1/changes', async (req) => {
    const { epoch, after } = z
      .object({ epoch: z.string(), after: z.coerce.number().int().nonnegative().safe() })
      .parse(req.query);
    if (epoch !== store.epoch) throw new Problem(409, 'epoch_changed', store.epoch);
    return store.changes(after);
  });
  const streamClients = new Set<import('node:http').ServerResponse>();
  app.addHook('preClose', async () => {
    for (const client of streamClients) client.end();
  });
  const stream: import('fastify').RouteHandlerMethod = async (req, reply) => {
    const { epoch, after } = z
      .object({
        epoch: z.string().default(store.epoch),
        after: z.coerce.number().int().nonnegative().optional(),
      })
      .parse(req.query);
    const runId = (req.params as { id?: string }).id;
    if (runId) store.run(runId);
    if (epoch !== store.epoch) throw new Problem(409, 'epoch_changed', store.epoch);
    const token = req.headers.authorization!.slice(7);
    reply.hijack();
    reply.raw.writeHead(200, {
      ...(req.headers.origin && options.origins?.includes(req.headers.origin)
        ? { 'Access-Control-Allow-Origin': req.headers.origin, Vary: 'Origin' }
        : {}),
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-store',
      'X-Accel-Buffering': 'no',
    });
    let last = after ?? -1;
    let lastCollaborator: string | undefined;
    const notify = () => {
      if (reply.raw.destroyed) return;
      if (!store.authenticated(token)) {
        reply.raw.end();
        return;
      }
      const now = Number(store.db.prepare('SELECT coalesce(max(cursor),0) AS v FROM changes').get()!.v);
      const job = runId ? store.run(runId) : undefined;
      const terminal = job && !['running', 'queued'].includes(job.status);
      const collaboratorRevision = runId ? undefined : store.collaborator().revision;
      if (now !== last || collaboratorRevision !== lastCollaborator || terminal) {
        lastCollaborator = collaboratorRevision;
        last = now;
        reply.raw.write(
          'data: ' +
            JSON.stringify({
              epoch,
              cursor: now,
              collaboratorRevision,
              ...(job
                ? {
                    run: job,
                    thinkingText: store.db.prepare('SELECT thinkingText FROM run_thinking WHERE id=?').get(runId!)?.thinkingText,
                    partial:
                      store.db.prepare('SELECT partial FROM run_progress WHERE id=?').get(runId!)?.partial ??
                      '',
                  }
                : {}),
            }) +
            '\n\n',
        );
      } else reply.raw.write(': heartbeat\n\n');
      if (terminal) reply.raw.end();
      if (reply.raw.writableLength > 1000000) reply.raw.destroy();
    };
    const timer = setInterval(notify, 15000);
    timer.unref();
    streamClients.add(reply.raw);
    store.updates.add(notify);
    reply.raw.on('close', () => {
      clearInterval(timer);
      store.updates.delete(notify);
      streamClients.delete(reply.raw);
    });
    notify();
  };
  app.get('/v1/events', stream);
  app.get('/v1/runs/:id/events', stream);
  app.get('/v1/collection/files', async () => collectionFiles(store.db, store.collaborator().config.id));
  app.get('/v1/conversations/:id/messages', async (req) => {
    const q = z
      .object({
        branchId: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(500).optional(),
        before: z.string().optional(),
      })
      .parse(req.query);
    return store.conversation(byId.parse(req.params).id, q.branchId, q.limit, q.before);
  });
  app.get('/v1/runs/:id', async (req) => store.run(byId.parse(req.params).id));
  app.post('/v1/commands', { bodyLimit: 16 * 1024 * 1024 }, async (req) => {
    const command = commandSchema.parse(req.body);
    if (command.type === 'voice.generate' && !options.speech?.())
      throw new Problem(422, 'speech_not_configured');
    const receipt = store.command(command, 'owner-direct', settingsDevice(req));
    wake();
    if (command.type === 'conversation.memory' && options.flushMemory && !(await options.flushMemory()))
      throw new Problem(503, 'memory_projection_pending');
    return receipt;
  });
  return app;
}
