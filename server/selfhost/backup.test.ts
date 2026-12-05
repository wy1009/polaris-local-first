import { expect, it } from 'vitest';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdirSync, mkdtempSync, rmSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { Store } from './store.js';

it('restores matched memory, strips deployment secrets and rejects corrupt archives before activation', () => {
  const root = mkdtempSync(join(tmpdir(), 'polaris-backup-'));
  try {
    const oldChat = new Store(join(root, 'chat.sqlite'));
    oldChat.db.exec('DROP TRIGGER clear_run_thinking; DROP TABLE run_thinking; DROP TABLE bark_jobs; DROP TABLE bark_rules; DROP TABLE bark_devices; DROP TABLE speech_jobs; DROP TABLE conversation_state; PRAGMA user_version=2');
    oldChat.db.close();
    const template = join(root, 'new-schema.sqlite');
    new Store(template).db.close();
    mkdirSync(join(root, 'memory'));
    const memory = new DatabaseSync(join(root, 'memory', 'serein.db'));
    memory.exec(
      'CREATE TABLE documents(id);CREATE TABLE raw_events(id);CREATE TABLE background_state(name PRIMARY KEY,value_json);',
    );
    memory
      .prepare('INSERT INTO background_state VALUES (?,?)')
      .run(
        'deployment_settings',
        JSON.stringify({ upstreams: [{ api_key: 'fixture-sensitive', api_key_env: 'MY_PROVIDER' }] }),
      );
    memory.close();
    const run = (...args: string[]) =>
      spawnSync('python3', ['server/selfhost/ops/archive.py', ...args], { encoding: 'utf8' });
    const zip = join(root, 'backup.zip'),
      restored = join(root, 'restored');
    expect(run('export', root, zip, '--memory', 'managed').status).toBe(0);
    expect(run('restore', zip, restored, template).status).toBe(0);
    const migrated = new DatabaseSync(join(restored, 'chat.sqlite'));
    expect(migrated.prepare('PRAGMA user_version').get()?.user_version).toBe(4);
    expect(migrated.prepare('SELECT count(*) AS n FROM speech_jobs').get()?.n).toBe(0);
    expect(migrated.prepare('SELECT count(*) AS n FROM bark_devices').get()?.n).toBe(0);
    migrated.close();
    const out = new DatabaseSync(join(restored, 'memory', 'serein.db'));
    const config = String(out.prepare('SELECT value_json FROM background_state').get()!.value_json);
    out.close();
    expect(config).not.toContain('fixture-sensitive');
    expect(JSON.parse(config).upstreams[0].api_key_env).toBe('MY_PROVIDER');
    const bad = join(root, 'bad.zip');
    const corrupt = spawnSync('python3', [
      '-c',
      [
        'import sys,zipfile',
        'with zipfile.ZipFile(sys.argv[1]) as source,zipfile.ZipFile(sys.argv[2],"w") as dest:',
        ' for name in source.namelist():',
        '  data=source.read(name)',
        '  dest.writestr(name,(data[:-1]+bytes([data[-1]^1])) if name=="state/chat.sqlite" else data)',
      ].join('\n'),
      zip,
      bad,
    ]);
    expect(corrupt.status).toBe(0);
    expect(run('restore', bad, join(root, 'invalid'), join(root, 'chat.sqlite')).stderr).toContain(
      'checksum_mismatch',
    );
    expect(existsSync(join(root, 'invalid'))).toBe(false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
