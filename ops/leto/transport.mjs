// Leto wake bridge → Polaris. Each Leto wake becomes one agent turn in the
// room designated as the wake target, delivered through Polaris's generic
// /v1/wake ingress. The Aru relay, its sealed envelopes and the phone receipt
// socket are no longer involved.

const WAKE_PATH = '/v1/wake';

function wakeEndpoint(base) {
  const url = new URL(base);
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('unexpected destination');
  if (url.username || url.password || url.hash) throw new Error('unexpected destination');
  return new URL(WAKE_PATH, url.origin);
}

export async function deliverToPolaris(content, eventId, options = {}) {
  const text = String(content ?? '').trim();
  if (!text) throw new Error('event content is empty');
  const endpoint = wakeEndpoint(options.base ?? process.env.POLARIS_WAKE_URL ?? 'https://39.106.148.66');
  const token = (options.token ?? process.env.POLARIS_WAKE_TOKEN ?? '').trim();
  if (!token) throw new Error('missing POLARIS_WAKE_TOKEN');
  const response = await (options.fetch ?? fetch)(endpoint, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(options.timeoutMs ?? 15_000),
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
    body: JSON.stringify({ text, eventId }),
  });
  const body = await response.json().catch(() => ({}));
  if (response.status === 409 && body.error === 'wake_room_busy') {
    const error = new Error('wake room busy');
    error.retryable = true;
    throw error;
  }
  if (response.status === 409 && body.error === 'wake_room_unavailable')
    throw new Error('no room is designated for Leto (assign one in Polaris)');
  if (!response.ok) throw new Error('wake submission failed: HTTP ' + response.status);
  if (body.accepted !== true) throw new Error('wake submission not accepted');
  return { eventId: body.eventId ?? eventId, conversationId: body.conversationId, runId: body.runId, replayed: body.replayed === true };
}
