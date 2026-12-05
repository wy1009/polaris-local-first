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

it('exports the canonical memory and restores into its original inode only on activation', () => {
  const root = mkdtempSync(join(tmpdir(), 'polaris-shared-memory-'));
  try {
    const chat = join(root, 'chat.sqlite');
    new Store(chat).db.close();
    const canonical = join(root, 'serein.db');
    const live = new DatabaseSync(canonical);
    live.exec("CREATE TABLE documents(id); CREATE TABLE raw_events(id); CREATE TABLE background_state(name TEXT PRIMARY KEY,value_json); INSERT INTO raw_events VALUES(22); INSERT INTO background_state VALUES('deployment_settings','{\"token\":\"original\"}');");
    const env = { ...process.env, POLARIS_SEREIN_DATABASE: canonical };
    const ops = 'server/selfhost/ops/';
    function run(script: string, ...args: string[]) {
      const result = spawnSync('python3', [ops + script, ...args], { env, encoding: 'utf8' });
      expect(result.stderr).toBe('');
      expect(result.status).toBe(0);
    }
    const pkg = join(root, 'portable.zip');
    run('archive.py', 'export', root, pkg, '--memory', 'managed');
    live.exec("DELETE FROM raw_events; INSERT INTO raw_events VALUES(31); UPDATE background_state SET value_json='{\"token\":\"current\"}';");
    const target = join(root, '00000000-0000-4000-8000-000000000047');
    run('archive.py', 'restore', pkg, target, chat);
    expect(live.prepare('SELECT id FROM raw_events').get()?.id).toBe(31);
    expect(existsSync(join(target, 'memory', 'serein.db'))).toBe(false);
    run('canonical_restore.py', target);
    expect(live.prepare('SELECT id FROM raw_events').get()?.id).toBe(22);
    expect(live.prepare("SELECT value_json FROM background_state WHERE name='deployment_settings'").get()?.value_json)
      .toBe('{"token":"current"}');
    live.exec('INSERT INTO raw_events VALUES (42)');
    run('canonical_restore.py', target);
    expect(live.prepare('SELECT count(*) AS n FROM raw_events').get()?.n).toBe(2);
    expect(existsSync(join(target, '.pending-serein.zip'))).toBe(false);
    live.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
