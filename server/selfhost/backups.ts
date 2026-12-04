import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdirSync, existsSync } from 'node:fs';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { download } from './media.js';
import { Problem, Store } from './store.js';

const exec = promisify(execFile);
export interface ArchiveOptions {
  root: string;
  base: string;
  memory: 'none' | 'managed' | 'external';
  flush?: () => Promise<boolean>;
  activate: (id: string) => void;
}
const idParam = z.object({ id: z.string().uuid() });
export function archiveRoutes(app: FastifyInstance, store: Store, o: ArchiveOptions) {
  const cwd = join(o.root, 'transfers'),
    generations = join(o.base, 'generations');
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  mkdirSync(generations, { recursive: true, mode: 0o700 });
  const running = new Set<string>();
  type Status = {
    id: string;
    status: 'running' | 'ready' | 'failed';
    error?: string;
    epoch: string;
    cursor: number;
    memory?: string;
  };
  const statusFile = (id: string) => join(cwd, id, 'job.json');
  async function save(j: Status) {
    const file = statusFile(j.id);
    await writeFile(file + '.tmp', JSON.stringify(j));
    await rename(file + '.tmp', file);
  }
  async function status(id: string): Promise<Status> {
    if (!existsSync(statusFile(id))) throw new Problem(404, 'job_not_found');
    const j = JSON.parse(await readFile(statusFile(id), 'utf8')) as Status;
    return j.status === 'running' && !running.has(id)
      ? { ...j, status: 'failed', error: 'job_interrupted' }
      : j;
  }
  async function start(kind: string, fn: (id: string) => Promise<{ memory?: string } | void>) {
    if (running.size) throw new Problem(409, 'transfer_in_progress');
    const id = randomUUID(),
      j: Status = { id, status: 'running', epoch: store.epoch, cursor: store.snapshot().cursor };
    running.add(id);
    mkdirSync(join(cwd, id), { mode: 0o700 });
    await writeFile(join(cwd, id, 'kind'), kind);
    await save(j);
    void fn(id)
      .then(
        async (extra) => save({ ...j, ...extra, status: 'ready' }),
        async (e: unknown) => {
          const msg =
            e instanceof Problem
              ? e.code
              : String((e as { stderr?: string })?.stderr || '').match(/ValueError: ([a-z_]+)\s*$/)?.[1] ||
                'transfer_failed';
          await save({ ...j, status: 'failed', error: msg });
        },
      )
      .catch(() => {})
      .finally(() => running.delete(id));
    return j;
  }
  const archive = (args: string[]) =>
    exec(process.env.POLARIS_PYTHON || 'python3', [resolve('server/selfhost/ops/archive.py'), ...args], {
      env: { PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: '1' },
      maxBuffer: 100000,
      timeout: 1800000,
    });
  const get = async (id: string, kind: string) => {
    const j = await status(id);
    if ((await readFile(join(cwd, id, 'kind'), 'utf8')) !== kind) throw new Problem(404, 'job_not_found');
    return j;
  };
  app.post('/v1/backups', async () =>
    start('backup', async (id) => {
      if (o.flush && !(await o.flush())) throw new Problem(409, 'memory_projection_pending');
      await archive(['export', o.root, join(cwd, id, 'package.zip'), '--memory', o.memory]);
    }),
  );
  app.get('/v1/backups/:id', async (req) => get(idParam.parse(req.params).id, 'backup'));
  app.get('/v1/backups/:id/file', async (req, reply) => {
    const { id } = idParam.parse(req.params);
    if ((await get(id, 'backup')).status !== 'ready') throw new Problem(409, 'backup_not_ready');
    return download(
      reply,
      join(cwd, id, 'package.zip'),
      'application/zip',
      req.headers.range,
      'polaris-server-' + id + '.zip',
    );
  });
  app.post('/v1/restores', async (req) => {
    const { assetId, format, origin } = z
      .object({
        assetId: z.string().uuid(),
        format: z.enum(['server', 'polaris-export']).default('server'),
        origin: z.enum(['aru', 'polaris']).default('polaris'),
      })
      .parse(req.body);
    const src = store.db.prepare('SELECT sha256 FROM uploads WHERE id=? AND ready=1').get(assetId);
    if (!src) throw new Problem(404, 'upload_not_ready');
    return start('restore', async (id) => {
      const paths = [
        join(o.root, 'blobs', String(src.sha256)),
        join(generations, id),
        join(o.root, 'chat.sqlite'),
      ];
      const result =
        format === 'server'
          ? await archive(['restore', ...paths])
          : await exec(
              process.env.POLARIS_PYTHON || 'python3',
              [resolve('server/selfhost/ops/import_polaris.py'), ...paths, '--origin', origin],
              {
                timeout: 1800000,
                maxBuffer: 100000,
                env: { PATH: process.env.PATH, PYTHONDONTWRITEBYTECODE: '1' },
              },
            );
      return { memory: JSON.parse(result.stdout).memory };
    });
  });
  app.get('/v1/restores/:id', async (req) => get(idParam.parse(req.params).id, 'restore'));
  app.post('/v1/restores/:id/activate', async (req, reply) => {
    const { id } = idParam.parse(req.params),
      j = await get(id, 'restore');
    const body = z.object({ epoch: z.string(), cursor: z.number().int().nonnegative() }).parse(req.body);
    if (j.status !== 'ready') throw new Problem(409, 'restore_not_ready');
    if (body.epoch !== store.epoch || body.cursor !== store.snapshot().cursor)
      throw new Problem(409, 'workspace_changed');
    if (j.memory !== 'none' || o.memory !== 'none')
      throw new Problem(409, 'coordinated_memory_activation_required');
    o.activate(id);
    return reply.code(202).send({ status: 'activating', id });
  });
}
