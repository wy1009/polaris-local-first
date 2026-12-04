import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { Problem } from './store.js';

const derive = promisify(scrypt);

// The workspace password belongs to this deployment. Restoring a chat backup must not replace it.
export class WorkspaceLogin {
  private readonly attempts = new Map<string, { count: number; until: number }>();
  private verifying = 0;
  constructor(private readonly path: string) {}

  async set(password: string) {
    const salt = randomBytes(16);
    const key = await derive(password, salt, 64) as Buffer;
    const temp = this.path + '.' + randomBytes(8).toString('hex');
    try {
      await writeFile(temp, salt.toString('hex') + ':' + key.toString('hex'), { flag: 'wx', mode: 0o600, flush: true });
      await rename(temp, this.path);
      this.attempts.clear();
    } finally {
      await rm(temp, { force: true });
    }
  }

  async verify(password: string, address: string) {
    const now = Date.now();
    for (const [key, entry] of this.attempts) {
      if (entry.until <= now) this.attempts.delete(key);
    }
    const entry = this.attempts.get(address) || { count: 0, until: now + 60000 };
    if (entry.count >= 8 || this.verifying >= 4 || (!this.attempts.has(address) && this.attempts.size >= 2048))
      throw new Problem(429, 'login_rate_limited');
    entry.count++;
    this.attempts.set(address, entry);
    this.verifying++;
    try {
      let secret: string;
      try {
        secret = await readFile(this.path, 'utf8');
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') throw new Problem(503, 'login_not_configured');
        throw e;
      }
      if (!/^[0-9a-f]{32}:[0-9a-f]{128}$/.test(secret)) throw Error('invalid_login_hash');
      const [salt, expected] = secret.split(':');
      const result = await derive(password, Buffer.from(salt, 'hex'), 64) as Buffer;
      if (!timingSafeEqual(result, Buffer.from(expected, 'hex'))) throw new Problem(401, 'invalid_password');
      this.attempts.delete(address);
    } finally {
      this.verifying--;
    }
  }
}
