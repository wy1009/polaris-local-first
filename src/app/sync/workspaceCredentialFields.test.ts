import { describe, expect, it } from 'vitest';
import type { SettingsValues, WorkspaceView } from '../../../shared/protocol/workspace';
import { WorkspaceCredentialFields, atPath, sameDestination, withPath } from './workspaceCredentialFields';

function view(versions: WorkspaceView['versions'], values: SettingsValues, configured: WorkspaceView['configured']): WorkspaceView {
  return { revision: 'fixture', epoch: 'fixture', versions, values, configured, credentialsOnDevice: false };
}

describe('masked workspace editors', () => {
  const fixture = {
    providers: [{ id: 'line/1', baseUrl: 'https://example.test', apiKey: 'fixture' }],
    webdav: { endpoint: 'https://dav.test/?token=fixture', password: 'fixture' },
    search: { provider: 'custom', customEndpoint: 'https://search.test/?sig=fixture', apiKey: 'fixture' },
    voiceGeneration: { path: '/audio/speech?sig=fixture', apiKey: 'fixture' },
    memoryVectorRetrieval: { baseUrl: 'https://vector.test', apiKey: 'fixture' },
    personas: [{ id: 'me', advanced: { customBody: '{"fixture":1}', customHeaders: '{"x-fixture":"ok"}' } }],
    companionHost: { relayUrl: 'https://relay.test/?key=fixture' },
  };
  const paths = {
    providers: ['/line%2F1/apiKey'], webdav: ['/password', '/endpoint'], search: ['/apiKey', '/customEndpoint'],
    voiceGeneration: ['/apiKey', '/path'], memoryVectorRetrieval: ['/apiKey'],
    personas: ['/me/advanced/customBody', '/me/advanced/customHeaders'], companionHost: ['/relayUrl'],
  };
  const keys = Object.keys(paths) as (keyof typeof paths)[];
  const masked = Object.fromEntries(keys.map(key => [key, paths[key].reduce<unknown>((row, path) =>
    withPath(row, path, ''), fixture[key])]));
  const saved = view(Object.fromEntries(keys.map(k => [k, '1'])), masked, paths);

  it('retains only values this client supplied and drops stale values on remote edits or access changes', () => {
    const client = new WorkspaceCredentialFields();
    const other = new WorkspaceCredentialFields();
    client.receive(saved, undefined, fixture);
    other.receive(saved);
    for (const key of keys) for (const path of paths[key]) {
      expect(client.value(key, path)).toBe(atPath(fixture[key], path));
      expect(other.value(key, path)).toBeUndefined();
      expect(atPath(saved.values[key], path)).toBe('');
    }
    const updated = { ...saved, versions: { ...saved.versions, webdav: '2', providers: '2' } };
    client.receive(updated, saved, { providers: masked.providers });
    expect(client.value('providers', paths.providers[0])).toBe('fixture');
    expect(client.value('webdav', '/password')).toBeUndefined();
    client.receive({ ...updated, credentialsOnDevice: true }, updated);
    expect(client.value('providers', paths.providers[0])).toBeUndefined();
  });

  it('preserves signed paths through normalization and subsequent edits including deliberate replacement with the default', () => {
    const fields = new WorkspaceCredentialFields();
    const native = { path: '/audio/speech', apiKey: '', model: 'changed' };
    fields.recordDefaults('voiceGeneration', saved, native);
    expect(atPath(fields.forSave('voiceGeneration', native, saved), '/path')).toBe('');
    expect(atPath(fields.forSave('voiceGeneration', native, saved, native), '/path')).toBe('/audio/speech');
    const pending = { path: '/new', apiKey: 'new' };
    expect(fields.forSave('voiceGeneration', pending, saved)).toEqual(pending);
  });

  it('matches stable row IDs after reordering and checks the actual credential destination', () => {
    const row = fixture.providers[0];
    const path = paths.providers[0];
    const reordered = [{ id: '0', baseUrl: 'elsewhere', apiKey: 'other' }, row];
    expect(atPath(reordered, path)).toBe('fixture');
    expect(atPath(reordered, '/1/apiKey')).toBeUndefined();
    expect(withPath(reordered, '/0/apiKey', '')).toEqual([{...reordered[0], apiKey:''}, row]);
    expect(sameDestination([row], reordered, path)).toBe(true);
    expect(sameDestination([row], [{...row, baseUrl:'elsewhere'}], path)).toBe(false);
    expect(sameDestination([row], [row], path, ['/line%2F1/baseUrl'])).toBe(false);
  });
});
