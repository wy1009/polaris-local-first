import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { Problem, type Store } from './store.js';

export const WAKE_PATH = '/v1/wake';

const wakeBody = z.object({
  text: z.string().trim().min(1).max(64000),
  eventId: z.string().trim().min(1).max(200).optional(),
  conversationId: z.string().trim().min(1).max(200).optional(),
}).strict();

/** Stable operation id so a retried wake never enqueues a second turn. */
function operationId(eventId: string) {
  return 'wake:' + createHash('sha256').update(eventId).digest('hex');
}

export type WakeOptions = {
  /** Machine token that wake senders present as `Authorization: Bearer`. */
  token?: () => string | undefined;
};

/**
 * Generic wake ingress: one external event becomes one agent turn in the room
 * designated for wake senders (or an explicit conversation). The payload is
 * plain text; callers supply their own transport and idempotency key.
 */
export function wakeRoutes(app: FastifyInstance, store: Store, options: WakeOptions = {}) {
  const authorize = (header: string | undefined) => {
    const secret = options.token?.()?.trim() || '';
    if (!secret) throw new Problem(503, 'wake_not_configured');
    const presented = /^Bearer\s+(.+)$/i.exec(header || '')?.[1];
    if (!presented) throw new Problem(401, 'unauthorized');
    const left = createHash('sha256').update(presented).digest();
    const right = createHash('sha256').update(secret).digest();
    if (!timingSafeEqual(left, right)) throw new Problem(401, 'unauthorized');
  };

  app.post(WAKE_PATH, { bodyLimit: 128 * 1024 }, async (req, reply) => {
    authorize(req.headers.authorization);
    const body = wakeBody.parse(req.body);
    const eventId = body.eventId ?? randomUUID();
    const opId = operationId(eventId);
    const target = body.conversationId ?? store.letoConversationId();
    if (!target) throw new Problem(409, 'wake_room_unavailable');
    const room = store.snapshot().conversations.find((candidate) => candidate.conversationId === target);
    if (!room) throw new Problem(409, 'wake_room_unavailable');
    const busy = store.db
      .prepare("SELECT 1 FROM runs WHERE conversationId=? AND status IN ('queued','running')")
      .get(room.conversationId);
    if (busy) throw new Problem(409, 'wake_room_busy');

    let receipt;
    try {
      receipt = store.command({
        type: 'message.send',
        opId,
        epoch: store.epoch,
        conversationId: String(room.conversationId),
        branchId: String(room.branchId),
        expectedHead: room.head === null ? null : String(room.head),
        payload: { messageId: randomUUID(), text: body.text },
      });
    } catch (error) {
      // A replayed event may land on a moved head; the stored receipt wins.
      if (store.db.prepare('SELECT 1 FROM operations WHERE opId=?').get(opId)) {
        const replayed = store.db.prepare('SELECT receipt FROM operations WHERE opId=?').get(opId);
        const saved = replayed ? JSON.parse(String(replayed.receipt)) : undefined;
        reply.code(202);
        return { accepted: true, replayed: true, eventId, conversationId: saved?.conversationId, runId: saved?.runId };
      }
      throw error;
    }
    reply.code(202);
    return { accepted: true, replayed: false, eventId, conversationId: room.conversationId, runId: receipt.runId };
  });
}