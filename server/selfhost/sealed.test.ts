import { expect, it } from 'vitest';
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seal, unseal } from './sealed.js';
it('authenticates encrypted backups before a restore sees the plaintext', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'backup-encryption-'));
  const [src, cipher, out] = ['fixture', 'sealed', 'opened'].map((n) => join(dir, n));
  try {
    await writeFile(src, 'portable fixture data');
    await seal(src, cipher, 'synthetic test passphrase');
    expect((await readFile(cipher)).includes(Buffer.from('portable fixture'))).toBe(false);
    await expect(unseal(cipher, out, 'wrong synthetic password')).rejects.toThrow();
    await expect(readFile(out)).rejects.toThrow();
    await unseal(cipher, out, 'synthetic test passphrase');
    expect(await readFile(out, 'utf8')).toBe('portable fixture data');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
