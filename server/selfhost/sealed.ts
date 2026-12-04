import { createCipheriv, createDecipheriv, randomBytes, scrypt } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { open, rm, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';

// Fixed version 1 parameters: scrypt N=65536,r=8,p=1; AES-256-GCM. Authenticate the format header.
const magic = Buffer.from('POLARIS-BACKUP-ENC\x01', 'latin1');
const keyFor = (pass: string, salt: Buffer) =>
  new Promise<Buffer>((resolve, reject) => {
    scrypt(pass, salt, 32, { N: 65536, r: 8, p: 1, maxmem: 96 * 1024 * 1024 }, (err, key) =>
      err ? reject(err) : resolve(key),
    );
  });
export async function seal(input: string, output: string, pass: string) {
  const salt = randomBytes(16),
    iv = randomBytes(12),
    header = Buffer.concat([magic, salt, iv]),
    key = await keyFor(pass, salt);
  const file = await open(output, 'wx', 0o600);
  try {
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(header);
    await file.writeFile(header);
    await pipeline(createReadStream(input), cipher, createWriteStream(output, { flags: 'a' }));
    const tag = cipher.getAuthTag();
    await file.write(tag, 0, tag.length, (await file.stat()).size);
    await file.sync();
  } catch (e) {
    await rm(output, { force: true });
    throw e;
  } finally {
    key.fill(0);
    await file.close();
  }
}
export async function unseal(input: string, output: string, pass: string) {
  const handle = await open(input, 'r'),
    header = Buffer.alloc(magic.length + 28),
    tag = Buffer.alloc(16);
  let key: Buffer | undefined;
  try {
    const { size } = await stat(input);
    if (size <= header.length + tag.length) throw Error('invalid_envelope');
    await handle.read(header, 0, header.length, 0);
    if (!header.subarray(0, magic.length).equals(magic)) throw Error('invalid_envelope');
    await handle.read(tag, 0, 16, size - 16);
    key = await keyFor(pass, header.subarray(magic.length, magic.length + 16));
    const cipher = createDecipheriv('aes-256-gcm', key, header.subarray(-12));
    cipher.setAAD(header);
    cipher.setAuthTag(tag);
    await pipeline(
      createReadStream(input, { start: header.length, end: size - 17 }),
      cipher,
      createWriteStream(output, { flags: 'wx', mode: 0o600 }),
    );
  } catch (e) {
    await rm(output, { force: true });
    throw e;
  } finally {
    key?.fill(0);
    await handle.close();
  }
}
