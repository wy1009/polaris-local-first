import type { FastifyReply, FastifyRequest } from 'fastify';
import { Problem } from './store.js';

function webUrl(value: string) {
  const url = new URL(value);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (
    (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw Error('invalid_serein_web_url');
  return url;
}

export class WorkspaceLogin {
  private readonly attempts = new Map<string, { count: number; until: number }>();
  private verifying = 0;
  readonly dashboard: string;
  private readonly verificationUrl: URL;
  readonly downloadSessionUrl?: URL;
  constructor(
    publicUrl: string,
    readonly username = 'aru',
    internalUrl = publicUrl,
    downloadSessionUrl?: string,
  ) {
    this.dashboard = webUrl(publicUrl).href;
    this.verificationUrl = new URL('/__serein/polaris-session', webUrl(internalUrl));
    if (downloadSessionUrl) this.downloadSessionUrl = webUrl(downloadSessionUrl);
  }

  async verify(password: string, address: string) {
    const now = Date.now();
    for (const [key, entry] of this.attempts) if (entry.until <= now) this.attempts.delete(key);
    const entry = this.attempts.get(address) || { count: 0, until: now + 60000 };
    if (
      entry.count >= 8 ||
      this.verifying >= 4 ||
      (!this.attempts.has(address) && this.attempts.size >= 2048)
    )
      throw new Problem(429, 'login_rate_limited');
    entry.count++;
    this.attempts.set(address, entry);
    this.verifying++;
    try {
      const basic = Buffer.from(this.username + ':' + password).toString('base64');
      const response = await fetch(this.verificationUrl, {
        method: 'POST',
        headers: { Authorization: 'Basic ' + basic, 'Content-Type': 'application/json' },
        body: '{}',
        redirect: 'error',
        signal: AbortSignal.timeout(6000),
      });
      if (response.status === 401) throw new Problem(401, 'invalid_password');
      if (!response.ok) throw Error('invalid_gateway_response');
      const result = (await response.json()) as { ticket?: unknown };
      if (typeof result.ticket !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(result.ticket))
        throw Error('invalid_ticket');
      this.attempts.delete(address);
      return new URL('/__serein/polaris-open/' + result.ticket, this.dashboard).href;
    } catch (error) {
      if (error instanceof Problem) throw error;
      this.attempts.delete(address);
      throw new Problem(503, 'serein_gateway_unavailable');
    } finally {
      this.verifying--;
    }
  }
}

// Only the configured download surface accepts portal sessions. It verifies the
// opaque token with its issuer on each request, including Caddy's file checks.
export async function authorizeDownloadPage(req: FastifyRequest, reply: FastifyReply, login?: WorkspaceLogin) {
  const sessionUrl = login?.downloadSessionUrl;
  if (!sessionUrl || req.protocol !== 'https')
    return authorizeWorkspacePage(req, reply, login, 'Polaris downloads');

  const cookie = (req.headers.cookie ?? '').split(';').map(part => part.trim())
    .find(part => /^__Secure-aru_web=[A-Za-z0-9_-]{43}$/.test(part));
  const auth = req.headers.authorization;
  const page = req.routeOptions.url === '/downloads/' && req.method === 'GET';
  const returning = page && new URL(req.url, 'https://localhost').searchParams.has('session');
  if (auth) {
    // Reject an explicit wrong credential even if a browser cookie is present.
    await authorizeWorkspacePage(req, reply, login, 'Polaris downloads');
  }
  if (cookie && (!auth || page)) {
    let result;
    try {
      result = await fetch(sessionUrl, {
        headers: { Cookie: cookie, 'X-Forwarded-Proto': 'https', Accept: 'application/json' },
        redirect: 'error', signal: AbortSignal.timeout(3000),
      });
      await result.body?.cancel();
    } catch {
      throw new Problem(503, 'browser_session_unavailable');
    }
    if (result.status === 204) {
      if (returning) return reply.code(303).header('Location', './').send();
      return;
    }
    if (result.status !== 401) throw new Problem(503, 'browser_session_unavailable');
  }

  if (page && !returning && req.headers.accept?.includes('text/html'))
    return reply.code(303).header('Location', '/aru-backup/polaris-download-login').send();
  if (!auth) return authorizeWorkspacePage(req, reply, login, 'Polaris downloads');
}

export async function authorizeWorkspacePage(
  req: FastifyRequest,
  reply: FastifyReply,
  login: WorkspaceLogin | undefined,
  realm: 'Polaris logs' | 'Polaris downloads' | 'Polaris Weixin' | 'Polaris QQ',
) {
  if (!login) throw new Problem(503, 'login_not_configured');
  const basic = /^Basic (\S+)$/i.exec(req.headers.authorization ?? '');
  const credentials = basic ? Buffer.from(basic[1], 'base64').toString('utf8') : '';
  const prefix = login.username + ':';
  const password = credentials.slice(prefix.length);
  try {
    if (!credentials.startsWith(prefix) || !password || password.length > 256)
      throw new Problem(401, 'unauthorized');
    await login.verify(password, req.ip);
  } catch (error) {
    if (error instanceof Problem && error.status === 401)
      reply.header('WWW-Authenticate', `Basic realm="${realm}", charset="UTF-8"`);
    throw error;
  }
}
