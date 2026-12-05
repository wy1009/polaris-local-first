import { profileImageIds } from './collaborator.js';
import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, mkdirSync } from 'node:fs';
import { link, open, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { Store, Problem } from './store.js';
import { assetId, type Asset } from '../../shared/protocol/chat.js';

export const PART = 1024 * 1024;
const sha = z.string().regex(/^[0-9a-f]{64}$/);
const description = z
  .object({
    id: assetId,
    name: z.string().trim().min(1).max(220),
    mime: z
      .string()
      .max(120)
      .regex(/^[\w.+-]+\/[\w.+-]+$/),
    size: z
      .number()
      .int()
      .positive()
      .max(4 * 1024 ** 3),
    sha256: sha,
  })
  .strict();
const shaOf = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const mediaPath = (root: string, hash: string) => join(root, 'blobs', sha.parse(hash));

export async function download(
  reply: FastifyReply,
  file: string,
  mime: string,
  range?: string,
  name?: string,
) {
  const size = (await stat(file)).size;
  reply
    .header('Accept-Ranges', 'bytes')
    .header('X-Content-Type-Options', 'nosniff')
    .header('Content-Security-Policy', "default-src 'none'; sandbox");
  if (name) reply.header('Content-Disposition', "attachment; filename*=UTF-8''" + encodeURIComponent(name));
  reply.type(mime);
  let start = 0,
    end = size - 1;
  if (range) {
    const r = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!r || (!r[1] && !r[2]))
      return reply
        .code(416)
        .header('Content-Range', 'bytes */' + size)
        .send();
    start = r[1] ? Number(r[1]) : Math.max(0, size - Number(r[2]));
    end = r[1] && r[2] ? Math.min(end, Number(r[2])) : end;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size)
      return reply
        .code(416)
        .header('Content-Range', 'bytes */' + size)
        .send();
    reply.code(206).header('Content-Range', `bytes ${start}-${end}/${size}`);
  }
  return reply
    .header('Content-Length', Math.max(0, end - start + 1))
    .send(size ? createReadStream(file, { start, end }) : Buffer.alloc(0));
}
export function mediaRoutes(app: FastifyInstance, store: Store, root: string) {
  const stage = join(root, 'uploads');
  for (const dir of [stage, join(root, 'blobs')]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer' }, (_req, body, done) =>
    done(null, body),
  );
  const lookup = (id: string) => {
    const row = store.db.prepare('SELECT * FROM uploads WHERE id=?').get(assetId.parse(id));
    if (!row) throw new Problem(404, 'upload_not_found');
    return row as unknown as Asset & { ready: number };
  };
  app.post('/v1/uploads', async (req) => {
    const a = description.parse(req.body);
    store.db
      .prepare('INSERT OR IGNORE INTO uploads(id,name,mime,size,sha256) VALUES (?,?,?,?,?)')
      .run(a.id, a.name, a.mime, a.size, a.sha256);
    const row = lookup(a.id);
    if (row.name !== a.name || row.mime !== a.mime || row.size !== a.size || row.sha256 !== a.sha256)
      throw new Problem(409, 'upload_id_reused');
    mkdirSync(join(stage, a.id), { recursive: true });
    return { id: a.id, partSize: PART, ready: !!row.ready };
  });
  app.put('/v1/uploads/:id/parts/:n', { bodyLimit: PART }, async (req) => {
    const { id, n } = z.object({ id: assetId, n: z.coerce.number().int().nonnegative() }).parse(req.params);
    const a = lookup(id),
      body = req.body;
    if (!Buffer.isBuffer(body) || !body.length || body.length !== Math.min(PART, a.size - n * PART))
      throw new Problem(422, 'wrong_part_size');
    if (a.ready) return { id, n, ready: true };
    const path = join(stage, id, String(n)),
      tmp = path + '.' + randomUUID();
    try {
      await writeFile(tmp, body, { flag: 'wx', mode: 0o600 });
      try {
        await link(tmp, path);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
        if (shaOf(body) !== shaOf(await readFile(path))) throw new Problem(409, 'part_conflict');
      }
    } finally {
      await rm(tmp, { force: true });
    }
    return { id, n };
  });
  app.post('/v1/uploads/:id/complete', async (req) => {
    const { id } = z.object({ id: assetId }).parse(req.params),
      a = lookup(id);
    if (a.ready) return { assetId: id };
    const tmp = join(stage, id + '.' + randomUUID()),
      file = await open(tmp, 'wx', 0o600),
      digest = createHash('sha256');
    try {
      for (let i = 0; i < Math.ceil(a.size / PART); i++) {
        let part: Buffer;
        try {
          part = await readFile(join(stage, id, String(i)));
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === 'ENOENT') {
            if (lookup(id).ready) return { assetId: id };
            throw new Problem(409, 'missing_part', i);
          }
          throw e;
        }
        digest.update(part);
        await file.writeFile(part);
      }
      if (digest.digest('hex') !== a.sha256) throw new Problem(422, 'digest_mismatch');
      await file.sync();
      try {
        await link(tmp, mediaPath(root, a.sha256));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
      store.db.prepare('UPDATE uploads SET ready=1 WHERE id=?').run(id);
      await rm(join(stage, id), { recursive: true, force: true });
      return { assetId: id };
    } finally {
      await file.close();
      await rm(tmp, { force: true });
    }
  });
  function linkedAsset(params: unknown) {
    const { id } = z.object({ id: assetId }).parse(params);
    const asset = lookup(id);
    if (!asset.ready || (!store.db.prepare('SELECT 1 FROM version_assets WHERE assetId=?').get(id)
      && !store.db.prepare("SELECT 1 FROM imported_meta WHERE kind='standalone-audio' AND id=?").get(id)
      && !store.db.prepare("SELECT 1 FROM imported_meta,json_each(imported_meta.data) a WHERE kind='assets' AND imported_meta.id IN ('settings/customization','settings/collaboratorThemes') AND a.value=?").get(id)
      && !profileImageIds(store.collaborator().config).includes(id))) throw new Problem(404, 'asset_not_linked');
    return asset;
  }
  app.get('/v1/assets/:id/info', async req => {
    const { id, name, mime, size, sha256 } = linkedAsset(req.params);
    return { id, name, mime, size, sha256 };
  });
  app.get('/v1/assets/:id', async (req, reply) => {
    const a = linkedAsset(req.params);
    return download(reply, mediaPath(root, a.sha256), a.mime, req.headers.range, a.name);
  });
}
